/**
 * Firebase project guard: the engine may WRITE only to the Civic Voice production project (civic-voice-5ea94), or to
 * a `demo-*` project on the local Firestore emulator. Installed once by getDb() (src/firebase/client.js), the single
 * path to Firestore, so it covers the scheduler, the manual npm commands and every script using getDb().
 *
 * Reuses the approach of civic-voice-app engine/lib/firestore-project-guard.cjs: collect every project hint the Admin
 * SDK could act on (the credential's project, the app options, GOOGLE_CLOUD_PROJECT / GCLOUD_PROJECT) and require the
 * credential's project to be KNOWN and every hint present to equal the expected project (assertExpectedProjectIds is
 * the same pure decision). The engine's getDb() is synchronous, so the credential's project is read synchronously:
 * from the cert() credential, or from the `project_id` of the service-account key file named by
 * GOOGLE_APPLICATION_CREDENTIALS (the file the SDK itself uses). Nothing here talks to Google.
 *
 * Correct project: nothing is patched at all, so reads, writes and the Canadian official-records guard behave exactly
 * as before. Wrong or unknown project: Firestore WRITE methods (WriteBatch, which also carries transactions and
 * BulkWriter batches; DocumentReference; BulkWriter) throw or reject for the rest of the process, before anything is
 * sent. Reads are never patched.
 */

'use strict';

const fs = require('fs');
const { WriteBatch, DocumentReference, BulkWriter } = require('firebase-admin/firestore');

const EXPECTED_PROJECT_ID = 'civic-voice-5ea94';

/**
 * The project the credential is bound to, without network: cert() carries it; applicationDefault() with
 * GOOGLE_APPLICATION_CREDENTIALS uses a service-account key file whose `project_id` is read here. Otherwise null.
 */
function credentialProjectId(app, env = process.env) {
  const cred = app && app.options && app.options.credential;
  if (cred && typeof cred.projectId === 'string' && cred.projectId) return cred.projectId;
  const file = typeof env.GOOGLE_APPLICATION_CREDENTIALS === 'string' ? env.GOOGLE_APPLICATION_CREDENTIALS.trim() : '';
  if (!file) return null;
  try {
    const key = JSON.parse(fs.readFileSync(file, 'utf8'));
    return key && key.type === 'service_account' && typeof key.project_id === 'string' && key.project_id ? key.project_id : null;
  } catch {
    return null; // unreadable or not JSON: unknown project
  }
}

/** Every project hint the Admin SDK could act on. */
function collectProjectIds(app, env = process.env) {
  const options = (app && app.options) || {};
  const envHints = {};
  for (const k of ['GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT']) {
    if (typeof env[k] === 'string' && env[k].trim()) envHints[k] = env[k].trim();
  }
  const emulator = typeof env.FIRESTORE_EMULATOR_HOST === 'string' && env.FIRESTORE_EMULATOR_HOST.trim() ? env.FIRESTORE_EMULATOR_HOST.trim() : null;
  return { credential: credentialProjectId(app, env), appOptions: options.projectId || null, env: envHints, emulator };
}

/** Same pure decision as civic-voice-app: throws unless the credential's project is known and every hint equals `expected`. */
function assertExpectedProjectIds(ids, expected = EXPECTED_PROJECT_ID) {
  if (!ids.credential) {
    throw new Error(`Refusing to touch Firestore: could not determine the project the credential is bound to (expected ${expected}).`);
  }
  const bad = [];
  if (ids.credential !== expected) bad.push(`credential is bound to "${ids.credential}"`);
  if (ids.appOptions && ids.appOptions !== expected) bad.push(`app options say "${ids.appOptions}"`);
  for (const [k, v] of Object.entries(ids.env || {})) if (v !== expected) bad.push(`${k}="${v}"`);
  if (bad.length) throw new Error(`Refusing to touch Firestore: expected project "${expected}" but ${bad.join('; ')}.`);
  return ids.credential;
}

/**
 * @returns {{ allowed: boolean, project: string|null, emulator: boolean, reason: string|null }}
 * Allowed: the expected project, or a `demo-*` project (every hint) while FIRESTORE_EMULATOR_HOST is set.
 */
function projectWriteDecision(ids, expected = EXPECTED_PROJECT_ID) {
  const hints = [ids.credential, ids.appOptions, ...Object.values(ids.env || {})].filter(Boolean);
  if (ids.emulator && ids.credential && hints.every((h) => h.startsWith('demo-'))) {
    return { allowed: true, project: ids.credential, emulator: true, reason: null };
  }
  try {
    return { allowed: true, project: assertExpectedProjectIds(ids, expected), emulator: false, reason: null };
  } catch (err) {
    return { allowed: false, project: ids.credential, emulator: !!ids.emulator, reason: err.message };
  }
}

let blocked = null;

function blockWrites(reason) {
  if (blocked) return;
  blocked = reason;
  const message = (op) => `[project-guard] ${op} refused: ${reason} Firestore writes are disabled for this process; reads still work.`;
  for (const op of ['set', 'create', 'update', 'delete']) {
    WriteBatch.prototype[op] = function projectGuarded() { throw new Error(message(`batch.${op}`)); };
    DocumentReference.prototype[op] = function projectGuarded() { return Promise.reject(new Error(message(`doc.${op}`))); };
    BulkWriter.prototype[op] = function projectGuarded() { return Promise.reject(new Error(message(`bulkWriter.${op}`))); };
  }
  console.error(`[project-guard] ${reason} Firestore writes are disabled for this process; reads still work.`);
}

/**
 * Idempotent per process (the first decision stands). Call from getDb() after the default app is initialised.
 * @param {{ app: object, env?: object, expected?: string }} opts
 */
function installProjectWriteGuard({ app, env = process.env, expected = EXPECTED_PROJECT_ID }) {
  const decision = projectWriteDecision(collectProjectIds(app, env), expected);
  if (!decision.allowed) blockWrites(decision.reason);
  return decision;
}

module.exports = {
  EXPECTED_PROJECT_ID,
  credentialProjectId,
  collectProjectIds,
  assertExpectedProjectIds,
  projectWriteDecision,
  installProjectWriteGuard,
  writesBlocked: () => blocked,
};
