/* Cloudflare Pages Function: lets the admin restore a backup (from /api/backup-export) into a SEPARATE
   test/staging Firebase project only. By design this file never writes to the live Plant Logbook
   database — the production project ID only appears here to (a) check the backup really came from it
   and (b) confirm the caller is an admin of it; all the ACTUAL writes go to RESTORE_FIREBASE_PROJECT_ID.

   One-time setup, done once you have a separate test Firebase project:
   1. Create a new, free Firebase project (any name, e.g. "twingulf-logbook-restore-test"), with Firestore
      in production mode. Nothing else needs to be configured there.
   2. In that project: Project settings > Service accounts > Generate new private key.
   3. Cloudflare Pages > this project > Settings > Variables and Secrets > add two Secrets:
        RESTORE_FIREBASE_PROJECT_ID = the test project's ID (shown in its Project settings)
        RESTORE_FIREBASE_SERVICE_ACCOUNT = the downloaded .json key's full contents
   4. Retry the latest Cloudflare deployment so the new secrets take effect.
   Until both of those are set, "Restore…" in Setup fails with a clear message and changes nothing.

   VERIFICATION: every document written here is immediately read back from the test project and
   deep-compared against what was sent -- same values AND same Firestore field types (a number that
   round-tripped as a string, say, would be caught). A document count matching the backup file is not
   enough on its own to call a restore good; this is what actually confirms it. See fieldsEqual()/
   putDoc() below, and the response's "verified"/"mismatched" fields. */
const PROD_PROJECT = 'twingulf-logbook-a06fa';
const API_KEY = 'AIzaSyDR588NOdXuLijBd3DKv06XY-CwXmAa6vE'; /* public web key, same as firebase-config.js */
const PROD_PREFIX = 'projects/' + PROD_PROJECT + '/databases/(default)/documents/';

const json = (code, body) => new Response(JSON.stringify(body), { status: code, headers: { 'Content-Type': 'application/json' } });
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uText = (s) => b64u(new TextEncoder().encode(s));

function readSA(raw) {
  let s = raw || '';
  if (s && s.trim()[0] !== '{') s = atob(s.trim());
  return JSON.parse(s);
}

/* Cloudflare commonly reuses the same isolate for several requests in quick succession from the same
   client (exactly the pattern the restore flow makes — many small batches, back to back). Caching the
   token here at module scope means only the first batch of a restore run pays for the RSA sign + token
   exchange; later batches in the same run usually find a still-valid cached token and skip both. */
const tokenCache = new Map();
async function accessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const cacheKey = sa.client_email || sa.project_id || 'sa';
  const cached = tokenCache.get(cacheKey);
  if (cached && now < cached.expiry - 60) return cached.token;
  const head = b64uText(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64uText(JSON.stringify({
    iss: sa.client_email, sub: sa.client_email, aud: 'https://oauth2.googleapis.com/token',
    scope: 'https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/datastore',
    iat: now, exp: now + 3000
  }));
  const pem = String(sa.private_key).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(head + '.' + claim));
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + head + '.' + claim + '.' + b64u(sig)
  });
  const j = await r.json();
  if (!r.ok || !j.access_token) throw new Error('token');
  tokenCache.set(cacheKey, { token: j.access_token, expiry: now + (Number(j.expires_in) || 3600) });
  return j.access_token;
}

/* Admin check is always against PRODUCTION's accounts (that's where the real admin list lives), using the
   production service account's own token — this never touches the restore-target project. A restore run
   calls this once per batch (dozens of times for a few thousand records); caching the answer briefly means
   a warm isolate only actually hits Firestore for it once in a while, instead of on every single batch —
   both lighter load and less exposure to a lone transient read hiccup. */
const adminCache = new Map();
async function isAdminDoc(uid, tok) {
  const now = Date.now();
  const cached = adminCache.get(uid);
  if (cached && now < cached.expiry) return cached.isAdmin;
  const r = await fetch('https://firestore.googleapis.com/v1/projects/' + PROD_PROJECT + '/databases/(default)/documents/admins/' + encodeURIComponent(uid), { headers: { Authorization: 'Bearer ' + tok } });
  if (r.status === 404) { adminCache.set(uid, { isAdmin: false, expiry: now + 120000 }); return false; }
  if (!r.ok) throw new Error('firestore');
  adminCache.set(uid, { isAdmin: true, expiry: now + 120000 });
  return true;
}

async function whoAmI(idToken) {
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + API_KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }) });
  const j = await r.json();
  if (!r.ok || !j.users || !j.users[0]) throw new Error('auth');
  return j.users[0].localId;
}

/* Deep, order-independent comparison of two Firestore typed-field trees (the {stringValue:...},
   {integerValue:...}, {mapValue:{fields:{...}}}, {arrayValue:{values:[...]}} shape Firestore's REST
   API uses everywhere). Comparing this structure directly -- not just the plain values -- is what
   catches a *type* mismatch (e.g. a number that round-tripped as a string), not only a value mismatch. */
function fieldsEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const aKeys = Object.keys(a), bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!(k in b)) return false;
    if (!fieldsEqual(a[k], b[k])) return false;
  }
  return true;
}

/* Rewrites a backed-up document's resource path off the production project and onto the restore-target
   project, then overwrites (or recreates) it there. Refuses anything that isn't a production-shaped path.
   Afterward, re-reads the document back from the restore-target project and deep-compares it against
   what was sent -- this is what actually confirms the restore is good, not just that the write call
   returned 200. A document whose stored content comes back different (wrong value, or the same value
   stored under a different Firestore type) is reported as a mismatch rather than silently counted as
   restored. */
async function putDoc(tok, doc, targetProject) {
  if (!doc || typeof doc.name !== 'string' || doc.name.indexOf(PROD_PREFIX) !== 0) throw new Error('bad doc');
  const rest = doc.name.slice(PROD_PREFIX.length);
  const url = 'https://firestore.googleapis.com/v1/projects/' + targetProject + '/databases/(default)/documents/' + rest;
  const sentFields = doc.fields || {};
  const r = await fetch(url, { method: 'PATCH', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: sentFields }) });
  if (!r.ok) throw new Error(rest);
  try {
    const vr = await fetch(url, { headers: { Authorization: 'Bearer ' + tok } });
    const vj = await vr.json();
    if (vr.ok && fieldsEqual(sentFields, vj.fields || {})) return { path: rest, verified: true };
    return { path: rest, verified: false };
  } catch (e) {
    return { path: rest, verified: false };
  }
}

export async function onRequestPost({ request, env }) {
  const targetProject = String(env.RESTORE_FIREBASE_PROJECT_ID || '').trim();
  if (!targetProject) return json(500, { error: 'Restore is not set up yet. Add RESTORE_FIREBASE_PROJECT_ID and RESTORE_FIREBASE_SERVICE_ACCOUNT in Cloudflare Pages, pointing at a separate test Firebase project (see the comment at the top of backup-restore.js). This never writes to the live Plant Logbook database.' });
  /* Hard safety floor: even a misconfigured secret can never point restores at the live project. */
  if (targetProject === PROD_PROJECT) return json(500, { error: 'Refused: RESTORE_FIREBASE_PROJECT_ID is set to the live production project. Point it at a separate test project instead — restoring into production is never done through this button.' });
  let prodSa, restoreSa;
  try { prodSa = readSA(env.FIREBASE_SERVICE_ACCOUNT); } catch (e) { return json(500, { error: 'Server setup missing: add FIREBASE_SERVICE_ACCOUNT in Cloudflare Pages.' }); }
  try { restoreSa = readSA(env.RESTORE_FIREBASE_SERVICE_ACCOUNT); } catch (e) { return json(500, { error: 'Server setup missing: add RESTORE_FIREBASE_SERVICE_ACCOUNT in Cloudflare Pages (the test project\'s own key).' }); }
  const idToken = String(request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  let uid;
  try { uid = await whoAmI(idToken); } catch (e) { return json(401, { error: 'Not signed in.' }); }
  let prodTok;
  try { prodTok = await accessToken(prodSa); } catch (e) { return json(500, { error: 'Server setup wrong: the FIREBASE_SERVICE_ACCOUNT key was refused.' }); }
  try { if (!(await isAdminDoc(uid, prodTok))) return json(403, { error: 'Only the admin can restore a backup.' }); } catch (e) { return json(500, { error: 'Could not check the admin.' }); }
  let restoreTok;
  try { restoreTok = await accessToken(restoreSa); } catch (e) { return json(500, { error: 'Server setup wrong: the RESTORE_FIREBASE_SERVICE_ACCOUNT key was refused.' }); }
  let body = {};
  try { body = await request.json(); } catch (e) { return json(400, { error: 'Bad request.' }); }
  const collections = (body && typeof body.collections === 'object' && body.collections) || {};
  const only = Array.isArray(body.only) ? body.only : null;
  let restored = 0, verified = 0; const failed = [], mismatched = [];
  for (const [cid, docs] of Object.entries(collections)) {
    if (only && only.indexOf(cid) < 0) continue;
    if (!Array.isArray(docs)) continue;
    for (const doc of docs) {
      try {
        const r = await putDoc(restoreTok, doc, targetProject);
        restored++;
        if (r.verified) verified++; else mismatched.push(r.path);
      } catch (e) { failed.push(String((e && e.message) || e)); }
    }
  }
  return json(200, { restoredTo: targetProject, restored, verified, mismatched, failed });
}
export async function onRequest() { return json(405, { error: 'Use POST.' }); }
