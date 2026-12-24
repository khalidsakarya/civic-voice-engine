/**
 * The two old Ontario scripts must never write again: they replaced checked records with unchecked figures.
 * No network and no Firestore: with --write they stop before loading anything (run here without credentials).
 *
 *   npm run test:legacy-ontario
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPTS = ['tmp_update_ca_on.js', 'src/ingestion/subnationalDetailFetcher.js'];

for (const file of SCRIPTS) {
  const full = path.join(__dirname, '..', file);

  test(`${file} refuses --write before it loads anything`, () => {
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }; // no credentials
    const r = spawnSync(process.execPath, [full, '--write'], { cwd: os.tmpdir(), env, encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /^Refused: this script can no longer write/);
    assert.strictEqual(r.stdout, '');
  });

  test(`${file} has writing turned off in the code as well`, () => {
    const code = fs.readFileSync(full, 'utf8');
    assert.ok(code.indexOf("process.argv.includes('--write')") < code.indexOf('require('), 'the refusal must come first');
    assert.match(code, /const WRITE_MODE\s+= false;/);
    assert.strictEqual(code.split("includes('--write')").length, 2, 'nothing else reads --write');
    const stop = code.indexOf('if (!WRITE_MODE) {');
    assert.match(code.slice(stop, stop + 400), /^if \(!WRITE_MODE\) \{[^}]*\breturn;/, 'the run ends there when writing is off');
    const writes = [...code.matchAll(/\.doc\([^)]*\)\s*\.(set|update|create|delete)\(/g)];
    assert.strictEqual(writes.length, 3);
    for (const w of writes) assert.ok(w.index > stop, 'every write comes after that point');
  });
}
