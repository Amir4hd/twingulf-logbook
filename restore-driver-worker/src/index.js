/* Twin Gulf Logbook -- keeps a Production Restore (or rollback) job moving forward on its own, entirely
   independent of: the admin's PC, any browser window, and any Claude account or subscription. It is a
   SEPARATE Cloudflare Worker from the twingulf-logbook Pages project (Cron Triggers aren't available on
   Pages Functions), deployed and configured by hand through the Cloudflare dashboard, exactly like its
   sibling drive-backup-worker/ -- see that folder's README.md for the general pattern this follows.

   WHAT IT ACTUALLY DOES: nothing clever. Once a minute, it makes ONE HTTP call to the Pages Function's
   own /api/restore endpoint with { action: 'auto-tick' } and a shared-secret header. That endpoint does
   ONE small bounded unit of whatever the active job needs next (continue the emergency backup, write the
   next few restored documents, delete the next few orphaned ones, or just report "nothing to do") and
   returns. This Worker holds no Firestore credentials, no KV state, and no restore logic of its own --
   all of that lives in restore.js, specifically so there is exactly one implementation of the engine,
   not two copies that could drift apart. If restore.js's engine ever changes, this file does not need to.

   WHY A SEPARATE WORKER INSTEAD OF JUST POLLING FROM THE BROWSER: the whole point of this file is that
   the browser is NOT required to be open, online, or even turned on for a restore to keep moving. The
   wizard still calls the same 'auto-tick' action itself (authenticated the normal admin+job way) while
   it's open, for live progress -- this Worker is what keeps the SAME engine advancing the rest of the
   time, including while nobody is watching.

   FAILURE HANDLING: if the Pages Function is briefly unreachable (a deploy in progress, a network blip),
   this tick simply does nothing and the next one (one minute later) tries again -- restore.js's own
   per-job consecutiveErrors counter (not anything tracked here) is what decides whether a run of actual
   restore-step failures eventually needs a human (see 'needs-recovery' in restore.js). This Worker is
   deliberately too simple to have failure modes of its own worth tracking in RESTORE_KV or anywhere else. */

const PAGES_RESTORE_URL = 'https://twingulf-logbook.pages.dev/api/restore';

async function tickOnce(env) {
  const token = env.RESTORE_AUTOMATION_TOKEN;
  if (!token) return { skipped: 'RESTORE_AUTOMATION_TOKEN is not set' };
  const r = await fetch(PAGES_RESTORE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Restore-Automation-Token': token },
    body: JSON.stringify({ action: 'auto-tick' }),
    signal: AbortSignal.timeout(20000),
  });
  let body; try { body = await r.json(); } catch (e) { body = { parseError: true }; }
  return { status: r.status, body };
}

const json = (code, body) => new Response(JSON.stringify(body, null, 2), { status: code, headers: { 'Content-Type': 'application/json' } });

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tickOnce(env).catch(() => {})); // a failed tick is just a no-op; the next minute retries
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health') return new Response('ok');
    // /run-once lets Claude (or the admin) trigger an immediate tick while testing, without waiting up to
    // a minute for the next scheduled one. Same shared secret as the Pages Function itself re-used here
    // as the caller's own auth, so this Worker doesn't need a second secret of its own.
    if (url.pathname === '/run-once') {
      const given = request.headers.get('X-Restore-Automation-Token') || '';
      if (!env.RESTORE_AUTOMATION_TOKEN || given !== env.RESTORE_AUTOMATION_TOKEN) return json(403, { error: 'forbidden' });
      try { return json(200, await tickOnce(env)); } catch (e) { return json(500, { error: String((e && e.message) || e) }); }
    }
    return json(404, { error: 'not found' });
  },
};
