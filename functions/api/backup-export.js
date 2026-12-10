/* Cloudflare Pages Function: lets the admin download a full JSON backup of the factory's Firestore data.
   Needs the FIREBASE_SERVICE_ACCOUNT variable in Cloudflare Pages (same key used by set-password.js).
   The service account key lives only in this server-side function (a Cloudflare Secret) and is never
   sent to the browser. Every document keeps Firestore's own typed field format exactly as returned, so
   every data type (text, number, boolean, timestamp, geopoint, reference, array, map) survives round-trip.

   Two ways to call this: (1) a signed-in admin's ID token (Authorization: Bearer ...), checked against
   the admins/{uid} Firestore doc, exactly as before; or (2) a fixed automation token in an X-Backup-Token
   header, for the daily scheduled backup, which has no admin logged in to present an ID token. That token
   is its own separate Cloudflare secret (BACKUP_AUTOMATION_TOKEN) — unrelated to the service account and
   to any admin's password — and it only ever grants read access to this one backup endpoint, nothing else.
   If BACKUP_AUTOMATION_TOKEN is not set in Cloudflare, that path is simply never available.

   Collections are discovered automatically at the top level (listCollectionIds), so a forgotten
   collection can't silently be left out — but this does NOT recurse into subcollections under
   individual documents. This app's own firestore.rules confirm every collection the Logbook itself
   uses (logs, notices, maint_tasks, accounts, config, hr, parts, issues, etc.) is flat — the one
   subcollection pattern in the whole file (lg_ws/{uid}/...) belongs to Twin Gulf Logistics, a
   separate app, and is excluded below. If this schema ever gains real subcollections, true recursive
   completeness belongs to Google's own managed export (gcloud firestore export / the planned
   automatic nightly backup), not to a hand-rolled per-document REST walk.

   ONE REQUEST = ONE SMALL UNIT OF WORK, so no single call can build up enough CPU time to trip
   Cloudflare Workers' per-invocation CPU limit ("Worker exceeded resource limits", error 1102) —
   this actually happened once the database grew past about 2,500 documents, when the previous
   version built the *entire* backup (every collection, every page) inside one request. Now:
     - GET  /api/backup-export                                    -> { project, takenAt, collections: [ids] }
     - GET  /api/backup-export?collection=NAME&pageToken=TOKEN     -> { collection, documents, nextPageToken }
   The caller (platform.js's backupExport(), or the daily scheduled job) lists the collections first,
   then pages through each one (Firestore's own 300-doc page size) and assembles the final
   { project, takenAt, counts, totalDocuments, collections } object client-side — exactly the same
   shape the old single-request version returned, so nothing downstream (the download button, the
   restore function, the backup file format itself) needed to change. */
const PROJECT = 'twingulf-logbook-a06fa';
const API_KEY = 'AIzaSyDR588NOdXuLijBd3DKv06XY-CwXmAa6vE'; /* public web key, same as firebase-config.js */

const json = (code, body) => new Response(JSON.stringify(body), { status: code, headers: { 'Content-Type': 'application/json' } });
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uText = (s) => b64u(new TextEncoder().encode(s));

function readKey(env) {
  let raw = env.FIREBASE_SERVICE_ACCOUNT || '';
  if (raw && raw.trim()[0] !== '{') raw = atob(raw.trim());
  return JSON.parse(raw);
}

/* Signing a fresh JWT (RSASSA-PKCS1-v1_5 over a 2048-bit key) costs real CPU time. Google's access
   tokens are valid for about an hour, so when this isolate is warm (reused for a nearby call — the
   next page, the next backup-restore batch, etc.) it reuses the one already signed instead of
   re-signing from scratch every time. A cold isolate still signs once, same as before. */
let cachedToken = null, cachedExpiry = 0;

async function accessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && now < cachedExpiry - 60) return cachedToken;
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
  cachedToken = j.access_token;
  cachedExpiry = now + (Number(j.expires_in) || 3600);
  return cachedToken;
}

/* A backup download calls this once per page (a dozen-plus times across all collections); caching the
   answer briefly means a warm isolate usually skips the Firestore round-trip entirely after the first. */
const adminCache = new Map();
async function isAdminDoc(uid, tok) {
  const now = Date.now();
  const cached = adminCache.get(uid);
  if (cached && now < cached.expiry) return cached.isAdmin;
  const r = await fetch('https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents/admins/' + encodeURIComponent(uid), { headers: { Authorization: 'Bearer ' + tok } });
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

/* Lists every top-level collection in the database, so a forgotten collection can't silently be left out.
   (One request, possibly a couple of pages if there are ever hundreds of collections — negligible CPU
   cost either way, since this returns only names, never documents.) */
async function listCollectionIds(tok) {
  const ids = []; let pageToken;
  do {
    const r = await fetch('https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents:listCollectionIds', {
      method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
      body: JSON.stringify(pageToken ? { pageSize: 300, pageToken } : { pageSize: 300 })
    });
    const j = await r.json(); if (!r.ok) throw new Error('listCollectionIds');
    (j.collectionIds || []).forEach((id) => ids.push(id));
    pageToken = j.nextPageToken;
  } while (pageToken);
  return ids;
}

/* Fetches exactly ONE page (Firestore's own page size, 300 docs) of one collection — never loops
   across pages itself. The caller drives the paging, one request per page, so a single invocation's
   CPU time stays bounded no matter how large any one collection grows. */
async function listOnePage(tok, collectionId, pageToken) {
  const u = new URL('https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents/' + encodeURIComponent(collectionId));
  u.searchParams.set('pageSize', '300');
  if (pageToken) u.searchParams.set('pageToken', pageToken);
  const r = await fetch(u.toString(), { headers: { Authorization: 'Bearer ' + tok } });
  const j = await r.json(); if (!r.ok) throw new Error('list:' + collectionId);
  return { documents: j.documents || [], nextPageToken: j.nextPageToken || null };
}

export async function onRequestGet({ request, env }) {
  let sa;
  try { sa = readKey(env); } catch (e) { return json(500, { error: 'Server setup missing: add FIREBASE_SERVICE_ACCOUNT in Cloudflare Pages.' }); }

  const autoHeader = String(request.headers.get('X-Backup-Token') || '');
  const autoSecret = String(env.BACKUP_AUTOMATION_TOKEN || '');
  const isAutomation = !!(autoSecret && autoHeader && autoHeader === autoSecret);

  let tok;
  try { tok = await accessToken(sa); } catch (e) { return json(500, { error: 'Server setup wrong: the FIREBASE_SERVICE_ACCOUNT key was refused.' }); }

  if (!isAutomation) {
    const idToken = String(request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    let uid;
    try { uid = await whoAmI(idToken); } catch (e) { return json(401, { error: 'Not signed in.' }); }
    try { if (!(await isAdminDoc(uid, tok))) return json(403, { error: 'Only the admin can download a backup.' }); } catch (e) { return json(500, { error: 'Could not check the admin.' }); }
  }

  const url = new URL(request.url);
  const collection = url.searchParams.get('collection');

  if (!collection) {
    /* Step 1: just the list of collections to back up — no documents yet. */
    let ids;
    try { ids = await listCollectionIds(tok); } catch (e) { return json(500, { error: 'Could not list the database\'s collections.' }); }
    /* Twin Gulf Logistics (a separate app) shares this Firebase project but keeps its own "lg_*" collections; leave them out of the Logbook backup. */
    ids = ids.filter((id) => id.slice(0, 3) !== 'lg_');
    return json(200, { project: PROJECT, takenAt: new Date().toISOString(), collections: ids });
  }

  /* Step 2 (repeated by the caller, once per page, for each collection): one page of one collection. */
  const pageToken = url.searchParams.get('pageToken') || undefined;
  let page;
  try { page = await listOnePage(tok, collection, pageToken); } catch (e) { return json(500, { error: 'Backup stopped while reading "' + String((e && e.message) || e) + '".' }); }
  return json(200, { project: PROJECT, collection, documents: page.documents, nextPageToken: page.nextPageToken });
}
export async function onRequest() { return json(405, { error: 'Use GET.' }); }
