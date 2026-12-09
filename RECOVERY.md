# Backup & recovery

This covers two things: the self-serve backup button already in the app (Setup, admin only), and the
automatic nightly backup that needs the project upgraded to Firebase's "Blaze" (pay-as-you-go) plan —
not yet enabled; nothing below is turned on until you say so.

## What's already live: manual backup (in the app)

**Setup → Backup & recovery** (admin only):

- **Download backup now** — discovers every top-level collection in the live database automatically (so
  a new collection added later is never silently missed) and downloads one JSON file to your device. The
  file keeps every Firestore data type exactly as stored (text, numbers, timestamps, nested objects, etc.
  — the raw Firestore-typed field format, never converted to plain JSON along the way), and its metadata
  records the project ID, the exact time it was taken, and a document count per collection.
  - **Does not recurse into subcollections.** An earlier version tried a per-document subcollection scan
    and it hit Cloudflare Workers' own per-invocation subrequest limit on any real amount of data. This
    app's own `firestore.rules` confirm every collection the Logbook itself uses is flat — the only
    subcollection pattern in the whole file (`lg_ws/{uid}/...`) belongs to Twin Gulf Logistics, a separate
    app, already excluded. If that ever changes, true recursive completeness belongs to the automatic
    nightly export below (Google's own managed export has no such ceiling), not to this button.
- **Restore to test project…** — on purpose, this button can **never** write to the live factory
  database. It only writes into a separate Firebase project you set up for testing (see below). This is
  how you check a backup file is actually good, and it's also the safe place to rehearse a restore.

Both run through a Cloudflare Pages Function that holds the Firebase service-account key as a
server-side secret — the key is never sent to the browser.

## Daily automatic download to your PC (no Blaze needed)

Separate from both the manual button above and the Blaze-only nightly export below: a scheduled Claude
task calls the same `/api/backup-export` endpoint once a day and writes the resulting JSON file straight
into a folder on your computer. This needed no Firebase plan change — it runs entirely on the existing
(free) Cloudflare Pages Function.

Since no admin is logged in when the schedule fires, the endpoint accepts a second way in: a fixed
automation token sent as an `X-Backup-Token` header, checked against the `BACKUP_AUTOMATION_TOKEN`
Cloudflare secret. This token is unrelated to the Firebase service-account key and to any admin's
password — it only ever grants read access to this one backup endpoint.

**One-time setup:**
1. Cloudflare > Workers & Pages > your project > Settings > Variables and Secrets > Add.
   Type **Secret**, name `BACKUP_AUTOMATION_TOKEN`. Value: the generated token (kept only in the Claude
   scheduled task's own instructions, not written elsewhere in this repo).
2. Cloudflare > Deployments > latest Production row > Retry deployment (so the new secret takes effect).

If this secret is ever removed from Cloudflare, the automated daily download simply stops working (with
an auth error) — the admin's own in-app "Download backup now" button is completely unaffected either way.

### One-time setup for "Restore to test project"

1. Go to https://console.firebase.google.com → **Create a project**. Any name (e.g.
   `twingulf-logbook-restore-test`). You can turn off Google Analytics.
2. **Build → Firestore Database → Create database**, Production mode, any region. Nothing else needs
   configuring there — no rules, no accounts.
3. **Project settings (gear icon) → Service accounts → Generate new private key.** A `.json` file
   downloads — keep it private, never commit it to GitHub.
4. Cloudflare → Workers & Pages → this project → **Settings → Variables and Secrets → Add**, twice:
   - Secret `RESTORE_FIREBASE_PROJECT_ID` = the test project's ID (Project settings → General).
   - Secret `RESTORE_FIREBASE_SERVICE_ACCOUNT` = the whole contents of the downloaded `.json` file.
5. Cloudflare → Deployments → latest Production row → **Retry deployment**.

Until both secrets are set, "Restore to test project…" fails with a clear message and changes nothing.

### Checking a backup is actually good

1. Download a backup from Setup.
2. Restore it into the test project (above).
3. Make a throwaway copy of `firebase-config.js` pointed at the test project's own config values (from
   that project's **Project settings → Your apps**), and open the app with that copy — e.g. on your own
   computer, not a factory tablet.
4. Confirm job counts, recent messages, operator lists, etc. look right.
5. Do this roughly monthly, so you know the backups are good *before* a day you actually need one.

## Recovering the real production database (manual, deliberate — not a button)

This is only for real data loss. It is intentionally a few manual steps, not a single click, so it can't
happen by accident.

1. **Take a fresh backup first**, even if the database looks broken — Setup → Download backup now (or, if
   the automatic export below is already enabled, the most recent nightly export). You want a snapshot of
   the *current* bad state before touching anything, in case the restore itself needs undoing.
2. Confirm which backup you're restoring from and when it was taken (the Setup download shows this; a
   nightly GCS export is named with its date).
3. Restoring the actual production Firestore data is done with Google's own tool, from a machine with
   `gcloud` installed and signed in to this Firebase project as an owner/editor:
   ```
   gcloud firestore import gs://<your-backup-bucket>/<export-folder> --project=twingulf-logbook-a06fa
   ```
   This only exists once the automatic export (below) has been enabled — a manual JSON backup downloaded
   from the app isn't in the format `gcloud firestore import` expects. If you only have a manual JSON
   backup, restoring it into production would need writing a dedicated one-off script run by you with
   your own credentials — ask for this explicitly if it's ever needed; it is not built into the app, on
   purpose.
4. After the import finishes, open the app as admin and spot-check the areas that mattered (recent
   readings, open jobs, operator list) before telling anyone to resume normal use.

## Automatic nightly backup (needs Blaze — not enabled yet)

Firestore's own managed export is the most reliable option: it captures the *entire* database — every
collection and any subcollection, automatically, with no list to maintain — in one atomic operation,
written straight to Google Cloud Storage.

**Requires upgrading the Firebase project from Spark (free) to Blaze (pay-as-you-go).** Blaze has no base
fee; you only pay for usage beyond Spark's existing free quota. Estimated cost for this app's data size:
well under $1/month (Cloud Scheduler is free for the one job needed; the nightly export is billed as
ordinary document reads, and GCS storage is about $0.02/GB/month — 30 days of this factory's data should
only add up to a few megabytes to a few GB at most). Confirm the project's current plan and actual
Firestore data size first: **Firebase Console → bottom-left corner** (plan name) and **Firestore →
Usage tab** (data size).

Once approved, the setup is:

1. **Upgrade to Blaze** (Firebase Console → bottom-left → Upgrade project; needs a payment method).
2. **Create a Cloud Storage bucket** for backups, e.g. `twingulf-logbook-backups`, same region as
   Firestore. Turn on a **lifecycle rule**: delete objects older than 30 days — this gives automatic
   30-day retention with no extra code.
3. **Create a Cloud Scheduler job** (free, one job) that calls the Firestore export API nightly, e.g.:
   ```
   gcloud scheduler jobs create http firestore-nightly-export \
     --schedule="0 2 * * *" --uri="https://firestore.googleapis.com/v1/projects/twingulf-logbook-a06fa/databases/(default):exportDocuments" \
     --message-body='{"outputUriPrefix":"gs://twingulf-logbook-backups"}' \
     --oauth-service-account-email=<a service account with the Cloud Datastore Import Export Admin role>
   ```
4. **Monitoring**: a small scheduled check (Cloud Function or a second Cloudflare cron trigger) reads the
   latest export's operation status via the Firestore API and writes a `config/backupStatus` style record
   (last successful export time, last failure and its reason) that Setup can show — built once the export
   itself is live, so there's something real to monitor. A failed export should also notify you (e.g. a
   simple push to the existing packaging-notice style messaging, or an email via a Cloudflare email
   binding) rather than failing silently.
5. Success is only reported once the export operation's status comes back `DONE` with no error — never
   immediately after the job *starts*.

## What doesn't need its own backup procedure

- **App code**: already in GitHub (`Amir4hd/twingulf-logbook`); every version is a commit.
- **Firestore security rules** (`firestore.rules`): already tracked in this repo and deployed from here.
- **Firebase Authentication accounts** (tablet/admin sign-ins): not covered by Firestore export at all —
  these are a separate system. If ever needed, they can be listed with
  `gcloud identity-platform..` / the Admin SDK's `listUsers`, but there is no built-in export button for
  them; worth a one-off script if this matters to you (account emails are few and mostly reconstructable
  by re-creating them and re-running "Setup → Operators", so this has been treated as lower priority).
- **Cloud Functions**: there are none — the `functions/api/*.js` files here are Cloudflare Pages
  Functions, already version-controlled, not Firebase Cloud Functions.
- **Firebase Storage**: not used anywhere in this app — nothing to back up.
- **Firestore composite indexes**: none are tracked in this repo (`firestore.indexes.json` doesn't exist).
  If any were created ad-hoc through the console, they only exist live. Not addressed yet — flag if you
  want this checked and exported.
