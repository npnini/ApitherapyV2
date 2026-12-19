// Regression tests for storage.rules, run against the local Firebase emulator
// via @firebase/rules-unit-testing (never against real cloud data).
//
// Covers exactly what storage.rules changes for Finding 1:
//   - Patients/{patientId}/**: ownership-gated read/write (mirrors Firestore's
//     isPatientCaretaker/canReadPatientData). Admins are NOT blanket-allowed
//     here — they must also be that patient's own caretaker to write.
//   - Points/, Protocols/, Measures/, Problems/, App_config/: read open to any
//     authenticated user, write restricted to admin/superadmin.
//
// Run via: npm run test:rules (wraps this in `firebase emulators:exec`).

import { test, before, after } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
} from '@firebase/rules-unit-testing';
import { ref, getBytes, uploadBytes, deleteObject } from 'firebase/storage';
import { doc, setDoc } from 'firebase/firestore';

const REFERENCE_DATA_FOLDERS = ['Points', 'Protocols', 'Measures', 'Problems', 'App_config'];

let testEnv;

before(async () => {
  testEnv = await initializeTestEnvironment({
    // Must match the emulator hub's active project (the "default" alias in
    // .firebaserc) - Storage Rules' cross-service firestore.get() resolves
    // against the hub's project context, not a per-test namespace, so a
    // mismatched projectId here causes firestore.get() to silently find
    // nothing even though the Firestore writes succeeded.
    projectId: 'apitherapyv2',
    firestore: {
      rules: fs.readFileSync(
        path.resolve(import.meta.dirname, '../../config/firestore/firestore.rules'),
        'utf8'
      ),
    },
    storage: {
      rules: fs.readFileSync(path.resolve(import.meta.dirname, '../../storage.rules'), 'utf8'),
    },
  });
});

after(async () => {
  await testEnv.cleanup();
});

// Clears fixture state and reseeds. Called once at the start of each
// top-level test() block (not via a global beforeEach, which would also fire
// before every nested t.test() subtest and wipe fixture data mid-block).
async function seedUsersAndPatient() {
  await testEnv.clearFirestore();
  await testEnv.clearStorage();
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const firestore = ctx.firestore();
    const storage = ctx.storage();

    await setDoc(doc(firestore, 'users/caretakerA-uid'), { role: 'caretaker' });
    await setDoc(doc(firestore, 'users/caretakerB-uid'), { role: 'caretaker' });
    await setDoc(doc(firestore, 'users/admin-uid'), { role: 'admin' });
    await setDoc(doc(firestore, 'users/superadmin-uid'), { role: 'superadmin' });

    await setDoc(doc(firestore, 'patients/patientA'), {
      caretakerId: 'caretakerA-uid',
      fullName: 'Test Patient',
    });

    await uploadBytes(ref(storage, 'Patients/patientA/consent.pdf'), Buffer.from('dummy pdf bytes'));
  });
}

test('storage.rules: Patients/{patientId} ownership enforcement', async (t) => {
  await seedUsersAndPatient();

  await t.test('unauthenticated user cannot read the file', async () => {
    const anon = testEnv.unauthenticatedContext();
    await assertFails(getBytes(ref(anon.storage(), 'Patients/patientA/consent.pdf')));
  });

  await t.test('a different caretaker cannot read the file (IDOR guard)', async () => {
    const caretakerB = testEnv.authenticatedContext('caretakerB-uid');
    await assertFails(getBytes(ref(caretakerB.storage(), 'Patients/patientA/consent.pdf')));
  });

  await t.test('the owning caretaker can read the file', async () => {
    const caretakerA = testEnv.authenticatedContext('caretakerA-uid');
    await assertSucceeds(getBytes(ref(caretakerA.storage(), 'Patients/patientA/consent.pdf')));
  });

  await t.test('the owning caretaker can overwrite the file', async () => {
    const caretakerA = testEnv.authenticatedContext('caretakerA-uid');
    await assertSucceeds(
      uploadBytes(
        ref(caretakerA.storage(), 'Patients/patientA/consent.pdf'),
        Buffer.from('updated pdf bytes'),
        { contentType: 'application/pdf' }
      )
    );
  });

  await t.test('a different caretaker cannot overwrite the file (IDOR guard)', async () => {
    const caretakerB = testEnv.authenticatedContext('caretakerB-uid');
    await assertFails(
      uploadBytes(
        ref(caretakerB.storage(), 'Patients/patientA/consent.pdf'),
        Buffer.from('malicious overwrite'),
        { contentType: 'application/pdf' }
      )
    );
  });

  await t.test('superadmin can read the file', async () => {
    const superadmin = testEnv.authenticatedContext('superadmin-uid');
    await assertSucceeds(getBytes(ref(superadmin.storage(), 'Patients/patientA/consent.pdf')));
  });

  await t.test(
    'an admin who is NOT this patient\'s caretaker cannot write the file (blanket-admin regression guard)',
    async () => {
      const admin = testEnv.authenticatedContext('admin-uid');
      await assertFails(
        uploadBytes(
          ref(admin.storage(), 'Patients/patientA/consent.pdf'),
          Buffer.from('admin should not be able to do this'),
          { contentType: 'application/pdf' }
        )
      );
    }
  );
});

// Patient files: PDF or image only, under 20 MB (decided 17/12/2026).
test('storage.rules: Patients/{patientId} file type and size', async (t) => {
  await seedUsersAndPatient();
  const caretakerA = () => testEnv.authenticatedContext('caretakerA-uid').storage();

  await t.test('the owner can add an image', async () => {
    await assertSucceeds(uploadBytes(ref(caretakerA(), 'Patients/patientA/photo.jpg'), Buffer.from('jpg'), { contentType: 'image/jpeg' }));
  });

  await t.test('the owner can add a PDF', async () => {
    await assertSucceeds(uploadBytes(ref(caretakerA(), 'Patients/patientA/lab.pdf'), Buffer.from('%PDF'), { contentType: 'application/pdf' }));
  });

  await t.test('the owner cannot add a file that is not a PDF or an image', async () => {
    await assertFails(uploadBytes(ref(caretakerA(), 'Patients/patientA/x.html'), Buffer.from('<script>'), { contentType: 'text/html' }));
    await assertFails(uploadBytes(ref(caretakerA(), 'Patients/patientA/x.docx'), Buffer.from('doc'), {
      contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    }));
  });

  await t.test('the owner cannot add a file of 20 MB or more', async () => {
    await assertFails(uploadBytes(ref(caretakerA(), 'Patients/patientA/big.pdf'), Buffer.alloc(20 * 1024 * 1024), { contentType: 'application/pdf' }));
  });

  await t.test('the owner can delete a file', async () => {
    await assertSucceeds(deleteObject(ref(caretakerA(), 'Patients/patientA/photo.jpg')));
  });

  await t.test('another caretaker cannot delete a file', async () => {
    await assertFails(deleteObject(ref(testEnv.authenticatedContext('caretakerB-uid').storage(), 'Patients/patientA/lab.pdf')));
  });
});

// User Terms PDFs (Functional Spec – Registration, Roles, Plans and User Terms §4, §10 test 8):
// everyone signed in reads; only a superadmin adds a PDF, as a new file; nobody replaces or deletes.
test('storage.rules: App_config/user_documents/ (User Terms)', async (t) => {
  await seedUsersAndPatient();
  const existing = 'App_config/user_documents/1700000000000_user_terms_1.0_he.pdf';
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await uploadBytes(ref(ctx.storage(), existing), Buffer.from('%PDF published'), { contentType: 'application/pdf' });
  });
  const pdf = { contentType: 'application/pdf' };

  await t.test('any signed-in user can read a User Terms file', async () => {
    const caretakerA = testEnv.authenticatedContext('caretakerA-uid');
    await assertSucceeds(getBytes(ref(caretakerA.storage(), existing)));
  });

  await t.test('unauthenticated cannot read', async () => {
    await assertFails(getBytes(ref(testEnv.unauthenticatedContext().storage(), existing)));
  });

  await t.test('a superadmin can add a new PDF', async () => {
    const superadmin = testEnv.authenticatedContext('superadmin-uid');
    await assertSucceeds(uploadBytes(ref(superadmin.storage(), 'App_config/user_documents/new_en.pdf'), Buffer.from('%PDF'), pdf));
  });

  await t.test('a superadmin cannot add a file that is not a PDF', async () => {
    const superadmin = testEnv.authenticatedContext('superadmin-uid');
    await assertFails(uploadBytes(ref(superadmin.storage(), 'App_config/user_documents/new.txt'), Buffer.from('text'), { contentType: 'text/plain' }));
  });

  await t.test('a superadmin cannot replace an existing file', async () => {
    const superadmin = testEnv.authenticatedContext('superadmin-uid');
    await assertFails(uploadBytes(ref(superadmin.storage(), existing), Buffer.from('%PDF changed'), pdf));
  });

  await t.test('an admin cannot add, replace or delete a User Terms file', async () => {
    const admin = testEnv.authenticatedContext('admin-uid');
    await assertFails(uploadBytes(ref(admin.storage(), 'App_config/user_documents/admin.pdf'), Buffer.from('%PDF'), pdf));
    await assertFails(uploadBytes(ref(admin.storage(), existing), Buffer.from('%PDF changed'), pdf));
    await assertFails(deleteObject(ref(admin.storage(), existing)));
  });

  await t.test('a superadmin cannot delete a User Terms file', async () => {
    const superadmin = testEnv.authenticatedContext('superadmin-uid');
    await assertFails(deleteObject(ref(superadmin.storage(), existing)));
  });

  await t.test('patient_documents/ stays admin-writable', async () => {
    const admin = testEnv.authenticatedContext('admin-uid');
    await assertSucceeds(uploadBytes(ref(admin.storage(), 'App_config/patient_documents/x_he.txt'), Buffer.from('text'), { contentType: 'text/plain' }));
  });
});

for (const folder of REFERENCE_DATA_FOLDERS) {
  test(`storage.rules: ${folder}/ read-open, write-admin-only`, async (t) => {
    await seedUsersAndPatient();
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await uploadBytes(ref(ctx.storage(), `${folder}/seed.json`), Buffer.from('{}'));
    });

    await t.test('a non-admin authenticated caretaker can read', async () => {
      const caretakerA = testEnv.authenticatedContext('caretakerA-uid');
      await assertSucceeds(getBytes(ref(caretakerA.storage(), `${folder}/seed.json`)));
    });

    await t.test('a non-admin authenticated caretaker cannot write', async () => {
      const caretakerA = testEnv.authenticatedContext('caretakerA-uid');
      await assertFails(
        uploadBytes(ref(caretakerA.storage(), `${folder}/seed.json`), Buffer.from('{"hacked":true}'))
      );
    });

    await t.test('an admin can write', async () => {
      const admin = testEnv.authenticatedContext('admin-uid');
      await assertSucceeds(
        uploadBytes(ref(admin.storage(), `${folder}/seed.json`), Buffer.from('{"updated":true}'))
      );
    });

    await t.test('a superadmin can write', async () => {
      const superadmin = testEnv.authenticatedContext('superadmin-uid');
      await assertSucceeds(
        uploadBytes(ref(superadmin.storage(), `${folder}/seed.json`), Buffer.from('{"updated":true}'))
      );
    });

    await t.test('unauthenticated cannot read', async () => {
      const anon = testEnv.unauthenticatedContext();
      await assertFails(getBytes(ref(anon.storage(), `${folder}/seed.json`)));
    });
  });
}
