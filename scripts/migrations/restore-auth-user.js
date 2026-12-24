// Recreates a Firebase Authentication account that was deleted by mistake, with its ORIGINAL uid,
// so that it matches the user's existing `users/<uid>` document in Firestore again.
//
// The Firebase console cannot do this: its "Add user" asks for a password and always makes a new uid.
// The account is created with uid, email (marked verified) and display name only, no sign-in provider.
// The app signs in only with Google; Google is the trusted provider for gmail.com addresses, so the
// user's next Google sign-in is expected to attach Google to this account. CHECK after that sign-in
// (Authentication tab): one row for the email, same uid, Google icon. If a second row with a new uid
// appears instead, do not continue: that row and its new users/<newUid> document must be removed.
//
// Safety: changes nothing in Firestore. Stops when the uid or the email already exists in
// Authentication, or when users/<uid> is missing or has a different email (use --ignore-doc-email
// only after checking it). Dry run is the default; on production a real run also needs --confirm-prod.
//
// Usage (run from the repo root):
//   node scripts/migrations/restore-auth-user.js --project=dev|staging|prod --uid=<uid> --email=<email> [--name="<display name>"] [--apply]
import admin from 'firebase-admin';
import fs from 'fs';
import path from 'path';

// ---------- arguments ----------
const args = process.argv.slice(2);
const argValue = (name) => {
  const a = args.find(x => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : null;
};
const project = argValue('project');
const uid = (argValue('uid') || '').trim();
const email = (argValue('email') || '').trim().toLowerCase();
const displayName = (argValue('name') || '').trim();
const isApply = args.includes('--apply');
const ignoreDocEmail = args.includes('--ignore-doc-email');

if (!['dev', 'staging', 'prod'].includes(project)) {
  console.error('❌ Invalid or missing --project. Use --project=dev, --project=staging, or --project=prod.');
  process.exit(1);
}
if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) {
  console.error('❌ Invalid or missing --uid.');
  process.exit(1);
}
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error('❌ Invalid or missing --email.');
  process.exit(1);
}
if (project === 'prod' && isApply && !args.includes('--confirm-prod')) {
  console.error('❌ A real run on production needs the extra flag --confirm-prod (with --apply). Run the dry run first.');
  process.exit(1);
}

// ---------- connection ----------
const TARGETS = {
  dev: { projectId: 'apitherapyv2', serviceAccount: null },
  staging: { projectId: 'apitherapyv2', serviceAccount: 'service-account.json' },
  prod: { projectId: 'apitherapy-c94a6', serviceAccount: 'service-account-prod.json' },
};
const target = TARGETS[project];

let app;
if (project === 'dev') {
  process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
  process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
  app = admin.initializeApp({ projectId: target.projectId });
} else {
  const serviceAccountPath = path.resolve(process.cwd(), target.serviceAccount);
  if (!fs.existsSync(serviceAccountPath)) {
    console.error(`❌ Error: ${target.serviceAccount} not found at ${serviceAccountPath}`);
    process.exit(1);
  }
  const serviceAccount = JSON.parse(fs.readFileSync(serviceAccountPath, 'utf8'));
  app = admin.initializeApp({ credential: admin.credential.cert(serviceAccount), projectId: target.projectId });
}
const auth = app.auth();
const db = app.firestore();

/** The Auth user, or null when Auth says it does not exist (any other error stops the run). */
async function findAuthUser(lookup) {
  try {
    return await lookup();
  } catch (err) {
    if (err && err.code === 'auth/user-not-found') return null;
    throw err;
  }
}

async function main() {
  console.log(`Project: ${project} (${target.projectId}) — ${isApply ? 'REAL RUN' : 'dry run, changes nothing'}`);
  console.log(`uid: ${uid}\nemail: ${email}\ndisplay name: ${displayName || '(none)'}\n`);

  const problems = [];

  // 1. The uid must not exist in Authentication.
  const byUid = await findAuthUser(() => auth.getUser(uid));
  if (byUid) problems.push(`The uid already exists in Authentication (email ${byUid.email || '-'}). Nothing to restore.`);
  else console.log('✔ uid is not in Authentication');

  // 2. The email must not be used by another account (a new sign-in may already have made one).
  const byEmail = await findAuthUser(() => auth.getUserByEmail(email));
  if (byEmail && byEmail.uid !== uid) {
    problems.push(`The email is already used by another Authentication account, uid ${byEmail.uid}. ` +
      'The user may have signed in again and got a new account: that one must be dealt with first.');
  } else if (!byEmail) {
    console.log('✔ email is not in Authentication');
  }

  // 3. users/<uid> must exist and belong to this email.
  const userSnap = await db.collection('users').doc(uid).get();
  if (!userSnap.exists) {
    problems.push(`users/${uid} does not exist in Firestore: restoring the account would not reconnect any data.`);
  } else {
    const docEmail = String(userSnap.get('email') || '').trim().toLowerCase();
    const docName = userSnap.get('displayName') || userSnap.get('name') || '';
    console.log(`✔ users/${uid} exists (email ${docEmail || '-'}${docName ? `, name ${docName}` : ''})`);
    if (docEmail !== email) {
      const msg = `users/${uid} has email "${docEmail || '(none)'}", not "${email}".`;
      if (ignoreDocEmail) console.log(`⚠ ${msg} Continuing because of --ignore-doc-email.`);
      else problems.push(`${msg} Check it; add --ignore-doc-email only if it is still the right person.`);
    }
  }

  if (problems.length) {
    console.error('\n❌ Not restored:');
    for (const p of problems) console.error(`   - ${p}`);
    process.exit(1);
  }

  const record = { uid, email, emailVerified: true, disabled: false };
  if (displayName) record.displayName = displayName;

  if (!isApply) {
    console.log('\nDry run OK. A real run (--apply) would create this Authentication account:');
    console.log(JSON.stringify(record, null, 2));
    return;
  }

  const created = await auth.createUser(record);
  console.log(`\n✅ Authentication account created: uid ${created.uid}, email ${created.email}`);
  console.log('Next: the user signs in with Google. Then check the Authentication tab: one row for the email,');
  console.log('this uid, with the Google icon. A second row with a new uid means Google was not attached.');
}

main().catch(err => {
  console.error('❌ Failed:', err && err.message ? err.message : err);
  process.exit(1);
});
