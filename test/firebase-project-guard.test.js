'use strict';
/**
 * Hermetic tests for the Firebase project guard (src/firebase/projectGuard.js, installed by getDb()).
 * No credentials (throwaway RSA keys generated here), no network, no Firestore: nothing is ever committed and nothing
 * is read; scenarios that exercise the real getDb() run in child processes (the guard is process-wide), and every
 * child that is ALLOWED to write also has FIRESTORE_EMULATOR_HOST pointed at a dead local port as a safety net.
 *
 *   npm run test:project-guard
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const G = require('../src/firebase/projectGuard');

let passed = 0;
let failed = 0;
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const PROD = 'civic-voice-5ea94';
const DEAD_EMULATOR = '127.0.0.1:9';
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-project-guard-'));
function keyFile(name, content) {
  const f = path.join(TMP, `${name}.json`);
  fs.writeFileSync(f, JSON.stringify(content));
  return f;
}
const saKey = (projectId) => ({ type: 'service_account', project_id: projectId, private_key_id: 'test', private_key: privateKey, client_email: `guard-test@${projectId}.iam.gserviceaccount.com`, client_id: '1' });

// ─── pure decision (in process; nothing is installed) ──────────────────────────────────────────────────────────────
const ids = (o) => ({ credential: null, appOptions: null, env: {}, emulator: null, ...o });

test('decision: the production project is allowed; another, unknown or contradicted project is refused', () => {
  assert.deepStrictEqual(G.projectWriteDecision(ids({ credential: PROD })), { allowed: true, project: PROD, emulator: false, reason: null });
  assert.match(G.projectWriteDecision(ids({ credential: 'other-project' })).reason, /credential is bound to "other-project"/);
  assert.match(G.projectWriteDecision(ids({})).reason, /could not determine the project/);
  assert.match(G.projectWriteDecision(ids({ credential: PROD, env: { GOOGLE_CLOUD_PROJECT: 'other' } })).reason, /GOOGLE_CLOUD_PROJECT="other"/);
  assert.match(G.projectWriteDecision(ids({ credential: PROD, env: { GCLOUD_PROJECT: 'other' } })).reason, /GCLOUD_PROJECT="other"/);
  assert.match(G.projectWriteDecision(ids({ credential: PROD, appOptions: 'other' })).reason, /app options say "other"/);
  assert.strictEqual(G.projectWriteDecision(ids({ credential: PROD, env: { GOOGLE_CLOUD_PROJECT: PROD } })).allowed, true);
});

test('decision: demo-* projects only on the emulator, and only when every hint is demo-*', () => {
  assert.deepStrictEqual(G.projectWriteDecision(ids({ credential: 'demo-civic-rules', emulator: DEAD_EMULATOR })), { allowed: true, project: 'demo-civic-rules', emulator: true, reason: null });
  assert.strictEqual(G.projectWriteDecision(ids({ credential: 'demo-civic-rules' })).allowed, false, 'demo without the emulator');
  assert.strictEqual(G.projectWriteDecision(ids({ credential: 'test-project', emulator: DEAD_EMULATOR })).allowed, false, 'non-demo project on the emulator');
  assert.strictEqual(G.projectWriteDecision(ids({ credential: 'demo-x', env: { GCLOUD_PROJECT: PROD }, emulator: DEAD_EMULATOR })).allowed, false, 'mixed hints');
  assert.strictEqual(G.projectWriteDecision(ids({ emulator: DEAD_EMULATOR })).allowed, false, 'unknown project on the emulator');
});

test('credential project: read from cert() or from the GOOGLE_APPLICATION_CREDENTIALS key file, never guessed', () => {
  assert.strictEqual(G.credentialProjectId({ options: { credential: { projectId: PROD } } }, {}), PROD);
  assert.strictEqual(G.credentialProjectId({ options: { credential: {} } }, { GOOGLE_APPLICATION_CREDENTIALS: keyFile('sa-prod', saKey(PROD)) }), PROD);
  assert.strictEqual(G.credentialProjectId({ options: { credential: {} } }, { GOOGLE_APPLICATION_CREDENTIALS: keyFile('user', { type: 'authorized_user', client_id: 'x', refresh_token: 'y' }) }), null);
  assert.strictEqual(G.credentialProjectId({ options: { credential: {} } }, { GOOGLE_APPLICATION_CREDENTIALS: path.join(TMP, 'missing.json') }), null);
  assert.strictEqual(G.credentialProjectId({ options: {} }, {}), null);
});

test('(if civic-voice-app is present) the decision matches the app\'s assertExpectedProjectIds on the same inputs', () => {
  const appGuard = path.join(ROOT, '..', 'civic-voice-app', 'engine', 'lib', 'firestore-project-guard.cjs');
  if (!fs.existsSync(appGuard)) { console.log('    (skipped: civic-voice-app not found)'); return; }
  const A = require(appGuard);
  const cases = [ids({ credential: PROD }), ids({ credential: 'x' }), ids({}), ids({ credential: PROD, appOptions: 'y' }), ids({ credential: PROD, env: { GCLOUD_PROJECT: 'z' } })];
  for (const c of cases) {
    let a; let e;
    try { a = A.assertExpectedProjectIds(c); } catch (err) { a = err.message; }
    try { e = G.assertExpectedProjectIds(c); } catch (err) { e = err.message; }
    assert.strictEqual(e, a, JSON.stringify(c));
  }
});

// ─── the real getDb() in child processes ───────────────────────────────────────────────────────────────────────────
const PROBE = `
(async () => {
  const fsdk = require('firebase-admin/firestore');
  const reads = () => [fsdk.DocumentReference.prototype.get, fsdk.Query.prototype.get, fsdk.CollectionReference.prototype.listDocuments, fsdk.Firestore.prototype.getAll, fsdk.Transaction.prototype.get];
  const readsBefore = reads();
  const { getDb } = require(process.env.ROOT + '/src/firebase/client.js');
  const G = require(process.env.ROOT + '/src/firebase/projectGuard.js');
  const out = {};
  const db = getDb();
  out.blocked = G.writesBlocked();
  out.readsUnpatched = reads().every((f, i) => f === readsBefore[i]);
  try {
    const b = db.batch();
    b.set(db.doc('social_stats/US_unemploymentRate'), { v: 1 });  // allowed by the Canadian official-records guard
    b.set(db.doc('members/ca-mp-1'), { jurisdiction: 'CA' });      // skipped by the Canadian official-records guard
    out.batchOps = b._opCount;                                      // never committed
  } catch (e) { out.batchError = e.message; }
  if (out.blocked) {
    const msg = (p) => p.then(() => 'resolved', (e) => e.message);
    out.docSet = await msg(db.doc('social_stats/US_x').set({ a: 1 }));
    out.docUpdate = await msg(db.doc('social_stats/US_x').update({ a: 1 }));
    out.docDelete = await msg(db.doc('social_stats/US_x').delete());
    out.add = await msg(db.collection('social_stats').add({ a: 1 }));
    out.bulk = await msg(db.bulkWriter().set(db.doc('social_stats/US_x'), { a: 1 }));
    try { new fsdk.Transaction(db).set(db.doc('social_stats/US_x'), { a: 1 }); out.tx = 'not refused'; } catch (e) { out.tx = e.message; }
  }
  console.log('RESULT ' + JSON.stringify(out));
  process.exit(0);
})().catch((e) => { console.log('RESULT ' + JSON.stringify({ crashed: e.message })); process.exit(0); });
`;
const STRIP = ['GOOGLE_APPLICATION_CREDENTIALS', 'FIREBASE_PROJECT_ID', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY', 'GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'FIRESTORE_EMULATOR_HOST', 'FIREBASE_CONFIG'];
function probe(extra) {
  const env = { ...process.env, ROOT };
  for (const k of STRIP) delete env[k];
  Object.assign(env, extra);
  const r = spawnSync(process.execPath, ['-e', PROBE], { env, encoding: 'utf8', timeout: 60000 });
  const line = (r.stdout || '').split('\n').find((l) => l.startsWith('RESULT '));
  assert.ok(line, `no result (exit ${r.status}): ${r.stderr}`);
  return { ...JSON.parse(line.slice(7)), stderr: r.stderr };
}
const cert = (projectId) => ({ FIREBASE_PROJECT_ID: projectId, FIREBASE_CLIENT_EMAIL: `guard-test@${projectId}.iam.gserviceaccount.com`, FIREBASE_PRIVATE_KEY: privateKey });

function assertAllowed(r) {
  assert.ok(!r.crashed, r.crashed);
  assert.strictEqual(r.blocked, null, r.stderr);
  assert.strictEqual(r.batchError, undefined);
  assert.strictEqual(r.batchOps, 1, 'the US write is queued; the official Canadian record is still skipped by the existing guard');
  assert.strictEqual(r.readsUnpatched, true);
  assert.ok(!/project-guard/.test(r.stderr), 'no project-guard message for the right project');
}
function assertBlocked(r, re) {
  assert.ok(!r.crashed, r.crashed);
  assert.match(r.blocked || '', re);
  assert.match(r.batchError || '', /\[project-guard\] batch\.set refused/);
  for (const k of ['docSet', 'docUpdate', 'docDelete', 'add', 'bulk', 'tx']) assert.match(r[k] || '', /\[project-guard\] .* refused/, `${k}: ${r[k]}`);
  assert.strictEqual(r.readsUnpatched, true, 'reads are never patched');
  assert.match(r.stderr, /Firestore writes are disabled for this process; reads still work/);
}

test('getDb(), production project via cert(): nothing is patched; normal writes queue and the Canadian guard still applies', () => {
  assertAllowed(probe({ ...cert(PROD), FIRESTORE_EMULATOR_HOST: DEAD_EMULATOR }));
});

test('getDb(), production project via the GOOGLE_APPLICATION_CREDENTIALS key file: allowed', () => {
  assertAllowed(probe({ GOOGLE_APPLICATION_CREDENTIALS: keyFile('adc-prod', saKey(PROD)), FIRESTORE_EMULATOR_HOST: DEAD_EMULATOR }));
});

test('getDb(), wrong project via cert(): every write path is refused before anything is sent; reads are untouched', () => {
  assertBlocked(probe({ ...cert('other-project') }), /credential is bound to "other-project"/);
});

test('getDb(), wrong project via the key file, or a key file with no project: refused', () => {
  assertBlocked(probe({ GOOGLE_APPLICATION_CREDENTIALS: keyFile('adc-other', saKey('other-project')) }), /credential is bound to "other-project"/);
  assertBlocked(probe({ GOOGLE_APPLICATION_CREDENTIALS: keyFile('adc-user', { type: 'authorized_user', client_id: 'x', client_secret: 'y', refresh_token: 'z' }) }), /could not determine the project/);
});

test('getDb(), production credential but GOOGLE_CLOUD_PROJECT points elsewhere: refused', () => {
  assertBlocked(probe({ ...cert(PROD), GOOGLE_CLOUD_PROJECT: 'other-project' }), /GOOGLE_CLOUD_PROJECT="other-project"/);
});

test('getDb(), local emulator with a demo-* project (the engine\'s E2E setup): allowed; demo-* without the emulator: refused', () => {
  assertAllowed(probe({ ...cert('demo-civic-rules'), FIRESTORE_EMULATOR_HOST: DEAD_EMULATOR }));
  assertBlocked(probe({ ...cert('demo-civic-rules') }), /credential is bound to "demo-civic-rules"/);
});

// ─── wiring ────────────────────────────────────────────────────────────────────────────────────────────────────────
test('wiring: getDb() installs the project guard after the Canadian guard and before creating Firestore', () => {
  const client = fs.readFileSync(path.join(ROOT, 'src/firebase/client.js'), 'utf8');
  const ca = client.indexOf('installCaOfficialWriteGuard();');
  const pg = client.indexOf('installProjectWriteGuard({ app: admin.app() });');
  const fs_ = client.indexOf('_db = admin.firestore();');
  assert.ok(ca > 0 && pg > ca && fs_ > pg, 'order: Canadian guard, project guard, admin.firestore()');
});

(async () => {
  for (const { name, fn } of tests) {
    try { await fn(); passed += 1; console.log(`  ok - ${name}`); } catch (err) { failed += 1; console.log(`  FAIL - ${name}\n    ${err.message}`); }
  }
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed (hermetic: throwaway keys, no network, no Firestore)`);
  process.exit(failed ? 1 : 0);
})();
