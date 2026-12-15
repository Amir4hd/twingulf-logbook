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

   THE AUTOMATIC ENGINE (added after the Dec 12 incident where a selective restore stalled mid-way with
   the admin's browser as the only thing driving it forward):
     - The wizard no longer pushes batches of documents from the browser's own memory. Instead, once the
       admin picks a backup file, the file's contents are uploaded to the server FIRST (action
       'upload-start' / 'upload-chunk' / 'upload-finish'), stored in RESTORE_KV as small fixed-size
       batches (same pattern as the emergency backup -- see "rb:batch:" below) under a short-lived
       uploadId. Only once that upload exists does 'confirm' create a job that references it. From that
       moment on, EVERY action a restore needs (the emergency backup, writing the restored documents,
       optionally deleting orphans, and verifying) can be driven by the server alone, with no document
       content coming from the browser at all.
     - 'auto-tick' is the one action that actually does this driving. It does ONE small bounded unit of
       work (same per-tick budget as the existing backup-tick/write/rollback-tick actions) and can be
       called two ways: (1) by the wizard itself, authenticated the normal admin+job way, so the UI stays
       responsive and shows live progress while it's open; (2) by a separate Cloudflare Worker
       (restore-driver-worker/, a sibling to drive-backup-worker/) on a Cron Trigger every 5 minutes (chosen
       to bound idle Cloudflare KV usage -- see that Worker's wrangler.toml -- while still well within what
       "continues even unattended" requires), authenticated instead by a shared secret
       (RESTORE_AUTOMATION_TOKEN) since a cron has no browser session to present. Both call sites run the
       exact same server-side logic -- the cron caller isn't a lesser or different path, it's the SAME
       engine, which is what makes "closes the browser / loses internet / PC turns off" harmless: the cron
       keeps calling auto-tick regardless, and picks up from the job's own saved cursor every time.
     - A failed tick does not stop the job -- the job's progress fields are only ever saved AFTER a tick
       succeeds, so a failure simply leaves the cursor where it was and the very next tick (the wizard's own
       loop, or the next cron minute) retries the exact same spot. What happens next depends on WHAT failed
       (classifyError, near the top of this file): a status Google itself reports as transient -- out of
       quota, briefly overloaded, a timeout, a dropped connection -- backs the job off (1 min, 2, 4, 8...,
       capped at BACKOFF_MAX_MS) rather than hammering it every single minute, and auto-tick keeps trying,
       completely unattended, for as long as that keeps happening (see TEMP_ERROR_SAFETY_LIMIT for the
       last-resort ceiling). Anything else -- a status that means something is actually wrong, or a status
       Google has never been seen to return here -- counts toward AUTO_RETRY_LIMIT CONSECUTIVE failures,
       and once that's reached the job stops retrying on its own and moves to phase 'needs-recovery' --
       maintenance mode is deliberately left ON at that point (the database is safer half-restored-and-paused
       than half-restored-and-still-being-written-to by something that keeps failing for a real reason), and
       the wizard shows a plain "this needs you" panel with two choices: Resume (clears the failure count and
       lets auto-tick keep trying) or Roll back (the existing, separately-resumable rollback-tick machinery,
       which the cron also now drives). The actual Google error code/status/message behind any of this is
       kept (sanitized -- never credentials, never the raw response) on the job itself and in a small
       durable restoreErrorLog KV entry, both returned by the 'status' action, for troubleshooting.
     - Reopening the Logbook shows current progress to every signed-in user (not just the admin) because
       every tick also mirrors a small summary into config/restoreProgress, an ordinary Firestore doc read
       the same way config/maintenanceMode already is -- no admin-gated API call needed just to see "a
       restore is running, 812 of 1311 written".
     - ALL of the above assumes a failing tick gets the chance to throw and be classified. Found live
       (Dec 14, against the isolated test project, with a growing data set): an invocation can instead
       simply never finish -- cut off by the platform partway through, with no exception anywhere in this
       file ever seeing it -- which left the job silently re-renewing its own lock forever, looking exactly
       like healthy progress. STALL_TIMEOUT_MS / progressFingerprint (near runAutoTick) is the fix: if the
       job is found sitting at the identical cursor position it was at last time, for too long, that is
       itself treated as a (temporary) failure and fed through the same classify/backoff/escalate path as
       any other -- so "stuck with no error" becomes "backed off, visibly, with a reason" instead of
       "stuck forever, invisibly". PAGES_PER_TICK was also lowered at the same time, to keep each
       invocation's own synchronous work small regardless of how large the database grows, since that was
       the apparent trigger.
     - Found live (Dec 15, during a rollback test, against the isolated test project): even with the stall
       watchdog above, a backup-tick whose Firestore calls simply ran long -- not cut off, just slow, on the
       project's two largest collections -- could still let its lock expire and a SECOND invocation start
       before the first finished. Both invocations then appended their own copy of the same page of
       documents to the same eb:batch:<cid>:<n> KV key (a plain read-modify-write, not a compare-and-swap --
       see ebBatchAppend), producing a corrupted, duplicated batch that failed to parse (and so safely
       refused to be used) the next time it was read back during a restore or rollback. No live Firestore
       data was ever affected -- only this temporary staging copy -- and the corruption was always
       self-detecting (a missing separator at the duplication boundary always breaks JSON.parse), so this
       was a reliability/wasted-retry problem, not a silent-corruption one. Fixed by re-checking the lock in
       tickBackup immediately before its KV writes (after the slow Firestore calls, not just at the very end
       of runAutoTick as before) -- see the comment right above that check.

   ONE-TIME SETUP (do this once, in Cloudflare Pages > this project > Settings):
     1. Functions > KV namespace bindings > add: RESTORE_KV = the "RESTORE_KV" namespace (already created).
     2. Settings > Variables and Secrets > add a new Secret: RESTORE_MASTER_HASH
          Generate its value by running, on your OWN computer, never here:
            node generate-recovery-hash.js
          and pasting the single line it prints (starts with "pbkdf2-sha256$"). See RECOVERY.md, "Master
          Recovery Password", for the full walkthrough, and how to change or reset it later.
     3. Add a Secret: RESTORE_AUTOMATION_TOKEN -- any long random string, shared with restore-driver-worker
        (see that folder's wrangler.toml / README for the matching secret name there). This is what lets
        the Cron Worker call 'auto-tick' without a browser session. Treat it like a password.
     4. Add a Secret: RESTORE_PRODUCTION_ENABLED, set to the literal text "true" -- ONLY once the automatic
        engine above has been fully tested against the isolated test project (RESTORE_USE_TEST_PROJECT, see
        below). Left unset or anything else, every action that would start a NEW restore or rollback job
        against the real production project is refused with a clear message, even with a correct Master
        Recovery Password. This never blocks reading (diff/list-paths/status) or continuing an
        already-approved job, only STARTING a new one.
     5. Nothing else: this reuses the FIREBASE_SERVICE_ACCOUNT secret that's already set up for backups
        and password changes -- that key already has read/write access to the production database.
   Until RESTORE_KV and RESTORE_MASTER_HASH both exist, every action below fails closed with a clear
   message and changes nothing.

   TESTING, EXCLUSIVELY AGAINST THE ISOLATED TEST PROJECT: set the Secret RESTORE_USE_TEST_PROJECT to the
   literal text "true". While that's set, every data read/write below (admin-doc check excepted, see
   next paragraph) goes to RESTORE_FIREBASE_PROJECT_ID using the RESTORE_FIREBASE_SERVICE_ACCOUNT key --
   the SAME two secrets backup-restore.js already uses for its always-test-project restore drill, reused
   here rather than inventing new ones. A service account's credentials only work against its own project,
   which is what makes this safe: with RESTORE_USE_TEST_PROJECT unset (or anything other than "true"), every
   data operation uses FIREBASE_SERVICE_ACCOUNT against the real project, full stop, and the
   RESTORE_PRODUCTION_ENABLED gate above additionally refuses to even START a new job there until that
   secret says testing has passed. (A legacy escape hatch, RESTORE_TEST_TARGET_PROJECT_ID, is still honored
   if ever set directly, for backward compatibility, but RESTORE_USE_TEST_PROJECT + RESTORE_FIREBASE_PROJECT_ID
   is the normal way to point this at the test project without having to know or copy the test project's id
   into a second secret.)

   The one exception to all of the above is the admin check itself, which always reads production's own
   admins/ collection with FIREBASE_SERVICE_ACCOUNT, test mode or not -- that's read-only, and it's what
   proves the caller is really an admin. */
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
// Lowered from 6: a tick that lists this many pages in one invocation also JSON.stringifies and
// string-concatenates every document on those pages synchronously, in-memory, before its first await
// back out. On a big, growing collection (hundreds+ docs/page) that synchronous stretch alone can run
// long enough to risk the platform's own per-invocation execution ceiling -- which, unlike every other
// failure this file knows how to handle, cuts the invocation off with no exception for any catch block
// to see, so nothing gets recorded and the job just sits there looking "in progress" forever (see
// STALL_TIMEOUT_MS below, which exists purely to catch exactly that). Fewer pages per tick keeps each
// invocation's synchronous work small regardless of how large the database grows -- it just takes a few
// more (still cheap, still idle-free-while-backed-off) ticks to get through a big collection.
const PAGES_PER_TICK = 2;        // Firestore list pages per backup-tick / list-paths call
const AUTH_TTL_MS = 2 * 3600e3;  // a confirmed job's authorization is good for 2 hours of (resumable) work
const FAIL_LIMIT = 5;            // consecutive wrong recovery-password attempts allowed
const LOCKOUT_MS = 15 * 60e3;    // lockout once FAIL_LIMIT is reached
const EB_BATCH_SIZE = 25;        // emergency-backup (of the LIVE data) batch size -- see comment near ebBatchAppend
const RB_BATCH_SIZE = 25;        // uploaded restore-source batch size -- same reasoning, see rbBatchAppend
const UPLOAD_OPEN_TTL_SEC = 2 * 3600;   // an 'upload-start' session that's never finished auto-expires
// A finished upload needs to survive not just "a slow review+confirm" but the job's ENTIRE run, including
// however long it spends backing off through temporary failures (see BACKOFF_* / TEMP_ERROR_SAFETY_LIMIT --
// worst case, tens of hours). 7 days comfortably covers any realistic outage; the data is small (a handful
// of KV entries per collection) so the extra retention costs nothing on the free tier.
const UPLOAD_CLOSED_TTL_SEC = 7 * 24 * 3600;
const AUTO_RETRY_LIMIT = 5;      // consecutive PERMANENT-classified failed ticks before a job stops
                                  // retrying itself and asks a human (see "needs-recovery" above)
// A genuinely temporary failure (Google's end is briefly overloaded or out of quota, a timeout, a dropped
// connection) is handled completely differently from one that needs a human: instead of counting toward
// AUTO_RETRY_LIMIT, it backs off -- 1 min, 2, 4, 8... capped at BACKOFF_MAX_MS -- and the Cron Worker's
// otherwise-every-minute auto-tick simply no-ops (no Firestore calls at all, so it costs nothing) until
// that backoff window passes, then tries the exact same spot again. TEMP_ERROR_SAFETY_LIMIT is a last-resort
// ceiling in case something we classified as temporary turns out never to clear -- at the capped interval
// that is roughly a day of continuous failure, which is itself evidence something needs a human look.
const BACKOFF_BASE_MS = 60 * 1000;
const BACKOFF_MAX_MS = 30 * 60 * 1000;
const TEMP_ERROR_SAFETY_LIMIT = 50;
// Every failure mode above assumes a tick that fails gets the chance to throw, so runAutoTick's own
// catch block can classify it, back off, and -- eventually -- escalate to a human. That assumption can
// be wrong: a Cloudflare Worker invocation that runs too long (too much synchronous work, an upstream
// call that never settles, anything hitting the platform's own execution ceiling) is simply cut off
// with no exception raised anywhere in this file. Nothing gets recorded, nothing backs off, and the job
// just sits there -- its lock keeps getting silently renewed by the next attempt -- looking exactly like
// healthy, in-progress work to anyone checking 'status', indefinitely, no matter how long that goes on.
// This is a second, independent safety net for exactly that case, orthogonal to the error-classification
// one above: before attempting the next unit of work, compare the job's current position (see
// progressFingerprint) against the position it was sitting at last time this ran. If they match -- no
// invocation has managed to move it forward -- and they've matched for longer than STALL_TIMEOUT_MS,
// treat that itself as a (synthetic, isTimeout-tagged) temporary failure and feed it through the exact
// same recordTickFailure/backoff/escalation path as any other temporary failure, instead of trying the
// same likely-to-hang-again step again. This makes "silently stuck forever" structurally impossible: the
// job becomes visibly, honestly backed-off (or eventually needs-recovery) instead -- worst case, a human
// finds out within TEMP_ERROR_SAFETY_LIMIT cycles of backoff, same ceiling as every other temporary
// failure, not never.
const STALL_TIMEOUT_MS = 6 * 60 * 1000;

const json = (code, body) => new Response(JSON.stringify(body), { status: code, headers: { 'Content-Type': 'application/json' } });
// Every outbound call (Google OAuth, Firestore) goes through this instead of a bare fetch(), so a slow or
// stuck upstream fails with a clear, labeled error in a bounded time instead of hanging the whole request
// (and the resumable job it's part of) indefinitely.
const FETCH_TIMEOUT_MS = 15000;
async function fx(label, url, opts) {
  try {
    return await fetch(url, { ...opts, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (e) {
    const err = new Error(label + ' timed out or failed: ' + ((e && e.message) || e));
    err.isTimeout = true; // a dropped connection / timeout is always treated as temporary -- see classifyError
    throw err;
  }
}

// Keeps only a short, human-readable sentence -- never headers, never anything resembling a long opaque
// token/key, even though Google's own error bodies don't normally contain one. Defense in depth: this is
// the text that ends up persisted (job.lastErrorDetail, the restoreErrorLog) for troubleshooting, so it
// must never be able to leak a credential even if some future upstream error ever echoed one back.
function sanitizeErrMsg(s) {
  s = String(s == null ? '' : s).slice(0, 400);
  return s.replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]');
}
// Builds a structured error from a non-ok Firestore response: label stays the short code (job.lastError,
// unchanged shape from before) for backward compatibility; the Google-supplied code/status/message (just
// three short fields, never the raw body or headers) ride along on the error object for classifyError and
// the error log below.
function makeGError(label, r, j) {
  const g = (j && j.error) || {};
  const err = new Error(label);
  err.httpCode = r.status;
  err.gcode = g.code || r.status;
  err.gstatus = g.status || null;
  err.gmessage = sanitizeErrMsg(g.message || '');
  return err;
}
// Google/Firestore statuses that mean "this will very likely succeed again shortly" -- capacity, quota, or
// timing on Google's end, nothing wrong with the request or the data itself. Anything NOT recognized here
// is treated as needing a human (see classifyError) -- safer to under-trust an unfamiliar status than to
// keep retrying something that is actually broken and will never clear on its own.
const TEMP_GSTATUS = new Set(['RESOURCE_EXHAUSTED', 'UNAVAILABLE', 'DEADLINE_EXCEEDED', 'ABORTED', 'INTERNAL', 'CANCELLED']);
const TEMP_HTTP_CODES = new Set([429, 500, 502, 503, 504]);
function classifyError(e) {
  if (e && e.isLockContention) return 'lock'; // routine concurrent-caller contention, not a failure at all
  if (e && e.isTimeout) return 'temporary';
  const gstatus = e && e.gstatus;
  if (gstatus && TEMP_GSTATUS.has(gstatus)) return 'temporary';
  const httpCode = e && (e.httpCode || e.gcode);
  if (httpCode && TEMP_HTTP_CODES.has(Number(httpCode))) return 'temporary';
  return 'permanent'; // PERMISSION_DENIED, UNAUTHENTICATED, INVALID_ARGUMENT, NOT_FOUND, and anything unrecognized
}
// A short, capped, durable-across-jobs error history (separate from the job itself, which 'finish'/'cancel'
// clear) purely so an admin can see what actually went wrong even after a job finishes or is cleaned up --
// never more than 20 entries, never anything beyond the three sanitized Google fields plus which job/phase.
async function appendErrorLog(env, entry) {
  try {
    const kv = env.RESTORE_KV;
    const cur = (await kv.get('restoreErrorLog', { type: 'json' })) || [];
    cur.push(entry);
    while (cur.length > 20) cur.shift();
    await kv.put('restoreErrorLog', JSON.stringify(cur));
  } catch (e) { /* best-effort -- logging must never break the actual tick */ }
}
// Shared by runAutoTick's own catch AND the cron branch's token-exchange failure (which happens before a
// job object would otherwise see it) -- one place that decides temporary-vs-permanent, updates the job's
// backoff/retry-count fields accordingly, and records a sanitized entry for troubleshooting.
async function recordTickFailure(env, job, e) {
  const cls = classifyError(e);
  if (cls === 'lock') return { class: 'lock' };
  const detail = {
    httpCode: (e && e.httpCode) || null,
    gcode: (e && e.gcode) || null,
    gstatus: (e && e.gstatus) || null,
    gmessage: sanitizeErrMsg((e && (e.gmessage || e.message)) || String(e)),
  };
  job.lastErrorDetail = detail;
  job.lastErrorClass = cls;
  job.lastError = detail.gmessage || String((e && e.message) || e);
  job.lastErrorAt = new Date().toISOString();
  let escalated = false;
  if (cls === 'temporary') {
    job.tempErrorStreak = (job.tempErrorStreak || 0) + 1;
    const delay = Math.min(BACKOFF_BASE_MS * Math.pow(2, job.tempErrorStreak - 1), BACKOFF_MAX_MS);
    job.nextRetryAt = Date.now() + delay;
    if (job.tempErrorStreak >= TEMP_ERROR_SAFETY_LIMIT) {
      job.phaseBeforeRecovery = job.phase; job.phase = 'needs-recovery'; escalated = true;
    }
  } else {
    job.tempErrorStreak = 0; job.nextRetryAt = 0;
    job.consecutiveErrors = (job.consecutiveErrors || 0) + 1;
    if (job.consecutiveErrors >= AUTO_RETRY_LIMIT) {
      job.phaseBeforeRecovery = job.phase; job.phase = 'needs-recovery'; escalated = true;
    }
  }
  await appendErrorLog(env, { at: job.lastErrorAt, jobId: job.id, kind: job.kind, phase: job.phaseBeforeRecovery || job.phase, class: cls, detail, escalated });
  return { class: cls, escalated, detail };
}
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uText = (s) => b64u(new TextEncoder().encode(s));

// RESTORE_USE_TEST_PROJECT=true reuses RESTORE_FIREBASE_PROJECT_ID / RESTORE_FIREBASE_SERVICE_ACCOUNT --
// the same two secrets backup-restore.js's always-test-project restore drill already uses -- so testing
// this engine never requires learning or copying the test project's id into a brand new secret.
// RESTORE_TEST_TARGET_PROJECT_ID is kept only as a legacy direct override, for backward compatibility.
function targetProject(env) {
  if (String(env.RESTORE_USE_TEST_PROJECT || '').trim() === 'true') {
    const t = String(env.RESTORE_FIREBASE_PROJECT_ID || '').trim();
    if (t) return t;
  }
  const legacy = String(env.RESTORE_TEST_TARGET_PROJECT_ID || '').trim();
  if (legacy) return legacy;
  return PROD_PROJECT;
}
function usingTestProject(env) { return targetProject(env) !== PROD_PROJECT; }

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
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    // Google's OAuth2 token endpoint uses a different error shape ({error, error_description}) than
    // Firestore's ({error:{code,status,message}}) -- map the handful of error codes that mean "this key
    // itself is bad" (never going to succeed by retrying) to PERMISSION_DENIED; anything else (rate
    // limiting, a transient 5xx from Google's token service) is left unclassified-temporary by default.
    const badKey = j.error === 'invalid_grant' || j.error === 'invalid_client' || j.error === 'unauthorized_client';
    const err = new Error('oauth token exchange failed');
    err.httpCode = r.status;
    err.gstatus = badKey ? 'PERMISSION_DENIED' : (r.status >= 500 ? 'UNAVAILABLE' : null);
    err.gmessage = sanitizeErrMsg(j.error_description || j.error || '');
    throw err;
  }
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
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw makeGError(rest, r, j); }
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
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw makeGError('read:' + path, r, j); }
  return r.json();
}
async function deleteDoc(tok, path, targetProj) {
  const r = await fx('delete doc', 'https://firestore.googleapis.com/v1/projects/' + targetProj + '/databases/(default)/documents/' + path, { method: 'DELETE', headers: { Authorization: 'Bearer ' + tok } });
  if (!r.ok && r.status !== 404) { const j = await r.json().catch(() => ({})); throw makeGError('delete:' + path, r, j); }
}
async function listOnePage(tok, targetProj, collectionId, pageToken) {
  const u = new URL('https://firestore.googleapis.com/v1/projects/' + targetProj + '/databases/(default)/documents/' + encodeURIComponent(collectionId));
  u.searchParams.set('pageSize', '300');
  if (pageToken) u.searchParams.set('pageToken', pageToken);
  const r = await fx('list page:' + collectionId, u.toString(), { headers: { Authorization: 'Bearer ' + tok } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw makeGError('list:' + collectionId, r, j);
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
// one, but it closes the specific race that caused that corruption. It is also what makes it safe for BOTH
// the wizard's own polling loop AND the Cron Worker to call auto-tick around the same moment: whichever
// gets there first holds the lock for this tick, and the other's result is rejected via stillHoldsLock(),
// never double-applied.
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
    const e = httpError(409, 'Another step of this restore is still finishing. Wait a few seconds and try again.');
    e.isLockContention = true; // routine concurrent-caller overlap, not a real failure -- see classifyError
    throw e;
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

/* ---------- uploaded restore-source: the backup file the admin is restoring FROM, uploaded by the
   browser into RESTORE_KV BEFORE a job is created (so the job, once created, never again depends on the
   browser for document content). Same fixed-size-batch shape as the emergency backup above
   ('rb:batch:<uploadId>:<collectionId>:<batchIndex>'), plus a parallel, much smaller
   'rb:paths:<uploadId>:<collectionId>' (just the relative doc paths, not full content) used only for the
   optional orphan-deletion phase, which needs to know "is this live path present in the backup" without
   re-parsing every document's full content to find out. A manifest ('rb:meta:<uploadId>') tracks which
   collections have been uploaded so far and their counts; its 'status' is 'open' while the browser is
   still sending chunks and 'closed' once 'upload-finish' is called (only a 'closed' upload can be
   referenced by 'confirm'). Both the open and closed states carry a KV expirationTtl so an abandoned
   upload (the admin closed the wizard partway through picking a file) cleans itself up instead of sitting
   in RESTORE_KV forever. ---------- */
async function rbBatchAppend(env, uploadId, cid, batchIdx, text) {
  const key = 'rb:batch:' + uploadId + ':' + cid + ':' + batchIdx;
  const existing = (await env.RESTORE_KV.get(key)) || '';
  await env.RESTORE_KV.put(key, existing + text, { expirationTtl: UPLOAD_CLOSED_TTL_SEC });
}
async function rbBatchRead(env, uploadId, cid, batchIdx) {
  const raw = (await env.RESTORE_KV.get('rb:batch:' + uploadId + ':' + cid + ':' + batchIdx)) || '';
  return JSON.parse('[' + raw + ']');
}
async function rbPathsAppend(env, uploadId, cid, newPaths) {
  if (!newPaths.length) return;
  const key = 'rb:paths:' + uploadId + ':' + cid;
  const existing = (await env.RESTORE_KV.get(key, { type: 'json' })) || [];
  existing.push(...newPaths);
  await env.RESTORE_KV.put(key, JSON.stringify(existing), { expirationTtl: UPLOAD_CLOSED_TTL_SEC });
}
async function rbPathsRead(env, uploadId, cid) {
  return (await env.RESTORE_KV.get('rb:paths:' + uploadId + ':' + cid, { type: 'json' })) || [];
}
// The one gate every destructive (deleteOrphans) step goes through: for every collection this restore
// touches, the number of uploaded paths we can still read back must exactly match what was uploaded.
// Anything else -- zero (expired/never written), or a nonzero count that's merely short (a partially
// expired or corrupted entry) -- is treated identically: not safe to use as "what should survive",
// so nothing in that collection may be deleted. Used both once up front, before 'deleting' is ever
// entered, and again on every tick of the deleting phase itself (a long-running delete could, in an
// extreme case, still outlast the retained window).
async function validateSourceComplete(env, src) {
  const bad = [];
  for (const cid of src.collections) {
    const expected = (src.counts && src.counts[cid]) || 0;
    const have = (await rbPathsRead(env, src.uploadId, cid)).length;
    if (expected > 0 && have !== expected) bad.push(cid + ' (expected ' + expected + ', have ' + have + ')');
  }
  return { ok: bad.length === 0, bad };
}
async function rbMetaGet(env, uploadId) { return env.RESTORE_KV.get('rb:meta:' + uploadId, { type: 'json' }); }
async function rbMetaClear(env, source) {
  if (!source || !Array.isArray(source.collections)) return;
  for (const cid of source.collections) {
    const count = (source.counts && source.counts[cid]) || 0;
    const numBatches = Math.max(1, Math.ceil(count / RB_BATCH_SIZE));
    for (let b = 0; b < numBatches; b++) { try { await env.RESTORE_KV.delete('rb:batch:' + source.uploadId + ':' + cid + ':' + b); } catch (e) {} }
    try { await env.RESTORE_KV.delete('rb:paths:' + source.uploadId + ':' + cid); } catch (e) {}
  }
  try { await env.RESTORE_KV.delete('rb:meta:' + source.uploadId); } catch (e) {}
}

async function setMaintenance(tok, targetProj, on, jobId) {
  const url = 'https://firestore.googleapis.com/v1/projects/' + targetProj + '/databases/(default)/documents/config/maintenanceMode';
  await fx('set maintenance mode', url, { method: 'PATCH', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: toFs({ on, jobId: jobId || null, since: new Date().toISOString() }).mapValue.fields }) });
}

// Best-effort mirror of job progress into an ordinary Firestore doc every signed-in user's client already
// reads the same way it reads config/maintenanceMode (see index.html's onSnapshot listeners) -- this is
// how "reopening the Logbook displays current restoration progress" works without needing an admin-gated
// API call just to show a progress bar. Never allowed to fail the tick itself.
async function mirrorProgress(tok, targetProj, job) {
  try {
    const total = (job.source && job.source.total) || job.total || 0;
    const payload = {
      active: job.phase !== 'done',
      kind: job.kind,
      phase: job.phase,
      restored: job.restored || 0,
      total,
      deleted: job.deleted || 0,
      mismatched: (job.mismatched || []).length,
      failed: (job.failed || []).length,
      needsRecovery: job.phase === 'needs-recovery',
      lastError: job.lastError || null,
      updatedAt: new Date().toISOString(),
      jobId: job.id,
    };
    const fields = toFs(payload).mapValue.fields;
    const mask = Object.keys(fields).map((k) => 'updateMask.fieldPaths=' + encodeURIComponent(k)).join('&');
    const url = 'https://firestore.googleapis.com/v1/projects/' + targetProj + '/databases/(default)/documents/config/restoreProgress?' + mask;
    await fx('restore progress', url, { method: 'PATCH', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ fields }) });
  } catch (e) { /* best-effort -- a UI progress mirror must never fail the actual restore */ }
}
async function clearProgress(tok, targetProj) {
  try {
    const fields = toFs({ active: false, updatedAt: new Date().toISOString() }).mapValue.fields;
    const mask = Object.keys(fields).map((k) => 'updateMask.fieldPaths=' + encodeURIComponent(k)).join('&');
    const url = 'https://firestore.googleapis.com/v1/projects/' + targetProj + '/databases/(default)/documents/config/restoreProgress?' + mask;
    await fx('restore progress', url, { method: 'PATCH', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ fields }) });
  } catch (e) {}
}

/* ---------- the four tick functions. Each does ONE small bounded unit of work and mutates `job` in
   place; none of them acquire the lock, check the fence, or save the job themselves -- runAutoTick (and,
   for backward compatibility, the individual action handlers below) do that uniformly around whichever of
   these actually runs, so there is exactly one place that implements "only persist progress after a tick
   genuinely finishes". ---------- */

async function tickBackup(env, tok, targetProj, job, lockToken) {
  const kv = env.RESTORE_KV;
  const piecesByBatch = {};
  const push = (cid, batchIdx, text) => {
    const forCid = (piecesByBatch[cid] = piecesByBatch[cid] || {});
    (forCid[batchIdx] = forCid[batchIdx] || []).push(text);
  };
  if (job.ebCollections === null) {
    const oldMeta = await kv.get('emergencyBackupMeta', { type: 'json' });
    if (oldMeta) await ebClearAll(env, oldMeta);
    const ids = []; let pt;
    do {
      const r = await fx('list collections', 'https://firestore.googleapis.com/v1/projects/' + targetProj + '/databases/(default)/documents:listCollectionIds', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify(pt ? { pageSize: 300, pageToken: pt } : { pageSize: 300 }) });
      const j = await r.json().catch(() => ({})); if (!r.ok) throw makeGError('listCollectionIds', r, j); (j.collectionIds || []).forEach((id) => ids.push(id)); pt = j.nextPageToken;
    } while (pt);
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
  // The Firestore calls above (listOnePage, possibly several per tick) are the slow, variable-latency part
  // of this function -- slow enough that, under load, they can occasionally run long enough for this
  // invocation's lock to expire and a SECOND invocation to acquire it and start its own tick before this
  // one finishes. Both would then reach this point and both would append to eb:batch KV keys: the KV
  // append below is a plain read-modify-write (see ebBatchAppend's comment), not a compare-and-swap, so
  // two concurrent appends to the SAME batch key silently produce a corrupted (duplicated, comma-less)
  // value -- caught only later, as an unreadable batch, when that batch is eventually read back during a
  // restore or rollback (see RECOVERY.md / the Dec 15 incident this comment was added for). Re-checking the
  // lock HERE, immediately before the writes and after the slow network calls, shrinks the unsafe window
  // down to just the handful of fast KV operations below, instead of the whole Firestore round-trip --
  // if the lock was already lost by this point, skip the writes entirely and let the invocation that
  // actually still holds the lock be the only one to persist anything for this batch.
  if (lockToken && !(await stillHoldsLock(env, lockToken))) {
    const e = new Error('superseded');
    e.isSuperseded = true;
    throw e;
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
  return { done: job.phase === 'running', progress: job.ebTotal };
}

async function tickWrite(env, tok, targetProj, job) {
  const src = job.source;
  const cids = src.collections;
  let budget = BATCH_LIMIT;
  while (budget > 0 && job.wcursor.collIndex < cids.length) {
    const cid = cids[job.wcursor.collIndex];
    const totalInCol = (src.counts && src.counts[cid]) || 0;
    if (job.wcursor.offset >= totalInCol) { job.wcursor.collIndex++; job.wcursor.offset = 0; continue; }
    const batchIdx = Math.floor(job.wcursor.offset / RB_BATCH_SIZE);
    const batchStart = batchIdx * RB_BATCH_SIZE;
    const docsInBatch = await rbBatchRead(env, src.uploadId, cid, batchIdx);
    const expectedBatchSize = Math.min(RB_BATCH_SIZE, totalInCol - batchStart);
    if (docsInBatch.length !== expectedBatchSize) {
      // The uploaded source data for this batch is missing, expired, or short (a partial/corrupted entry)
      // -- there is nothing a retry can fix, so this must NOT be left to spin forever re-reading the same
      // incomplete batch, nor silently write fewer records than the backup actually contained. No
      // gstatus/httpCode is set, so classifyError treats this as permanent -- it escalates to needs-recovery
      // (re-uploading the backup is the only way forward).
      throw new Error('Restore source data for "' + cid + '" is missing or incomplete (expected ' + expectedBatchSize + ' records in this batch, have ' + docsInBatch.length + '). Start a new restore (re-upload the backup) to continue.');
    }
    while (budget > 0 && job.wcursor.offset < totalInCol && (job.wcursor.offset - batchStart) < docsInBatch.length) {
      const doc = docsInBatch[job.wcursor.offset - batchStart];
      try { const r = await putDoc(tok, doc, targetProj); job.restored++; if (r.verified) job.verified++; else job.mismatched.push(r.path); }
      catch (e) { job.failed.push(String((e && e.message) || e)); }
      job.wcursor.offset++; budget--;
    }
  }
  const doneWriting = job.wcursor.collIndex >= cids.length;
  if (doneWriting) {
    if (job.deleteOrphans && job.scope && job.scope.mode === 'full') {
      // One full, upfront check across every collection before the destructive phase is ever entered --
      // better to catch a problem here and stay in 'running' (nothing deleted yet) than to discover it
      // partway through deleting, by which point some collections would already have been cleaned up and
      // others not. See validateSourceComplete.
      const check = await validateSourceComplete(env, src);
      if (!check.ok) throw new Error('Cannot safely delete orphaned records -- restore source data is incomplete for: ' + check.bad.join(', ') + '. Start a new restore (re-upload the backup) to continue.');
      job.phase = 'deleting';
    } else {
      job.phase = 'done';
      await setMaintenance(tok, targetProj, false, null);
      await rbMetaClear(env, src);
    }
  }
  return { done: doneWriting, restored: job.restored, verified: job.verified, mismatched: job.mismatched.length, failed: job.failed.length, progress: job.wcursor.collIndex + '/' + cids.length };
}

async function tickDeleteOrphans(env, tok, targetProj, job) {
  const src = job.source;
  const cids = src.collections;
  let budget = BATCH_LIMIT;
  while (budget > 0 && job.delCursor.collIndex < cids.length) {
    const cid = cids[job.delCursor.collIndex];
    const srcPathsArr = await rbPathsRead(env, src.uploadId, cid);
    // Checked again on every tick, not just once up front (see validateSourceComplete at the 'deleting'
    // entry point): a long-running delete could in principle still outlast the retained window. Any
    // mismatch -- empty (expired/never written) OR merely short (partial loss/corruption) -- is treated
    // identically: not safe to treat as "what should survive", so nothing here gets deleted. This needs a
    // human (re-upload and restart), not a silent "delete everything that doesn't match."
    const expectedInCol = (src.counts && src.counts[cid]) || 0;
    if (expectedInCol > 0 && srcPathsArr.length !== expectedInCol) {
      throw new Error('Restore source data for "' + cid + '" is incomplete (expected ' + expectedInCol + ', have ' + srcPathsArr.length + ') -- refusing to delete its records. Start a new restore (re-upload the backup) to continue.');
    }
    const srcPaths = new Set(srcPathsArr);
    const page = await listOnePage(tok, targetProj, cid, job.delCursor.pageToken || undefined);
    for (const d of page.documents) {
      if (budget <= 0) break;
      let rest; try { rest = stripToRelativePath(d.name); } catch (e) { continue; }
      if (!srcPaths.has(rest)) {
        try { await deleteDoc(tok, rest, targetProj); job.deleted = (job.deleted || 0) + 1; }
        catch (e) { job.failed.push('delete:' + rest); }
        budget--;
      }
    }
    if (page.nextPageToken) { job.delCursor.pageToken = page.nextPageToken; }
    else { job.delCursor.collIndex++; job.delCursor.pageToken = null; }
  }
  const done = job.delCursor.collIndex >= cids.length;
  if (done) {
    job.phase = 'done';
    await setMaintenance(tok, targetProj, false, null);
    await rbMetaClear(env, src);
  }
  return { done, deleted: job.deleted || 0, progress: job.delCursor.collIndex + '/' + cids.length };
}

async function tickRollback(env, tok, targetProj, job) {
  const kv = env.RESTORE_KV;
  // The manifest just names the collections and their document counts (tiny, cheap to parse). Each
  // step reads and JSON.parses only the ONE small fixed-size batch ('eb:batch:<id>:<batchIndex>',
  // EB_BATCH_SIZE documents each) covering the current cursor offset -- never a whole collection and
  // never the whole backup. See the big comment above EB_BATCH_SIZE for why even a per-collection blob
  // wasn't small enough.
  const meta = (await kv.get('emergencyBackupMeta', { type: 'json' })) || {};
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
  if (done) { job.phase = 'done'; await setMaintenance(tok, targetProj, false, null); }
  return { done, restored: job.restored, verified: job.verified, mismatched: job.mismatched.length, failed: job.failed.length, progress: job.cursor.chunk + '/' + cids.length };
}

// A short string naming the exact unit of work a tick is about to attempt -- just the cursor fields the
// relevant tick function itself advances, nothing else. Two ticks with the same fingerprint mean no
// invocation has moved the job forward in between them; see STALL_TIMEOUT_MS above for why that matters.
function progressFingerprint(job) {
  if (job.kind === 'rollback') return 'rollback:' + job.cursor.chunk + ':' + job.cursor.offset;
  if (job.phase === 'backup') return 'backup:' + job.ebCollectionIndex + ':' + (job.ebPageToken || '');
  if (job.phase === 'running') return 'running:' + job.wcursor.collIndex + ':' + job.wcursor.offset;
  if (job.phase === 'deleting') return 'deleting:' + job.delCursor.collIndex + ':' + (job.delCursor.pageToken || '');
  return job.phase;
}

// The single entry point both the wizard's own polling AND the Cron Worker call. One call = one small,
// bounded unit of work on whichever job is currently active (this is a single-admin tool -- only one
// restore or rollback is ever in flight at a time, so there's nothing to disambiguate by caller). A
// transient failure here is deliberately NOT escalated to the human on the first, second, third, or
// fourth try -- job.consecutiveErrors only crosses AUTO_RETRY_LIMIT after that many IN A ROW, and any
// intervening success resets it to zero, so a flaky connection that clears up on its own never bothers
// anyone.
async function runAutoTick(env, tok, targetProj, job) {
  if (!job) return { idle: true };
  if (job.phase === 'done' || job.phase === 'needs-recovery') return { idle: true, phase: job.phase };
  // Backing off from a temporary failure: no-op, no Firestore calls at all, until the window passes -- see
  // the BACKOFF_* comment above. The Cron Worker still calls on its regular schedule; most of those calls now cost
  // nothing while a backoff is in effect.
  if (job.nextRetryAt && Date.now() < job.nextRetryAt) return { idle: true, phase: job.phase, backoffUntil: job.nextRetryAt };
  let lockToken;
  try { lockToken = await acquireLock(env, job); }
  catch (e) { return { idle: true, lockBusy: true }; } // another caller is mid-tick right now; routine, nothing to record
  let result;
  try {
    // See STALL_TIMEOUT_MS: if the step we're about to attempt is the exact same one the job was
    // already sitting at, and it's been that way too long, a previous attempt almost certainly got cut
    // off without ever reaching a catch block -- treat that as a temporary failure now rather than
    // attempting (and risking another silent cutoff on) the same step again.
    const fp = progressFingerprint(job);
    if (job.stallFingerprint === fp && job.stallSince && (Date.now() - job.stallSince) >= STALL_TIMEOUT_MS) {
      const stuckErr = new Error('This step has not completed in over ' + Math.round(STALL_TIMEOUT_MS / 60000) + ' minutes across repeated attempts -- a previous attempt was likely cut short before it could record why. Treating this as temporary and backing off.');
      stuckErr.isTimeout = true;
      throw stuckErr;
    }
    if (job.stallFingerprint !== fp) { job.stallFingerprint = fp; job.stallSince = Date.now(); }
    if (job.kind === 'rollback') result = await tickRollback(env, tok, targetProj, job);
    else if (job.phase === 'backup') result = await tickBackup(env, tok, targetProj, job, lockToken);
    else if (job.phase === 'running') result = await tickWrite(env, tok, targetProj, job);
    else if (job.phase === 'deleting') result = await tickDeleteOrphans(env, tok, targetProj, job);
    else result = { done: true };
    job.consecutiveErrors = 0; job.tempErrorStreak = 0; job.nextRetryAt = 0;
    job.lastError = null; job.lastErrorDetail = null; job.lastErrorClass = null;
  } catch (e) {
    // A lock lost mid-tick (see tickBackup's own comment on this) is routine concurrent-caller overlap,
    // exactly like the lockBusy case above on acquiring -- not a real failure, so it must NOT count toward
    // consecutiveErrors/tempErrorStreak or appear in the durable error log alongside actual failures.
    if (e && e.isSuperseded) return { idle: true, superseded: true };
    const outcome = await recordTickFailure(env, job, e);
    if (!(await stillHoldsLock(env, lockToken))) return { error: 'superseded' };
    job.lockedUntil = 0; job.lockToken = null;
    await saveJob(env, job);
    await mirrorProgress(tok, targetProj, job);
    return { error: job.lastError, class: outcome.class, consecutiveErrors: job.consecutiveErrors, tempErrorStreak: job.tempErrorStreak, escalated: !!outcome.escalated, nextRetryAt: job.nextRetryAt || null };
  }
  if (!(await stillHoldsLock(env, lockToken))) return { error: 'superseded' };
  job.lockedUntil = 0; job.lockToken = null;
  await saveJob(env, job);
  if (job.phase === 'done') await clearProgress(tok, targetProj); else await mirrorProgress(tok, targetProj, job);
  return result;
}

export async function onRequestPost({ request, env }) {
  const kv = env.RESTORE_KV;
  if (!kv) return json(500, { error: 'Restore is not set up yet: add the RESTORE_KV namespace binding in Cloudflare Pages > Settings > Functions.' });
  let body = {};
  try { body = await request.json(); } catch (e) { return json(400, { error: 'Bad request.' }); }
  const action = String(body.action || '');

  // ---- Cron-driven automatic continuation: a shared secret instead of a browser session. This is the
  // ONLY action reachable this way, and it never bypasses the Master Recovery Password -- that gate
  // already happened when a human created the job via 'confirm'/'rollback-confirm'. This branch only
  // continues a job someone already authorized, exactly like a human clicking "Continue now" would. If
  // the header doesn't match (or the secret isn't configured yet), execution falls through to the normal
  // admin-authenticated path below, so a plain browser call to 'auto-tick' still works as before.
  if (action === 'auto-tick') {
    const given = String(request.headers.get('X-Restore-Automation-Token') || '');
    if (env.RESTORE_AUTOMATION_TOKEN && given && given === env.RESTORE_AUTOMATION_TOKEN) {
      try {
        const targetProj = targetProject(env);
        const job = await loadJob(env);
        if (!job) return json(200, { idle: true });
        if (job.phase === 'done' || job.phase === 'needs-recovery') return json(200, { idle: true, phase: job.phase });
        // Same backoff gate as runAutoTick, checked here too so a pending backoff skips even minting an
        // OAuth token -- the cheapest possible no-op for the common "still waiting it out" case.
        if (job.nextRetryAt && Date.now() < job.nextRetryAt) return json(200, { idle: true, phase: job.phase, backoffUntil: job.nextRetryAt });
        let tok;
        try {
          if (usingTestProject(env)) tok = await accessToken(env, readSA(env.RESTORE_FIREBASE_SERVICE_ACCOUNT));
          else tok = await accessToken(env, readSA(env.FIREBASE_SERVICE_ACCOUNT));
        } catch (e) {
          // The token exchange itself failed -- route it through the same classifier/backoff machinery as
          // any other tick failure, rather than silently dropping it (the old behavior: this returned a
          // bare 500 with no job state touched at all, so a bad/rate-limited token exchange retried blindly
          // every single minute with zero visibility and zero backoff).
          const outcome = await recordTickFailure(env, job, e);
          await saveJob(env, job);
          return json(200, { error: job.lastError, class: outcome.class, escalated: !!outcome.escalated, nextRetryAt: job.nextRetryAt || null });
        }
        const result = await runAutoTick(env, tok, targetProj, job);
        return json(200, result);
      } catch (e) { return json(500, { error: (e && e.message) || 'Server error.' }); }
    }
  }

  let prodSa;
  try { prodSa = readSA(env.FIREBASE_SERVICE_ACCOUNT); } catch (e) { return json(500, { error: 'Server setup missing: add FIREBASE_SERVICE_ACCOUNT in Cloudflare Pages.' }); }
  const idToken = String(request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  let uid;
  try { uid = await whoAmI(idToken); } catch (e) { return json(401, { error: 'Not signed in.' }); }
  let prodTok;
  try { prodTok = await accessToken(env, prodSa); } catch (e) { return json(500, { error: 'Server setup wrong: the FIREBASE_SERVICE_ACCOUNT key was refused.' }); }
  // The admin check always reads production's own admins/ doc, test mode or not -- read-only, and it's
  // what proves the caller is really an admin in the first place.
  try { if (!(await isAdminDoc(uid, prodTok))) return json(403, { error: 'Only the admin can use Production Restore.' }); } catch (e) { return json(500, { error: 'Could not check the admin.' }); }

  const targetProj = targetProject(env);
  // Every ACTUAL data operation below uses this token instead. Normally it's the same production key
  // (prodTok); only while RESTORE_USE_TEST_PROJECT (or the legacy RESTORE_TEST_TARGET_PROJECT_ID) points
  // elsewhere does it switch to the test project's own service account -- a production key simply has no
  // IAM permissions on a different project, so without this, "testing" would just fail with
  // permission-denied rather than risk touching production, but it also wouldn't test anything.
  let tok = prodTok;
  if (usingTestProject(env)) {
    let testSa;
    try { testSa = readSA(env.RESTORE_FIREBASE_SERVICE_ACCOUNT); } catch (e) { return json(500, { error: 'RESTORE_USE_TEST_PROJECT is set but RESTORE_FIREBASE_SERVICE_ACCOUNT is missing or invalid.' }); }
    try { tok = await accessToken(env, testSa); } catch (e) { return json(500, { error: 'The RESTORE_FIREBASE_SERVICE_ACCOUNT key was refused.' }); }
  }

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

    if (action === 'upload-start') {
      const uploadId = crypto.randomUUID();
      await kv.put('rb:meta:' + uploadId, JSON.stringify({ status: 'open', collections: [], counts: {}, total: 0, createdAt: new Date().toISOString() }), { expirationTtl: UPLOAD_OPEN_TTL_SEC });
      return json(200, { uploadId });
    }

    if (action === 'upload-chunk') {
      const uploadId = String(body.uploadId || ''); const cid = String(body.collectionId || '');
      if (!uploadId || !cid) return json(400, { error: 'Missing uploadId/collectionId.' });
      const meta = await rbMetaGet(env, uploadId);
      if (!meta || meta.status !== 'open') return json(409, { error: 'That upload session is not open. Start the restore again from step 1.' });
      const docs = Array.isArray(body.docs) ? body.docs : [];
      if (!docs.length) return json(200, { ok: true, count: meta.counts[cid] || 0 });
      if (meta.collections.indexOf(cid) < 0) meta.collections.push(cid);
      let idx = meta.counts[cid] || 0;
      const piecesByBatch = {}; const paths = [];
      for (const doc of docs) {
        const batchIdx = Math.floor(idx / RB_BATCH_SIZE), posInBatch = idx % RB_BATCH_SIZE;
        (piecesByBatch[batchIdx] = piecesByBatch[batchIdx] || []).push((posInBatch > 0 ? ',' : '') + JSON.stringify(doc));
        try { paths.push(stripToRelativePath(doc.name)); } catch (e) {}
        idx++; meta.total++;
      }
      for (const batchIdx of Object.keys(piecesByBatch)) await rbBatchAppend(env, uploadId, cid, batchIdx, piecesByBatch[batchIdx].join(''));
      meta.counts[cid] = idx;
      await rbPathsAppend(env, uploadId, cid, paths);
      await kv.put('rb:meta:' + uploadId, JSON.stringify(meta), { expirationTtl: UPLOAD_OPEN_TTL_SEC });
      return json(200, { ok: true, count: idx });
    }

    if (action === 'upload-finish') {
      const uploadId = String(body.uploadId || '');
      const meta = await rbMetaGet(env, uploadId);
      if (!meta) return json(409, { error: 'Unknown or expired upload. Start the restore again from step 1.' });
      meta.status = 'closed';
      await kv.put('rb:meta:' + uploadId, JSON.stringify(meta), { expirationTtl: UPLOAD_CLOSED_TTL_SEC });
      return json(200, { ok: true, total: meta.total, collections: meta.collections });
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

      // Starting a NEW job that will write to the real production project is refused until testing has
      // explicitly been signed off (RESTORE_PRODUCTION_ENABLED="true"). This never blocks read-only
      // actions (diff/list-paths/status) or continuing/cancelling a job that already exists, only
      // STARTING one -- and it has no effect at all while RESTORE_USE_TEST_PROJECT points this whole file
      // at the isolated test project instead.
      if (!usingTestProject(env) && String(env.RESTORE_PRODUCTION_ENABLED || '').trim() !== 'true') {
        return json(403, { error: 'Production restoration is temporarily disabled while the automatic restore engine is being validated against the isolated test project. It will stay disabled until that testing is reported as passed and RESTORE_PRODUCTION_ENABLED is explicitly turned on.' });
      }

      if (action === 'rollback-confirm') {
        const meta = await kv.get('emergencyBackupMeta', { type: 'json' });
        if (!meta) return json(409, { error: 'There is no emergency backup to roll back to yet (one is taken automatically at the start of every restore).' });
        const job = { id: crypto.randomUUID(), kind: 'rollback', phase: 'running', authToken: crypto.randomUUID(), authExpiresAt: Date.now() + AUTH_TTL_MS,
          createdAt: new Date().toISOString(), createdBy: uid, cursor: { chunk: 0, offset: 0 }, restored: 0, verified: 0, mismatched: [], failed: [], total: meta.totalDocuments || 0,
          consecutiveErrors: 0, lastError: null, stallFingerprint: null, stallSince: 0 };
        await saveJob(env, job);
        await setMaintenance(tok, targetProj, true, job.id);
        await mirrorProgress(tok, targetProj, job);
        return json(200, { jobId: job.id, authToken: job.authToken, total: job.total });
      }

      const uploadId = String(body.uploadId || '');
      if (!uploadId) return json(400, { error: 'Missing uploadId -- upload the backup file to the server first (see RECOVERY.md).' });
      const meta = await rbMetaGet(env, uploadId);
      if (!meta || meta.status !== 'closed') return json(409, { error: 'That upload is not ready yet. Re-select the backup file and try again.' });

      const scope = (body.scope && typeof body.scope === 'object') ? body.scope : { mode: 'selective', collections: [] };
      const deleteOrphans = !!body.deleteOrphans && scope.mode === 'full'; // disabled by default; only meaningful for a full restore
      const sourceCollections = scope.mode === 'full' ? meta.collections.slice() : scope.collections.filter((c) => meta.collections.indexOf(c) >= 0);
      const sourceCounts = {}; let sourceTotal = 0;
      for (const cid of sourceCollections) { sourceCounts[cid] = meta.counts[cid] || 0; sourceTotal += sourceCounts[cid]; }

      const job = { id: crypto.randomUUID(), kind: 'restore', phase: 'backup', authToken: crypto.randomUUID(), authExpiresAt: Date.now() + AUTH_TTL_MS,
        createdAt: new Date().toISOString(), createdBy: uid, scope, deleteOrphans,
        source: { uploadId, collections: sourceCollections, counts: sourceCounts, total: sourceTotal },
        ebCollections: null, ebCollectionIndex: 0, ebPageToken: null, ebCounts: {}, ebTotal: 0,
        wcursor: { collIndex: 0, offset: 0 }, delCursor: { collIndex: 0, pageToken: null },
        restored: 0, verified: 0, mismatched: [], failed: [], deleted: 0,
        consecutiveErrors: 0, lastError: null, stallFingerprint: null, stallSince: 0 };
      await saveJob(env, job);
      await mirrorProgress(tok, targetProj, job);
      return json(200, { jobId: job.id, authToken: job.authToken, total: sourceTotal });
    }

    if (action === 'status') {
      const job = await loadJob(env);
      // Durable across jobs (not cleared by finish/cancel) purely so an admin can see what actually went
      // wrong even after a job finishes or is cleaned up -- see appendErrorLog.
      let errorLog = [];
      try { errorLog = (await kv.get('restoreErrorLog', { type: 'json' })) || []; } catch (e) { /* best-effort */ }
      // Read-only, for the Backup & Restore page to show at a glance -- no restore logic depends on this
      // value being surfaced; the actual kill switch (see the 'confirm' action) checks the env var directly.
      const productionRestoreEnabled = String(env.RESTORE_PRODUCTION_ENABLED || '').trim() === 'true';
      if (!job) return json(200, { job: null, errorLog, productionRestoreEnabled });
      const { authToken, ...safe } = job; // eslint-disable-line no-unused-vars
      return json(200, { job: safe, errorLog, productionRestoreEnabled });
    }

    // Kept for backward compatibility / a manual "do this one step now" nudge from the wizard while it's
    // open -- the normal path going forward is 'auto-tick', which does this same step automatically
    // (driven by the Cron Worker) whether or not anyone has the wizard open at all.
    if (action === 'backup-tick') {
      const job = await loadJob(env); requireJob(job, body.jobId, body.authToken);
      if (job.kind !== 'restore' || job.phase !== 'backup') return json(200, { done: true, progress: job.ebTotal });
      const lockToken = await acquireLock(env, job);
      let result;
      try { result = await tickBackup(env, tok, targetProj, job); }
      catch (e) { throw e; }
      if (!(await stillHoldsLock(env, lockToken))) return json(409, { error: 'This step took too long and was superseded by a newer attempt; its results were discarded rather than risk corrupting the backup.' });
      job.lockedUntil = 0; job.lockToken = null;
      await saveJob(env, job);
      await mirrorProgress(tok, targetProj, job);
      return json(200, result);
    }

    // The engine's main entry point -- see runAutoTick's comment above. Reachable here with a normal
    // admin+job session (the wizard calls this in a loop while it's open); the Cron Worker reaches the
    // same code through the shared-secret branch near the top of this function instead.
    if (action === 'auto-tick') {
      const job = await loadJob(env); requireJob(job, body.jobId, body.authToken);
      const result = await runAutoTick(env, tok, targetProj, job);
      return json(200, result);
    }

    // A human telling a 'needs-recovery' job to keep trying after looking into (or simply waiting out)
    // whatever was failing. Clears the failure count; does NOT require the Master Recovery Password again
    // -- that already happened when this job was first created, and resuming an already-authorized job is
    // not the same as starting a new one. Deliberately does NOT require the job's own authToken (unlike
    // every tick-type action above): that token only ever lived in the one browser tab that ran the
    // original wizard, and a job stuck in 'needs-recovery' may well be noticed from a DIFFERENT device or
    // a freshly reloaded page with no memory of it. Being signed in as the admin (already checked above,
    // same as every other admin action in this app) is enough to say "try again".
    if (action === 'resume') {
      const job = await loadJob(env);
      if (!job) return json(409, { error: 'No restore is in progress.' });
      if (body.jobId && job.id !== body.jobId) return json(409, { error: 'That restore is no longer the active one.' });
      if (job.phase !== 'needs-recovery') return json(409, { error: 'This job is not waiting for recovery.' });
      job.phase = job.phaseBeforeRecovery || 'running';
      job.phaseBeforeRecovery = null;
      job.consecutiveErrors = 0; job.tempErrorStreak = 0; job.nextRetryAt = 0;
      job.lastError = null; job.lastErrorDetail = null; job.lastErrorClass = null;
      // A fresh slate for the stall watchdog too -- otherwise a resume lands right back on the exact
      // position it was already stuck at, with a long-stale stallSince, and could re-trip the stall
      // check on the very next tick instead of giving the resumed job a real attempt.
      job.stallFingerprint = null; job.stallSince = 0;
      await saveJob(env, job);
      await mirrorProgress(tok, targetProj, job);
      return json(200, { ok: true, phase: job.phase });
    }

    // Kept for backward compatibility; auto-tick (and the Cron Worker behind it) now drives this
    // automatically, but the wizard can still call it directly for an immediate nudge while open.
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
      const result = await tickRollback(env, tok, targetProj, job);
      if (!(await stillHoldsLock(env, lockToken))) {
        return json(409, { error: 'This step took too long and was superseded by a newer attempt; its results were discarded rather than risk double-counting.' });
      }
      job.lockedUntil = 0; job.lockToken = null;
      await saveJob(env, job);
      if (job.phase === 'done') await clearProgress(tok, targetProj); else await mirrorProgress(tok, targetProj, job);
      return json(200, result);
    }

    if (action === 'delete') {
      const job = await loadJob(env); requireJob(job, body.jobId, body.authToken);
      if (job.phase !== 'running' && job.phase !== 'deleting') return json(409, { error: 'This restore is not ready to delete yet.' });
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
      await clearProgress(tok, targetProj);
      if (job.source) await rbMetaClear(env, job.source);
      return json(200, { ok: true, restored: job.restored, verified: job.verified, mismatched: job.mismatched.length, failed: job.failed.length, deleted: job.deleted || 0 });
    }

    if (action === 'cancel') {
      const job = await loadJob(env);
      if (job && job.id === body.jobId) {
        await setMaintenance(tok, targetProj, false, null);
        await clearProgress(tok, targetProj);
        if (job.kind === 'restore' && job.source) await rbMetaClear(env, job.source);
        await clearJob(env);
      }
      return json(200, { ok: true });
    }

    return json(400, { error: 'Unknown action.' });
  } catch (e) {
    const code = (e && e.httpCode) || 500;
    return json(code, { error: (e && e.message) || 'Server error.' });
  }
}
export async function onRequest() { return json(405, { error: 'Use POST.' }); }
