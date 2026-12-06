const admin = require('firebase-admin');
const { installCaOfficialWriteGuard } = require('./caOfficialWriteGuard');
const { installProjectWriteGuard } = require('./projectGuard');

let _db = null;

/**
 * Initialise Firebase Admin SDK once and return the Firestore instance.
 * Supports two auth methods:
 *   1. GOOGLE_APPLICATION_CREDENTIALS env var pointing to a service account JSON file
 *   2. Inline FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY env vars
 */
function getDb() {
  if (_db) return _db;

  if (admin.apps.length === 0) {
    let credential;

    if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      credential = admin.credential.applicationDefault();
    } else if (process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) {
      credential = admin.credential.cert({
        projectId:   process.env.FIREBASE_PROJECT_ID,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        // Env vars escape newlines as \n — restore them
        privateKey:  process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
      });
    } else {
      throw new Error(
        'Firebase credentials not configured. Set GOOGLE_APPLICATION_CREDENTIALS or ' +
        'FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY in .env'
      );
    }

    admin.initializeApp({ credential });
  }

  // Canadian MP, Senate, LEGISinfo and ministry records are managed by the official pipelines in civic-voice-app:
  // the legacy engine skips any write to them (see caOfficialWriteGuard.js). Installed before the first write.
  installCaOfficialWriteGuard();
  // Writes only to civic-voice-5ea94 (or a demo-* emulator project); otherwise writes throw, reads still work
  // (see projectGuard.js). Decided from local credentials only, before the first write.
  installProjectWriteGuard({ app: admin.app() });
  _db = admin.firestore();
  return _db;
}

module.exports = { getDb };
