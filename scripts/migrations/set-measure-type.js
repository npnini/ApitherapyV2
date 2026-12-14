// Compound measures: every measure in cfg_measures gets an explicit type. Existing measures are all
// simple (a number between min and max), so this sets type: 'simple' on every measure that has no type,
// and on measures with the legacy type 'Scale' (left over from the old Category/Scale measure feature,
// see docs/archive/PROBLEM_MEASURE_FEATURE.md; a Scale measure is a number on a scale = simple).
// It also deletes the legacy `scale` map ({min, max}, same old feature): nothing reads it, the range in
// use is the top-level min/max. A measure whose scale differs from its min/max is flagged in the report
// (the top-level min/max are kept either way; the report keeps the old scale as a restore record).
// Measures already 'simple' or 'compound' keep their type; any other type (e.g. legacy 'Category') is only
// reported, never changed. See docs/Future/Compound-Measures-Plan.md.
//
// Two steps, so exactly what was reviewed is what gets written:
//   1. Review (default): writes a report to scratch/ (gitignored) listing every measure to change.
//      Nothing is written to Firestore.
//   2. Apply: --apply --from=<report> sets type: 'simple', deletes scale, and sets updatedAt, on exactly
//      those measures. A row is skipped if the measure's type or scale changed since the report was
//      made (or it was deleted).
//
// Usage (repo root):
//   node scripts/migrations/set-measure-type.js --project=dev|staging|prod
//   node scripts/migrations/set-measure-type.js --project=dev|staging|prod --apply --from=scratch/<report>.json
import admin from 'firebase-admin';
import fs from 'fs';
import path from 'path';

const STAGING_PROJECT_ID = 'apitherapyv2';
const PROD_PROJECT_ID = 'apitherapy-c94a6';
const COLLECTION = 'cfg_measures';

const args = process.argv.slice(2);
const argValue = (name) => args.find(a => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=');
const project = argValue('project');
const isApply = args.includes('--apply');
const fromReport = argValue('from');

if (!['dev', 'staging', 'prod'].includes(project)) {
  console.error('❌ Invalid or missing --project. Use --project=dev, --project=staging, or --project=prod.');
  process.exit(1);
}
if (isApply && !fromReport) {
  console.error('❌ --apply needs --from=<report file> from a review run (so only reviewed changes are written).');
  process.exit(1);
}

console.log(`🔍 Environment target: ${project.toUpperCase()} · collection ${COLLECTION}`);
console.log(`🧹 Execution mode: ${isApply ? `LIVE WRITE (--apply, from ${fromReport})` : 'REVIEW ONLY (no Firestore writes)'}`);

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
    projectId: project === 'staging' ? STAGING_PROJECT_ID : PROD_PROJECT_ID,
  });
}
const db = app.firestore();

const nameOf = (name) => {
  if (typeof name === 'string') return name;
  if (!name || typeof name !== 'object') return '';
  return name.en || name.he || Object.values(name).find(Boolean) || '';
};

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

async function review() {
  const snap = await db.collection(COLLECTION).get();
  const rows = [];
  const unknown = [];
  let done = 0;
  for (const doc of snap.docs) {
    const data = doc.data();
    const typeOld = data.type ?? null;
    const scaleOld = data.scale ?? null;
    const typeOk = typeOld === 'simple' || typeOld === 'compound';
    const base = { id: doc.id, name: nameOf(data.name), status: data.status || '', min: data.min ?? null, max: data.max ?? null };
    if (!typeOk && typeOld !== null && typeOld !== 'Scale') { unknown.push({ ...base, typeOld, scaleOld }); continue; }
    if (typeOk && scaleOld === null) { done++; continue; }
    const scaleMismatch = scaleOld !== null
      && (scaleOld.min !== data.min || scaleOld.max !== data.max);
    rows.push({ ...base, typeOld, typeNew: typeOk ? typeOld : 'simple', scaleOld, removeScale: scaleOld !== null, scaleMismatch });
  }
  const setType = rows.filter(r => r.typeNew !== r.typeOld);
  const dropScale = rows.filter(r => r.removeScale);
  const mismatch = rows.filter(r => r.scaleMismatch);
  console.log(`📊 ${snap.size} measures: ${rows.length} to change, ${done} already clean, ${unknown.length} with an unknown type (not changed).`);
  console.log(`   type → simple: ${setType.length} (${setType.filter(r => r.typeOld === null).length} without a type, ${setType.filter(r => r.typeOld === 'Scale').length} legacy 'Scale')`);
  console.log(`   scale map deleted: ${dropScale.length} (${mismatch.length} where scale differs from min/max)`);
  rows.forEach(r => {
    const parts = [];
    if (r.typeNew !== r.typeOld) parts.push(`${r.typeOld ?? 'no type'} → ${r.typeNew}`);
    if (r.removeScale) parts.push(`delete scale ${r.scaleOld.min}-${r.scaleOld.max}`);
    console.log(`   • ${r.name || r.id}  [${parts.join('; ')}; range ${r.min}-${r.max}]${r.status === 'inactive' ? ' (inactive)' : ''}${r.scaleMismatch ? '  ⚠️ scale differs from min/max' : ''}`);
  });
  unknown.forEach(r => console.warn(`⚠️  ${r.name || r.id}: type '${r.typeOld}' is not known, left as is — check by hand.`));

  const dir = path.resolve(process.cwd(), 'scratch');
  fs.mkdirSync(dir, { recursive: true });
  const reportPath = path.join(dir, `measure-type-${project}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(reportPath, JSON.stringify({ project, collection: COLLECTION, rows, unknown }, null, 2), 'utf8');
  console.log(`📝 Report written: ${path.relative(process.cwd(), reportPath)}`);
  if (rows.length === 0) {
    console.log('Nothing to apply.');
    return;
  }
  console.log('Review it, then apply exactly these changes with:');
  console.log(`   node scripts/migrations/set-measure-type.js --project=${project} --apply --from=${path.relative(process.cwd(), reportPath).replace(/\\/g, '/')}`);
}

async function apply() {
  const report = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), fromReport), 'utf8'));
  if (report.project !== project || report.collection !== COLLECTION) {
    console.error(`❌ The report is for ${report.project}/${report.collection}, not ${project}/${COLLECTION}.`);
    process.exit(1);
  }
  let written = 0;
  let skipped = 0;
  for (const row of report.rows) {
    const ref = db.collection(COLLECTION).doc(row.id);
    const snap = await ref.get();
    if (!snap.exists || !same(snap.data().type, row.typeOld) || !same(snap.data().scale, row.scaleOld)) {
      console.warn(`⏭️  ${row.name || row.id}: type or scale changed since the report (or measure deleted), skipped.`);
      skipped++;
      continue;
    }
    const update = { type: row.typeNew, updatedAt: admin.firestore.FieldValue.serverTimestamp() };
    if (row.removeScale) update.scale = admin.firestore.FieldValue.delete();
    await ref.update(update);
    written++;
  }
  console.log(`✅ Done: ${written} written, ${skipped} skipped.`);
}

(isApply ? apply() : review()).catch((err) => {
  console.error('❌ Failed:', err);
  process.exit(1);
});
