/* Cloudflare Pages Function: the Production Restore wizard's server side (Setup -> Backup and restore ->
   Production Restore). Unlike backup-restore.js (which only ever writes to a separate TEST Firebase
   project), this file writes to the REAL production database -- that is the entire point of it -- so it
   is built around several independent safety layers instead of one. See RECOVERY.md and the architecture
   doc discussed with the admin for the full design. In short:

     - Every write here needs BOTH a normal admin session (checked the same way as every other admin-only
       endpoint in this app) AND a separate Master Recovery Password that only the admin knows and that
       lives nowhere but one Cloudflare secret (RESTORE_MASTER_HASH) as a salted PBKDF2 hash -- never the
       password itself, never in the frontend, Firestore, or GitHub.
     - A restore always starts with an automatic, checksum-free-by-design emergency backup of the LIVE
       data (stored in RESTORE_KV, not Google Drive, since it is only meant to last until the next restore
       or rollback), before anything is overwritten.
     - Work happens in small, resumable batches (a "job" tracked in RESTORE_KV) so no single request can
       trip Cloudflare's per-invocation CPU limit, and a dropped connection can pick back up where it left
       off, same pattern as drive-backup-worker's own resumable job.
     - Every write is read back and compared afterward (fieldsEqual(), same as backup-restore.js) -- a doc
       count alone is never enough to call a restore good.

   ONE-TIME SETUP (do this once, in Cloudflare Pages > this project > Settings):
     1. Functions > KV namespace bindings > add: RESTORE_KV = the "RESTORE_KV" namespace (already created).
     2. Settings > Variables and Secrets > add a new Secret: RESTORE_MASTER_HASH
          Generate its value by running, on your OWN computer, never here:
            node generate-recovery-hash.js
          and pasting the single line it prints (starts with "pbkdf2-sha256$"). See RECOVERY.md, "Master
          Recovery Password", for the full walkthrough, and how to change or reset it later.
     3. Nothing else: this reuses the FIREBASE_SERVICE_ACCOUNT secret that's already set up for backups
        and password changes -- that key already has read/write access to the production database.
   Until RESTORE_KV and RESTORE_MASTER_HASH both exist, every action below fails closed with a clear
   message and changes nothing.

   TESTING ESCAPE HATCH (must be unset before this is considered done): if the Cloudflare secret
   RESTORE_TEST_TARGET_PROJECT_ID is set, ALL writes/deletes/reads of "production" below go to that
   project instead of the real one -- this is only ever set temporarily, by Claude, pointed at the same
   separate test project backup-restore.js already uses. Because a service account's credentials only
   work against its OWN project, this also switches which key signs those data requests: to
   RESTORE_FIREBASE_SERVICE_ACCOUNT (the test project's own key, already set up for backup-restore.js)
   instead of FIREBASE_SERVICE_ACCOUNT (production's). The one exception is the admin check itself, which
   always reads production's own admins/ collection with FIREBASE_SERVICE_ACCOUNT, override or not --
   that's read-only, and it's what proves the caller is really an admin. Confirm
   RESTORE_TEST_TARGET_PROJECT_ID is NOT set in Cloudflare before treating this as finished -- with it
   unset, every data operation below uses FIREBASE_SERVICE_ACCOUNT against the real project, full stop. */
const PROD_PROJECT = 'twingulf-logbook-a06fa';
const API_KEY = 'AIzaSyDR588NOdXuLijBd3DKv06XY-CwXmAa6vE'; /* public web key, same as firebase-config.js */

// Docs per write/delete tick. Found via testing: Cloudflare Workers caps outbound subrequests per
// invocation (free/Bundled plan), and putDoc makes TWO subrequests per doc (a write PATCH, then an
// immediate read-back GET to verify) -- at the old value of 40 that's up to 80 subrequests, comfortably
// over the limit, and every doc past it fails with "Too many subrequests by single Worker invocation"
// (confirmed live during testing, as a growing count of failed writes). Delete only makes one subrequest
// per path, so it has more headroom, but it shares this same constant for simplicity. 15 docs x 2
// subrequests = 30, plus the handful the shared preamble uses (OAuth token exchange, admin check),
// leaves a comfortable margin under the cap.
const BATCH_LIMIT = 15;
const PAGES_PER_TICK = 6;        // Firestore list pages per backup-tick / list-paths call
const AUTH_TTL_MS = 2 * 3600e3;  // a confirmed job's authorization is good for 2 hours of (resumable) work
const FAIL_LIMIT = 5;            // consecutive wrong recovery-password attempts allowed
const LOCKOUT_MS = 15 * 60e3;    // lockout once FAIL_LIMIT is reached

const json = (code, body) => new Response(JSON.stringify(body), { status: code, headers: { 'Content-Type': 'application/json' } });
// Every outbound call (Google OAuth, Firestore) goes through this instead of a bare fetch(), so a slow or
// stuck upstream fails with a clear, labeled error in a bounded time instead of hanging the whole request
// (and the resumable job it's part of) indefinitely.
const FETCH_TIMEOUT_MS = 15000;
async function fx(label, url, opts) {
  try {
    return await fetch(url, { ...opts, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (e) {
    throw new Error(label + ' timed out or failed: ' + ((e && e.message) || e));
  }
}
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uText = (s) => b64u(new TextEncoder().encode(s));

function targetProject(env) {
  const t = String(env.RESTORE_TEST_TARGET_PROJECT_ID || '').trim();
  return t || PROD_PROJECT;
}

function readSA(raw) {
  let s = raw || '';
  if (s && s.trim()[0] !== '{') s = atob(s.trim());
  return JSON.parse(s);
}

// Two caches for the derived Google OAuth access token: an in-memory Map (free, but only lives as long
// as this particular Worker isolate does -- Cloudflare can and does spin up a fresh isolate between
// requests that are seconds apart, especially for a slow-paced tick loop like restore's, which silently
// invalidates it) and a KV-backed cache (durable across isolates). Signing the JWT assertion below is an
// RSA-2048 sign via WebCrypto -- not free CPU, and it was being paid TWICE on every single tick (once for
// the production admin-check token, once for the data token) whenever the in-memory cache missed. Live
// testing showed ticks occasionally tripping Cloudflare's per-invocation CPU limit ("Worker exceeded
// resource limits", 503) even on tiny collections where the per-document work was trivial -- this constant
// per-request signing cost, not anything data-dependent, was the actual culprit. The KV cache makes that
// cost paid roughly once per token lifetime (~1 hour) instead of on every cold isolate.
const tokenCache = new Map();
async function accessToken(env, sa) {
  const now = Math.floor(Date.now() / 1000);
  const cacheKey = sa.client_email || sa.project_id || 'sa';
  const cached = tokenCache.get(cacheKey);
  if (cached && now < cached.expiry - 60) return cached.token;
  if (env && env.RESTORE_KV) {
    try {
      const kvCached = await env.RESTORE_KV.get('oauthTok:' + cacheKey, { type: 'json' });
      if (kvCached && now < kvCached.expiry - 60) { tokenCache.set(cacheKey, kvCached); return kvCached.token; }
    } catch (e) { /* fall through to a fresh token */ }
  }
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
  const r = await fx('oauth token exchange', 'https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + head + '.' + claim + '.' + b64u(sig)
  });
  const j = await r.json();
  if (!r.ok || !j.access_token) throw new Error('token');
  const entry = { token: j.access_token, expiry: now + (Number(j.expires_in) || 3600) };
  tokenCache.set(cacheKey, entry);
  if (env && env.RESTORE_KV) { try { await env.RESTORE_KV.put('oauthTok:' + cacheKey, JSON.stringify(entry), { expirationTtl: Math.max(60, entry.expiry - now) }); } catch (e) { /* best-effort */ } }
  return j.access_token;
}

async function whoAmI(idToken) {
  const r = await fx('verify sign-in', 'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + API_KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }) });
  const j = await r.json();
  if (!r.ok || !j.users || !j.users[0]) throw new Error('auth');
  return j.users[0].localId;
}

const adminCache = new Map();
async function isAdminDoc(uid, tok) {
  const now = Date.now();
  const cached = adminCache.get(uid);
  if (cached && now < cached.expiry) return cached.isAdmin;
  const r = await fx('admin check', 'https://firestore.googleapis.com/v1/projects/' + PROD_PROJECT + '/databases/(default)/documents/admins/' + encodeURIComponent(uid), { headers: { Authorization: 'Bearer ' + tok } });
  if (r.status === 404) { adminCache.set(uid, { isAdmin: false, expiry: now + 120000 }); return false; }
  if (!r.ok) throw new Error('firestore');
  adminCache.set(uid, { isAdmin: true, expiry: now + 120000 });
  return true;
}

function fieldsEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const aKeys = Object.keys(a), bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) { if (!(k in b)) return false; if (!fieldsEqual(a[k], b[k])) return false; }
  return true;
}

/* Rewrites a doc's resource path off whichever project it says it's from and onto the target project,
   then overwrites it there, then reads it back and deep-compares -- the same verification backup-restore.js
   already relies on. Accepts a doc whose name is shaped like either project (production, since this reads
   its own earlier backups; or the test project, during Claude's own verification pass). */
function stripToRelativePath(name) {
  const m = /\/databases\/\(default\)\/documents\/(.+)$/.exec(String(name || ''));
  if (!m) throw new Error('bad doc');
  return m[1];
}
async function putDoc(tok, doc, targetProj) {
  if (!doc || typeof doc.name !== 'string') throw new Error('bad doc');
  const rest = stripToRelativePath(doc.name);
  const url = 'https://firestore.googleapis.com/v1/projects/' + targetProj + '/databases/(default)/documents/' + rest;
  const sentFields = doc.fields || {};
  const r = await fx('write doc', url, { method: 'PATCH', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: sentFields }) });
  if (!r.ok) throw new Error(rest);
  try {
    const vr = await fx('verify doc', url, { headers: { Authorization: 'Bearer ' + tok } });
    const vj = await vr.json();
    if (vr.ok && fieldsEqual(sentFields, vj.fields || {})) return { path: rest, verified: true };
    return { path: rest, verified: false };
  } catch (e) { return { path: rest, verified: false }; }
}
async function getDoc(tok, path, targetProj) {
  const r = await fx('read doc', 'https://firestore.googleapis.com/v1/projects/' + targetProj + '/databases/(default)/documents/' + path, { headers: { Authorization: 'Bearer ' + tok } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('read:' + path);
  return r.json();
}
async function deleteDoc(tok, path, targetProj) {
  const r = await fx('delete doc', 'https://firestore.googleapis.com/v1/projects/' + targetProj + '/databases/(default)/documents/' + path, { method: 'DELETE', headers: { Authorization: 'Bearer ' + tok } });
  if (!r.ok && r.status !== 404) throw new Error('delete:' + path);
}
async function listOnePage(tok, targetProj, collectionId, pageToken) {
  const u = new URL('https://firestore.googleapis.com/v1/projects/' + targetProj + '/databases/(default)/documents/' + encodeURIComponent(collectionId));
  u.searchParams.set('pageSize', '300');
  if (pageToken) u.searchParams.set('pageToken', pageToken);
  const r = await fx('list page:' + collectionId, u.toString(), { headers: { Authorization: 'Bearer ' + tok } });
  const j = await r.json(); if (!r.ok) throw new Error('list:' + collectionId);
  return { documents: j.documents || [], nextPageToken: j.nextPageToken || null };
}
function toFs(x) {
  if (typeof x === 'string') return { stringValue: x };
  if (typeof x === 'boolean') return { booleanValue: x };
  if (typeof x === 'number') return { integerValue: String(Math.round(x)) };
  if (x === null || x === undefined) return { nullValue: null };
  if (Array.isArray(x)) return { arrayValue: { values: x.map(toFs) } };
  if (typeof x === 'object') { const fields = {}; for (const k in x) fields[k] = toFs(x[k]); return { mapValue: { fields } }; }
  return { nullValue: null };
}

/* ---------- Master Recovery Password: PBKDF2-SHA256 verify + brute-force lockout, both server-side only.
   The secret's format is "pbkdf2-sha256$<iterations>$<salt base64>$<hash base64>" -- see
   generate-recovery-hash.js, which is the only thing that ever produces one. ---------- */
function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
async function verifyRecoveryPassword(env, password) {
  const raw = String(env.RESTORE_MASTER_HASH || '').trim();
  if (!raw) return { ok: false, notConfigured: true };
  const parts = raw.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256') return { ok: false, notConfigured: true };
  const iterations = Number(parts[1]);
  // Cloudflare Workers' WebCrypto refuses PBKDF2 above 100000 iterations (confirmed by testing). A hash
  // generated with a newer/different script version above that would otherwise fail with a confusing
  // runtime error on every single attempt -- fail clearly instead.
  if (!(iterations > 0) || iterations > 100000) return { ok: false, notConfigured: true, badIterations: true };
  let salt, expected;
  try { salt = Uint8Array.from(atob(parts[2]), (c) => c.charCodeAt(0)); expected = parts[3]; } catch (e) { return { ok: false, notConfigured: true }; }
  const keyMaterial = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), { name: 'PBKDF2' }, false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, keyMaterial, 256);
  const gotB64 = btoa(String.fromCharCode(...new Uint8Array(bits)));
  return { ok: constantTimeEqual(gotB64, expected) };
}
async function checkRecoveryPassword(env, uid, password) {
  const kv = env.RESTORE_KV;
  const failKey = 'restoreFail:' + uid;
  const fail = (await kv.get(failKey, { type: 'json' })) || { count: 0, lockUntil: 0 };
  const now = Date.now();
  if (fail.lockUntil && now < fail.lockUntil) {
    return { ok: false, locked: true, retryAfterSec: Math.ceil((fail.lockUntil - now) / 1000) };
  }
  const v = await verifyRecoveryPassword(env, password);
  if (v.notConfigured) return { ok: false, notConfigured: true };
  if (v.ok) { await kv.delete(failKey); return { ok: true }; }
  fail.count = (fail.count || 0) + 1;
  if (fail.count >= FAIL_LIMIT) { fail.lockUntil = now + LOCKOUT_MS; fail.count = 0; }
  await kv.put(failKey, JSON.stringify(fail));
  if (fail.lockUntil) return { ok: false, locked: true, retryAfterSec: Math.ceil(LOCKOUT_MS / 1000) };
  return { ok: false, remaining: FAIL_LIMIT - fail.count };
}

/* ---------- job state (one restore or rollback at a time) ---------- */
async function loadJob(env) { return env.RESTORE_KV.get('restoreJob', { type: 'json' }); }
async function saveJob(env, job) { job.updatedAt = new Date().toISOString(); await env.RESTORE_KV.put('restoreJob', JSON.stringify(job)); }
async function clearJob(env) { await env.RESTORE_KV.delete('restoreJob'); }
function requireJob(job, jobId, authToken) {
  if (!job) throw httpError(409, 'No restore is in progress. Start again from the beginning.');
  if (job.id !== jobId) throw httpError(409, 'That restore is no longer the active one. Reopen the wizard.');
  if (job.authToken !== authToken) throw httpError(401, 'That authorization is not valid. Reopen the wizard and confirm again.');
  if (Date.now() > job.authExpiresAt) throw httpError(401, 'That authorization has expired. Reopen the wizard and confirm again.');
}
function httpError(code, message) { const e = new Error(message); e.httpCode = code; return e; }

// Guards against two overlapping executions of the same tick-type action (e.g. a client retry firing
// while a slow earlier request is still actually running on Cloudflare's side, even though the client gave
// up waiting on it) both read-modify-writing the job and the emergency-backup buffer at once. Without this,
// each does its own KV get-then-put with no isolation, so whichever finishes last silently overwrites (not
// merges) whatever the other had just appended -- discovered during testing as a corrupted, truncated
// emergency-backup JSON blob. This is a short best-effort lock (KV has no compare-and-set), not a perfect
// one, but it closes the specific race that caused that corruption.
// Generous on purpose: testing showed a single tick can occasionally take many minutes under load (KV
// contention, cold starts, flaky connectivity between the caller and Cloudflare), and if the lock's TTL is
// shorter than that, a client that gives up waiting and retries can acquire a NEW lock while the ORIGINAL
// call is still genuinely running server-side.
const LOCK_MS = 120000;
// A TTL alone only stops a NEW call from starting while the lock looks held -- it does nothing to stop an
// old, still-running call from eventually finishing and overwriting newer state once its own lock has
// expired and someone else has since taken over. Testing proved this happens: a years-old-feeling but
// real scenario where an abandoned-looking call quietly kept running for 10+ minutes and, once it finally
// finished, clobbered a KV buffer that a faster, later call had already completed and moved past (a
// different corruption than the first race this lock closed, found during rollback testing).
// So every real write first re-reads the job and checks lockToken is STILL this invocation's own token --
// if some other invocation has since re-acquired the lock, this one is stale and must discard its own
// work rather than save it. This can't be made fully atomic (KV has no compare-and-set), but checking
// immediately before each write shrinks the unsafe window from "an entire tick's duration" to one KV
// round trip, which is enough for a single-admin tool like this.
async function acquireLock(env, job) {
  if (job.lockedUntil && Date.now() < job.lockedUntil) {
    throw httpError(409, 'Another step of this restore is still finishing. Wait a few seconds and try again.');
  }
  const lockToken = crypto.randomUUID();
  job.lockToken = lockToken;
  job.lockedUntil = Date.now() + LOCK_MS;
  await saveJob(env, job);
  return lockToken;
}
async function stillHoldsLock(env, lockToken) {
  const cur = await loadJob(env);
  return !!(cur && cur.lockToken === lockToken);
}

/* ---------- emergency backup: stored in RESTORE_KV as many small fixed-size batches per collection
   (key 'eb:batch:<collectionId>:<batchIndex>', each holding at most EB_BATCH_SIZE documents), plus a
   small 'emergencyBackupMeta' manifest naming the collections and their document counts -- this is a
   short-lived safety net for an undo, not a long-term backup (the nightly Drive backups already cover
   that). Only the single most recent one is kept; a new restore's emergency backup replaces the previous
   one.
   Two earlier designs were tried and both tripped Cloudflare's per-invocation CPU limit ("Worker exceeded
   resource limits", HTTP 503 with a Cloudflare HTML error page instead of JSON) once the backup reached
   a few thousand documents: (1) one giant blob for the WHOLE backup, re-parsed in full on every
   rollback-tick call, and (2) one blob per COLLECTION -- better, but a single collection can itself be
   many MB (a 334-document "logs" collection measured at 5+MB live), and rollback-tick was still
   re-parsing that whole collection on every tick while working through it. Fixed-size batches bound the
   JSON.parse cost per tick to one small batch, independent of how big any single collection is. ---------- */
const EB_BATCH_SIZE = 25;
async function ebBatchAppend(env, cid, batchIdx, text) {
  const key = 'eb:batch:' + cid + ':' + batchIdx;
  const existing = (await env.RESTORE_KV.get(key)) || '';
  await env.RESTORE_KV.put(key, existing + text);
}
async function ebBatchRead(env, cid, batchIdx) {
  const raw = (await env.RESTORE_KV.get('eb:batch:' + cid + ':' + batchIdx)) || '';
  return JSON.parse('[' + raw + ']');
}
async function ebClearAll(env, meta) {
  if (!meta || !Array.isArray(meta.collections)) return;
  for (const cid of meta.collections) {
    const count = (meta.counts && meta.counts[cid]) || 0;
    const numBatches = Math.max(1, Math.ceil(count / EB_BATCH_SIZE));
    for (let b = 0; b < numBatches; b++) { try { await env.RESTORE_KV.delete('eb:batch:' + cid + ':' + b); } catch (e) {} }
  }
}

async function setMaintenance(tok, targetProj, on, jobId) {
  const url = 'https://firestore.googleapis.com/v1/projects/' + targetProj + '/databases/(default)/documents/config/maintenanceMode';
  await fx('set maintenance mode', url, { method: 'PATCH', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: toFs({ on, jobId: jobId || null, since: new Date().toISOString() }).mapValue.fields }) });
}

export async function onRequestPost({ request, env }) {
  const kv = env.RESTORE_KV;
  if (!kv) return json(500, { error: 'Restore is not set up yet: add the RESTORE_KV namespace binding in Cloudflare Pages > Settings > Functions.' });
  let prodSa;
  try { prodSa = readSA(env.FIREBASE_SERVICE_ACCOUNT); } catch (e) { return json(500, { error: 'Server setup missing: add FIREBASE_SERVICE_ACCOUNT in Cloudflare Pages.' }); }
  const idToken = String(request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  let uid;
  try { uid = await whoAmI(idToken); } catch (e) { return json(401, { error: 'Not signed in.' }); }
  let prodTok;
  try { prodTok = await accessToken(env, prodSa); } catch (e) { return json(500, { error: 'Server setup wrong: the FIREBASE_SERVICE_ACCOUNT key was refused.' }); }
  // The admin check always reads production's own admins/ doc, override or not -- read-only, and it's
  // what proves the caller is really an admin in the first place.
  try { if (!(await isAdminDoc(uid, prodTok))) return json(403, { error: 'Only the admin can use Production Restore.' }); } catch (e) { return json(500, { error: 'Could not check the admin.' }); }

  const targetProj = targetProject(env);
  // Every ACTUAL data operation below uses this token instead. Normally it's the same production key
  // (prodTok); only when RESTORE_TEST_TARGET_PROJECT_ID is set does it switch to the test project's own
  // service account -- a production key simply has no IAM permissions on a different project, so without
  // this, "testing" would just fail with permission-denied rather than risk touching production, but it
  // also wouldn't test anything. See the file-level comment above.
  let tok = prodTok;
  if (String(env.RESTORE_TEST_TARGET_PROJECT_ID || '').trim()) {
    let testSa;
    try { testSa = readSA(env.RESTORE_FIREBASE_SERVICE_ACCOUNT); } catch (e) { return json(500, { error: 'RESTORE_TEST_TARGET_PROJECT_ID is set but RESTORE_FIREBASE_SERVICE_ACCOUNT is missing or invalid.' }); }
    try { tok = await accessToken(env, testSa); } catch (e) { return json(500, { error: 'The RESTORE_FIREBASE_SERVICE_ACCOUNT key was refused.' }); }
  }
  let body = {};
  try { body = await request.json(); } catch (e) { return json(400, { error: 'Bad request.' }); }
  const action = String(body.action || '');

  try {
    if (action === 'diff') {
      const collections = (body && typeof body.collections === 'object' && body.collections) || {};
      let added = 0, changed = 0, unchanged = 0; const byCollection = {};
      for (const [cid, docs] of Object.entries(collections)) {
        if (!Array.isArray(docs)) continue;
        byCollection[cid] = byCollection[cid] || { added: 0, changed: 0, unchanged: 0 };
        for (const doc of docs) {
          let rest; try { rest = stripToRelativePath(doc.name); } catch (e) { continue; }
          let cur = null; try { cur = await getDoc(tok, rest, targetProj); } catch (e) { cur = null; }
          if (!cur) { added++; byCollection[cid].added++; }
          else if (fieldsEqual(doc.fields || {}, cur.fields || {})) { unchanged++; byCollection[cid].unchanged++; }
          else { changed++; byCollection[cid].changed++; }
        }
      }
      return json(200, { added, changed, unchanged, byCollection });
    }

    if (action === 'list-paths') {
      const collection = String(body.collection || '');
      if (!collection) return json(400, { error: 'Missing collection.' });
      let pageToken = body.pageToken || undefined, pages = 0; const paths = [];
      do {
        const page = await listOnePage(tok, targetProj, collection, pageToken);
        page.documents.forEach((d) => { try { paths.push(stripToRelativePath(d.name)); } catch (e) {} });
        pageToken = page.nextPageToken; pages++;
      } while (pageToken && pages < PAGES_PER_TICK);
      return json(200, { paths, nextPageToken: pageToken || null });
    }

    if (action === 'confirm' || action === 'rollback-confirm') {
      const pw = String(body.recoveryPassword || '');
      if (!pw) return json(400, { error: 'The Master Recovery Password is required.' });
      const existing = await loadJob(env);
      if (existing && existing.phase !== 'done' && existing.phase !== 'error') return json(409, { error: 'A restore is already in progress. Finish, cancel, or reopen it instead of starting another.' });
      const check = await checkRecoveryPassword(env, uid, pw);
      if (check.notConfigured) return json(500, { error: 'The Master Recovery Password has not been set up yet. See RECOVERY.md, "Master Recovery Password".' });
      if (check.locked) return json(423, { error: 'Too many wrong attempts. Try again in about ' + Math.ceil(check.retryAfterSec / 60) + ' minutes.' });
      if (!check.ok) return json(401, { error: 'Wrong Master Recovery Password' + (check.remaining ? ' (' + check.remaining + ' attempt' + (check.remaining === 1 ? '' : 's') + ' left before a lockout).' : '.') });

      if (action === 'rollback-confirm') {
        const meta = await kv.get('emergencyBackupMeta', { type: 'json' });
        if (!meta) return json(409, { error: 'There is no emergency backup to roll back to yet (one is taken automatically at the start of every restore).' });
        const job = { id: crypto.randomUUID(), kind: 'rollback', phase: 'running', authToken: crypto.randomUUID(), authExpiresAt: Date.now() + AUTH_TTL_MS,
          createdAt: new Date().toISOString(), createdBy: uid, cursor: { chunk: 0, offset: 0 }, restored: 0, verified: 0, mismatched: [], failed: [], total: meta.totalDocuments || 0 };
        await saveJob(env, job);
        await setMaintenance(tok, targetProj, true, job.id);
        return json(200, { jobId: job.id, authToken: job.authToken, total: job.total });
      }

      const scope = (body.scope && typeof body.scope === 'object') ? body.scope : { mode: 'selective', collections: [] };
      const job = { id: crypto.randomUUID(), kind: 'restore', phase: 'backup', authToken: crypto.randomUUID(), authExpiresAt: Date.now() + AUTH_TTL_MS,
        createdAt: new Date().toISOString(), createdBy: uid, scope, ebCollections: null, ebCollectionIndex: 0, ebPageToken: null, ebCounts: {}, ebTotal: 0,
        restored: 0, verified: 0, mismatched: [], failed: [] };
      await saveJob(env, job);
      return json(200, { jobId: job.id, authToken: job.authToken });
    }

    if (action === 'status') {
      const job = await loadJob(env);
      if (!job) return json(200, { job: null });
      const { authToken, ...safe } = job; // eslint-disable-line no-unused-vars
      return json(200, { job: safe });
    }

    if (action === 'backup-tick') {
      const job = await loadJob(env); requireJob(job, body.jobId, body.authToken);
      if (job.kind !== 'restore' || job.phase !== 'backup') return json(200, { done: true, progress: job.ebTotal });
      const lockToken = await acquireLock(env, job);
      // Pieces collected THIS TICK, grouped by (collection, fixed-size batch index) -- see the big
      // comment above EB_BATCH_SIZE for why documents are chunked this finely rather than one blob per
      // collection. piecesByBatch[cid][batchIdx] accumulates fragments; each (cid, batchIdx) pair is
      // flushed with one ebBatchAppend call at the end of the tick, not one KV round trip per document.
      const piecesByBatch = {};
      const push = (cid, batchIdx, text) => {
        const forCid = (piecesByBatch[cid] = piecesByBatch[cid] || {});
        (forCid[batchIdx] = forCid[batchIdx] || []).push(text);
      };
      if (job.ebCollections === null) {
        const oldMeta = await kv.get('emergencyBackupMeta', { type: 'json' });
        if (oldMeta) await ebClearAll(env, oldMeta);
        const ids = []; let pt;
        do { const r = await fx('list collections', 'https://firestore.googleapis.com/v1/projects/' + targetProj + '/databases/(default)/documents:listCollectionIds', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify(pt ? { pageSize: 300, pageToken: pt } : { pageSize: 300 }) });
          const j = await r.json(); if (!r.ok) throw new Error('listCollectionIds'); (j.collectionIds || []).forEach((id) => ids.push(id)); pt = j.nextPageToken; } while (pt);
        job.ebCollections = ids.filter((id) => id.slice(0, 3) !== 'lg_');
      }
      let pages = 0;
      while (pages < PAGES_PER_TICK && job.ebCollectionIndex < job.ebCollections.length) {
        const cid = job.ebCollections[job.ebCollectionIndex];
        const page = await listOnePage(tok, targetProj, cid, job.ebPageToken || undefined);
        page.documents.forEach((d) => {
          const idx = job.ebCounts[cid] || 0;
          const batchIdx = Math.floor(idx / EB_BATCH_SIZE);
          const posInBatch = idx % EB_BATCH_SIZE;
          push(cid, batchIdx, (posInBatch > 0 ? ',' : '') + JSON.stringify(d));
          job.ebCounts[cid] = idx + 1; job.ebTotal++;
        });
        pages++;
        if (page.nextPageToken) { job.ebPageToken = page.nextPageToken; }
        else { job.ebCollectionIndex++; job.ebPageToken = null; }
      }
      const finishedCollecting = job.ebCollectionIndex >= job.ebCollections.length;
      // Fencing check: if this call has taken so long that someone else gave up on it and started a new
      // one (which would have acquired a new lockToken), this call's results are stale -- discard them
      // instead of writing stale/duplicate content into the buffer. See acquireLock's comment above.
      if (!(await stillHoldsLock(env, lockToken))) {
        return json(409, { error: 'This step took too long and was superseded by a newer attempt; its results were discarded rather than risk corrupting the backup.' });
      }
      for (const cid of Object.keys(piecesByBatch)) {
        for (const batchIdx of Object.keys(piecesByBatch[cid])) {
          await ebBatchAppend(env, cid, batchIdx, piecesByBatch[cid][batchIdx].join(''));
        }
      }
      if (finishedCollecting) {
        await kv.put('emergencyBackupMeta', JSON.stringify({ takenAt: new Date().toISOString(), totalDocuments: job.ebTotal, forJobId: job.id, collections: job.ebCollections, counts: job.ebCounts }));
        job.phase = 'running';
        await setMaintenance(tok, targetProj, true, job.id);
      }
      job.lockedUntil = 0; job.lockToken = null;
      await saveJob(env, job);
      return json(200, { done: job.phase === 'running', progress: job.ebTotal });
    }

    if (action === 'write') {
      const job = await loadJob(env); requireJob(job, body.jobId, body.authToken);
      if (job.phase !== 'running') return json(409, { error: 'This restore is not ready to write yet (current phase: ' + job.phase + ').' });
      const lockToken = await acquireLock(env, job);
      const collections = (body && typeof body.collections === 'object' && body.collections) || {};
      let n = 0;
      for (const docs of Object.values(collections)) { if (Array.isArray(docs)) n += docs.length; }
      if (n > BATCH_LIMIT) return json(400, { error: 'Send at most ' + BATCH_LIMIT + ' documents per batch.' });
      for (const docs of Object.values(collections)) {
        if (!Array.isArray(docs)) continue;
        for (const doc of docs) {
          try { const r = await putDoc(tok, doc, targetProj); job.restored++; if (r.verified) job.verified++; else job.mismatched.push(r.path); }
          catch (e) { job.failed.push(String((e && e.message) || e)); }
        }
      }
      if (!(await stillHoldsLock(env, lockToken))) {
        return json(409, { error: 'This step took too long and was superseded by a newer attempt; its results were discarded rather than risk double-counting.' });
      }
      job.lockedUntil = 0; job.lockToken = null;
      await saveJob(env, job);
      return json(200, { restored: job.restored, verified: job.verified, mismatched: job.mismatched.length, failed: job.failed.length });
    }

    if (action === 'rollback-tick') {
      const job = await loadJob(env); requireJob(job, body.jobId, body.authToken);
      if (job.kind !== 'rollback') return json(400, { error: 'Not a rollback job.' });
      if (job.phase === 'done') return json(200, { done: true, restored: job.restored, verified: job.verified });
      const lockToken = await acquireLock(env, job);
      // The manifest just names the collections and their document counts (tiny, cheap to parse). Each
      // step reads and JSON.parses only the ONE small fixed-size batch ('eb:batch:<id>:<batchIndex>',
      // EB_BATCH_SIZE documents each) covering the current cursor offset -- never a whole collection and
      // never the whole backup. See the big comment above EB_BATCH_SIZE for why even a per-collection blob
      // wasn't small enough (a 334-document collection measured at 5+MB live, re-parsed every tick while
      // working through it, still tripped Cloudflare's per-invocation CPU limit).
      const meta = await kv.get('emergencyBackupMeta', { type: 'json' }) || {};
      const cids = meta.collections || [];
      let budget = BATCH_LIMIT;
      while (budget > 0 && job.cursor.chunk < cids.length) {
        const cid = cids[job.cursor.chunk];
        const totalInCol = (meta.counts && meta.counts[cid]) || 0;
        if (job.cursor.offset >= totalInCol) { job.cursor.chunk++; job.cursor.offset = 0; continue; }
        const batchIdx = Math.floor(job.cursor.offset / EB_BATCH_SIZE);
        const batchStart = batchIdx * EB_BATCH_SIZE;
        const docsInBatch = await ebBatchRead(env, cid, batchIdx);
        while (budget > 0 && job.cursor.offset < totalInCol && (job.cursor.offset - batchStart) < docsInBatch.length) {
          const doc = docsInBatch[job.cursor.offset - batchStart];
          try { const r = await putDoc(tok, doc, targetProj); job.restored++; if (r.verified) job.verified++; else job.mismatched.push(r.path); }
          catch (e) { job.failed.push(String((e && e.message) || e)); }
          job.cursor.offset++; budget--;
        }
      }
      const done = job.cursor.chunk >= cids.length;
      if (!(await stillHoldsLock(env, lockToken))) {
        return json(409, { error: 'This step took too long and was superseded by a newer attempt; its results were discarded rather than risk double-counting.' });
      }
      if (done) { job.phase = 'done'; await setMaintenance(tok, targetProj, false, null); }
      job.lockedUntil = 0; job.lockToken = null;
      await saveJob(env, job);
      return json(200, { done, restored: job.restored, verified: job.verified, mismatched: job.mismatched.length, failed: job.failed.length, progress: job.cursor.chunk + '/' + cids.length });
    }

    if (action === 'delete') {
      const job = await loadJob(env); requireJob(job, body.jobId, body.authToken);
      if (job.phase !== 'running') return json(409, { error: 'This restore is not ready to delete yet.' });
      const lockToken = await acquireLock(env, job);
      const paths = Array.isArray(body.paths) ? body.paths.slice(0, BATCH_LIMIT) : [];
      let deleted = 0; const failed = [];
      for (const p of paths) { try { await deleteDoc(tok, p, targetProj); deleted++; } catch (e) { failed.push(p); } }
      if (!(await stillHoldsLock(env, lockToken))) {
        return json(409, { error: 'This step took too long and was superseded by a newer attempt; its results were discarded rather than risk double-counting.' });
      }
      job.deleted = (job.deleted || 0) + deleted;
      job.lockedUntil = 0; job.lockToken = null;
      await saveJob(env, job);
      return json(200, { deleted: job.deleted, failed: failed.length });
    }

    if (action === 'finish') {
      const job = await loadJob(env); requireJob(job, body.jobId, body.authToken);
      await setMaintenance(tok, targetProj, false, null);
      job.phase = 'done'; await saveJob(env, job);
      return json(200, { ok: true, restored: job.restored, verified: job.verified, mismatched: job.mismatched.length, failed: job.failed.length, deleted: job.deleted || 0 });
    }

    if (action === 'cancel') {
      const job = await loadJob(env);
      if (job && job.id === body.jobId) { await setMaintenance(tok, targetProj, false, null); await clearJob(env); }
      return json(200, { ok: true });
    }

    return json(400, { error: 'Unknown action.' });
  } catch (e) {
    const code = (e && e.httpCode) || 500;
    return json(code, { error: (e && e.message) || 'Server error.' });
  }
}
export async function onRequest() { return json(405, { error: 'Use POST.' }); }
