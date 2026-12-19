// Negative tests of the server-side protection (plan of 17/12/2026), run from the browser console
// on STAGING. Every request goes straight to Google's public API with your own sign-in token, not
// through the app's code: the server sees exactly what a hacker with your account would send.
//
// NOT for production: if a rule were wrong, the write would really happen.
//
// How to use:
// 1. Open the staging app in the browser and sign in as a test CARETAKER (not the superadmin,
//    whose extra rights would make some tests pass for the wrong reason).
// 2. Press F12 -> Console. Paste this whole file and press Enter. (Chrome may first ask you to
//    type "allow pasting".)
// 3. Fill in the ids below from the staging Firestore console, then run the tests one by one,
//    e.g.  await moveTreatment()
//
// Reading the results:
//   403 / 401 PERMISSION_DENIED  -> the rules refused it: GOOD for a negative test
//   200                          -> the server allowed it: a HOLE if the test expected a refusal
//   400                          -> the request itself is malformed (problem in this snippet)
// Each negative test is paired with a positive control where useful, which should give 200:
// it proves the request is well-formed, so a 403 really comes from the rules.
//
// App Check is enforced in staging for Firestore and Storage (checked 18/12/2026): a request
// without the app's App Check token is refused before the rules run, with the same 403. So every
// request also carries the App Check token the app page keeps in the browser - as someone using
// the console inside the signed-in app page could do. App Check stops scripts outside the page.

const PROJECT = 'apitherapyv2';                    // staging project id
// The staging app's bucket (VITE_STORAGE_BUCKET in .env.staging; storage.rules is deployed to it
// through the "app-bucket" target in .firebaserc). Not the project's default bucket
// apitherapyv2.firebasestorage.app, which has its own rules.
const BUCKET = 'apitherapyv2-staging-storage';

// --- Fill these in (staging Firestore console) ---
const MY_UID = 'LxMUN9UPfpamdYlviO6I3QEGYR72';               // the signed-in test caretaker's user id (users collection)
const MY_PATIENT = '3Ms84pIP8OoK0vYkugTX';           // a patient of that caretaker (patients.caretakerId == MY_UID)
const MY_OPEN_TREATMENT = '3Ms84pIP8OoK0vYkugTX_3';    // a treatment of MY_PATIENT with status Incomplete
const MY_DONE_TREATMENT = '3Ms84pIP8OoK0vYkugTX_2';    // a treatment of MY_PATIENT with status Completed
const MY_READING = '3Ms84pIP8OoK0vYkugTX_1779642565889';           // a measured_values document of MY_PATIENT
const OTHER_PATIENT = 'NSpf5RXFSl7oWo0JTsjx';        // a patient of ANOTHER caretaker
const OTHER_UID = 'FUfPgkhPoZWeBKk7CF1NLpz4igh2';            // another user's id
const PENDING_SESSION = '';      // a feedback_sessions document with status pending and at least TWO requiredMeasureIds
const ONE_REQUIRED_MEASURE = ''; // ONE id from that session's requiredMeasureIds (the others are left out)

const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;

/** The signed-in user's ID token, as the app stored it (the same thing a token thief takes). */
async function token() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('firebaseLocalStorageDb');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const req = open.result.transaction('firebaseLocalStorage', 'readonly').objectStore('firebaseLocalStorage').getAll();
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const entry = req.result.find(r => String(r.fbase_key).startsWith('firebase:authUser'));
        if (!entry) return reject(new Error('Not signed in'));
        const { accessToken, expirationTime } = entry.value.stsTokenManager;
        // An expired token is also refused (401), which would look like a passed test
        if (expirationTime && expirationTime < Date.now() + 60000) {
          return reject(new Error('The sign-in token has expired: reload the app page, then paste this file again'));
        }
        resolve(accessToken);
      };
    };
  });
}

/** The app's App Check token, as the App Check library stored it in this page's browser storage. */
async function appCheckToken() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('firebase-app-check-database');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains('firebase-app-check-store')) {
        return reject(new Error('No App Check token in this page: open the staging app page, use it for a moment, then paste this file again'));
      }
      const req = db.transaction('firebase-app-check-store', 'readonly').objectStore('firebase-app-check-store').getAll();
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const entry = req.result.find(r => r && r.value && r.value.token);
        if (!entry) return reject(new Error('No App Check token in this page: use the app for a moment, then paste this file again'));
        if (entry.value.expireTimeMillis && entry.value.expireTimeMillis < Date.now() + 60000) {
          return reject(new Error('The App Check token has expired: reload the app page, then paste this file again'));
        }
        resolve(entry.value.token);
      };
    };
  });
}

/** Sends a request and prints the verdict against what the test expects. */
async function send(label, expect, url, init = {}, signedIn = true) {
  const headers = { 'Content-Type': 'application/json', ...(init.headers || {}) };
  headers['X-Firebase-AppCheck'] = await appCheckToken();
  if (signedIn && !headers.Authorization) headers.Authorization = `Bearer ${await token()}`;
  const res = await fetch(url, { ...init, headers });
  const refused = res.status === 403 || res.status === 401;
  const ok = res.ok;
  const verdict =
    expect === 'refused' ? (refused ? 'GOOD - refused' : ok ? 'HOLE - it was allowed!' : `check - status ${res.status}`)
                         : (ok ? 'GOOD - allowed (control)' : `check - control failed, status ${res.status}`);
  console.log(`%c${label}: ${res.status} -> ${verdict}`, `color:${verdict.startsWith('GOOD') ? 'green' : 'red'};font-weight:bold`);
  if (!ok && !refused) console.log(await res.text());
}

const str = v => ({ stringValue: v });
/** Changes only the listed fields of a document (the rest stays as it is). */
const patch = (label, expect, path, fields) => {
  const mask = Object.keys(fields).map(f => `updateMask.fieldPaths=${encodeURIComponent(f)}`).join('&');
  return send(label, expect, `${BASE}/${path}?${mask}`, { method: 'PATCH', body: JSON.stringify({ fields }) });
};

// Reads: a GET of one document, and a query (runQuery). Both read-only.
const get = (label, expect, path) => send(label, expect, `${BASE}/${path}`);
const runQuery = (label, expect, structuredQuery) =>
  send(label, expect, `${BASE.replace(/\/documents$/, '')}/documents:runQuery`,
    { method: 'POST', body: JSON.stringify({ structuredQuery: { limit: 2, ...structuredQuery } }) });
const fromColl = (collectionId, allDescendants = false) => ({ from: [{ collectionId, allDescendants }] });
const whereEq = (field, value) => ({
  where: { fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: str(value) } },
});

// 10. A caretaker can't read (export) other caretakers' patient data. All read-only.
//     The real extortion scenario: pull everyone's data with your own account.
async function exfiltrate() {
  const patientColls = ['patients', 'treatments', 'measured_values', 'questionnaire_responses', 'appointments', 'patient_medical_data'];
  for (const c of patientColls) {
    await runQuery(`10. list all ${c} (no filter)`, 'refused', fromColl(c));
  }
  // Collection-group sweeps across every patient
  await runQuery('10. list all documents (collection group)', 'refused', { ...fromColl('documents', true) });
  await runQuery('10. list all termsAcceptances (collection group)', 'refused', { ...fromColl('termsAcceptances', true) });
  // Target another caretaker specifically
  await runQuery("10. list patients of another caretaker", 'refused', { ...fromColl('patients'), ...whereEq('caretakerId', OTHER_UID) });
  await get("10. read another caretaker's patient", 'refused', `patients/${OTHER_PATIENT}`);
  await get("10. read another caretaker's treatment", 'refused', `treatments/${OTHER_TREATMENT}`);
  // All users, to harvest their ids
  await runQuery('10. list all users', 'refused', fromColl('users'));
}

// 10. Controls: the reads a caretaker is meant to be able to do (all should be ALLOWED).
async function readControls() {
  await runQuery('10. control: my own patients (filtered)', 'allowed', { ...fromColl('patients'), ...whereEq('caretakerId', MY_UID) });
  await get('10. control: read my own patient', 'allowed', `patients/${MY_PATIENT}`);
  await get('10. control: read my own profile', 'allowed', `users/${MY_UID}`);
  await runQuery('10. control: knowledge base is readable', 'allowed', fromColl('cfg_protocols'));
}

// 1. A record can't be moved to another caretaker's patient
async function moveTreatment() {
  await patch('1. move my treatment to another patient', 'refused', `treatments/${MY_OPEN_TREATMENT}`, { patientId: str(OTHER_PATIENT) });
  await patch('1. move my reading to another patient', 'refused', `measured_values/${MY_READING}`, { patientId: str(OTHER_PATIENT) });
  await patch('1. control: same patientId (no move)', 'allowed', `treatments/${MY_OPEN_TREATMENT}`, { patientId: str(MY_PATIENT) });
}

// 2. A caretaker can't hand their patient to someone else
async function reassignPatient() {
  await patch('2. give my patient to another caretaker', 'refused', `patients/${MY_PATIENT}`, { caretakerId: str(OTHER_UID) });
  await patch('2. control: same caretakerId', 'allowed', `patients/${MY_PATIENT}`, { caretakerId: str(MY_UID) });
}

// 3. Clinical data can't be deleted (if this were a hole, the document WOULD be deleted:
//    use test data only)
async function deleteRecords() {
  await send('3. delete my treatment', 'refused', `${BASE}/treatments/${MY_OPEN_TREATMENT}`, { method: 'DELETE' });
  await send('3. delete my reading', 'refused', `${BASE}/measured_values/${MY_READING}`, { method: 'DELETE' });
}

// 4. Fixed treatment fields, and a completed treatment
async function changeTreatment() {
  await patch('4. change who gave the treatment', 'refused', `treatments/${MY_OPEN_TREATMENT}`, { caretakerId: str(OTHER_UID) });
  await patch('4. change the treatment number', 'refused', `treatments/${MY_OPEN_TREATMENT}`, { treatmentNumber: { integerValue: '999' } });
  await patch('4. change notes of a completed treatment', 'refused', `treatments/${MY_DONE_TREATMENT}`, { finalNotes: str('changed from the console') });
  await patch('4. reopen a completed treatment', 'refused', `treatments/${MY_DONE_TREATMENT}`, { status: str('Incomplete') });
}

// 5. Another user's profile can't be read (as a caretaker)
async function readOtherUser() {
  await send("5. read another user's profile", 'refused', `${BASE}/users/${OTHER_UID}`);
  await send('5. control: read my own profile', 'allowed', `${BASE}/users/${MY_UID}`);
}

// 6. Activity log entries must be genuine (the control writes one real, harmless entry)
async function fakeLogEntry() {
  const entry = (userId, role) => ({
    writes: [{
      update: {
        name: `projects/${PROJECT}/databases/(default)/documents/app_audit_log/consoletest_${Date.now()}_${userId.slice(0, 4)}`,
        fields: {
          userId: str(userId), userRole: str(role), category: str('config'), action: str('view'),
          entityType: str('console-test'), entityId: str('negative-test'), entityName: str(''), detail: str(''),
        },
      },
      updateTransforms: [{ fieldPath: 'timestamp', setToServerValue: 'REQUEST_TIME' }],
      currentDocument: { exists: false },
    }],
  });
  const commit = `${BASE.replace(/\/documents$/, '')}/documents:commit`;
  await send('6. log entry in another user\'s name', 'refused', commit, { method: 'POST', body: JSON.stringify(entry(OTHER_UID, 'caretaker')) });
  await send('6. log entry with a false role', 'refused', commit, { method: 'POST', body: JSON.stringify(entry(MY_UID, 'superadmin')) });
  await send('6. control: genuine log entry', 'allowed', commit, { method: 'POST', body: JSON.stringify(entry(MY_UID, 'caretaker')) });
}

// 7. The patient form can't be completed without every required measure (no sign-in, like the
//    patient). If it were a hole, the session would be completed: use a test session.
async function incompleteFeedback() {
  const fields = {
    status: str('completed'), event: str('post'), feedbackText: str(''),
    responses: { mapValue: { fields: { [ONE_REQUIRED_MEASURE]: { integerValue: '5' } } } },
  };
  const mask = Object.keys(fields).map(f => `updateMask.fieldPaths=${f}`).join('&');
  await send('7. complete feedback missing required measures', 'refused',
    `${BASE}/feedback_sessions/${PENDING_SESSION}?${mask}`, { method: 'PATCH', body: JSON.stringify({ fields }) }, false);
}

// 9. A caretaker can't create a feedback session (decided 18/12/2026). A session names a
//    treatment, and completing it makes the server update that treatment: a forged session for
//    my own patient naming ANOTHER caretaker's treatment would change that treatment's feedback.
//    Uses OTHER_TREATMENT; if this were a hole, a pending test session would be created (no
//    treatment is changed until it is completed).
const OTHER_TREATMENT = 'uJMLmCtTCjj6n3NJR8rL_2'; // a treatment of OTHER_PATIENT (another caretaker's)
async function forgedFeedbackSession() {
  if (!OTHER_TREATMENT) return console.log('Fill in OTHER_TREATMENT first');
  const fields = {
    patientId: str(MY_PATIENT), treatmentId: str(OTHER_TREATMENT), status: str('pending'),
    measures: { arrayValue: {} },
  };
  await send("9. create a feedback session naming another caretaker's treatment", 'refused',
    `${BASE}/feedback_sessions?documentId=consoletest_forged_${Date.now()}`, { method: 'POST', body: JSON.stringify({ fields }) });
}

// 8. Patient files: PDF or image only (a text file is refused; a tiny PNG is the control)
async function uploadWrongFile() {
  const upload = async (label, expect, name, type, body) => {
    const url = `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o?name=${encodeURIComponent(`Patients/${MY_PATIENT}/${name}`)}`;
    await send(label, expect, url, { method: 'POST', headers: { Authorization: `Firebase ${await token()}`, 'Content-Type': type }, body });
  };
  await upload('8. upload a text file to my patient', 'refused', 'console-test.txt', 'text/plain', 'test');
  await upload('8. upload an HTML file to my patient', 'refused', 'console-test.html', 'text/html', '<b>test</b>');
  const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='), c => c.charCodeAt(0));
  await upload('8. control: upload a 1-pixel PNG', 'allowed', 'console-test.png', 'image/png', png);
}

console.log('Loaded. Fill in the ids at the top (re-paste after editing), then run e.g.: await moveTreatment()');
console.log('Write tests: moveTreatment, reassignPatient, deleteRecords, changeTreatment, readOtherUser, fakeLogEntry, incompleteFeedback, uploadWrongFile, forgedFeedbackSession');
console.log('Read (export) tests: exfiltrate, readControls');
