# Backup & recovery

This covers three things: the self-serve backup button already in the app (Setup, admin only); the
**live, fully automatic nightly backup to Google Drive**, which needs no Blaze upgrade at all; and what
to do for an actual production restore.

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

## Automatic nightly backup to Google Drive (live, no Blaze needed)

A dedicated Cloudflare Worker, **`twingulf-logbook-drive-backup`**, runs completely independently of this
Pages project, your PC, your browser, and any Claude account or subscription — it has its own Cron
Trigger and its own copy of the Firebase service-account key, so it keeps running even if everything else
is closed. It needs no Firebase plan change; it runs entirely on Cloudflare's free Workers plan plus a
free Workers KV namespace for its own small bit of job-progress state.

**What it does, every night** (triggered `*/5 22,23,0,1,2 * * *` — every 5 minutes through the nightly
window, so it reliably catches the database wherever it is in that window, but only ever completes one
backup per calendar day):
1. Reads every top-level collection from the live Firestore database (same `lg_*`-excluding logic as the
   manual backup), a bounded number of pages per invocation so it never trips Cloudflare's per-invocation
   CPU/time limits even as the database grows.
2. Assembles the same `{project, takenAt, counts, totalDocuments, collections}` JSON shape as the manual
   backup/restore already use — so the restore path, and the "is this file good" checks, are identical
   either way.
3. Uploads the finished file to Google Drive, into a folder named **"Twin Gulf Logbook Backups"**, under
   a **Daily** subfolder (and copies into **Monthly** on the 1st of the month, **Annual** on Jan 1).
4. **Validates the upload by content, not just size**: hashes the backup with SHA-256 before uploading,
   then re-downloads the file Drive now holds and hashes that too, comparing the two digests. A size-only
   check can match even when the content is subtly corrupted in transit; this confirms Drive is actually
   holding exactly the bytes that were sent. A bad upload is never allowed to look like a success.
5. Only after that checksum matches, prunes old copies: keeps the most recent **30** in Daily, **12** in
   Monthly, and every Annual copy forever.
6. Writes a status record to Firestore (`config/driveBackupStatus`) — this is what **Setup → Plant →
   "Google Drive automatic backup"** reads to show you whether it's working, the last success time, file
   name/size, SHA-256 checksum, document count, and any error.

**Authentication**: a Google Cloud OAuth app (project `twingulf-logbook-backups`, `drive.file` scope only
— it can only see files it creates itself, nothing else in your Drive) issued a refresh token that does
not expire on its own, stored as a Cloudflare secret; the Worker exchanges it for a short-lived access
token on its own, automatically, every time it runs. Nothing needs manual renewal. **If Google ever revokes
or invalidates that token** (the account's password changed, access manually removed, etc.), the Worker's
very next run fails with a message starting "Google Drive authentication failed: " followed by Google's
own reason — this shows up as the error in the admin panel's status card, so a silent, permanent failure
can't go unnoticed; fixing it means generating a new refresh token and updating the
`GOOGLE_DRIVE_REFRESH_TOKEN` secret (see `drive-backup-worker/README.md`).

**One-time setup** (already done): Worker created, KV namespace `twingulf-backup-state` bound as
`BACKUP_KV`, Cron Trigger set, and five secrets set on the Worker: `FIREBASE_SERVICE_ACCOUNT`,
`GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_REFRESH_TOKEN`,
`BACKUP_AUTOMATION_TOKEN` (a separate random token, unrelated to any admin password, that lets a manual
test call `/run-once` or `/status` on the Worker directly).

If this Worker is ever accidentally deleted or its secrets cleared, the nightly Drive backup simply stops
(and the admin panel's status card will show it as failing/stale) — the admin's own in-app "Download
backup now" button, and everything else about the Logbook, is completely unaffected either way.

**Rebuilding or redeploying this Worker**: its full source, build step, and deployment instructions live
in `drive-backup-worker/README.md`, alongside the code — written so it can be rebuilt independently of
this conversation, with nothing beyond the secret *names* (never values) checked into GitHub.

**30-day health monitoring (started 2026-12-10, ends 2027-01-09)**: a daily check-in reads this Worker's
`/status` endpoint and only messages the admin if something looks wrong (an error state, or the last
successful backup being more than 2 days stale) — a healthy day produces no message at all. It turns
itself off automatically at the end of the 30 days; ask for a new one anytime after that if ongoing
monitoring is still wanted.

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
4. Confirm job counts, recent messages, operator lists, etc. look right. The restore itself already goes
   further than a count: every document is read back right after being written and deep-compared against
   the backup file — same values **and** the same Firestore field types (catching, say, a number that
   came back as a text string) — and the result message says how many matched exactly versus how many
   didn't, not just how many "restored" without error.
5. Do this roughly monthly, so you know the backups are good *before* a day you actually need one.
6. When you're done checking, clear the test project back out so it's empty for next time: Firebase
   Console → that test project → Firestore Database → open each collection → **⋮ → Delete collection**
   (repeat for every collection listed). There's no "delete all" button — this is the only built-in way
   to clear a Firestore database from the console. The test project itself, and its service-account key,
   can stay set up for the next check.

## In-app backup notifications (admin only, no Claude/paid service dependency)

Every nightly run of the Drive backup Worker now also writes one admin-only notification doc to a
Firestore collection called `backupNotifications`, independent of the 30-day Claude health-check monitor
described above (which stays temporary and self-disables on 2027-01-09; these notifications do not).

- **Where to see them**: a bell button (🔔) now appears in the header for the admin device, next to
  Setup, with a red count badge for unread notifications. Click it to see the list (date/time, file size,
  record count, checksum-bearing success, or the error) and it marks everything currently shown as read.
- **What triggers one**: a failure (with Google's own error text when it's an auth problem) or a
  recovery (a success right after a failure). A routine successful run on a healthy night does **not**
  create a notification — the bell stays quiet when nothing's wrong; the status card and the 26-hour
  banner below are what show things are current. An unchanged, still-failing outcome retried on a later
  tick also does **not** create a second notification — only a genuinely new error or a recovery does.
  This is computed from a `driveBackupLastNotifDedupe` field the Worker also writes onto the existing
  `config/driveBackupStatus` doc, so there's no separate dedupe store to manage.
- **26-hour stale warning**: the main dashboard (Control room → Overview) shows a persistent red warning
  banner — the same visual style as the existing "die not cleaned" warning — whenever
  `driveBackupLastSuccessAt` is missing or more than 26 hours old. It isn't dismissable; it only goes away
  once a fresh success is recorded, and it re-checks itself every few seconds even if nothing else changes
  (so it will appear on its own purely from time passing, not only after a new Firestore write).
- **Everything above runs without Claude, without any paid service, and within the existing Firebase
  Spark / Cloudflare free plans** — the Worker already had Firestore write access via its service account,
  so no new secret or binding was needed.
- **Browser push notifications (so an alert can reach you even with the Logbook closed) were evaluated,
  not built** — see the "Browser push notifications" section of the project chat for the write-up: it's
  technically possible on the free plans (raw Web Push + VAPID, no Firebase Cloud Messaging needed) but a
  meaningfully larger, more fragile piece of work (payload encryption, VAPID signing from inside the
  Worker, a push-subscription store, and a new service-worker `push` handler) than the in-app system above,
  which already satisfies every requirement except "closed browser." Build it only if that specific gap
  turns out to matter in practice.
- **Deploying the Firestore rule for this**: a new `backupNotifications` rule was added to
  `firestore.rules` (admin can read/mark-read; nothing else can create or delete — only the Worker's
  service account, which bypasses rules, ever creates one). Rules changes in this repo are deployed
  separately from the Cloudflare Pages site — run `firebase deploy --only firestore:rules` from this
  folder (or paste `firestore.rules` into Firebase Console → Firestore Database → Rules → Publish) the
  same way earlier rules changes here were deployed. Until that's done, the bell/badge will show a
  permission error instead of the notification list.

## Recovering the real production database (manual, deliberate — not a button)

This is only for real data loss. It is intentionally a few manual steps, not a single click, so it can't
happen by accident.

1. **Take a fresh backup first**, even if the database looks broken — Setup → Download backup now (or the
   latest file in Google Drive → "Twin Gulf Logbook Backups" → Daily/Monthly/Annual). You want a snapshot
   of the *current* bad state before touching anything, in case the restore itself needs undoing.
2. Confirm which backup you're restoring from and when it was taken (the Setup download, and every Drive
   backup's filename, both carry the date).
3. Both the manual download and the Google Drive backup produce the exact same JSON shape — the format
   Firestore's own `gcloud firestore import` does **not** expect (that only reads its own managed-export
   format, which this project doesn't produce — see "Alternative considered" below). Restoring this JSON
   format into the real production database is **intentionally not a button anywhere in this app** — it
   needs a dedicated one-off script, run by you, with your own credentials. Ask for this explicitly when
   it's actually needed; it has not been pre-built, on purpose, so it can't be triggered by accident.
4. After the import finishes, open the app as admin and spot-check the areas that mattered (recent
   readings, open jobs, operator list) before telling anyone to resume normal use.

## Alternative considered: Firestore's own managed export (needs Blaze — not pursued)

Before building the Google Drive Worker above, this was the other option on the table. It was **not
chosen** because it requires upgrading off Firebase's free Spark plan, which you asked to avoid — the
Google Drive Worker above achieves the same goal (automatic, off-device, validated, retained nightly
backups) entirely on free plans instead. Left here in case the one real gap in the Drive approach
(no subcollection recursion — see the manual backup's own note above) ever matters enough to revisit:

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
