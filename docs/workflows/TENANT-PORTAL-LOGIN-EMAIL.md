# Tenant portal: email the login — setup

`Tenant_Portal_Login_Email.widebed.json` is a Widebed Automation workflow with **two independent triggers** that both end in the same kind of email:

| Branch | Trigger | When it fires | What it does |
| --- | --- | --- | --- |
| A | **Webhook** ("Password made in PMS") | The instant staff click **Make password** / **Reset password** on a booking in the PMS | Emails the tenant their login straight away |
| B | **Schedule** ("Every day, 9:00 AM") | Every morning, for any booking checking in in exactly one of the configured day-counts (default 3 and 1) that hasn't had this email for that arrival date | Calls the Owner Portal's own automation endpoint to make the password, then emails the tenant |

Both branches send the same message: the sign-in link, booking no., password, the dates they can sign in, and a line asking them to reply or contact Widebed if they need help.

**No double sends:** after sending, each branch writes `tenantPortalLoginSent` on the booking with the arrival date the email was for. Branch B checks that field before sending, so the daily 9:00 AM run never re-emails a booking it already covered for the same check-in date — only a genuinely changed check-in date (or a booking that has never been sent) gets through. Branch A doesn't need that guard (it only fires on a real staff click), but writes the same field for one consistent record of when a tenant was last sent their login.

**Settings page:** this workflow has a "Reminder settings" step, so after importing it, the sliders button at the top of the editor (and the ⚙ menu on the Workflows list) shows a **Settings** page with one value: **Days before check-in to send the login (e.g. 3, 1)** — a comma list, default `3, 1`. Every number is checked each morning; a booking already sent for its current arrival date is skipped regardless of how many numbers match, so a second number is really a safety net for a booking made too late for the first (e.g. booked only 2 days before check-in — it never sees a "3 days before" morning, but does see "1 day before"). Staff change this list without opening any step. This is automatic for any workflow that has that kind of step — a workflow with none simply has no Settings button, nothing to set up by hand.

**The "mark sent" steps never fail the run:** both "Mark login sent" steps (the one right after Make/Reset, and the one after the daily reminder) have "If this step fails" set to **Continue**. The email has already gone out by the time either runs — if the booking lookup just before it can't find a match (a test run using the webhook step's sample data, a booking no. typed wrong, or a booking deleted in between), the bookkeeping write is skipped but the execution still shows as succeeded, since the only thing that actually matters to the tenant — the email — already happened.

**Staff can also send it on demand:** the PMS's Tenant portal tab shows a fourth tile, **Login email**, next to Login id / Password / Can sign in — a tick once it's been sent for the booking's current arrival date, "Not sent yet" otherwise. Right after Make/Reset password, a **Send email?** button posts the same login to this workflow immediately (on top of the automatic instant-send below), so staff get visible confirmation instead of only a silent background call.

## 1. Create 3 connections first (Credentials page)

Use these **exact names** — the importer links them automatically when the names match:

1. **"Widebed PMS (tenant portal emails)"** — Firebase project connection to `widebed-pmsdashboard`, **read-only OFF** (it writes the sent-status mark above). Allowed collections:
   ```
   offlineBookings
   tenants/*/private
   offlineBookings/*/private
   ```
2. **"Owner Portal automation key"** — an **API key / token** connection:
   - Header name: `X-Automation-Key`
   - Value: the Owner Portal's `TENANT_AUTOMATION_KEY` environment value (same one in Vercel)
   - Allowed website: `widebed-assist.vercel.app`
3. **"Sending Gmail account"** — the Google account the emails should come from.

## 2. Import

Workflows → Import → choose `Tenant_Portal_Login_Email.widebed.json`.

## 3. Branch B (days-before) — works immediately

This branch only calls APIs that already exist (`POST /api/tenant`, `action: "issue"`, which the Owner Portal built exactly for "the check-in email system" — see `OwnerPortal/api/tenant.js`). No PMS or Owner Portal code changes needed.

- **Test run** the workflow on a day a real booking checks in in exactly one of the configured day-counts, and check the preview before switching it Active.
- A booking that already has a password (staff beat it to it with "Make password") gets a 409 from the Owner Portal and is skipped here — no duplicate email.

## 4. Branch A (instant, on "Make password" click) — one env var + redeploy

The Owner Portal server (`OwnerPortal/api/tenant.js`) now notifies this webhook itself, right after a **staff** Make/Reset — it looks up the tenant's name and email from the PMS (`tenants/{id}/private/contact`, or `offlineBookings/{id}/private/contact` for a booking with no linked tenant) and calls out, best-effort (it never blocks or fails the staff action if the automation is slow or down). It never fires for Branch B's own `issue` call, which already has what it needs and emails the tenant itself.

To switch it on:

1. Publish this workflow, open the **"Password made in PMS"** step, and copy both its webhook URL **and its signing secret** (`whsec_...`) — both are available from the step's details, any time you need them again.
2. On the Owner Portal's Vercel project (Production **and** Preview), add:
   ```
   TENANT_PASSWORD_WEBHOOK_URL=<the webhook URL>
   TENANT_PASSWORD_WEBHOOK_SECRET=<the whsec_... secret>
   ```
3. Redeploy the Owner Portal.
4. Click **Make password** on a test booking and check the workflow's Executions page for the run, and that the email arrives.

Nothing in the PMS itself needed to change — the notification is sent from the Owner Portal server, which already had everything it needed (the booking, the fresh password, and PMS read access to look up the tenant's contact).

**If no run shows up on the Executions page at all:** the step's "Requires a signature" is on by default, and the Owner Portal signs every call with `TENANT_PASSWORD_WEBHOOK_SECRET`. Without that secret set (or if it's wrong), the automation rejects the call with 401 *before* logging anything — no execution, and no error on the PMS side either, since the call is best-effort. Setting "Websites that may call it" / origins does nothing here: that only applies to calls made from a browser page, and this is a server-to-server call with no Origin header at all.

## 5. The "Login email" tile and "Send email?" button (PMS)

These need the PMS (`TenantPortalBox.vue`) and Owner Portal (`api/tenant.js`) code deployed — same build/deploy step as everything above, nothing extra to configure:

- The Owner Portal's `status` action now also returns `loginEmailSent` / `loginEmailSentAt`, read straight from the `tenantPortalLoginSent(At)` fields this workflow writes on the PMS booking. True only for the booking's *current* arrival date, so a changed check-in date shows "Not sent yet" again until it's actually resent.
- A new `sendLoginEmail { bookingId, password }` staff action re-posts the already-shown password to this same workflow (same roles as Reset). Unlike the automatic instant-send, it is not best-effort — it reports a real error (no webhook configured, no email on file, automation unreachable) back to the button, instead of failing silently.
- The password is never stored on the Owner Portal, so this only works for a password just made or reset *this session* — the "Send email?" button only appears right after Make/Reset, in the same box that already shows it once.
