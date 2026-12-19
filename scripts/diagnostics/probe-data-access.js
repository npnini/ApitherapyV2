// Read-only probe of what the database lets an outsider read: tries to read one document from
// every Firestore collection and to list one file from every Storage folder, the way a hacker
// would, over Google's public HTTPS API (the same one the browser uses).
//
// It does NOT use the service-account files: those bypass the security rules and would prove
// nothing. It only sends what a hacker could send:
//   1. no sign-in at all (just the public API key from the app's page);
//   2. optionally, a signed-in user's ID token (e.g. a test learner account) - see below.
//
// Nothing is written. Document contents and file names are never printed: only whether the read
// was allowed or refused, and how many items came back (0 or 1).
//
// Usage (from the repo root):
//   node scripts/diagnostics/probe-data-access.js                     # staging, no sign-in only
//   $env:PROBE_ID_TOKEN = "<token>"; node scripts/diagnostics/probe-data-access.js   # + as that user
//   node scripts/diagnostics/probe-data-access.js --env=production    # production (default: staging)
//
// Getting a user's ID token (valid for one hour), in the browser where that user is signed in to
// the app: DevTools (F12) -> Application -> IndexedDB -> firebaseLocalStorageDb ->
// firebaseLocalStorage -> the "firebase:authUser:..." entry -> value -> stsTokenManager ->
// accessToken. Copy the long text. (This is also exactly what a token thief would take.)
//
// The project settings (API key, project id, bucket) are read from .env.staging or
// .env.production; nothing is printed from them.

import fs from 'node:fs';
import path from 'node:path';

const envArg = (process.argv.find(a => a.startsWith('--env=')) || '--env=staging').split('=')[1];
if (!['staging', 'production'].includes(envArg)) {
  console.error('--env must be staging or production');
  process.exit(1);
}

/** Reads KEY=VALUE lines from the env file (no other parsing needed for these keys). */
function readEnvFile(file) {
  const values = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) values[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return values;
}

const env = readEnvFile(path.resolve(`.env.${envArg}`));
const API_KEY = env.VITE_API_KEY;
const PROJECT_ID = env.VITE_PROJECT_ID;
const BUCKET = env.VITE_STORAGE_BUCKET;
if (!API_KEY || !PROJECT_ID || !BUCKET) {
  console.error(`.env.${envArg} is missing VITE_API_KEY, VITE_PROJECT_ID or VITE_STORAGE_BUCKET`);
  process.exit(1);
}

// What each collection holds, to judge the result. 'patient' and 'system' data must never be
// readable without the right account; 'knowledge' is meant for every signed-in user.
const COLLECTIONS = [
  ['patients', 'patient'],
  ['patient_medical_data', 'patient'],
  ['documents', 'patient', true], // patient_medical_data/{id}/documents (collection group)
  ['questionnaire_responses', 'patient'],
  ['treatments', 'patient'],
  ['measured_values', 'patient'],
  ['appointments', 'patient'],
  ['feedback_sessions', 'patient'],
  ['users', 'system'],
  ['termsAcceptances', 'system', true], // users/{uid}/termsAcceptances (collection group)
  ['app_audit_log', 'system'],
  ['missed_check_runs', 'system'],
  ['cfg_secrets', 'system'],
  ['cfg_app_config', 'config'],
  ['cfg_translations', 'config'],
  ['cfg_acupuncture_points', 'knowledge'],
  ['cfg_protocols', 'knowledge'],
  ['cfg_problems', 'knowledge'],
  ['cfg_measures', 'knowledge'],
  ['cfg_point_groups', 'knowledge'],
  ['cfg_questionnaires', 'knowledge'],
];

const STORAGE_FOLDERS = [
  ['Patients/', 'patient'],
  ['App_config/', 'config'],
  ['Points/', 'knowledge'],
  ['Protocols/', 'knowledge'],
  ['Measures/', 'knowledge'],
  ['Problems/', 'knowledge'],
];

/** Tries to read one document of the collection (any document, no filter). */
async function probeCollection(collectionId, allDescendants, token) {
  const url = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents:runQuery?key=${API_KEY}`;
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const body = { structuredQuery: { from: [{ collectionId, allDescendants: !!allDescendants }], limit: 1 } };
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  if (res.ok) {
    const rows = await res.json();
    return { allowed: true, count: rows.filter(r => r.document).length };
  }
  return { allowed: false, status: res.status };
}

/** Tries to list one file in the Storage folder. */
async function probeFolder(prefix, token) {
  const url = `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o?prefix=${encodeURIComponent(prefix)}&maxResults=1`;
  const headers = token ? { Authorization: `Firebase ${token}` } : {};
  const res = await fetch(url, { headers });
  if (res.ok) {
    const data = await res.json();
    return { allowed: true, count: (data.items || []).length + (data.prefixes || []).length };
  }
  return { allowed: false, status: res.status };
}

const describe = r => {
  if (r.allowed) return `ALLOWED (${r.count} returned)`;
  return r.status === 403 || r.status === 401 ? 'refused' : `error ${r.status}`;
};

/** A warning when the result is not what the data's kind calls for. */
function warning(kind, r, signedIn) {
  if (!r.allowed) return '';
  if (!signedIn) return '  <-- readable WITHOUT sign-in';
  if (kind === 'patient' || kind === 'system') return '  <-- check: expected only for an account allowed to see it';
  return '';
}

/** The user id inside a token (decoded only, not verified), to say who the probe ran as. */
function tokenUser(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return payload.user_id || payload.sub || 'unknown';
  } catch {
    return null;
  }
}

async function run(label, token) {
  console.log(`\n=== ${label} ===`);
  console.log('Firestore collections (one document, no filter):');
  for (const [id, kind, group] of COLLECTIONS) {
    const r = await probeCollection(id, group, token);
    const name = group ? `${id} (all, as subcollection)` : id;
    console.log(`  ${name.padEnd(36)} ${kind.padEnd(10)} ${describe(r)}${warning(kind, r, !!token)}`);
  }
  console.log('Storage folders (list one file):');
  for (const [prefix, kind] of STORAGE_FOLDERS) {
    const r = await probeFolder(prefix, token);
    console.log(`  ${prefix.padEnd(36)} ${kind.padEnd(10)} ${describe(r)}${warning(kind, r, !!token)}`);
  }
}

console.log(`Probing ${envArg} (read-only, public API, no service account)`);
await run('No sign-in', null);

const token = (process.env.PROBE_ID_TOKEN || '').trim();
if (token) {
  const uid = tokenUser(token);
  if (!uid) {
    console.error('\nPROBE_ID_TOKEN does not look like an ID token; skipped.');
  } else {
    await run(`Signed in as user ${uid}`, token);
  }
} else {
  console.log('\n(No PROBE_ID_TOKEN set: the signed-in probe was skipped.)');
}

console.log('\nNotes:');
console.log('- "refused" is the security rules saying no; "ALLOWED (0 returned)" means allowed but empty.');
console.log('- feedback_sessions: a single session can be opened by its random link id; listing them is refused.');
console.log('- Knowledge collections and folders are meant to be readable by every signed-in user (learners).');
