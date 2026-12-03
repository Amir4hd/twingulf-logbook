/* Cloudflare Pages Function: lets any signed-in factory tablet change ONE operator's own
   password in config/operators, without needing client-side Firestore write access to that
   document (which Firestore rules restrict to the admin and shift-leader accounts only).
   The caller proves who they are by supplying their own current password; this function
   re-checks that server-side before writing. Needs the same FIREBASE_SERVICE_ACCOUNT
   variable already used by /api/set-password (Cloudflare Pages > Settings > Variables). */
const PROJECT = 'twingulf-logbook-a06fa';
const API_KEY = 'AIzaSyDR588NOdXuLijBd3DKv06XY-CwXmAa6vE'; /* public web key, same as firebase-config.js */
const DOC = 'https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents/config/operators';
const HIST_DOC = 'https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents/config/pwHistory';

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

async function sha256Hex(t) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t));
  return Array.from(new Uint8Array(b)).map(x => x.toString(16).padStart(2, '0')).join('');
}
const hashPw = (salt, pw) => sha256Hex(salt + '|' + pw);
const newSalt = () => { let o = ''; for (let i = 0; i < 4; i++) o += Math.floor(Math.random() * 65536).toString(16).padStart(4, '0'); return o; };

/* minimal Firestore REST <-> JS value conversion, just enough for the operators-list shape */
function fsVal(v) {
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.booleanValue !== undefined) return v.booleanValue;
  if (v.integerValue !== undefined) return Number(v.integerValue);
  if (v.nullValue !== undefined) return null;
  if (v.arrayValue !== undefined) return (v.arrayValue.values || []).map(fsVal);
  if (v.mapValue !== undefined) { const o = {}; const f = v.mapValue.fields || {}; for (const k in f) o[k] = fsVal(f[k]); return o; }
  return null;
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

export async function onRequestPost({ request, env }) {
  let sa;
  try { sa = readKey(env); } catch (e) { return json(500, { error: 'Server setup missing: add FIREBASE_SERVICE_ACCOUNT in Cloudflare Pages.' }); }

  const idToken = String(request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  let email = '';
  try {
    const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + API_KEY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }) });
    const j = await r.json();
    if (!r.ok || !j.users || !j.users[0]) return json(401, { error: 'Not signed in.' });
    email = String(j.users[0].email || '').toLowerCase();
  } catch (e) { return json(401, { error: 'Not signed in.' }); }
  if (/^store/.test(email)) return json(403, { error: 'This account cannot use this feature.' });

  let body = {};
  try { body = await request.json(); } catch (e) { return json(400, { error: 'Bad request.' }); }
  const oldPw = String(body.oldPassword || '');
  const newPw = String(body.newPassword || '');
  if (!/^\d+$/.test(oldPw)) return json(400, { error: 'The old password is not correct.' });
  if (!/^\d{5,6}$/.test(newPw)) return json(400, { error: 'New password must be 5 or 6 digits.' });
  if (newPw === oldPw) return json(400, { error: 'The new password must be different from the old one.' });

  let tok;
  try { tok = await accessToken(sa); } catch (e) { return json(500, { error: 'Server setup wrong: the FIREBASE_SERVICE_ACCOUNT key was refused.' }); }

  let list;
  try {
    const r = await fetch(DOC, { headers: { Authorization: 'Bearer ' + tok } });
    if (r.status === 404) return json(500, { error: 'No operators are set up yet.' });
    const j = await r.json();
    if (!r.ok) return json(500, { error: 'Could not read the operators list.' });
    list = (j.fields && j.fields.list) ? fsVal(j.fields.list) : [];
  } catch (e) { return json(500, { error: 'Could not read the operators list.' }); }

  let found = null;
  for (const o of list) { if (o.active === false || !o.hash) continue; if (await hashPw(o.salt, oldPw) === o.hash) { found = o; break; } }
  if (!found) return json(400, { error: 'The old password is not correct.' });

  for (const o of list) {
    if (o === found || !o.hash) continue;
    if (await hashPw(o.salt, newPw) === o.hash) return json(400, { error: 'The system won\'t accept this password. Please choose another.' });
  }

  const salt = newSalt(), hash = await hashPw(salt, newPw);
  found.salt = salt; found.hash = hash;

  try {
    const r = await fetch(DOC + '?updateMask.fieldPaths=list', {
      method: 'PATCH', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { list: toFs(list) } })
    });
    if (!r.ok) return json(500, { error: 'The server refused to save the change.' });
  } catch (e) { return json(500, { error: 'No connection to the server.' }); }

  try {
    const hr = await fetch(HIST_DOC, { headers: { Authorization: 'Bearer ' + tok } });
    let hist = [];
    if (hr.ok) { const hj = await hr.json(); hist = (hj.fields && hj.fields.list) ? fsVal(hj.fields.list) : []; }
    hist.unshift({ name: found.name || '', by: found.name || '', when: new Date().toISOString() });
    if (hist.length > 200) hist = hist.slice(0, 200);
    await fetch(HIST_DOC, {
      method: 'PATCH', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { list: toFs(hist) } })
    });
  } catch (e) { /* history logging is best-effort; never block the password change on it */ }

  return json(200, { ok: true, name: found.name || '' });
}
export async function onRequest({ request }) { return json(405, { error: 'Use POST.' }); }
