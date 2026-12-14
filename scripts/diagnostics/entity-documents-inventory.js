// Read-only inventory of the documents (PDFs) attached to config items through documentUrl
// (a map language → Storage path; an old format is a single string with no language).
// For points, problems and measures (or --collection=...), it prints:
//   1. the items that have a Hebrew document but no English document;
//   2. per language, how many items have no document in that language
//      (and how many have no document at all, and how many still use the old single string).
// Nothing is written.
//
// Usage (repo root):
//   node scripts/diagnostics/entity-documents-inventory.js --project=dev|staging|prod [--collection=points,problems,measures,protocols]
import admin from 'firebase-admin';
import fs from 'fs';
import path from 'path';

const nameLabel = (data) => (typeof data.name === 'object' && data.name ? (data.name.he || data.name.en || '') : String(data.name || ''));
const ENTITIES = {
  points: { collection: 'cfg_acupuncture_points', label: (data) => data.code || '' },
  problems: { collection: 'cfg_problems', label: nameLabel },
  measures: { collection: 'cfg_measures', label: nameLabel },
  protocols: { collection: 'cfg_protocols', label: nameLabel },
};

const args = process.argv.slice(2);
const argValue = (name) => args.find(a => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const project = argValue('project');
const selected = (argValue('collection') || 'points,problems,measures').split(',');

if (!['dev', 'staging', 'prod'].includes(project)) {
  console.error('❌ Invalid or missing --project. Use --project=dev, --project=staging, or --project=prod.');
  process.exit(1);
}
if (selected.some(c => !ENTITIES[c])) {
  console.error(`❌ --collection may only list: ${Object.keys(ENTITIES).join(', ')}`);
  process.exit(1);
}

let app;
if (project === 'dev') {
  process.env.FIRESTORE_EMULATOR_HOST = 'localhost:8080';
  app = admin.initializeApp({ projectId: 'apitherapyv2' });
} else {
  const file = project === 'staging' ? 'service-account.json' : 'service-account-prod.json';
  const serviceAccountPath = path.resolve(process.cwd(), file);
  if (!fs.existsSync(serviceAccountPath)) {
    console.error(`❌ Error: ${project} ${file} not found at ${serviceAccountPath}`);
    process.exit(1);
  }
  const serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8'));
  app = admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    projectId: project === 'staging' ? 'apitherapyv2' : 'apitherapy-c94a6',
  });
}
const db = app.firestore();

const filled = (v) => typeof v === 'string' && v.trim() !== '';

async function inventory(key) {
  const { collection, label } = ENTITIES[key];
  const snapshot = await db.collection(collection).get();
  const docs = snapshot.docs.map(d => ({ id: d.id, data: d.data() }));

  // Languages: always he and en, plus any other language found in a documentUrl map.
  const languages = new Set(['he', 'en']);
  for (const { data } of docs) {
    const du = data.documentUrl;
    if (du && typeof du === 'object') Object.keys(du).forEach(l => languages.add(l));
  }

  const heWithoutEn = [];
  const oldString = [];
  const missing = Object.fromEntries([...languages].map(l => [l, 0]));
  let noDocumentAtAll = 0;

  for (const { id, data } of docs) {
    const du = data.documentUrl;
    if (filled(du)) {
      // Old format: one file, language not recorded. Not counted as any language.
      oldString.push({ id, label: label(data), value: du.trim() });
      continue;
    }
    const map = du && typeof du === 'object' ? du : {};
    const has = (l) => filled(map[l]);
    for (const l of languages) if (!has(l)) missing[l]++;
    if (![...languages].some(has)) noDocumentAtAll++;
    if (has('he') && !has('en')) heWithoutEn.push({ id, label: label(data), he: map.he.trim() });
  }

  const byLabel = (a, b) => a.label.localeCompare(b.label, 'he');
  heWithoutEn.sort(byLabel);
  oldString.sort(byLabel);

  console.log(`\n══ ${key} (${collection}) · ${docs.length} items ══`);
  console.log(`\nHebrew document without English document: ${heWithoutEn.length}`);
  for (const x of heWithoutEn) console.log(`  · ${x.label || '(no name)'}  [${x.id}]  ${x.he}`);

  console.log('\nItems with no document, per language:');
  for (const l of languages) console.log(`  ${l}: ${missing[l]} of ${docs.length - oldString.length}`);
  console.log(`  no document in any language: ${noDocumentAtAll}`);
  if (oldString.length) {
    console.log(`\nOld single-string documentUrl (language not recorded, not counted above): ${oldString.length}`);
    for (const x of oldString) console.log(`  · ${x.label || '(no name)'}  [${x.id}]  ${x.value}`);
  }
}

(async () => {
  console.log(`🔍 Environment target: ${project.toUpperCase()} · read-only`);
  for (const key of selected) await inventory(key);
})()
  .then(() => process.exit(0))
  .catch(err => {
    console.error('❌ Failed:', err.message || err);
    process.exit(1);
  });
