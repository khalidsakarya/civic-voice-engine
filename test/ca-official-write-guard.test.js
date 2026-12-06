/**
 * Tests for the Canadian official-records write guard (src/firebase/caOfficialWriteGuard.js).
 * Hermetic: no credentials, no network, no Firestore server. Firestore SDK objects are created offline
 * (project "demo-guard", emulator host pointed at a closed local port so a leaked write would fail, not reach a server).
 *
 *   node test/ca-official-write-guard.test.js
 */
'use strict';

process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:9';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Firestore } = require('firebase-admin/firestore');
const G = require('../src/firebase/caOfficialWriteGuard');

const queue = [];
const test = (name, fn) => queue.push({ name, fn });
const ROOT = path.join(__dirname, '..');
const quiet = async (fn) => { const w = console.warn; console.warn = () => {}; try { return await fn(); } finally { console.warn = w; } };
const within = (p, ms, label) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${label}: did not resolve within ${ms} ms (write reached the network?)`)), ms))]);

test('protected: official ids, Canadian jurisdiction, official sources and the whole ministers collection', () => {
  const blocked = [
    ['members/ca-mp-28286', null],
    ['members/ca-sen-12345', null],
    ['members/ziad-aboultaif', { name: 'Ziad Aboultaif', jurisdiction: 'CA' }], // legacy Canadian MP slug
    ['members/anything', { officialSource: 'sencanada' }],
    ['bills/legisinfo-45-1-c-5', null],
    ['bills/ca-bill-c2-2025', null], // legacy Canadian bill
    ['bills/some-bill', { jurisdiction: 'CA' }],
    ['department_heads/ca-mark-carney', null], // legacy Canadian cabinet (validateCabinet updates these)
    ['department_heads/ca-chrystia-freeland', { title: 'x' }],
    ['ministers/ca-min-28286', null],
    ['ministers/anything', { jurisdiction: 'US' }],
  ];
  for (const [p, d] of blocked) assert.ok(G.protectedReason(p, d), `${p} must be protected`);
});

test('not protected: other jurisdictions (incl. US-CA California), other collections, subcollections', () => {
  const allowed = [
    ['members/john-smith', { jurisdiction: 'US' }],
    ['members/ca-gov-newsom', { jurisdiction: 'US-CA' }], // California: the ca- prefix is not applied to members
    ['members/uk-mp-1', { jurisdiction: 'UK' }],
    ['members/au-sen-1', { jurisdiction: 'AU' }],
    ['bills/ocd-bill_004e410d', { jurisdiction: 'US-CA' }],
    ['department_heads/us-secretary-of-state', { jurisdiction: 'US' }],
    ['department_heads/au-pm', { jurisdiction: 'AU' }],
    ['votes/45-1-119', { billId: 'C-5' }],
    ['member_votes/ca-x', { jurisdiction: 'CA' }],
    ['member_attendance/x', { jurisdiction: 'CA' }],
    ['social_stats/CA_unemployment', { jurisdiction: 'CA' }], // only social_stats/CA_unemploymentRate is protected
    ['summary_stats/member_stats', {}],
    ['scheduler_status/weekly', {}],
    ['members/ca-mp-1/history/x', { jurisdiction: 'CA' }],
  ];
  for (const [p, d] of allowed) assert.strictEqual(G.protectedReason(p, d), null, `${p} must stay writable`);
});

test('ambiguous writes fail closed: partial updates, deletes and records without jurisdiction to non-identifying ids', () => {
  const blocked = [
    ['members/ziad-aboultaif', { photoUrl: 'x' }], // partial update of a legacy Canadian MP slug
    ['members/ziad-aboultaif', null], // delete, or update(field, value) varargs
    ['members/some-slug', { name: 'N' }], // merge-set without jurisdiction
    ['bills/c-5-2025', { status: 'x' }],
    ['department_heads/finance-minister', { title: 'x' }],
    ['members/x', { jurisdiction: 'canada' }],
    ['members/x', { jurisdiction: ' CA ' }],
  ];
  for (const [p, d] of blocked) assert.ok(G.protectedReason(p, d), `${p} ${JSON.stringify(d)} must be skipped`);
  const allowed = [
    ['department_heads/us-secretary-of-state', { title: 'x' }], // validateCabinet US/UK/AU patches carry no jurisdiction
    ['department_heads/uk-chancellor', null],
    ['department_heads/au-treasurer', { name: 'x' }],
    ['bills/ocd-bill_004e410d', { status: 'x' }],
    ['members/uk_theyworkforyou_mps', { error: 'x', sourceId: 'uk_theyworkforyou_mps' }], // existing UK source record
    ['members/john-smith', { jurisdiction: 'US', photoUrl: 'x' }],
    ['bills/hb-1', { jurisdiction: 'US-CA' }],
  ];
  for (const [p, d] of allowed) assert.strictEqual(G.protectedReason(p, d), null, `${p} must stay writable`);
});

test('batch: ambiguous partial updates of legacy Canadian records are dropped; US/UK/AU partial updates are kept', async () => {
  G.installCaOfficialWriteGuard();
  const db = new Firestore({ projectId: 'demo-guard' });
  const batch = db.batch();
  await quiet(() => {
    batch.update(db.doc('members/ziad-aboultaif'), { photoUrl: 'p' });
    batch.update(db.doc('members/ziad-aboultaif'), 'party', 'X');
    batch.set(db.doc('members/burton-bailey'), { name: 'B' }, { merge: true });
    batch.delete(db.doc('bills/c-5-2025'));
    batch.update(db.doc('department_heads/us-secretary-of-state'), { title: 'Secretary of State' });
    batch.update(db.doc('department_heads/uk-chancellor'), { title: 'Chancellor' });
    batch.update(db.doc('department_heads/au-treasurer'), { title: 'Treasurer' });
    batch.update(db.doc('members/john-smith'), { jurisdiction: 'US', photoUrl: 'p' });
  });
  assert.strictEqual(batch._opCount, 4, 'the four non-Canadian updates remain');
});

test('reporting: batchWrite returns only documents written and reports skipped Canadian records separately', async () => {
  G.installCaOfficialWriteGuard();
  const db = new Firestore({ projectId: 'demo-guard' });
  const { WriteBatch } = require('firebase-admin/firestore');
  const clientPath = require.resolve('../src/firebase/client');
  const uploaderPath = require.resolve('../src/firebase/uploader');
  const savedClient = require.cache[clientPath];
  const savedCommit = WriteBatch.prototype.commit;
  const committed = [];
  require.cache[clientPath] = { id: clientPath, filename: clientPath, loaded: true, exports: { getDb: () => db } };
  delete require.cache[uploaderPath];
  WriteBatch.prototype.commit = function fakeCommit() { committed.push(this._opCount); return Promise.resolve([]); };
  const warnings = [];
  const w = console.warn; console.warn = (m) => warnings.push(String(m));
  try {
    const { batchWrite } = require('../src/firebase/uploader');
    const written = await batchWrite('members', [
      { id: 'ziad-aboultaif', jurisdiction: 'CA', name: 'A' },
      { id: 'ca-sen-1', jurisdiction: 'CA', name: 'S' },
      { id: 'john-smith', jurisdiction: 'US', name: 'J' },
      { id: 'uk-1', jurisdiction: 'UK', name: 'U' },
      { id: 'au-1', jurisdiction: 'AU', name: 'O' },
    ]);
    assert.strictEqual(written, 3, 'only the written documents are counted');
    assert.deepStrictEqual(committed, [3]);
    assert.ok(warnings.some((m) => /members: 2 Canadian record\(s\) skipped, not written/.test(m)), 'skipped records are reported separately');
    assert.strictEqual(await batchWrite('members', [{ id: 'uk-2', jurisdiction: 'UK' }]), 1);
    assert.ok(!warnings.some((m) => /members: 0 Canadian/.test(m)));
  } finally {
    console.warn = w;
    WriteBatch.prototype.commit = savedCommit;
    if (savedClient) require.cache[clientPath] = savedClient; else delete require.cache[clientPath];
    delete require.cache[uploaderPath];
  }
});

test('reporting: validateCabinet counts skipped patches separately in its log and audit status', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/ingestion/validateCabinet.js'), 'utf8');
  assert.strictEqual((src.match(/const before = skippedCount\(\);\s*\n\s*batch\.update\(/g) || []).length, 2, 'both patch loops count skipped writes');
  assert.strictEqual((src.match(/import_status:\s*statusFor\(changes\.length, skipped\)/g) || []).length, 2);
  assert.strictEqual((src.match(/document\(s\) patched\$\{skipped \?/g) || []).length, 2);
  assert.ok(/'skipped_official_pipeline'/.test(src));
});

test('WriteBatch: a mixed legacy batch keeps US/UK/AU members and drops only the Canadian ones (uploader.batchWrite shape)', async () => {
  G.installCaOfficialWriteGuard();
  const db = new Firestore({ projectId: 'demo-guard' });
  const batch = db.batch();
  const records = [
    { id: 'ziad-aboultaif', jurisdiction: 'CA', name: 'Ziad Aboultaif' },
    { id: 'ca-mp-89100', jurisdiction: 'CA', officialSource: 'ourcommons' },
    { id: 'john-smith', jurisdiction: 'US', name: 'John Smith' },
    { id: 'uk-1', jurisdiction: 'UK', name: 'A B' },
    { id: 'au-1', jurisdiction: 'AU', name: 'C D' },
  ];
  await quiet(() => records.forEach((r) => batch.set(db.collection('members').doc(r.id), r, { merge: true })));
  assert.strictEqual(batch._opCount, 3, 'three non-Canadian writes remain in the batch');
  const ops = G.skippedWrites().filter((s) => s.op === 'batch.set').map((s) => s.path);
  assert.ok(ops.includes('members/ziad-aboultaif') && ops.includes('members/ca-mp-89100'));
});

test('WriteBatch: validateCabinet-style updates and deletes of Canadian department_heads are dropped; US kept', async () => {
  G.installCaOfficialWriteGuard();
  const db = new Firestore({ projectId: 'demo-guard' });
  const batch = db.batch();
  await quiet(() => {
    batch.update(db.collection('department_heads').doc('ca-chrystia-freeland'), { name: 'X', title: 'Y' });
    batch.update(db.collection('department_heads').doc('ca-mark-carney'), 'title', 'Prime Minister');
    batch.delete(db.collection('department_heads').doc('ca-steven-guilbeault'));
    batch.set(db.collection('ministers').doc('ca-min-1'), { name: 'Z' });
    batch.set(db.collection('bills').doc('legisinfo-45-1-c-1'), { title: 'T' });
    batch.update(db.collection('department_heads').doc('us-secretary-of-state'), { title: 'Secretary of State' });
  });
  assert.strictEqual(batch._opCount, 1, 'only the US update remains');
});

test('DocumentReference and BulkWriter: protected writes resolve immediately without contacting Firestore', async () => {
  G.installCaOfficialWriteGuard();
  const db = new Firestore({ projectId: 'demo-guard' });
  await quiet(async () => {
    assert.strictEqual(await within(db.doc('members/ca-sen-1').set({ name: 'S' }), 1000, 'doc.set'), undefined);
    assert.strictEqual(await within(db.doc('bills/legisinfo-45-1-c-2').update({ status: 'x' }), 1000, 'doc.update'), undefined);
    assert.strictEqual(await within(db.doc('department_heads/ca-mark-carney').delete(), 1000, 'doc.delete'), undefined);
    assert.strictEqual(await within(db.collection('members').add({ jurisdiction: 'CA', name: 'New' }).then(() => 'added'), 1000, 'collection.add'), 'added');
    const bw = db.bulkWriter();
    assert.strictEqual(await within(bw.set(db.doc('ministers/ca-min-2'), { name: 'M' }), 1000, 'bulkWriter.set'), undefined);
    await within(bw.close(), 1000, 'bulkWriter.close');
  });
});

test('social_stats: exactly social_stats/CA_unemploymentRate is protected, whatever the data; every other stat stays writable', () => {
  for (const d of [null, {}, { country: 'CA', statName: 'unemploymentRate', value: 6.5 }, { jurisdiction: 'US' }, { jurisdiction: 'CA' }]) {
    assert.ok(G.protectedReason('social_stats/CA_unemploymentRate', d), `social_stats/CA_unemploymentRate ${JSON.stringify(d)} must be protected`);
  }
  const allowed = [
    'social_stats/CA_unemployment', // legacy quarterly-shape stat
    'social_stats/CA_2026_Q4_unemployment', // uploadSocialStats id shape
    'social_stats/CA_cpiInflation',
    'social_stats/CA_povertyRate',
    'social_stats/US_unemploymentRate',
    'social_stats/UK_unemploymentRate',
    'social_stats/AU_unemploymentRate',
    'social_stats/ca_unemploymentRate', // Firestore ids are case-sensitive: a different document
    'social_stats/CA_unemploymentRate_old',
    'social_stats/CA_unemploymentRate/history/2026-11', // subcollection
    'government_stats/CA_unemploymentRate',
  ];
  for (const p of allowed) {
    for (const d of [null, { country: 'CA', value: 1 }]) assert.strictEqual(G.protectedReason(p, d), null, `${p} ${JSON.stringify(d)} must stay writable`);
  }
});

test('social_stats: WriteBatch, DocumentReference and BulkWriter skip CA_unemploymentRate (set/create/update/delete) and keep the rest', async () => {
  G.installCaOfficialWriteGuard();
  const db = new Firestore({ projectId: 'demo-guard' });
  const target = db.doc('social_stats/CA_unemploymentRate');
  const batch = db.batch();
  const before = G.skippedCount();
  await quiet(() => {
    batch.set(target, { country: 'CA', value: 6.9 });
    batch.set(target, { value: 6.9 }, { merge: true });
    batch.create(target, { country: 'CA' });
    batch.update(target, { value: 6.9 });
    batch.update(target, 'value', 6.9);
    batch.delete(target);
    batch.set(db.doc('social_stats/CA_unemployment'), { country: 'CA', value: 6.9 });
    batch.set(db.doc('social_stats/US_unemploymentRate'), { country: 'US', value: 4.1 });
    batch.delete(db.doc('social_stats/UK_unemploymentRate'));
  });
  assert.strictEqual(G.skippedCount() - before, 6, 'all six writes of the protected document are skipped');
  assert.deepStrictEqual(batch._ops.map((o) => o.docPath), ['social_stats/CA_unemployment', 'social_stats/US_unemploymentRate', 'social_stats/UK_unemploymentRate']);
  await quiet(async () => {
    for (const [op, call] of [['set', () => target.set({ value: 1 })], ['create', () => target.create({ value: 1 })], ['update', () => target.update({ value: 1 })], ['delete', () => target.delete()]]) {
      assert.strictEqual(await within(call(), 1000, `doc.${op}`), undefined);
    }
    const bw = db.bulkWriter();
    assert.strictEqual(await within(bw.set(target, { value: 1 }), 1000, 'bulkWriter.set'), undefined);
    assert.strictEqual(await within(bw.delete(target), 1000, 'bulkWriter.delete'), undefined);
    await within(bw.close(), 1000, 'bulkWriter.close');
  });
  assert.ok(G.skippedWrites().some((s) => s.op === 'bulkWriter.delete' && s.path === 'social_stats/CA_unemploymentRate'));
});

test('social_stats uploaders: canonical wipe keeps CA_unemploymentRate; every other record is still deleted/written; skips reported separately', async () => {
  G.installCaOfficialWriteGuard();
  const db = new Firestore({ projectId: 'demo-guard' });
  const { WriteBatch } = require('firebase-admin/firestore');
  const OUT = path.join(ROOT, 'output');
  const ts = '2026-12-01T00-00-00Z';
  const liveRecords = [
    { country: 'CA', metric: 'unemploymentRate', value: 7.1, date: '2025-01' }, // stale table 14-10-0017-01 value
    { country: 'CA', metric: 'cpiInflation', value: 2.0, date: '2026-10' },
    { country: 'US', metric: 'unemploymentRate', value: 4.1, date: '2026-10' },
    { country: 'UK', metric: 'unemploymentRate', value: 4.3, date: '2026-09' },
    { country: 'AU', metric: 'unemploymentRate', value: 4.0, date: '2026-10' },
  ];
  const tree = {
    socialstats: {
      [`live_fetch_${ts}.json`]: { fetchedAt: ts, records: liveRecords },
      [`socialstats_CA_${ts}.json`]: { country: 'CA', quarter: 'Q4', year: 2026, unemployment: { rate: 6.5, year: 2026 } },
      [`socialstats_US_${ts}.json`]: { country: 'US', quarter: 'Q4', year: 2026, unemployment: { rate: 4.1, year: 2026 } },
    },
    targeted: {
      [`targeted_${ts}.json`]: { fetchedAt: ts, results: [
        { ok: true, country: 'CA', stat: 'unemploymentRate', value: 7.1 },
        { ok: true, country: 'US', stat: 'unemploymentRate', value: 4.1 },
        { ok: true, country: 'UK', stat: 'unemploymentRate', value: 4.3 },
        { ok: true, country: 'AU', stat: 'povertyRate', value: 13.4 },
        { ok: false, country: 'US', stat: 'drugOverdoses' },
      ] },
    },
  };
  const existingIds = ['CA_unemploymentRate', 'CA_unemployment', 'US_unemploymentRate', 'CA_2026_Q4_unemployment', 'AU_povertyRate'];
  // Offline output/ tree: never reads or writes the real output/ directory.
  const inOut = (p) => { const rel = path.relative(OUT, String(p)); return !rel.startsWith('..') && !path.isAbsolute(rel); };
  const lookup = (p) => path.relative(OUT, String(p)).split(path.sep).filter(Boolean).reduce((node, k) => (node && typeof node === 'object' ? node[k] : undefined), tree);
  const saved = { existsSync: fs.existsSync, readdirSync: fs.readdirSync, readFileSync: fs.readFileSync };
  fs.existsSync = (p, ...a) => (inOut(p) ? lookup(p) !== undefined : saved.existsSync(p, ...a));
  fs.readdirSync = (p, ...a) => (inOut(p) ? Object.keys(lookup(p) || {}) : saved.readdirSync(p, ...a));
  fs.readFileSync = (p, ...a) => (inOut(p) ? JSON.stringify(lookup(p)) : saved.readFileSync(p, ...a));

  const fakeDb = {
    batch: () => db.batch(),
    collection: (name) => {
      const c = db.collection(name);
      if (name === 'social_stats') c.get = async () => ({ size: existingIds.length, docs: existingIds.map((id) => ({ id, ref: c.doc(id) })) });
      return c;
    },
  };
  const clientPath = require.resolve('../src/firebase/client');
  const uploaderPath = require.resolve('../src/firebase/uploader');
  const savedClient = require.cache[clientPath];
  const savedCommit = WriteBatch.prototype.commit;
  let commits = [];
  require.cache[clientPath] = { id: clientPath, filename: clientPath, loaded: true, exports: { getDb: () => fakeDb } };
  delete require.cache[uploaderPath];
  WriteBatch.prototype.commit = function fakeCommit() {
    commits.push(this._ops.map((o) => ({ path: o.docPath, op: 'delete' in o.op() ? 'delete' : 'set' })));
    return Promise.resolve([]);
  };
  const logs = [];
  const w = console.warn; const l = console.log;
  console.warn = (m) => logs.push(String(m)); console.log = (m) => logs.push(String(m));
  const PROTECTED = 'social_stats/CA_unemploymentRate';
  const run = async (fn) => { commits = []; logs.length = 0; const n = await fn(); return { n, ops: commits.flat(), batches: commits, logs: logs.slice() }; };
  try {
    const U = require('../src/firebase/uploader');

    // Canonical (upload:social-stats): wipe then rewrite the 10 stats x 4 countries matrix (40 documents).
    const canon = await run(U.uploadSocialStatsCanonical);
    const [dels, sets] = canon.batches;
    assert.deepStrictEqual(dels.map((o) => o.op), ['delete', 'delete', 'delete', 'delete']);
    assert.deepStrictEqual(dels.map((o) => o.path), existingIds.filter((id) => id !== 'CA_unemploymentRate').map((id) => `social_stats/${id}`), 'every other existing document is still deleted');
    assert.strictEqual(sets.length, 39, '39 of the 40 canonical documents are written');
    assert.ok(sets.every((o) => o.op === 'set' && o.path !== PROTECTED));
    for (const p of ['social_stats/US_unemploymentRate', 'social_stats/UK_unemploymentRate', 'social_stats/AU_unemploymentRate']) assert.ok(sets.some((o) => o.path === p), `${p} is written`);
    assert.strictEqual(sets.filter((o) => o.path.startsWith('social_stats/CA_')).length, 9, 'the other nine Canadian canonical stats are written');
    assert.ok(sets.some((o) => o.path === 'social_stats/CA_cpiInflation'));
    assert.strictEqual(canon.n, 39, 'returns only the documents written');
    assert.ok(canon.logs.some((m) => /Cleared 4 existing social_stats docs \(1 official Canadian record\(s\) kept\)/.test(m)));
    assert.ok(canon.logs.some((m) => /social_stats: 1 Canadian record\(s\) skipped, not written/.test(m)));
    assert.ok(canon.logs.some((m) => /social_stats: 39 canonical documents written/.test(m)));

    // Live (upload:live-stats, via batchWrite).
    const live = await run(U.uploadLiveStats);
    assert.deepStrictEqual(live.ops.map((o) => o.path).sort(), ['social_stats/AU_unemploymentRate', 'social_stats/CA_cpiInflation', 'social_stats/UK_unemploymentRate', 'social_stats/US_unemploymentRate']);
    assert.strictEqual(live.n, 4);
    assert.ok(live.logs.some((m) => /social_stats: 1 Canadian record\(s\) skipped, not written/.test(m)), 'batchWrite reports the skipped record separately');

    // Targeted (scheduler monthly step 6).
    const targeted = await run(U.uploadTargetedStats);
    assert.deepStrictEqual(targeted.ops.map((o) => o.path).sort(), ['social_stats/AU_povertyRate', 'social_stats/UK_unemploymentRate', 'social_stats/US_unemploymentRate']);
    assert.strictEqual(targeted.n, 3);
    assert.ok(targeted.logs.some((m) => /social_stats \(targeted\): 1 Canadian record\(s\) skipped, not written/.test(m)));
    assert.ok(targeted.logs.some((m) => /social_stats \(targeted\): 3 documents written/.test(m)));

    // Quarterly socialstats (uploadSocialStats): ids never collide with the protected document; nothing skipped.
    const social = await run(U.uploadSocialStats);
    assert.ok(social.n > 0 && social.n === social.ops.length, 'every quarterly record is written');
    assert.ok(social.ops.some((o) => o.path === 'social_stats/CA_2026_Q4_unemployment'));
    assert.ok(!social.ops.some((o) => o.path === PROTECTED));
    assert.ok(!social.logs.some((m) => /skipped/.test(m)));
  } finally {
    console.warn = w; console.log = l;
    Object.assign(fs, saved);
    WriteBatch.prototype.commit = savedCommit;
    if (savedClient) require.cache[clientPath] = savedClient; else delete require.cache[clientPath];
    delete require.cache[uploaderPath];
  }
});

test('install is idempotent (no double wrapping)', () => {
  G.installCaOfficialWriteGuard();
  const { WriteBatch, DocumentReference } = require('firebase-admin/firestore');
  const a = WriteBatch.prototype.set; const b = DocumentReference.prototype.update;
  G.installCaOfficialWriteGuard();
  assert.strictEqual(WriteBatch.prototype.set, a);
  assert.strictEqual(DocumentReference.prototype.update, b);
});

test('coverage: getDb() installs the guard before returning Firestore, and no engine file bypasses getDb()', () => {
  const client = fs.readFileSync(path.join(ROOT, 'src/firebase/client.js'), 'utf8');
  const install = client.indexOf('installCaOfficialWriteGuard();');
  const firestore = client.indexOf('_db = admin.firestore();');
  assert.ok(install > 0 && install < firestore, 'the guard is installed in getDb() before admin.firestore()');
  const offenders = [];
  // Whole repository (scheduler, uploaders, ingestion, root tmp_* scripts), except dependencies and the Cloud Functions.
  const SKIP_DIRS = new Set(['node_modules', '.git', '.claude', 'functions', 'output', 'test']);
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return SKIP_DIRS.has(e.name) ? undefined : walk(p);
    if (!e.name.endsWith('.js')) return;
    const rel = path.relative(ROOT, p).replace(/\\/g, '/');
    if (rel === 'src/firebase/client.js' || rel === 'src/firebase/caOfficialWriteGuard.js') return;
    // Importing helpers such as FieldValue is fine; creating a separate Firestore instance would bypass getDb().
    if (/initializeApp\(|admin\.firestore\(\)|new Firestore\(|getFirestore\(|require\(['"]@google-cloud\/firestore['"]\)/.test(fs.readFileSync(p, 'utf8'))) offenders.push(rel);
  });
  walk(ROOT);
  assert.deepStrictEqual(offenders, [], 'every engine write goes through getDb()');
});

test('scope: Cloud Functions are not changed or guarded (they write summary_stats only)', () => {
  const fn = fs.readFileSync(path.join(ROOT, 'functions/index.js'), 'utf8');
  assert.ok(!/caOfficialWriteGuard/.test(fn));
  const targets = [...fn.matchAll(/collection\('([^']+)'\)\.doc\([^)]*\)\.set\(/g)].map((m) => m[1]);
  assert.deepStrictEqual([...new Set(targets)], ['summary_stats']);
});

(async () => {
  let passed = 0; let failed = 0;
  for (const { name, fn } of queue) {
    try { await fn(); passed += 1; console.log(`  ok - ${name}`); } catch (err) { failed += 1; console.log(`  FAIL - ${name}\n    ${String(err.message).split('\n')[0]}`); }
  }
  console.log(`\n${passed} passed, ${failed} failed (hermetic: no credentials, no network, no Firestore)`);
  process.exit(failed ? 1 : 0);
})();
