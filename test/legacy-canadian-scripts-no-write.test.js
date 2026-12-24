/**
 * Six one-time Canadian loads of May 2026 must never write again: they would put old premiers, cabinets, seat counts and
 * contact details back over the checked records.
 * No network, no credentials and no Firestore: every script runs against a stand-in database that records what it is asked.
 *
 *   npm run test:legacy-canadian
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPTS = [
  'tmp_ca_leader_changes_patch.js',
  'tmp_ca_on_jurisdiction_patch.js',
  'tmp_ca_provinces_patch.js',
  'tmp_ca_provinces_transparency_patch.js',
  'tmp_leader_transparency_ca_on.js',
  'tmp_leader_transparency_ca_on_p2.js',
];
const ROOT = path.join(__dirname, '..');
let dir;
let standIn;

/** Loaded before the script: replaces dotenv and the database client, and writes one line for every call to the database. */
const STAND_IN = `
const Module = require('module');
const fs = require('fs');
const note = (what) => fs.appendFileSync(process.env.CALLS_FILE, what + '\\n');
const ref = (p) => ({
  collection: (n) => ref(p + '/' + n), doc: (n) => ref(p + '/' + n), get: async () => ({ exists: false, data: () => undefined }),
  ...Object.fromEntries(['set', 'update', 'create', 'delete', 'add'].map((op) => [op, async () => note(op + ' ' + p)])),
});
const load = Module._load;
Module._load = function (name, ...rest) {
  if (name === 'dotenv') return { config() {} };
  if (/firebase\\/client$/.test(name)) return { getDb() { note('getDb'); return ref(''); } };
  if (/firebase-admin/.test(name)) throw new Error('the real database library was loaded');
  return load.call(this, name, ...rest);
};
`;

const run = (full, args) => {
  const calls = path.join(dir, `${path.basename(full)}-${args.length}.txt`);
  fs.writeFileSync(calls, '');
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, CALLS_FILE: calls }; // no credentials
  const r = spawnSync(process.execPath, ['-r', standIn, full, ...args], { cwd: os.tmpdir(), env, encoding: 'utf8', timeout: 20000 });
  return { ...r, calls: fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean) };
};

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-ca-'));
  standIn = path.join(dir, 'stand-in.cjs');
  fs.writeFileSync(standIn, STAND_IN);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

for (const file of SCRIPTS) {
  const full = path.join(ROOT, file);

  test(`${file} refuses --write and never reaches the database`, () => {
    const r = run(full, ['--write']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /^Refused: this script can no longer write/);
    assert.strictEqual(r.stdout, '', 'it stops before doing anything else');
    assert.deepStrictEqual(r.calls, []);
  });

  test(`${file} without --write only prints, and never reaches the database`, () => {
    const r = run(full, []);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stdout, /DRY RUN — no writes/);
    assert.match(r.stdout, /Writing is turned off/);
    assert.doesNotMatch(r.stdout, /--write/, 'it does not offer to write');
    assert.deepStrictEqual(r.calls, []);
  });

  test(`${file} stays off even if the refusal at the top is removed`, () => {
    const code = fs.readFileSync(full, 'utf8');
    const refusal = /if \(process\.argv\.includes\('--write'\)\) \{[^}]*\}/;
    assert.match(code, refusal);
    const copy = path.join(dir, file);
    fs.writeFileSync(copy, code.replace(refusal, ''));
    const r = run(copy, ['--write']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stdout, /DRY RUN — no writes/);
    assert.deepStrictEqual(r.calls, []);
  });
}

test('the stand-in database would notice a write: with writing turned on again, a copy of a script is caught', () => {
  const code = fs.readFileSync(path.join(ROOT, SCRIPTS[0]), 'utf8');
  const on = code.replace(/const WRITE_MODE(\s+)= false;/, 'const WRITE_MODE$1= true;');
  assert.notStrictEqual(on, code);
  const copy = path.join(dir, 'writing-on.js');
  fs.writeFileSync(copy, on);
  const r = run(copy, []);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.calls[0], 'getDb');
  assert.ok(r.calls.some((c) => c.startsWith('set /subnational_jurisdictions/')));
});
