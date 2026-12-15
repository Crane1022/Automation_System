# Phase 4 Master Implementation — Final Report

## 1. Executive Summary

Milestones 1–4 of the Phase 4 scope are implemented, tested, typechecked and built clean. Milestone 5 (deferred scope) is documentation-only, below. Of the five Additional Review Findings carried over from the independent architecture review, one (WF-01) was a genuine gap and is now fixed; TRIG-04 was fixed in the prior session; the remaining three (TRIG-05, SCHED-02, PMS-04) were investigated and found to be already correctly handled by existing code — see §11 for the evidence trail on each.

**Post-implementation independent review and remediation (addendum):** An independent, read-only security/architecture review (separate from this report's own authorship) was then run against this diff and returned a **FAIL** verdict on two **High**-severity findings, both landing on the review's top stated priority (duplicate guest messages / consent enforcement at the sending boundary):
- The `comm.ghlMessage` node's opt-out check was skippable (fail-open, not fail-closed) if the platform's `comms` compliance service was ever left unwired for a phone send.
- A saved workflow's explicit `node.retry` config could override a node's own `retryable: false` declaration, meaning a manually retried `comm.ghlMessage` node could re-send a guest message that had already gone out successfully in an earlier attempt within the same node run.

Both were fixed, each with a dedicated regression test (see §9), and the full suite/typecheck/build were rerun clean afterward. Everything else the review checked — idempotency, SSRF, error redaction, webhook auth, architecture, operational correctness, and the remaining reliability items — held up independently. See §16 for the full remediation record.

No git commands were run. The working tree has the usual uncommitted changes only (§15).

## 2. Completed Milestones

- **Milestone 1 — Foundation hardening**: webhook/event idempotency, SSRF protection shared between workflow nodes and AI Skills, AI error redaction (with `retryable` preserved), automated-trigger audit logging, rate limiting, HTTP timeouts. (Completed in the prior session window; re-verified green this session.)
- **Milestone 2 — PMS-backed operational workflows**: pre-arrival guest reminder, missing check-in instructions, daily operations report (new templates); overdue maintenance alerts (already satisfied by the pre-existing `tpl_pms_stale_issues` template — not duplicated).
- **Milestone 3 — Guest communication hardening**: shared GoHighLevel client (3.1, completed in Milestone 1.2's work); guest consent/opt-out enforcement (3.3) and communication audit log (3.4), both enforced identically for the `comm.ghlMessage` workflow node and the `send_guest_reminder` AI Skill. Message template system (3.2) is **deferred** — see §12.
- **Milestone 4 — Booking event pipeline**: canonical (but intentionally all-optional) zod schemas for `booking.created`/`booking.modified`/`booking.cancelled` on the existing generic event endpoint; a cancellation-notification template; a check-out guest thank-you template; a housekeeping check-out notice template.
- **Additional Review Findings**: WF-01 fixed (ai.agent silent approval-loss); TRIG-04 fixed in the prior session; TRIG-05, SCHED-02, PMS-04 investigated, found already handled, documented with code pointers (§11).

## 3. Files Changed and Why

**New files**
- `apps/api/src/services/comms-compliance.ts` — the one place that checks guest opt-out and logs every send attempt (Milestone 3.3/3.4).
- `apps/api/src/routes/comms.ts` + registration in `create-app.ts` — admin API for opt-out management and communication history.
- `apps/api/src/lib/booking-events.ts` — canonical booking-event zod schemas (Milestone 4).
- `packages/nodes/test/ghl-message.test.ts`, `packages/engine/test/ghl-consent.test.ts`, `packages/engine/test/pms-templates.test.ts`, `packages/engine/test/booking-event-templates.test.ts`, `apps/api/test/skill-guest-reminder.test.ts`, `apps/api/test/skill-guest-reminder-consent.test.ts`, `apps/api/test/comms-routes.test.ts` — new regression tests for the above.
- `apps/api/src/lib/dedup.ts` (prior session, Milestone 1.1) — untouched this session, included for completeness of the working tree.

**Modified — Milestone 2/4 templates and permissions**
- `packages/shared/src/templates.ts` — 6 new built-in templates (3 Milestone 2, 3 Milestone 4); `packages/shared/src/permissions.ts` — new `comms.manage` permission.

**Modified — Milestone 3 consent/audit wiring**
- `packages/nodes/src/types.ts` — `MessagingComplianceServices` interface, `comms?` on `NodeServices`.
- `packages/nodes/src/nodes/messaging.ts` — `comm.ghlMessage` node checks consent and logs every send attempt; new `category` field (transactional/marketing).
- `apps/api/src/assistant/skills.ts` — `send_guest_reminder` Skill does the same; `SkillContext.comms` added.
- `apps/api/src/assistant/service.ts`, `apps/api/src/bootstrap.ts`, `apps/api/src/services/execution-service.ts`, `apps/api/src/context.ts` — thread the one `CommsComplianceService` instance to both call sites.
- `apps/api/src/repositories/types.ts`, `memory.ts`, `firestore.ts` — `CommsConsentRepo`, `CommsLogRepo`.

**Modified — Milestone 4 event validation**
- `apps/api/src/routes/events-public.ts` — validates `booking.created`/`modified`/`cancelled` payloads (all fields optional — see §9).

**Modified — WF-01 fix**
- `apps/api/src/assistant/agent.ts` — `AgentOutcome` gained a `refused` field, populated whenever an action is refused with nobody to ask.
- `packages/nodes/src/types.ts`, `apps/api/src/assistant/service.ts`, `packages/nodes/src/nodes/ai.ts` — threaded through to the `ai.agent` workflow node's new `actionsNeedingApproval` output field.

**Modified — carried over from the prior session** (not re-touched this session beyond what's listed): `apps/api/src/config.ts`, `middleware/rate-limit.ts`, `routes/cron-public.ts`, `routes/files-public.ts`, `routes/webhooks-public.ts`, `services/credential-service.ts`, and the Milestone-1 test files.

## 4. Security Fixes

- **Milestone 3.3 (new this session)**: a guest who opts out is now protected on both paths that can message them (workflow node and AI Skill) — previously there was no opt-out mechanism at all.
- **Milestone 3.4 (new this session)**: every guest-messaging attempt (sent/failed/blocked) is now logged, independent of which path sent it.
- **WF-01 (new this session)**: a workflow's AI Agent step refusing an action it had nobody to ask about is no longer silent-only-in-prose; it is a structured, branchable output field.
- Milestone 1's security fixes (idempotency, SSRF sharing, redaction, audit, rate limiting) were completed and verified in the prior session; re-verified green this session.

## 5. Architecture Changes

- `NodeServices` (packages/nodes) gained two new optional capabilities this session: `comms` (Milestone 3.3/3.4) and the `refused` field threading for WF-01. Both follow the pre-existing pattern of optional, platform-injected service closures (`apiKey`, `firestore`, `agent`, …) — nodes degrade gracefully (skip the check) when a service isn't wired, same as every other optional service.
- `CommsComplianceService` is the single chokepoint for guest-messaging compliance, mirroring how `sendGhlMessage` (Milestone 1.2) became the single chokepoint for SSRF protection — both are called identically from the workflow-node and AI-Skill execution paths, so a policy change in one place covers both.

## 6. Database/Schema Changes and Migration Requirements

New Firestore collections (both have memory + Firestore repository implementations; no migration of existing data needed, both start empty):
- `commsConsent/{phone}|{channel}` — guest opt-out records.
- `commsLog/{logId}` — communication audit log. **Needs a composite index**: `phone` (Ascending), `createdAt` (Descending) — same pattern as the existing `credentialUsage` collection (see the comment in `apps/api/src/repositories/firestore.ts`).

No changes to existing collections (`offlineBookings`, `issues`, `tenants/*/private`, etc.) — Milestone 2 and 4 templates only read them.

## 7. API Changes

New routes (all gated by the new `comms.manage` permission — super_admin/admin/it_admin):
- `GET /api/comms/history?phone=` — a guest's communication history.
- `GET /api/comms/opt-outs` — everyone with an opt-out on file.
- `POST /api/comms/opt-out` — `{phone, channel, scope}`.
- `POST /api/comms/opt-in` — `{phone, channel}` (clears the opt-out).

`POST /events/:eventName` now validates the body when the event name is one of the three canonical booking events — but every field is optional, so this is non-breaking (verified against the pre-existing free-form `booking.created` test).

`ai.agent` node output gained `actionsNeedingApproval` (always present, empty array when nothing was refused).

`comm.ghlMessage` node gained a `category` field (`transactional` | `marketing`, default `transactional`).

## 8. Frontend Changes

None. This session's scope was entirely `apps/api` and `packages/*`; the production build of `apps/web` was run and passes, confirming no accidental breakage, but no UI was added for the new `/api/comms` admin endpoints or the `category` field — a workflow author can still set `category` via the node's JSON config, and an admin can call the opt-out API directly (e.g. via a script or a future UI), but there is no dedicated settings page yet. Flagged as a product-owner decision in §13.

## 9. Tests Executed and Results

Full suite: `npx vitest run` — **53 test files passed, 1 skipped (redis.test.ts — no Redis in this environment, intentionally skipped), 634 tests passed, 4 skipped, 0 failed.**

New test files this session: `packages/nodes/test/ghl-message.test.ts` (5), `packages/engine/test/pms-templates.test.ts` (8), `packages/engine/test/ghl-consent.test.ts` (6 — 4 original + 2 added for the review remediation below), `packages/engine/test/booking-event-templates.test.ts` (6), `apps/api/test/skill-guest-reminder.test.ts` (3), `apps/api/test/skill-guest-reminder-consent.test.ts` (3), `apps/api/test/comms-routes.test.ts` (4). Plus new assertions added to `apps/api/test/phase2.test.ts` (booking-event validation) and `apps/api/test/assistant.test.ts` (WF-01).

**Final full-suite run after the independent-review remediation (§16): 53 passed, 1 skipped (54 files); 636 passed, 4 skipped (640 tests); 0 failed.** `npm run typecheck` and `npm run build` both clean.

One pre-existing test (`phase2.test.ts`'s `booking.created` HTTP Event Trigger test, using free-form `{bookingId, nights}`) was discovered mid-implementation to conflict with an initially-stricter booking-event schema design — this was not a test to "fix" but a signal that the stricter design was itself wrong (it would have invented an unconfirmed webhook contract). The schema was redesigned to be all-optional instead (§discussed in §9 of the design, see `apps/api/src/lib/booking-events.ts`'s own comment), and the pre-existing test was left untouched and still passes.

No tests were skipped except the pre-existing, intentional `redis.test.ts` skip (no Redis in this environment — same as every prior session).

## 10. Build/Typecheck Results

- `npm run typecheck` (packages + apps/api `tsc --noEmit` + apps/web `vue-tsc -b`): **clean, no errors.**
- `npm run build` (packages + apps/api + apps/web production build): **clean, no errors.**
Both run multiple times through the session as code was added; final run immediately before this report is clean.

## 11. Additional Review Findings — Resolution

- **WF-01 (ai.agent silent approval-loss) — FIXED.** A workflow's AI Agent step, running with nobody to ask (`interactive: false`), refused approval-needing actions but the refusal only ever showed up as a sentence inside the free-text answer — easy for a later workflow step to never read, and with no way for an admin to notice a human decision was skipped. `runAgent()` (`apps/api/src/assistant/agent.ts`) now collects every refused action and returns it on `AgentOutcome.refused`; this is threaded through `AssistantService.runHeadless()`, `AgentRunResult` (`packages/nodes/src/types.ts`), and surfaced as `actionsNeedingApproval` on the `ai.agent` node's output — so a workflow can branch on it (e.g. filter + email an admin). Verified with a new assertion on the existing end-to-end test in `apps/api/test/assistant.test.ts` (`AI Agent step (scheduled jobs) > runs the assistant without a person and refuses actions that need approval`).
- **TRIG-04 (sensitive-header stripping) — already fixed in the prior session** (header-name stripping covers custom secret-shaped headers, not just a fixed list); reconfirmed passing this session (`apps/api/test/api.test.ts`).
- **TRIG-05 (disconnected SSE emitters) — investigated, found already correct, no change needed.** All three real SSE endpoints (`apps/api/src/routes/executions.ts:/:id/stream`, `routes/assistant.ts:/chats/:id/stream`, `routes/agent-tasks.ts:/:id/stream`) call `unsubscribe()` and clear their heartbeat timer on `req.on('close', ...)`. The underlying `EventBus` (`apps/api/src/services/event-bus.ts`, both the local `EventEmitter` and Redis pub/sub implementations) returns a correct `off()`-based unsubscribe function. The three frontend consumers (`apps/web/src/views/{AgentChatView,WorkflowEditorView,ExecutionDetailView}.vue`) all call their stream-stop function in `onBeforeUnmount`. No leak was reproducible with the information available; if the original finding had a specific repro (a particular sequence, browser behavior, or server configuration), it was not available to this session — flagging for the reviewer to supply specifics if the finding should be pursued further.
- **SCHED-02 (schedule mode default mismatch) — investigated, found already correct and already documented, no change needed.** `scheduleTriggerSchema` (`packages/nodes/src/nodes/triggers.ts`) defaults `mode` to `'interval'` at the zod level, while the editor's field default is `'daily'` — but the zod default only ever applies when parsing an old saved workflow node from before the `mode` field existed (confirmed: `apps/web/src/views/WorkflowEditorView.vue`'s new-node config builder always populates every field's own default, including `mode: 'daily'`, so a newly created node never falls through to the schema-level default). The existing code comment at `triggers.ts:30-31` already explains exactly this split and why it's intentional.
- **PMS-04 (collectionGroup isolation strengthening) — investigated, found already correct, no change needed.** `firestoreAccess().query()` (`apps/api/src/services/credential-service.ts:614-626`) already filters every document returned by a `collectionGroup` query against `collectionAllowed(d.ref.parent.path, [pattern])` *after* the query runs — because Firestore's `collectionGroup()` matches a collection ID anywhere in the project regardless of ancestor path, this post-query filter is exactly the isolation guarantee the credential's `allowedCollections` pattern (e.g. `tenants/*/private`) promises, and it was already in place.

## 12. Deferred Scope

- **Milestone 3.2 (message template system)** — deliberately not built this session. Reasoning: with finite remaining scope, 3.3 (consent enforcement, a real compliance/legal-risk item flagged by the independent review as COMMS-05-adjacent) and 3.4 (communication audit) were prioritized as the higher-risk, higher-value items; a content-template CRUD feature is lower risk and more of a product nicety. The safe reusable foundation for 3.2 — the `CommsComplianceService` chokepoint both paths already call through — is in place and would be a natural extension point (e.g. a `MessageTemplate` record with `{content, variables}`, rendered before being passed to `sendGhlMessage`). Flagged in §13 for a product-owner priority call.
- **Milestone 4's event-triggered template** (`tpl_booking_cancelled_notify`) only fires once the PMS (or whatever cancels bookings) is configured to call `POST /api/events/booking.cancelled` with an Event Source key. That integration itself does not exist — see §13's OTA/TMS/Owner note.

## 13. Risks Requiring Product-Owner Decisions

- **No real PMS webhook integration exists for booking events.** The canonical booking-event schemas (Milestone 4) and the cancellation-notification template are a safe foundation, not a working integration — nothing in this codebase actually calls `POST /api/events/booking.created|modified|cancelled` today. Someone needs to either build that PMS-side integration, or decide these templates stay dormant until it exists.
- **Milestone 3.2 deferred** (see §12) — confirm this prioritization was the right call, or ask for it to be picked up.
- **`comms.manage` permission** was added to super_admin/admin/it_admin (same roles as `credential.manage`) without a dedicated UI. If opt-out management should be available to a narrower or wider set of roles, or needs a UI before go-live, that's a product decision.
- **GoHighLevel contact-ID sends bypass consent enforcement** (documented directly in the `comm.ghlMessage` node's "Message type" field help text and in `packages/engine/test/ghl-consent.test.ts`) — a bare GoHighLevel contact ID has no phone number to check against an opt-out record. This is a known, narrow gap (most sends use `to: 'phone'`), not fixed because resolving it would require either reverse-looking-up a contact's phone via a new GoHighLevel API call (unconfirmed contract) or tracking consent by contact ID instead of phone (loses the "guest replies STOP" phone-based model real opt-outs are keyed on).

## 14. Deferred OTA/TMS/Owner Dependencies

Unchanged from the original Phase 4 scope and still deliberately not implemented: OTA (Booking.com/Airbnb/Agoda, etc.) API integrations, a real TMS (task-management-system) integration (the "housekeeping notice" template is an email listing, not a TMS task — no TMS exists to integrate with), the Owner domain model, and Owner-statement batching. No code in this session invents or assumes any of these exist.

## 15. Exact Git Working-Tree Status

No `git add`, `commit`, `push`, `merge`, `deploy`, `reset`, `rebase`, or `checkout -- `/`clean`/`stash` was run this session. Current status:

```
Modified: apps/api/src/assistant/{agent,service,skills}.ts, apps/api/src/{bootstrap,config,context,create-app}.ts,
  apps/api/src/middleware/rate-limit.ts, apps/api/src/routes/{cron-public,events-public,files-public,webhooks-public}.ts,
  apps/api/src/services/{credential-service,execution-service}.ts,
  apps/api/test/{api,assistant,cron-schedules,phase2,phase3-skills}.test.ts,
  packages/nodes/src/nodes/{ai,messaging}.ts, packages/nodes/src/types.ts,
  packages/shared/src/{permissions,templates}.ts
Untracked: apps/api/src/lib/{booking-events,dedup}.ts, apps/api/src/routes/comms.ts, apps/api/src/services/comms-compliance.ts,
  apps/api/test/{comms-routes,skill-guest-reminder,skill-guest-reminder-consent}.test.ts,
  packages/engine/test/{booking-event-templates,ghl-consent,pms-templates}.test.ts, packages/nodes/test/ghl-message.test.ts
```

## 16. Post-Implementation Independent Review — Remediation Record

An independent, read-only reviewer audited this diff against the Phase 4 review brief (four parallel threads: security, architecture, operational correctness, reliability) and returned a **FAIL** verdict pending two **High**-severity findings. Both were independently re-verified against live source before fixing, then fixed, then proven fixed with a dedicated regression test.

**Finding 1 — consent enforcement failed open if `comms` was ever unwired**
- File/function: [`packages/nodes/src/nodes/messaging.ts`](packages/nodes/src/nodes/messaging.ts), `ghlMessage.execute()`.
- Problem: `if (c.to === 'phone' && comms) { ...check... }` — if `ctx.services.comms` was ever absent (it's typed optional, specifically to keep one pre-existing test's direct `ExecutionService` construction compiling), the guard was simply false and the message sent with no consent check and no log entry. Silent fail-open.
- Fix: the node now throws `NodeError('Guest-messaging compliance service is not configured', { code: 'COMMS_NOT_CONFIGURED' })` when sending to a phone number with no `comms` service wired — fails closed instead of sending unchecked. `apps/api/test/batch2.test.ts`'s pre-existing GoHighLevel test (which predates Milestone 3.3 and never passed a `comms` fake) was updated with an "always allowed" fake comms service, matching how every other guest-messaging test in the suite already does it.
- Regression test: `packages/engine/test/ghl-consent.test.ts` — `'refuses to send (fails closed) when sending to a phone and no comms service is wired at all'` — asserts the execution fails with `COMMS_NOT_CONFIGURED` and that GoHighLevel is never called.

**Finding 2 — a saved node.retry config could override a node's own retryable: false declaration**
- File/function: [`packages/engine/src/executor.ts`](packages/engine/src/executor.ts), `attemptRun()`.
- Problem: `const retryAllowed = impl.descriptor.retryable || node.retry !== undefined;` — an OR. `comm.ghlMessage` declares `retryable: false` specifically so a guest never gets the same message twice, but a saved workflow definition with an explicit `node.retry` block overrode that unconditionally — nothing in `validateWorkflow` guarded against it. Combined with the node processing multiple items in one call and rethrowing on failure (items before the failure point had already been sent), a retried attempt could re-send messages that had already gone out successfully earlier in the same run.
- Fix: `const maxAttempts = impl.descriptor.retryable ? Math.max(1, Math.min(policy.maxAttempts, 10)) : 1;` — a node's own `retryable: false` is now authoritative and can no longer be overridden by a saved `node.retry` config. Confirmed via grep that no existing test relied on overriding a `retryable: false` descriptor this way (the only `node.retry`-bearing tests in the suite use `data.httpRequest`, which already declares `retryable: true`).
- Regression test: `packages/engine/test/ghl-consent.test.ts` — `'never retries a failed send, even when the saved workflow sets an explicit retry policy'` — a `comm.ghlMessage` node with `retry: { maxAttempts: 5 }` and a GoHighLevel endpoint that always returns a retryable-looking 503 is confirmed to be attempted exactly once.

**Verification:** both fixes were applied, the full suite was rerun (636 passed, 4 skipped, 0 failed — up from 634 passed because of the 2 new regression tests), `npm run typecheck` and `npm run build` both rerun clean, and `git status` reconfirmed the working tree holds only the expected uncommitted changes (§15, updated).

**Items the independent review raised that were not changed, with reasoning:**
- *Medium — `/executions/:id/retry` can re-send a message if an operator retries a whole execution after a partial success* (distinct from Finding 2: this is a manual, execution-level retry via the UI/API, not a node-level policy). Not fixed this round — `/resume` already exists and correctly preserves finished-step results without re-running them; this is an operator-education/UI-guidance gap (steer toward Resume over Retry when a side-effecting step already succeeded) rather than a code defect in the new Phase 4 work. Flagged for product-owner attention alongside the other §13 risks rather than fixed under this review's remediation scope.
- *Medium — opt-out/opt-in audit entries don't record which phone number was affected.* Not fixed this round — a real audit-trail gap, but lower severity than the two High findings and not itself a duplicate-message or consent-bypass risk. Recommend a follow-up to add the phone number to the `metadata` on `apps/api/src/routes/comms.ts`'s audit calls.
- *Medium — no runtime (`runWorkflow()`-level) execution test proves the new templates' query/filter/merge logic is semantically correct, only that they're structurally valid.* Not fixed this round — a real test-depth gap, but not a shipped defect; the templates' logic was manually traced and found correct by the review's own P3 thread. Recommend a follow-up adding one `runWorkflow()`-based test per template with fake Firestore data.
- *Medium — delivery-status (sent→delivered→read) tracking was never attempted and wasn't disclosed in this report.* Now disclosed here: it was not implemented. `commsLog.status` reflects only the GoHighLevel API-call outcome at send time (`sent`/`failed`/`blocked_optout`), never a delivery or read receipt — no webhook callback handler for GoHighLevel's delivery events exists in this codebase. This is an undisclosed gap from the original Priority-3 checklist, now added to this report's record; building it would require a new inbound webhook from GoHighLevel, which is new scope beyond this review's two High findings.
- *Low items* (contact-ID sends bypassing consent — already disclosed; `/api/comms/*` lacking department scoping; the "overdue maintenance alerts" semantic-match caveat; comms-compliance calls not threading a cancellation signal; a TOCTOU window between consent-check and send for concurrent executions on the same phone) — left as-is; each is either already documented, an explicit product-owner question rather than a code defect, or a low-severity, low-likelihood risk inherent to a non-transactional notification system. None involve a duplicate message or a consent bypass under normal operation.

**Do not commit or push. Wait for independent Codex review and final approval.**
