// Read-only comparison of config entities between staging and production, as counts.
// Items are matched by document ID. Per entity it prints:
//   - items in prod, in staging, in both, only in prod, only in staging;
//   - for items in both, per text field (the multilingual { he, en } fields): how many have the
//     same Hebrew / different Hebrew, and the same English / different English, and how many
//     have English in prod but none in staging (what a prod → staging copy would fill).
// --list also prints the items behind each non-zero count (ID and name/code).
// Nothing is written.
//
// Usage (repo root; needs service-account.json and service-account-prod.json):
//   node scripts/diagnostics/compare-staging-prod.js [--collection=points,problems,protocols,measures] [--list]
import admin from 'firebase-admin';
import fs from 'fs';
import path from 'path';

const nameLabel = (data) => (typeof data.name === 'object' && data.name ? (data.name.he || data.name.en || '') : String(data.name || ''));
const ENTITIES = {
  points: { collection: 'cfg_acupuncture_points', fields: ['description', 'longText'], label: (d) => d.code || '' },
  problems: { collection: 'cfg_problems', fields: ['name', 'description'], label: nameLabel },
  protocols: { collection: 'cfg_protocols', fields: ['name', 'description', 'rationale'], label: nameLabel },
  measures: { collection: 'cfg_measures', fields: ['name', 'description'], label: nameLabel },
};

const args = process.argv.slice(2);
const argValue = (name) => args.find(a => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const selected = (argValue('collection') || 'points,problems,protocols,measures').split(',');
const list = args.includes('--list');
if (selected.some(c => !ENTITIES[c])) {
  console.error(`❌ --collection may only list: ${Object.keys(ENTITIES).join(', ')}`);
  process.exit(1);
}

function connect(name, file, projectId) {
  const p = path.resolve(process.cwd(), file);
  if (!fs.existsSync(p)) {
    console.error(`❌ Error: ${file} not found at ${p}`);
    process.exit(1);
  }
  const app = admin.initializeApp({ credential: admin.credential.cert(JSON.parse(fs.readFileSync(p, 'utf8'))), projectId }, name);
  return app.firestore();
}
const prodDb = connect('prod', 'service-account-prod.json', 'apitherapy-c94a6');
const stagingDb = connect('staging', 'service-account.json', 'apitherapyv2');

const text = (v) => (typeof v === 'string' ? v.trim() : '');
// A field may be a { he, en } map or (old format) a plain string with no language.
const lang = (value, l) => (value && typeof value === 'object' ? text(value[l]) : '');

async function load(db, collection) {
  const snap = await db.collection(collection).get();
  return new Map(snap.docs.map(d => [d.id, d.data()]));
}

async function compare(key) {
  const { collection, fields, label } = ENTITIES[key];
  const [prod, staging] = await Promise.all([load(prodDb, collection), load(stagingDb, collection)]);
  const onlyProd = [...prod.keys()].filter(id => !staging.has(id));
  const onlyStaging = [...staging.keys()].filter(id => !prod.has(id));
  const both = [...prod.keys()].filter(id => staging.has(id));

  const show = (ids, source) => {
    if (!list) return;
    for (const id of ids) console.log(`        · ${label(source.get(id)) || '(no name)'}  [${id}]`);
  };

  console.log(`\n══ ${key} (${collection}) ══`);
  console.log(`  prod: ${prod.size}   staging: ${staging.size}   in both: ${both.length}   only in prod: ${onlyProd.length}   only in staging: ${onlyStaging.length}`);
  if (list && onlyProd.length) { console.log('    only in prod:'); show(onlyProd, prod); }
  if (list && onlyStaging.length) { console.log('    only in staging:'); show(onlyStaging, staging); }

  console.log(`  Items in both, per field (of ${both.length}):`);
  console.log('    field          he same  he diff | en same  en diff | en in prod, empty in staging');
  for (const field of fields) {
    const c = { heSame: [], heDiff: [], enSame: [], enDiff: [], fill: [] };
    for (const id of both) {
      const p = prod.get(id)[field];
      const s = staging.get(id)[field];
      (lang(p, 'he') === lang(s, 'he') ? c.heSame : c.heDiff).push(id);
      (lang(p, 'en') === lang(s, 'en') ? c.enSame : c.enDiff).push(id);
      if (lang(p, 'en') && !lang(s, 'en')) c.fill.push(id);
    }
    const pad = (v, n) => String(v).padStart(n);
    console.log(`    ${field.padEnd(14)} ${pad(c.heSame.length, 7)}  ${pad(c.heDiff.length, 7)} | ${pad(c.enSame.length, 7)}  ${pad(c.enDiff.length, 7)} | ${pad(c.fill.length, 7)}`);
    if (list) {
      if (c.heDiff.length) { console.log(`      ${field}: Hebrew differs`); show(c.heDiff, prod); }
      if (c.enDiff.length) { console.log(`      ${field}: English differs`); show(c.enDiff, prod); }
    }
  }
}

(async () => {
  console.log('🔍 Comparing STAGING with PROD · read-only · matched by document ID');
  for (const key of selected) await compare(key);
})()
  .then(() => process.exit(0))
  .catch(err => {
    console.error('❌ Failed:', err.message || err);
    process.exit(1);
  });
