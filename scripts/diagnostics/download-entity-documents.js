// Read-only: downloads the documents (PDFs) of one language attached to config items through
// documentUrl, into a local folder, and writes manifest.json describing what was downloaded.
// Used to collect the Hebrew protocol documents for translation. Nothing is written to Firestore
// or Storage.
//
// documentUrl is a map language -> Storage path ({ he: "...", en: "..." }). An old single-string
// value has no language: it is downloaded too and marked languageUnknown in the manifest.
// Stored values may also be old download URLs (https://.../o/<encoded path>?...) or gs:// paths.
//
// Files are saved as "<label> (<id>).<ext>" so each file can be matched to its item later.
// A missing file (broken reference) is listed in the manifest; the run continues.
//
// Usage (repo root):
//   node scripts/diagnostics/download-entity-documents.js --project=dev|staging|prod --collection=protocols|problems|measures|points --lang=he --out=<folder>
import admin from 'firebase-admin';
import fs from 'fs';
import path from 'path';

const ENTITIES = {
  points: 'cfg_acupuncture_points',
  problems: 'cfg_problems',
  measures: 'cfg_measures',
  protocols: 'cfg_protocols',
};

const TARGETS = {
  dev: { projectId: 'apitherapyv2', bucket: 'apitherapyv2-staging-storage', serviceAccount: null },
  staging: { projectId: 'apitherapyv2', bucket: 'apitherapyv2-staging-storage', serviceAccount: 'service-account.json' },
  prod: { projectId: 'apitherapy-c94a6', bucket: 'apitherapy-c94a6.firebasestorage.app', serviceAccount: 'service-account-prod.json' },
};

const args = process.argv.slice(2);
const argValue = (name) => args.find(a => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const project = argValue('project');
const collectionKey = argValue('collection');
const lang = argValue('lang') || 'he';
const outDir = argValue('out');

if (!TARGETS[project]) {
  console.error('❌ Invalid or missing --project. Use --project=dev, --project=staging, or --project=prod.');
  process.exit(1);
}
if (!ENTITIES[collectionKey]) {
  console.error(`❌ --collection must be one of: ${Object.keys(ENTITIES).join(', ')}`);
  process.exit(1);
}
if (!outDir) {
  console.error('❌ Missing --out=<folder>.');
  process.exit(1);
}

const target = TARGETS[project];
let app;
if (project === 'dev') {
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.FIREBASE_STORAGE_EMULATOR_HOST = '127.0.0.1:9199';
  process.env.STORAGE_EMULATOR_HOST = 'http://127.0.0.1:9199';
  app = admin.initializeApp({ projectId: target.projectId, storageBucket: target.bucket });
} else {
  const serviceAccountPath = path.resolve(process.cwd(), target.serviceAccount);
  if (!fs.existsSync(serviceAccountPath)) {
    console.error(`❌ Error: ${target.serviceAccount} not found at ${serviceAccountPath}`);
    process.exit(1);
  }
  const serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8'));
  app = admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    projectId: target.projectId,
    storageBucket: target.bucket,
  });
}
const db = app.firestore();
const bucket = app.storage().bucket();

/** Plain Storage path from a stored value (same logic as reorganize-point-documents.js). */
function normalisePath(value) {
  if (typeof value !== 'string' || !value.trim()) return { invalid: true };
  const v = value.trim();
  if (v.startsWith('gs://')) {
    const rest = v.slice('gs://'.length);
    const slash = rest.indexOf('/');
    return slash > 0 ? { path: rest.slice(slash + 1) } : { invalid: true };
  }
  if (v.startsWith('http')) {
    const match = v.match(/\/o\/([^?]+)/);
    if (!match) return { external: true };
    try {
      return { path: decodeURIComponent(match[1]) };
    } catch {
      return { invalid: true };
    }
  }
  return { path: v };
}

const text = (v, l) => (typeof v === 'object' && v ? (v[l] || '') : String(v || ''));
const safeName = (s) => s.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80);

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const snapshot = await db.collection(ENTITIES[collectionKey]).get();
  const items = [];
  let downloaded = 0;

  for (const d of snapshot.docs) {
    const data = d.data();
    const du = data.documentUrl;
    const label = collectionKey === 'points' ? (data.code || '') : (text(data.name, 'he') || text(data.name, 'en'));
    const entry = {
      id: d.id,
      nameHe: collectionKey === 'points' ? (data.code || '') : text(data.name, 'he'),
      nameEn: collectionKey === 'points' ? (data.code || '') : text(data.name, 'en'),
      // Protocols use status: 'active' | 'inactive'; other collections may use isActive.
      active: data.status ? data.status === 'active' : data.isActive !== false,
      languages: du && typeof du === 'object' ? Object.keys(du).filter(k => du[k]) : [],
      hasEnglish: !!(du && typeof du === 'object' && du.en),
    };

    let stored = null;
    if (typeof du === 'string' && du.trim()) {
      stored = du;
      entry.languageUnknown = true;
    } else if (du && typeof du === 'object' && du[lang]) {
      stored = du[lang];
    }
    if (!stored) {
      entry.status = 'no document';
      items.push(entry);
      continue;
    }

    entry.storedValue = stored;
    const norm = normalisePath(stored);
    if (!norm.path) {
      entry.status = norm.external ? 'external URL' : 'invalid value';
      items.push(entry);
      continue;
    }
    entry.storagePath = norm.path;
    const file = bucket.file(norm.path);
    const [exists] = await file.exists();
    if (!exists) {
      entry.status = 'missing file (broken reference)';
      items.push(entry);
      continue;
    }
    const ext = path.extname(norm.path) || '.pdf';
    const localName = `${safeName(label) || 'item'} (${d.id})${ext}`;
    await file.download({ destination: path.join(outDir, localName) });
    entry.localFile = localName;
    entry.status = 'downloaded';
    downloaded++;
    items.push(entry);
    console.log(`✔ ${localName}`);
  }

  const manifest = {
    project,
    collection: ENTITIES[collectionKey],
    lang,
    runAt: new Date().toISOString(),
    total: items.length,
    downloaded,
    items,
  };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  const by = {};
  for (const i of items) by[i.status] = (by[i.status] || 0) + 1;
  console.log(`\nItems: ${items.length}`);
  for (const [s, n] of Object.entries(by)) console.log(`  ${s}: ${n}`);
  const unknown = items.filter(i => i.languageUnknown).length;
  if (unknown) console.log(`  old single-string documentUrl (language unknown): ${unknown}`);
  console.log(`Already with English: ${items.filter(i => i.hasEnglish).length}`);
  console.log(`Manifest: ${path.join(outDir, 'manifest.json')}`);
}

main().catch(err => {
  console.error('❌', err);
  process.exit(1);
});
