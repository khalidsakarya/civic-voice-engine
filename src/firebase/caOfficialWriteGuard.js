/**
 * Write guard: the legacy engine must not write Canadian records that are now managed by the official, approval-gated
 * pipelines in civic-voice-app:
 *
 *   members           Canadian MPs and senators   (official MP and Senate pipelines: members/ca-mp-*, members/ca-sen-*)
 *   bills             Canadian federal bills      (official LEGISinfo pipeline: bills/legisinfo-*)
 *   department_heads  Canadian cabinet            (replaced by the official ministry pipeline; records kept unchanged)
 *   ministers         federal ministry            (official ministry pipeline only)
 *   social_stats/CA_unemploymentRate              (only this one document: civic-voice-app's monthly Statistics Canada
 *                                                  updater, table 14-10-0287-01; every other social_stats document,
 *                                                  CA_unemployment and the other Canadian stats included, stays writable)
 *
 * Installed once by getDb() (src/firebase/client.js), so it covers every engine path: the scheduler cycles, the manual
 * npm commands, validateCabinet and any script using getDb(). It patches the Firestore SDK's write entry points
 * (WriteBatch, which also carries transactions; DocumentReference; BulkWriter). A protected write is SKIPPED with a
 * warning instead of throwing, so the other records of a mixed batch (US, UK, Australian members, US state bills,
 * other cabinets) are still written. In these collections a write must name a non-Canadian `jurisdiction` or use a
 * us-/uk-/au-/ocd- id; an ambiguous one (e.g. a partial update of a legacy Canadian MP slug) is skipped (fail closed).
 * It never reads Firestore. Other collections and the Cloud Functions in functions/ are not affected.
 * Callers report skipped writes separately with skippedCount() (uploader.batchWrite, the canonical and targeted
 * social_stats uploaders, validateCabinet).
 */

'use strict';

const { WriteBatch, DocumentReference, BulkWriter } = require('firebase-admin/firestore');

const PIPELINE = {
  members: 'the official MP and Senate pipelines',
  bills: 'the official LEGISinfo pipeline',
  department_heads: 'the official ministry pipeline',
  ministers: 'the official ministry pipeline',
};
/**
 * Single documents owned by an official pipeline in collections the engine otherwise still writes. Exact path match
 * (Firestore ids are case-sensitive), whatever the data: set, create, update and delete are all skipped, so the
 * canonical social_stats uploader's collection wipe keeps this document and does not rewrite it.
 */
const PROTECTED_DOCS = {
  'social_stats/CA_unemploymentRate': "civic-voice-app's official Statistics Canada unemployment updater (table 14-10-0287-01)",
};
const OFFICIAL_SOURCES = new Set(['ourcommons', 'sencanada', 'legisinfo', 'ourcommons-ministry']);
const OFFICIAL_ID = /^(ca-mp-|ca-sen-|ca-min-|legisinfo-)/;
/** Legacy Canadian ids: bills `ca-bill-…`, cabinet `ca-<name>`. Not applied to members (US/UK/AU member ids vary). */
const LEGACY_CA_ID = /^ca-/;
/** Ids that identify a non-Canadian record on their own (cabinets us-/uk-/au-, UK sources uk_…, US state bills ocd-…). */
const FOREIGN_ID = /^((us|uk|au)[-_]|ocd-)/i;

const skipped = [];

/**
 * @param {string} docPath e.g. "members/ziad-aboultaif"
 * @param {object|null} data the written fields when known (set/create/update with an object)
 * @returns {string|null} why the write is refused, or null when it is allowed
 */
function protectedReason(docPath, data) {
  const parts = String(docPath).split('/');
  if (parts.length !== 2) return null; // only top-level documents of the four collections and PROTECTED_DOCS
  const [collection, id] = parts;
  const docOwner = PROTECTED_DOCS[`${collection}/${id}`]; // keys contain '/', so no Object.prototype name can match
  if (docOwner) return `official Canadian record managed by ${docOwner}`;
  if (!PIPELINE[collection]) return null;
  const owner = PIPELINE[collection];
  if (collection === 'ministers') return `the ministers collection is written only by ${owner}`;
  if (OFFICIAL_ID.test(id)) return `official Canadian record managed by ${owner}`;
  if (collection !== 'members' && LEGACY_CA_ID.test(id)) return `Canadian record superseded by ${owner}`;
  const fields = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  const jurisdiction = typeof fields.jurisdiction === 'string' ? fields.jurisdiction.trim() : '';
  if (/^(ca|canada)$/i.test(jurisdiction)) return `Canadian record (jurisdiction ${jurisdiction}) managed by ${owner}`;
  if (OFFICIAL_SOURCES.has(fields.officialSource)) return `official Canadian record managed by ${owner}`;
  if (jurisdiction) return null; // explicitly another jurisdiction: US, US-CA, UK, AU, AU-SA, …
  if (FOREIGN_ID.test(id)) return null;
  // Fail closed: a partial update, delete or record without `jurisdiction` to an id that does not identify its
  // jurisdiction (for example a legacy Canadian MP slug such as "ziad-aboultaif") could be a Canadian record.
  return `cannot confirm a non-Canadian record (no jurisdiction field and no us-/uk-/au-/ocd- id); possibly managed by ${owner}`;
}

function note(op, ref, reason) {
  const entry = { op, path: ref.path, reason };
  skipped.push(entry);
  console.warn(`[ca-official-guard] skipped ${op} ${ref.path}: ${reason}. The legacy engine no longer writes it.`);
}

const objectArg = (arg) => (arg && typeof arg === 'object' && !Array.isArray(arg) ? arg : null);

let installed = false;

/** Idempotent. Patches the SDK prototypes shared by every Firestore instance of this process. */
function installCaOfficialWriteGuard() {
  if (installed) return;
  installed = true;

  // WriteBatch (also used by Transaction): drop the protected operation, keep the rest of the batch.
  for (const op of ['set', 'create', 'update', 'delete']) {
    const original = WriteBatch.prototype[op];
    WriteBatch.prototype[op] = function guarded(ref, ...args) {
      const reason = ref && ref.path ? protectedReason(ref.path, op === 'delete' ? null : objectArg(args[0])) : null;
      if (reason) { note(`batch.${op}`, ref, reason); return this; }
      return original.call(this, ref, ...args);
    };
  }

  // DocumentReference: resolve without contacting Firestore.
  for (const op of ['set', 'create', 'update', 'delete']) {
    const original = DocumentReference.prototype[op];
    DocumentReference.prototype[op] = function guarded(...args) {
      const reason = protectedReason(this.path, op === 'delete' ? null : objectArg(args[0]));
      if (reason) { note(`doc.${op}`, this, reason); return Promise.resolve(undefined); }
      return original.apply(this, args);
    };
  }

  // BulkWriter (not used by the engine today): resolve before the operation is queued.
  for (const op of ['set', 'create', 'update', 'delete']) {
    const original = BulkWriter.prototype[op];
    BulkWriter.prototype[op] = function guarded(ref, ...args) {
      const reason = ref && ref.path ? protectedReason(ref.path, op === 'delete' ? null : objectArg(args[0])) : null;
      if (reason) { note(`bulkWriter.${op}`, ref, reason); return Promise.resolve(undefined); }
      return original.call(this, ref, ...args);
    };
  }
}

/** Number of writes skipped so far in this process; callers diff it around a write to report skipped writes separately. */
const skippedCount = () => skipped.length;

module.exports = { installCaOfficialWriteGuard, protectedReason, skippedWrites: () => skipped.slice(), skippedCount };
