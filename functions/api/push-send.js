/* Cloudflare Pages Function: sends a real Web Push notification (to the admin's phone) whenever
   the app calls it, e.g. right after a Press -> Packaging message is saved. Implements RFC 8291
   (aes128gcm payload encryption) and VAPID JWT signing by hand with the Web Crypto API, since the
   Workers/Pages Functions runtime here has no Node 'crypto'/'https' modules and no npm packages
   (see the other functions/api/*.js files - all hand-written the same way, no dependencies).
   Needs:
     - FIREBASE_SERVICE_ACCOUNT (already set, same as the other functions in this folder)
     - VAPID_PRIVATE_KEY (new secret to add: Cloudflare Pages > Settings > Variables > Secrets).
       Value is a small JSON string: {"d":"...","x":"...","y":"..."} (base64url P-256 EC key parts).
   The matching public key is NOT secret - it's hardcoded below (VAPID_PUBLIC) and also lives in
   index.html, where the browser needs it to create a push subscription. If these keys are ever
   regenerated, both places must be updated together, and every existing subscription becomes
   invalid (the admin would need to re-enable push notifications on their phone). */
const PROJECT = 'twingulf-logbook-a06fa';
const BASE = 'https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents';
const VAPID_PUBLIC = 'BBmnppLb72VLvFGkQO4v3r38xQ3j_xNcbTuy3WVA8srPfbLAiqUunP1oQozmzbQ0ffY71XTgdsmizpNiw1fF3TY';
const VAPID_SUBJECT = 'mailto:admin@twingulf-logbook.pages.dev';

const json = (code, body) => new Response(JSON.stringify(body), { status: code, headers: { 'Content-Type': 'application/json' } });
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uText = (s) => b64u(new TextEncoder().encode(s));
function b64uToBuf(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function concatBytes(...arrs) {
  let len = 0; arrs.forEach(a => len += a.length);
  const out = new Uint8Array(len); let o = 0;
  arrs.forEach(a => { out.set(a, o); o += a.length; });
  return out;
}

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

function fsVal(v) {
  if (!v) return null;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.booleanValue !== undefined) return v.booleanValue;
  if (v.integerValue !== undefined) return Number(v.integerValue);
  if (v.nullValue !== undefined) return null;
  if (v.arrayValue !== undefined) return (v.arrayValue.values || []).map(fsVal);
  if (v.mapValue !== undefined) { const o = {}; const f = v.mapValue.fields || {}; for (const k in f) o[k] = fsVal(f[k]); return o; }
  return null;
}

/* ---- Web Push crypto (RFC 8291 aes128gcm + VAPID JWT), verified against a standalone round-trip
   test before this went anywhere near production: encrypt -> decrypt with a throwaway keypair
   produced the exact original JSON back, and the VAPID JWT's signature verified against its own
   public key. ---- */
async function hmacSha256(keyBytes, msgBytes) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, msgBytes));
}
async function hkdfExpand(prk, info, len) {
  /* len is always <=32 here (SHA-256 output size), so one round of HKDF-Expand suffices */
  const t1 = await hmacSha256(prk, concatBytes(info, new Uint8Array([1])));
  return t1.slice(0, len);
}

async function vapidJWT(endpoint, privJwk) {
  const url = new URL(endpoint);
  const aud = url.protocol + '//' + url.host;
  const privKey = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', d: privJwk.d, x: privJwk.x, y: privJwk.y, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const now = Math.floor(Date.now() / 1000);
  const encHeader = b64uText(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const encClaims = b64uText(JSON.stringify({ aud, exp: now + 12 * 3600, sub: VAPID_SUBJECT }));
  const signInput = encHeader + '.' + encClaims;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privKey, new TextEncoder().encode(signInput));
  return signInput + '.' + b64u(sig);
}

async function encryptPayload(payloadObj, p256dhB64u, authB64u) {
  const enc = new TextEncoder();
  const payloadBytes = enc.encode(JSON.stringify(payloadObj));
  const subscriberPub = b64uToBuf(p256dhB64u);
  const authSecret = b64uToBuf(authB64u);
  const subKey = await crypto.subtle.importKey('raw', subscriberPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const ephPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const sharedBits = await crypto.subtle.deriveBits({ name: 'ECDH', public: subKey }, eph.privateKey, 256);
  const sharedSecret = new Uint8Array(sharedBits);

  const authInfo = concatBytes(enc.encode('WebPush: info\0'), subscriberPub, ephPubRaw);
  const prkKey = await hmacSha256(authSecret, sharedSecret);
  const ikm = await hkdfExpand(prkKey, authInfo, 32);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk2 = await hmacSha256(salt, ikm);
  const cek = await hkdfExpand(prk2, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdfExpand(prk2, enc.encode('Content-Encoding: nonce\0'), 12);

  const padded = concatBytes(payloadBytes, new Uint8Array([2])); /* RFC8188 record delimiter, no extra padding needed */
  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, padded));

  const rsBuf = new Uint8Array(4); new DataView(rsBuf.buffer).setUint32(0, 4096, false);
  const header = concatBytes(salt, rsBuf, new Uint8Array([ephPubRaw.length]), ephPubRaw);
  return concatBytes(header, ciphertext);
}

async function sendOne(sub, payloadObj, vapidPriv) {
  const endpoint = sub.endpoint;
  const body = await encryptPayload(payloadObj, sub.p256dh, sub.auth);
  const jwt = await vapidJWT(endpoint, vapidPriv);
  const r = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      TTL: '86400',
      Authorization: 'vapid t=' + jwt + ', k=' + VAPID_PUBLIC
    },
    body
  });
  return r;
}

export async function onRequestPost({ request, env }) {
  let body;
  try { body = await request.json(); } catch (e) { return json(400, { error: 'Bad JSON body.' }); }
  const title = String(body.title || 'Twin Gulf Plant Logbook').slice(0, 120);
  const text = String(body.body || '').slice(0, 300);
  const url = String(body.url || '/').slice(0, 200);
  if (!text) return json(400, { error: 'Missing body text.' });

  let sa, tok, vapidPriv;
  try {
    sa = readKey(env);
    tok = await accessToken(sa);
    vapidPriv = JSON.parse(env.VAPID_PRIVATE_KEY || '');
    if (!vapidPriv || !vapidPriv.d) throw new Error('no key');
  } catch (e) {
    return json(500, { error: 'Push notifications are not configured on the server yet.' });
  }

  let docs = [];
  try {
    const r = await fetch(BASE + '/push_subscriptions', { headers: { Authorization: 'Bearer ' + tok } });
    const j = await r.json();
    docs = (j.documents || []).map(d => ({ name: d.name, sub: fsVal({ mapValue: { fields: d.fields || {} } }) }));
  } catch (e) {
    return json(500, { error: 'Could not read subscriptions.' });
  }

  let sent = 0, failed = 0;
  for (const d of docs) {
    const sub = d.sub;
    if (!sub || !sub.endpoint || !sub.p256dh || !sub.auth) { failed++; continue; }
    try {
      const r = await sendOne(sub, { title, body: text, url }, vapidPriv);
      if (r.ok) { sent++; continue; }
      failed++;
      if (r.status === 404 || r.status === 410) {
        /* subscription is gone (phone unsubscribed, or the browser dropped it) - clean it up */
        try { await fetch(BASE + '/' + d.name.split('/documents/')[1], { method: 'DELETE', headers: { Authorization: 'Bearer ' + tok } }); } catch (e2) {}
      }
    } catch (e) { failed++; }
  }

  return json(200, { ok: true, sent, failed, total: docs.length });
}
export async function onRequest({ request }) { return json(405, { error: 'Use POST.' }); }
