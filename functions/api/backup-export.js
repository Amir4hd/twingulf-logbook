/* Cloudflare Pages Function: lets the admin download a full JSON backup of the factory's Firestore data.
   Needs the FIREBASE_SERVICE_ACCOUNT variable in Cloudflare Pages (same key used by set-password.js).
   The service account key lives only in this server-side function (a Cloudflare Secret) and is never
   sent to the browser. Every document keeps Firestore's own typed field format exactly as returned, so
   every data type (text, number, boolean, timestamp, geopoint, reference, array, map) survives round-trip.
   Collections are discovered automatically at every depth (walkCollection), including any subcollection
   under any document, so nothing needs a hand-maintained list and nothing can be silently left out.
   The result's "counts"/"totalDocuments" are backup metadata only; the restore endpoint recomputes its
   own counts from the file rather than trusting these. */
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

async function accessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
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
  return j.access_token;
}

async function isAdminDoc(uid, tok) {
  const r = await fetch('https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents/admins/' + encodeURIComponent(uid), { headers: { Authorization: 'Bearer ' + tok } });
  if (r.status === 404) return false;
  if (!r.ok) throw new Error('firestore');
  return true;
}

async function whoAmI(idToken) {
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + API_KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }) });
  const j = await r.json();
  if (!r.ok || !j.users || !j.users[0]) throw new Error('auth');
  return j.users[0].localId;
}

/* Lists the collections directly under a document (docPath) or, with docPath omitted, directly under the
   database root. Firestore's REST API exposes this one level at a time, so finding every collection at
   every depth means walking the tree (see walkCollection) rather than listing once. */
async function listCollectionIds(tok, docPath) {
  const base = 'https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents';
  const url = (docPath ? base + '/' + docPath : base) + ':listCollectionIds';
  const ids = []; let pageToken;
  do {
    const r = await fetch(url, {
      method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
      body: JSON.stringify(pageToken ? { pageSize: 300, pageToken } : { pageSize: 300 })
    });
    const j = await r.json(); if (!r.ok) throw new Error('listCollectionIds:' + (docPath || '(root)'));
    (j.collectionIds || []).forEach((id) => ids.push(id));
    pageToken = j.nextPageToken;
  } while (pageToken);
  return ids;
}

/* collectionPath is relative to the documents root, e.g. "logs" or "admins/abc123/history" for a
   subcollection. Slashes are already path separators here, so each segment is escaped on its own. */
async function listAllDocs(tok, collectionPath) {
  const safePath = collectionPath.split('/').map(encodeURIComponent).join('/');
  const docs = []; let pageToken;
  do {
    const u = new URL('https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents/' + safePath);
    u.searchParams.set('pageSize', '300');
    if (pageToken) u.searchParams.set('pageToken', pageToken);
    const r = await fetch(u.toString(), { headers: { Authorization: 'Bearer ' + tok } });
    const j = await r.json(); if (!r.ok) throw new Error('list:' + collectionPath);
    (j.documents || []).forEach((d) => docs.push(d));
    pageToken = j.nextPageToken;
  } while (pageToken);
  return docs;
}

const DOC_PREFIX = 'projects/' + PROJECT + '/databases/(default)/documents/';

/* Recursively walks one collection and every subcollection under every one of its documents, at any
   depth, and adds each collection it finds (keyed by its full path) to "out". This is what lets the
   backup include nested subcollections automatically, with no hand-maintained list. depth is a sane
   defensive cap only — real data here is only a few levels deep at most. */
async function walkCollection(tok, path, out, depth) {
  if (depth > 12) return; /* defensive only; no real collection here nests anywhere near this deep */
  const docs = await listAllDocs(tok, path);
  out[path] = docs;
  for (const doc of docs) {
    const docRelPath = doc.name.slice(DOC_PREFIX.length);
    const subIds = await listCollectionIds(tok, docRelPath);
    for (const subId of subIds) await walkCollection(tok, docRelPath + '/' + subId, out, depth + 1);
  }
}

export async function onRequestGet({ request, env }) {
  let sa;
  try { sa = readKey(env); } catch (e) { return json(500, { error: 'Server setup missing: add FIREBASE_SERVICE_ACCOUNT in Cloudflare Pages.' }); }
  const idToken = String(request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  let uid;
  try { uid = await whoAmI(idToken); } catch (e) { return json(401, { error: 'Not signed in.' }); }
  let tok;
  try { tok = await accessToken(sa); } catch (e) { return json(500, { error: 'Server setup wrong: the FIREBASE_SERVICE_ACCOUNT key was refused.' }); }
  try { if (!(await isAdminDoc(uid, tok))) return json(403, { error: 'Only the admin can download a backup.' }); } catch (e) { return json(500, { error: 'Could not check the admin.' }); }
  let ids;
  try { ids = await listCollectionIds(tok); } catch (e) { return json(500, { error: 'Could not list the database\'s collections.' }); }
  /* Twin Gulf Logistics (a separate app) shares this Firebase project but keeps its own "lg_*" collections; leave them out of the Logbook backup. */
  ids = ids.filter((id) => id.slice(0, 3) !== 'lg_');
  const collections = {};
  try {
    for (const id of ids) await walkCollection(tok, id, collections, 0);
  } catch (e) { return json(500, { error: 'Backup stopped while reading "' + String((e && e.message) || e) + '".' }); }
  const counts = {}; let totalDocuments = 0;
  for (const id of Object.keys(collections)) { counts[id] = collections[id].length; totalDocuments += collections[id].length; }
  return json(200, { project: PROJECT, takenAt: new Date().toISOString(), counts, totalDocuments, collections });
}
export async function onRequest() { return json(405, { error: 'Use GET.' }); }
