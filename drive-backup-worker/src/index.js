/* Twin Gulf Logbook — automatic nightly Firestore backup to Google Drive.

   Runs on a Cloudflare Cron Trigger, entirely independent of: the admin's PC, any browser
   window, and any Claude account or subscription. It is a SEPARATE Cloudflare Worker from the
   twingulf-logbook Pages project (Cron Triggers aren't available on Pages Functions), deployed
   and configured by hand through the Cloudflare dashboard — see RECOVERY.md.

   WHY IT'S BUILT THIS WAY (one tick = one small unit of work):
   The manual backup button (functions/api/backup-export.js) once tried to build the *entire*
   backup inside a single request and started failing once the database passed ~2,500 documents
   ("Worker exceeded resource limits"). The fix there was to fetch one Firestore page per
   request and let the caller (the browser) assemble the pieces. A Cron Trigger has no browser
   to do that assembling, so this Worker does the equivalent itself, across many small
   invocations ("ticks"), using Workers KV as the only thing that needs to survive between
   ticks:
     - Each tick reads a *few* Firestore pages (same 300-doc pages, same REST calls) and appends
       the resulting JSON text as a plain string to a KV-held buffer. This is cheap: assembling
       already-serialized text is nothing like the CPU spike that came from building one giant
       nested object and JSON.stringify-ing all of it at once.
     - Only once every collection has been fully paged through does a tick do the one "big" bit
       of work: a single upload of the complete, by-then-fully-assembled JSON text to Google
       Drive. That upload is I/O-bound (Workers CPU-time billing doesn't count time spent
       waiting on a fetch() to come back), so it does not trip the same CPU limit either, even
       though the file itself can be many megabytes.
     - Progress (which collection/page is next, the running counts, which KV buffer chunk is
       currently being appended to) lives in one KV key ("job"), so if the Worker's isolate is
       recycled mid-backup, the very next tick picks up exactly where the last one left off.

   The resulting file is the SAME JSON shape the manual "Download backup now" button and the
   existing restore machinery already use — { project, takenAt, counts, totalDocuments,
   collections: { id: [...docs] } } — so Drive-based restore (once built) can reuse the existing
   restore logic unchanged; this Worker doesn't need to invent a new backup format.

   GFS RETENTION:
   Three folders under "Twin Gulf Logbook Backups" in the connected Google Drive: Daily/,
   Monthly/, Annual/. Every successful nightly backup lands in Daily/. If that day is the 1st of
   the month, the same file is also copied into Monthly/; if it's Jan 1st, it's also copied into
   Annual/. Each folder is cleaned up independently (Daily/ keeps the newest 30, Monthly/ the
   newest 12, Annual/ is never cleaned), and cleanup only runs AFTER the new file has been verified
   — so a failed or partial backup can never cause a good one to be deleted, and the newest
   successful backup (by construction, always inside the kept set) is never among the ones removed.

   INTEGRITY CHECK: verification is by actual content, not just file size. Before uploading, the
   Worker hashes the assembled backup text with SHA-256. After uploading, it re-downloads the file
   Drive now holds and hashes THAT, comparing the two digests — this catches any corruption in the
   upload itself that a size-only check would miss (a corrupted file can easily have the same byte
   count as the original). Only once that checksum matches does cleanup of older backups proceed.

   NOTIFICATIONS: a failure or a recovery is written as one admin-only doc in the Firestore
   `backupNotifications` collection (type failure/recovery, with date, file size, document count,
   checksum, or the error), which the admin panel shows as an unread-counted list — see
   notifyOutcome() below. A routine successful run (nothing was previously failing) does NOT create a
   notification, to keep the bell quiet on healthy nights — the admin panel's status card and 26-hour
   stale-backup banner still show current status at a glance. A run is only skipped from notifying
   when it's an exact repeat of the previous run's outcome (same date, same error text), so an hourly
   retry of one ongoing failure doesn't flood the admin with duplicates, while a genuinely new failure
   or a recovery still gets its own notification. */

const FIRESTORE_PROJECT = 'twingulf-logbook-a06fa';
const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';

const ROOT_FOLDER_NAME = 'Twin Gulf Logbook Backups';
const DAILY_KEEP = 30;
const MONTHLY_KEEP = 12;

const PAGES_PER_TICK = 6;      // Firestore pages fetched before a tick saves state and returns
const TICK_BUDGET_MS = 15000;  // wall-clock safety valve within a tick (mostly I/O wait, not CPU)
const RETRY_COOLDOWN_MS = 60 * 60 * 1000; // after an error, wait this long before trying again

const json = (code, body) => new Response(JSON.stringify(body, null, 2), { status: code, headers: { 'Content-Type': 'application/json' } });
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uText = (s) => b64u(new TextEncoder().encode(s));

/* Used to verify backup integrity by actual content, not just reported file size (see finalizeJob). */
async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* ---------- Firestore (service account) — same pattern as functions/api/backup-export.js ---------- */

function readServiceAccount(env) {
  let raw = env.FIREBASE_SERVICE_ACCOUNT || '';
  if (raw && raw.trim()[0] !== '{') raw = atob(raw.trim());
  return JSON.parse(raw);
}

let cachedFsToken = null, cachedFsExpiry = 0;
async function firestoreToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (cachedFsToken && now < cachedFsExpiry - 60) return cachedFsToken;
  const sa = readServiceAccount(env);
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
  if (!r.ok || !j.access_token) throw new Error('firestore-token');
  cachedFsToken = j.access_token;
  cachedFsExpiry = now + (Number(j.expires_in) || 3600);
  return cachedFsToken;
}

async function listCollectionIds(tok) {
  const ids = []; let pageToken;
  do {
    const r = await fetch('https://firestore.googleapis.com/v1/projects/' + FIRESTORE_PROJECT + '/databases/(default)/documents:listCollectionIds', {
      method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
      body: JSON.stringify(pageToken ? { pageSize: 300, pageToken } : { pageSize: 300 })
    });
    const j = await r.json(); if (!r.ok) throw new Error('listCollectionIds');
    (j.collectionIds || []).forEach((id) => ids.push(id));
    pageToken = j.nextPageToken;
  } while (pageToken);
  return ids;
}

async function listOnePage(tok, collectionId, pageToken) {
  const u = new URL('https://firestore.googleapis.com/v1/projects/' + FIRESTORE_PROJECT + '/databases/(default)/documents/' + encodeURIComponent(collectionId));
  u.searchParams.set('pageSize', '300');
  if (pageToken) u.searchParams.set('pageToken', pageToken);
  const r = await fetch(u.toString(), { headers: { Authorization: 'Bearer ' + tok } });
  const j = await r.json(); if (!r.ok) throw new Error('list:' + collectionId);
  return { documents: j.documents || [], nextPageToken: j.nextPageToken || null };
}

function fsVal(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  return { stringValue: String(v) };
}

/* Best-effort status write to a plain Firestore doc the admin panel can read while signed in
   (no new client-facing secret needed) — a failure here must never fail the backup itself. */
async function writeStatus(tok, fields) {
  try {
    const names = Object.keys(fields);
    const mask = names.map((n) => 'updateMask.fieldPaths=' + encodeURIComponent(n)).join('&');
    const body = { fields: {} };
    for (const k of names) body.fields[k] = fsVal(fields[k]);
    const url = 'https://firestore.googleapis.com/v1/projects/' + FIRESTORE_PROJECT + '/databases/(default)/documents/config/driveBackupStatus?' + mask;
    await fetch(url, { method: 'PATCH', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch (e) { /* status reporting is best-effort */ }
}

/* Turns one Firestore REST document's typed `fields` back into a plain object — just enough to read
   back the few flat scalar fields this Worker itself ever writes (see fsVal above). */
function unwrapFields(fields) {
  const out = {};
  for (const k in fields || {}) {
    const v = fields[k];
    if (v && 'stringValue' in v) out[k] = v.stringValue;
    else if (v && 'integerValue' in v) out[k] = Number(v.integerValue);
    else if (v && 'doubleValue' in v) out[k] = v.doubleValue;
    else if (v && 'booleanValue' in v) out[k] = v.booleanValue;
    else out[k] = null;
  }
  return out;
}

/* Reads the status doc as it stood BEFORE this run's writeStatus() call, so a notification can tell
   whether this run is a fresh problem, a repeat of the same one, or a recovery from a prior failure.
   Best-effort: if this fails for any reason, callers treat it as "no prior status known". */
async function readStatusDoc(tok) {
  try {
    const url = 'https://firestore.googleapis.com/v1/projects/' + FIRESTORE_PROJECT + '/databases/(default)/documents/config/driveBackupStatus';
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + tok } });
    if (!r.ok) return null;
    const j = await r.json();
    return unwrapFields(j.fields);
  } catch (e) {
    return null;
  }
}

/* Admin-only notification feed (Setup → Plant reads this collection). One doc per DISTINCT backup
   outcome — see the dedupeKey callers compute, which is what keeps a multi-day failure (retried
   hourly) from flooding the admin with repeats of the same notification, while still raising a fresh
   one the moment the outcome actually changes (a new error, or recovery, or the next day's success). */
async function addNotification(tok, fields) {
  try {
    const body = { fields: {} };
    for (const k in fields) body.fields[k] = fsVal(fields[k]);
    const url = 'https://firestore.googleapis.com/v1/projects/' + FIRESTORE_PROJECT + '/databases/(default)/documents/backupNotifications';
    await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch (e) { /* notifications are best-effort, like status reporting above */ }
}

/* Writes a notification for this run's outcome, unless it is an exact repeat of the last one recorded
   (same dedupeKey) — then only the status doc's timestamps move, not a new notification. Returns the
   dedupeKey so the caller can fold it into the same writeStatus() call.

   Routine successes (a normal night, nothing was previously failing) do NOT get a notification — only
   a failure or a recovery does. This keeps the admin's bell quiet on healthy nights; the dashboard's
   26-hour banner and the status card are still there to show a backup is current. The dedupeKey is
   still computed and returned on a routine success so a later genuine change (failure, or the next
   day's success right after a failure) is still correctly detected as new. */
async function notifyOutcome(fsTok, { ok, dateLabel, error, fileName, sizeBytes, sha256, totalDocuments }) {
  const dedupeKey = dateLabel + '|' + (ok ? 'ok' : 'err:' + error);
  const prev = await readStatusDoc(fsTok);
  if (prev && prev.driveBackupLastNotifDedupe === dedupeKey) return dedupeKey; // identical to the last notification — skip
  const wasFailing = !!prev && prev.driveBackupOk === false;
  const type = ok ? (wasFailing ? 'recovery' : 'success') : 'failure';
  if (type === 'success') return dedupeKey; // routine, healthy night — no notification
  await addNotification(fsTok, {
    type,
    createdAt: new Date().toISOString(),
    dateLabel,
    fileName: fileName || null,
    sizeBytes: typeof sizeBytes === 'number' ? sizeBytes : null,
    sha256: sha256 || null,
    totalDocuments: typeof totalDocuments === 'number' ? totalDocuments : null,
    error: error || null,
    read: false,
  });
  return dedupeKey;
}

/* ---------- Google Drive (user OAuth, drive.file scope) ---------- */

let cachedDriveToken = null, cachedDriveExpiry = 0;
async function driveToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (cachedDriveToken && now < cachedDriveExpiry - 60) return cachedDriveToken;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_DRIVE_CLIENT_ID,
      client_secret: env.GOOGLE_DRIVE_CLIENT_SECRET,
      refresh_token: env.GOOGLE_DRIVE_REFRESH_TOKEN,
      grant_type: 'refresh_token'
    })
  });
  const j = await r.json();
  if (!r.ok || !j.access_token) {
    /* Spell out exactly what Google said (e.g. "invalid_grant: Token has been expired or revoked")
       so this reads as an authentication problem the admin panel's error row can act on, not a
       generic failure indistinguishable from a Firestore or upload hiccup. */
    const reason = (j && (j.error_description || j.error)) || ('HTTP ' + r.status);
    throw new Error('Google Drive authentication failed: ' + reason + '. The connected Google account may need to be reconnected (reauthorize and update GOOGLE_DRIVE_REFRESH_TOKEN).');
  }
  cachedDriveToken = j.access_token;
  cachedDriveExpiry = now + (Number(j.expires_in) || 3600);
  return cachedDriveToken;
}

async function findOrCreateFolder(tok, name, parentId) {
  let q = "name='" + name.replace(/'/g, "\\'") + "' and mimeType='application/vnd.google-apps.folder' and trashed=false";
  if (parentId) q += " and '" + parentId + "' in parents";
  const listRes = await fetch(DRIVE_API + '/files?q=' + encodeURIComponent(q) + '&fields=files(id,name)', { headers: { Authorization: 'Bearer ' + tok } });
  const listJson = await listRes.json();
  if (listRes.ok && listJson.files && listJson.files.length) return listJson.files[0].id;
  const createRes = await fetch(DRIVE_API + '/files', {
    method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: parentId ? [parentId] : undefined })
  });
  const createJson = await createRes.json();
  if (!createRes.ok) throw new Error('folder-create:' + name);
  return createJson.id;
}

async function ensureFolders(env, tok) {
  const cached = await env.BACKUP_KV.get('folders', { type: 'json' });
  if (cached && cached.root && cached.daily && cached.monthly && cached.annual) return cached;
  const root = await findOrCreateFolder(tok, ROOT_FOLDER_NAME, null);
  const daily = await findOrCreateFolder(tok, 'Daily', root);
  const monthly = await findOrCreateFolder(tok, 'Monthly', root);
  const annual = await findOrCreateFolder(tok, 'Annual', root);
  const folders = { root, daily, monthly, annual };
  await env.BACKUP_KV.put('folders', JSON.stringify(folders));
  return folders;
}

async function driveCopy(tok, fileId, parentId, name) {
  await fetch(DRIVE_API + '/files/' + fileId + '/copy', {
    method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, parents: [parentId] })
  });
}

/* Keeps the newest N (by creation time) in a folder and deletes the rest. Since the file just
   created this run is always the newest, it is — by construction — never in the deleted set. */
async function cleanupFolder(tok, folderId, keep) {
  const q = "'" + folderId + "' in parents and trashed=false";
  const r = await fetch(DRIVE_API + '/files?q=' + encodeURIComponent(q) + '&fields=files(id,name,createdTime)&orderBy=createdTime desc&pageSize=1000', { headers: { Authorization: 'Bearer ' + tok } });
  const j = await r.json();
  const files = j.files || [];
  if (files.length <= keep) return;
  for (const f of files.slice(keep)) {
    await fetch(DRIVE_API + '/files/' + f.id, { method: 'DELETE', headers: { Authorization: 'Bearer ' + tok } });
  }
}

/* ---------- KV-backed job state + text buffer ---------- */

async function loadJob(env) {
  return env.BACKUP_KV.get('job', { type: 'json' });
}
async function saveJob(env, job) {
  await env.BACKUP_KV.put('job', JSON.stringify(job));
}

const CHUNK_CAP = 18 * 1024 * 1024; // keep each KV buffer chunk safely under the 25 MiB value limit

/* Appends text to the current buffer chunk in ONE KV read + ONE KV write (never per-document —
   Workers KV's free tier allows only 1,000 writes/day, so every write has to count). Call this
   once per tick with everything that tick produced already joined into a single string. */
async function appendToBuffer(env, job, text) {
  if (!text) return;
  if (!job.bufChunkCount) job.bufChunkCount = 1;
  const idx = job.bufChunkCount - 1;
  const key = 'job:buf:' + idx;
  const existing = (await env.BACKUP_KV.get(key)) || '';
  if (existing.length > 0 && existing.length + text.length > CHUNK_CAP) {
    job.bufChunkCount = idx + 2;
    await env.BACKUP_KV.put('job:buf:' + (idx + 1), text);
  } else {
    await env.BACKUP_KV.put(key, existing + text);
  }
}

async function assembleBuffer(env, job) {
  let full = '';
  for (let i = 0; i < (job.bufChunkCount || 0); i++) full += (await env.BACKUP_KV.get('job:buf:' + i)) || '';
  return new TextEncoder().encode(full);
}

async function clearBuffers(env, job) {
  for (let i = 0; i < (job.bufChunkCount || 0); i++) await env.BACKUP_KV.delete('job:buf:' + i);
}
async function resetStaleBuffers(env) {
  for (let i = 0; i < 64; i++) await env.BACKUP_KV.delete('job:buf:' + i); // best-effort wipe of a previous aborted attempt
}

/* ---------- date helpers (Djibouti local time, UTC+3, no DST) ---------- */

function djiboutiNow() { return new Date(Date.now() + 3 * 3600 * 1000); }
function dateLabel(d) { return d.toISOString().slice(0, 10); } // YYYY-MM-DD

/* ---------- the actual job ---------- */

async function startNewJob(env, label) {
  const fsTok = await firestoreToken(env);
  let ids = await listCollectionIds(fsTok);
  ids = ids.filter((id) => id.slice(0, 3) !== 'lg_'); // Twin Gulf Logistics' collections — a separate app, excluded here too
  const startedAt = new Date().toISOString();
  const job = {
    dateLabel: label,
    startedAt,
    updatedAt: startedAt,
    collections: ids,
    collectionIndex: 0,
    pageToken: null,
    firstDocInCollection: true,
    counts: {},
    totalDocuments: 0,
    phase: 'collecting',
    bufChunkCount: 0,
    collectionsAlreadyClosed: ids.length === 0,
  };
  await resetStaleBuffers(env);
  let header = '{"project":' + JSON.stringify(FIRESTORE_PROJECT) + ',"takenAt":' + JSON.stringify(startedAt) + ',"collections":{';
  if (ids.length) header += JSON.stringify(ids[0]) + ':[';
  else header += '}'; // no collections at all — close the (empty) "collections" object right away; finalizeJob must not close it a second time
  await appendToBuffer(env, job, header);
  await saveJob(env, job);
}

async function continueJob(env, job) {
  const fsTok = await firestoreToken(env);
  const start = Date.now();
  let pages = 0;
  const pieces = [];
  while (Date.now() - start < TICK_BUDGET_MS && pages < PAGES_PER_TICK && job.collectionIndex < job.collections.length) {
    const collId = job.collections[job.collectionIndex];
    const page = await listOnePage(fsTok, collId, job.pageToken || undefined);
    for (const doc of page.documents) {
      pieces.push((job.firstDocInCollection ? '' : ',') + JSON.stringify(doc));
      job.firstDocInCollection = false;
      job.counts[collId] = (job.counts[collId] || 0) + 1;
      job.totalDocuments += 1;
    }
    pages++;
    if (page.nextPageToken) {
      job.pageToken = page.nextPageToken;
    } else {
      pieces.push(']');
      job.collectionIndex++;
      job.pageToken = null;
      job.firstDocInCollection = true;
      if (job.collectionIndex < job.collections.length) {
        pieces.push(',' + JSON.stringify(job.collections[job.collectionIndex]) + ':[');
      }
    }
  }
  if (pieces.length) await appendToBuffer(env, job, pieces.join(''));
  job.updatedAt = new Date().toISOString();

  if (job.collectionIndex >= job.collections.length) {
    await finalizeJob(env, job, fsTok);
  } else {
    await saveJob(env, job);
  }
}

async function finalizeJob(env, job, fsTok) {
  let footer = job.collectionsAlreadyClosed ? '' : '}'; // closes "collections" — already closed in startNewJob if there were zero collections
  footer += ',"counts":' + JSON.stringify(job.counts);
  footer += ',"totalDocuments":' + job.totalDocuments;
  footer += '}'; // closes the root object
  await appendToBuffer(env, job, footer);

  const bodyBytes = await assembleBuffer(env, job);
  const expectedSha256 = await sha256Hex(bodyBytes);
  const driveTok = await driveToken(env);
  const folders = await ensureFolders(env, driveTok);
  const fileName = 'twingulf-logbook-backup-' + job.dateLabel + '.json';

  const sessionRes = await fetch(DRIVE_UPLOAD_API + '/files?uploadType=resumable', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + driveTok, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'application/json' },
    body: JSON.stringify({ name: fileName, parents: [folders.daily] })
  });
  if (!sessionRes.ok) throw new Error('drive-session:' + sessionRes.status);
  const uploadUrl = sessionRes.headers.get('Location');
  if (!uploadUrl) throw new Error('drive-session:no-location');

  const putRes = await fetch(uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'Content-Length': String(bodyBytes.length), 'Content-Range': 'bytes 0-' + (bodyBytes.length - 1) + '/' + bodyBytes.length },
    body: bodyBytes
  });
  if (!putRes.ok) throw new Error('drive-upload:' + putRes.status);
  const fileMeta = await putRes.json();

  /* Validate before anything is allowed to touch the older backups — two checks, not one:
     (1) cheap size check first, (2) then re-download the file Drive now has and hash its actual
     bytes, comparing against the SHA-256 computed before upload. Size alone can match even if the
     content is subtly corrupted in transit; a content checksum of what Drive actually stored (not
     just what we tried to send) is the only way to know the backup really is what it's supposed to be. */
  const checkRes = await fetch(DRIVE_API + '/files/' + fileMeta.id + '?fields=id,name,size', { headers: { Authorization: 'Bearer ' + driveTok } });
  const checkMeta = await checkRes.json();
  if (!checkRes.ok || Number(checkMeta.size) !== bodyBytes.length) throw new Error('validate-failed: uploaded file size does not match (' + (checkMeta && checkMeta.size) + ' vs ' + bodyBytes.length + ')');

  const downloadRes = await fetch(DRIVE_API + '/files/' + fileMeta.id + '?alt=media', { headers: { Authorization: 'Bearer ' + driveTok } });
  if (!downloadRes.ok) throw new Error('validate-failed: could not re-download the uploaded file to verify its checksum (HTTP ' + downloadRes.status + ')');
  const downloadedBytes = new Uint8Array(await downloadRes.arrayBuffer());
  const actualSha256 = await sha256Hex(downloadedBytes);
  if (actualSha256 !== expectedSha256) throw new Error('validate-failed: checksum mismatch -- the uploaded file does not match what was sent (expected ' + expectedSha256.slice(0, 12) + '…, got ' + actualSha256.slice(0, 12) + '…)');

  const parts = job.dateLabel.split('-'); // YYYY-MM-DD
  const isJan1 = parts[1] === '01' && parts[2] === '01';
  const isFirstOfMonth = parts[2] === '01';
  if (isJan1) await driveCopy(driveTok, fileMeta.id, folders.annual, fileName);
  else if (isFirstOfMonth) await driveCopy(driveTok, fileMeta.id, folders.monthly, fileName);

  await cleanupFolder(driveTok, folders.daily, DAILY_KEEP);
  await cleanupFolder(driveTok, folders.monthly, MONTHLY_KEEP);
  // Annual/ is never cleaned up — kept permanently, per the agreed retention policy.

  await clearBuffers(env, job);
  await env.BACKUP_KV.delete('job');
  await env.BACKUP_KV.put('lastCompletedDate', job.dateLabel);

  const dedupeKey = await notifyOutcome(fsTok, {
    ok: true,
    dateLabel: job.dateLabel,
    fileName,
    sizeBytes: bodyBytes.length,
    sha256: expectedSha256,
    totalDocuments: job.totalDocuments,
  });

  await writeStatus(fsTok, {
    driveBackupOk: true,
    driveBackupLastSuccessAt: new Date().toISOString(),
    driveBackupDateLabel: job.dateLabel,
    driveBackupFileId: fileMeta.id,
    driveBackupFileName: fileName,
    driveBackupSizeBytes: bodyBytes.length,
    driveBackupSha256: expectedSha256,
    driveBackupTotalDocuments: job.totalDocuments,
    driveBackupError: null,
    driveBackupLastNotifDedupe: dedupeKey,
  });
}

async function runTick(env, force) {
  const now = djiboutiNow();
  const todayLabel = dateLabel(now);
  let job;
  try {
    job = await loadJob(env);
  } catch (e) {
    job = null;
  }

  if (job && job.phase === 'error') {
    const ageMs = Date.now() - new Date(job.updatedAt).getTime();
    if (ageMs < RETRY_COOLDOWN_MS) return; // still cooling down — try again on a later tick
    const lastDone = await env.BACKUP_KV.get('lastCompletedDate');
    if (lastDone === todayLabel) { await env.BACKUP_KV.delete('job'); return; } // a later tick already finished today's backup — just drop the stale error
    try { await startNewJob(env, todayLabel); } catch (e) { await reportStartupError(env, todayLabel, e); } // always label the retry with TODAY's date, not the failed attempt's (which may now be yesterday)
    return;
  }

  if (job && job.phase !== 'done') {
    try {
      await continueJob(env, job);
    } catch (e) {
      job.phase = 'error';
      job.error = String((e && e.message) || e);
      job.updatedAt = new Date().toISOString();
      await saveJob(env, job);
      try {
        const fsTok = await firestoreToken(env);
        const dedupeKey = await notifyOutcome(fsTok, { ok: false, dateLabel: job.dateLabel || todayLabel, error: job.error });
        await writeStatus(fsTok, { driveBackupOk: false, driveBackupError: job.error, driveBackupLastAttemptAt: job.updatedAt, driveBackupLastNotifDedupe: dedupeKey });
      } catch (e2) { /* best-effort */ }
    }
    return;
  }

  // no job in progress — only START a new one inside the nightly window, once per day
  // (a manual /run-once call passes force=true so it can be tested at any time of day;
  // the real scheduled() cron tick always passes force=false and respects the window)
  if (!force) {
    const hourUTC = new Date().getUTCHours();
    const inWindow = [22, 23, 0, 1, 2].includes(hourUTC);
    if (!inWindow) return;
  }
  const lastDone = await env.BACKUP_KV.get('lastCompletedDate');
  if (lastDone === todayLabel) return; // already backed up for this Djibouti calendar day
  try { await startNewJob(env, todayLabel); } catch (e) { await reportStartupError(env, todayLabel, e); }
}

async function reportStartupError(env, dateLabelForNotif, e) {
  try {
    const fsTok = await firestoreToken(env);
    const error = 'startup: ' + String((e && e.message) || e);
    const dedupeKey = await notifyOutcome(fsTok, { ok: false, dateLabel: dateLabelForNotif, error });
    await writeStatus(fsTok, { driveBackupOk: false, driveBackupError: error, driveBackupLastAttemptAt: new Date().toISOString(), driveBackupLastNotifDedupe: dedupeKey });
  } catch (e2) { /* best-effort */ }
}

/* ---------- entry points ---------- */

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runTick(env, false));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health') return new Response('ok');

    const needsAuth = url.pathname === '/run-once' || url.pathname === '/status';
    if (needsAuth) {
      const token = request.headers.get('X-Backup-Token') || '';
      if (!env.BACKUP_AUTOMATION_TOKEN || token !== env.BACKUP_AUTOMATION_TOKEN) return json(403, { error: 'forbidden' });
    }
    if (url.pathname === '/run-once') {
      try { await runTick(env, true); } catch (e) { return json(500, { error: String((e && e.message) || e) }); }
      const job = await loadJob(env);
      const lastCompletedDate = await env.BACKUP_KV.get('lastCompletedDate');
      return json(200, { job, lastCompletedDate });
    }
    if (url.pathname === '/status') {
      const job = await loadJob(env);
      const lastCompletedDate = await env.BACKUP_KV.get('lastCompletedDate');
      const folders = await env.BACKUP_KV.get('folders', { type: 'json' });
      return json(200, { job, lastCompletedDate, folders });
    }
    return json(404, { error: 'not found' });
  }
};
