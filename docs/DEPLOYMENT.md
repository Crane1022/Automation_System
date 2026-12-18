# Going live — deployment checklist

Tick these off in order when moving Widebed Automation from Crane's PC to a real server.
Each step says **how to check it worked**. Don't skip the checks.

## A. Before you start

- [ ] A small Linux server (2 vCPU, 4 GB RAM is plenty to start), Docker + Docker Compose installed.
- [ ] A domain name, e.g. `automation.widebed.com`, with its DNS **A record** pointing to the server's IP.
  *Check:* `ping automation.widebed.com` answers from the server's IP.
- [ ] Ports 80 and 443 open in the server firewall (nothing else needs to be open).
- [ ] A **backup** of the workflows from the PC: Settings → Backup and restore → *Download backup*.
  This file holds workflow drafts only — see [Backup and recovery](#h-backup-and-recovery) for what it leaves out.

## B. Firebase (project `widebed-automation`)

- [ ] Authentication → Settings → **Authorized domains**: add `automation.widebed.com`.
- [ ] Deploy rules, indexes and TTL policies from the project folder:
  `npx firebase-tools deploy --only firestore --project widebed-automation`
  *Check:* Firestore → Indexes shows all indexes as **Enabled** (can take a few minutes).
- [ ] Service-account key (`secret/…json`) copied to the server **outside the git folder**, `chmod 600`.

## C. Google sign-in for Gmail / Sheets

- [ ] Google Cloud console → APIs & Services → Credentials → your OAuth client →
  *Authorised redirect URIs*: add `https://automation.widebed.com/oauth/google/callback`.
- [ ] OAuth consent screen: while it is **Testing**, connections stop working after 7 days.
  Publish the app (or use an Internal app on Google Workspace) before relying on scheduled emails.

## D. Configure and start

```bash
git clone … widebed-automation && cd widebed-automation
cp .env.example .env            # fill in EVERY value (see below)
mkdir -p secrets && cp /secure/place/sa.json secrets/firebase-service-account.json
chmod 600 secrets/firebase-service-account.json
docker compose up -d --build
```

Values in `.env` that are easy to get wrong:

| Setting | Must be |
|---|---|
| `DOMAIN`, `PUBLIC_BASE_URL`, `CORS_ORIGINS` | your real address, `https://…`, no trailing `/` |
| `ENCRYPTION_KEY` | **the same key as on the PC** if you copy connections; otherwise a new one (`openssl rand -base64 32`). Keep a copy in a password manager — without it, saved connections can't be read. |
| `REDIS_PASSWORD` | a long random password |
| `SUPER_ADMIN_EMAILS` | `neokahoong.widebed@gmail.com` |
| `VITE_FIREBASE_*` | from Firebase console → Project settings → Your apps |

- [ ] *Check:* `docker compose ps` shows `api`, `web`, `worker`, `redis` as **running**.
- [ ] *Check:* `https://automation.widebed.com/healthz` shows `{"status":"ok"}` with a padlock (HTTPS).
- [ ] *Check:* sign in, Overview → **System health** says *Operational*, queue mode **bullmq**.

## E. After the first sign-in

- [ ] Credentials: reconnect Google (support@widebed.com) and press **Test**.
- [ ] Credentials: add the PMS Firebase connection **read-only**, only the collections you need.
- [ ] Settings → Backup and restore → **Restore from backup** (the file from step A). Open each restored
  workflow, pick its connections, press **Test run**, then **Publish** and switch it on.
- [ ] Settings → **Failure alerts**: pick the Google account, add your email, **Send test email**, switch on, Save.
- [ ] Run one real workflow end to end and check it on the Executions page.
- [ ] Schedules page lists every scheduled workflow with the right *next run* time (Malaysia time).

## F. Keep it healthy

- [ ] Backups: see [H. Backup and recovery](#h-backup-and-recovery). The *Download backup* file alone
  is **not** a full backup.
- [ ] Update: `git pull && docker compose up -d --build` (running jobs get 30 s to finish).
- [ ] More capacity: `docker compose up -d --scale worker=3`.
  Failure-alert cooldowns are shared through Firestore (`systemLeases`), so extra workers do not send extra alert emails.
- [ ] Assistant browser (optional): build the API with `docker/api-browser.Dockerfile` and set `ASSISTANT_BROWSER=true`.
- [ ] Look at the **Activity log** page now and then — it shows who changed what.

## G. Schedules on Vercel (free timer)

Vercel pauses the API when nobody uses the app, so Schedule Triggers don't fire by themselves.
An outside timer wakes it up and starts whatever is due.

1. Make a secret (at least 24 characters), e.g. `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`.
2. Vercel → project → Settings → Environment Variables → add `CRON_SECRET` = that secret (Production). Redeploy.
3. Check it: open `https://<your-domain>/cron/run-schedules?key=<secret>` → you see `{"ok":true,...}`.
4. [cron-job.org](https://cron-job.org) (free) → Create cronjob:
   - URL: `https://<your-domain>/cron/run-schedules?key=<secret>`
   - Schedule: every 5 minutes
   - Time zone: Asia/Kuala_Lumpur (only matters for the history view)
   - Turn on "notify on failure".
5. Leave `REDIS_URL` empty on Vercel (without a worker, Redis would only queue the runs).

How it behaves:
- Each call starts the latest occurrence of every active schedule if it was due in the last
  `CRON_CATCHUP_MINUTES` (default 180) and has not run yet. A daily 9:00 AM workflow runs at 9:00–9:05.
- Each occurrence runs **once**, however often the link is called.
- Occurrences from before the workflow was (re)published are skipped.
- The call waits up to `CRON_WAIT_SECONDS` (default 240) for the runs to finish, so Vercel keeps
  the function alive. cron-job.org may show a "timeout" for long runs; the run still finishes.
- AI Staff schedules are not covered (they need the always-on worker).

## H. Backup and recovery

### What *Download backup* (`GET /api/system/backup`) contains

| In the file | Not in the file |
|---|---|
| Every workflow's **draft** definition (steps, settings, sticky notes), name, description, tags | Published versions and version history (`workflowVersions`) |
| Per workflow: original id, status (active/inactive), department, folder **name**, published version number | Run history and step data (`workflowExecutions`), audit log |
| For each connection a workflow uses: its id, name and type — **a reference only** | Connection secrets (tokens, passwords, keys) and connection records themselves (`credentials`, `credentialSecrets`) |
| | Users and roles, folders, templates, custom steps, webhook endpoints (URLs / signing secrets), system settings (alerts, AI), AI Staff (agents, schedules, tasks, knowledge, chats), guest consent and comms logs, files |
| | `ENCRYPTION_KEY`, the Firebase service-account key, `.env`, Redis |

Header values that look like secrets are masked in the draft (`redactSecrets`). No plaintext secret is ever
exported, and none should be: keep it that way.

Restoring the file (*Restore from backup*) imports each workflow as a **new, switched-off copy** with a new id.
Connections are re-linked by id, or by name + type, only if a matching connection already exists. Webhook
URLs change (callers must be updated), and every restored workflow must be re-published and switched on.

So the file is a **portable copy of your workflow designs** (good for moving between systems, or undoing a
bad edit), not a disaster-recovery backup.

### What to back up, and where

1. **Firestore (the real platform backup).** Everything above lives in the `widebed-automation` Firestore
   database, including connection secrets, which are stored **encrypted** with `ENCRYPTION_KEY`.
   - Turn on Firestore **scheduled backups** (Firebase console → Firestore → Disaster recovery, or
     `gcloud firestore backups schedules create --database='(default)' --recurrence=daily --retention=14w`)
     and, ideally, **point-in-time recovery** (7 days).
   - Or a managed export to a bucket you control: `gcloud firestore export gs://<bucket>/$(date +%F)`.
   - The backup bucket / project must be restricted to admins: it contains the encrypted secrets.
2. **`ENCRYPTION_KEY`** — store it in a password manager, **separately** from the Firestore backup. Without it the
   encrypted connections in any backup can't be read; with it *and* the backup, they can — never keep them together.
   If you rotate it, keep the old key until every backup made with it has expired.
3. **Configuration** — `.env` values (other than secrets, which go in the password manager) and the Firebase
   service-account key (re-download from Google Cloud if lost; revoke the old one).
4. **Redis** needs no backup: it holds queued jobs and schedule timers, which the **API** re-registers from Firestore when it
   starts (`resyncSchedules`). Runs that were queued at the moment of loss are lost; check the Executions page.
5. **Download backup** file — keep monthly and before big changes, as an easy extra copy of the workflow designs.

### Recovery procedure

Facts this procedure is built on:

- The app always uses the project's **`(default)`** Firestore database (`getFirestore(app)` in
  `apps/api/src/firebase.ts`; there is no setting for another database). Pointing the app at a restored
  database is **not** an option without a code change.
- A Firestore **backup restore** (`gcloud firestore databases restore`) always creates a **new** database
  (`--destination-database` must not exist yet); it never writes into an existing one. So a restore is only a *staging copy*. Getting the data
  back into `(default)` is a separate **export → import** step.
- A Firestore **import** writes every document from the export, **overwriting** documents with the same path.
  It does **not** delete documents that are missing from the export, and it is not undone by stopping it.
  Anything created after the restore point stays (and may now point at data that was rolled back).

#### Test restore (safe, no downtime — do this every few months, and first in any real incident)

1. Restore the backup into a new, throw-away database:
   `gcloud firestore databases restore --source-backup=projects/widebed-automation/locations/<loc>/backups/<id> --destination-database=restore-check-<date>`
   (For a point in time inside the PITR window there is no restore step: export it directly, see step 4 below.)
2. Look at it in the Firebase / Google Cloud console: the collections you care about (`workflows`, `credentials`,
   `users`, `systemSettings` …) are there and from the expected date. The production app is untouched.
3. Delete the test database when done: `gcloud firestore databases delete --database=restore-check-<date>`.

#### Production recovery (needs downtime; overwrites live data)

Decide first what you are recovering from. If only a few workflows were broken by an edit, prefer the workflow's
**version history** (*Restore version*) or a single workflow from the *Download backup* file — both are far less
risky than rolling back the whole database.

1. **Announce downtime** and stop everything that writes or sends:
   - `docker compose stop api worker` (on Vercel: pause the project or remove `CRON_SECRET` and redeploy);
   - pause the cron-job.org job that calls `/cron/run-schedules`;
   - this also stops failure alerts, AI Staff tasks and scheduled runs. An occurrence that falls in the window may
     run late once after the restart or be skipped (depends on the timer); check the Executions page afterwards;
   - if PMS / webhooks call the app, expect those calls to fail during the window (they are not queued).
2. **Take a safety export of the current `(default)` database** before changing anything, so the recovery itself
   can be undone: `gcloud firestore export gs://<backup-bucket>/pre-restore-$(date +%F-%H%M) --database='(default)'`.
3. **Stage the restore point** in a new database (step 1 of the test restore) and check it (step 2).
4. **Export the staged copy** to the bucket:
   `gcloud firestore export gs://<backup-bucket>/restore-$(date +%F) --database=restore-check-<date>`
   (or, within the 7-day PITR window, export `(default)` straight from the past:
   `gcloud firestore export gs://<backup-bucket>/pitr-<time> --database='(default)' --snapshot-time=<RFC3339 time, whole minute>`).
5. **Make `(default)` match the restore point.** Choose one, explicitly:
   - *Overwrite only* (usual case — data was changed or deleted): go straight to step 6. Documents created after the
     restore point remain.
   - *Exact rollback*: first **delete the affected collections** in `(default)` (destructive; you have the safety
     export from step 2), e.g. `firebase firestore:delete workflows --recursive --project widebed-automation`.
     Only do this for collections you have decided to roll back.
6. **Import into `(default)`**:
   `gcloud firestore import gs://<backup-bucket>/restore-<date> --database='(default)'`
   (add `--collection-ids=…` to restore only some collections). Wait for the operation to finish:
   `gcloud firestore operations list`.
7. **Clear stale queue state** if you rolled back in time: queued jobs in Redis may refer to runs the restored data
   doesn't have. With everything stopped: `docker compose exec redis redis-cli -a "$REDIS_PASSWORD" FLUSHDB`.
   Schedules are re-registered from Firestore when the API starts, and runs left "queued" without a job are
   marked failed by the queue reconciliation.
8. **Start with the same `ENCRYPTION_KEY`** that was in use when the restore point was taken:
   `docker compose up -d api worker`. The **API** re-registers the schedules of every active workflow at start-up
   (`resyncSchedules`). Re-enable the cron-job.org job last.
9. **Check:** Overview → System health; Credentials → **Test** each connection; Schedules page shows the expected
   next runs; the Executions page for runs that were cut off. Runs are never re-run automatically (emails may already
   have been sent): retry them by hand only after checking.
10. Delete the staging database once you are sure: `gcloud firestore databases delete --database=restore-check-<date>`.
    Keep the safety export from step 2 until the recovery is confirmed.

Before relying on this, try steps 1–4 and 6 once against a **separate Firebase project** so the commands, bucket
permissions (the Firestore service agent needs access to the bucket) and timings are known.

*Lost `ENCRYPTION_KEY` (data intact):* the platform works but every saved connection fails to decrypt. Set a new key,
then reconnect / re-enter each connection on the Credentials page. Workflows keep pointing at the same connection ids.

*Only the Download-backup file survives:* set up a fresh deployment (steps A–E), recreate users and connections, then
*Restore from backup*, pick connections in each workflow, re-publish and switch on. Webhook callers need the new URLs.
Run history, audit log, consent records and AI Staff data cannot be recovered this way.

## If something goes wrong

| What you see | What to do |
|---|---|
| Browser says "not secure" / certificate error | DNS doesn't point to the server yet, or ports 80/443 are closed. Fix, then `docker compose restart web`. |
| Sign-in pop-up closes with an error | Domain missing from Firebase **Authorized domains** (step B). |
| "requires an index" / 503 on a page | Indexes not deployed or still building (step B). |
| Gmail: "access was revoked or expired" | Credentials → Reconnect. If it happens every 7 days, publish the OAuth app (step C). |
| Runs stay "Queued" | `docker compose logs worker` — usually Redis password mismatch. |
