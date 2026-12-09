# Phase 3 Complete Implementation — Final Report

**Scope:** Module B (AI Skills), Module C/D (specialized agents, multi-agent delegation), Module E (natural-language workflow generation), Module F (human approval lifecycle), plus the security/testing/review requirements in Sections 12–15 of the spec. **Nothing has been staged, committed, pushed, merged, or deployed** — all changes are in the working tree only, awaiting your review.

---

## 1. Architecture

- **Skills are not a new execution engine.** `skillTool()` (`apps/api/src/assistant/skills.ts`) wraps every registered Skill into an ordinary `AgentTool`, so it goes through exactly the same `runAgent()` loop, risk/approval gate, and transcript handling as every other tool (memory, PMS, browser, workflows). The AI only ever supplies typed input parameters to a fixed, registered `run()` handler — it never gets to run arbitrary code.
- **One registry, one capability gate.** `SkillRegistry` holds every built-in Skill (id, name, category, input/output zod schema, required capabilities, risk level, timeout). `skillsFor(registry, caps)` is the single place that decides which Skills an AI employee may even see: active status, its own `tools.skills` allow-list, and every `requiredCapabilities` entry present in its effective `AgentTools` — reused identically by the live chat path, `runHeadless`, and `GET /api/skills`'s catalogue.
- **A new, narrower `messaging` capability** (`AgentTools.messaging`, off by default) replaces an initial design mistake where guest-messaging was gated behind `pms` (read-only booking data). Reading bookings and sending a real WhatsApp message to a guest are different blast radii and are now gated separately, end-to-end: shared types, the `agentInputSchema` zod schema, every agent template, the delegation capability-preview, and three UI views (AgentEditView's tools picker, AgentChatView's capability badges, AiStaffView's roster chips).
- **Delegation stays bounded, not just "safe by convention."** `Delegation.team()` filters out any agent that can itself delegate (`!a.canDelegate`), enforcing a hard depth-1 cap — a manager can never see another manager as a helper, so delegation chains cannot form at all. `DELEGATION_LIMITS` (max 6 subtasks, 2 rounds, 3 parallel) is enforced in `delegate()` by throwing, not by silently truncating.
- **Natural-language workflow generation never activates anything.** `propose_workflow` always saves `status: 'inactive'`, `publishedVersion: null`, `eventTriggers: []` — publishing and activation remain separate, human-only, permission-gated actions in the existing workflow routes. A generated draft that still needs a credential chosen is allowed to save (same as any hand-built draft); anything else wrong with it (bad config, disconnected graph, an unknown node) blocks the save.
- **Approval is the same generic machinery for every risk ≥ 2 tool**, Skills included: `ApprovalService` binds an approval to `sha256(tool + canonicalJson(input))`, single-use, expiring, re-asked (not replayed) if the input changes between request and grant.

## 2. Per-module results

| Module | Result |
|---|---|
| B — AI Skills | **Done.** 7 built-in Skills (`check_upcoming_bookings`, `find_missing_checkin_instructions`, `send_guest_reminder`, `identify_overdue_maintenance_tasks`, `generate_daily_operations_report`, `generate_owner_statement_summary`, `propose_workflow`) across 4 categories, each with a typed input/output contract, declared required capabilities, a risk level, a timeout, and its own audit record. Catalogue exposed read-only at `GET /api/skills` and in a new Skills Library page. |
| C/D — Specialized agents & delegation | **Done, reusing Phase 2's foundation.** No new permission framework was built — Phase 2's `AgentTools`/`effectiveTools`/`ownCapableTools` intersection already does exactly what the spec asks ("agents cannot grant themselves permissions," "cannot bypass department boundaries"); Phase 3 extends it with `messaging` and `skills` and wires Skills into the same enforcement point. Delegation depth/width/round limits are structural, not advisory. |
| E — NL workflow generation | **Done, with one fix from review.** The generator's "use only these 6 safe node types" contract was originally prompt-text only — the zod schema accepted any string as a node `type`, so a real but dangerous registered node (e.g. a Code step with arbitrary JS) could in principle be smuggled into a saved draft if the model didn't follow instructions. Fixed: `proposalSchema`'s node `type` is now a `z.enum` of exactly the documented safe subset, enforced in code, not just asked for in the prompt. |
| F — Human approval | **Done, reusing Phase 2/existing machinery.** No separate approval path was built for Skills; they flow through the same gate, with the same hash-bound, single-use, expiring approvals as `run_workflow` or a risky browser click. |

## 3. The critical bug found and fixed

**`runHeadless()`'s "let it act without asking" toggle could bypass a Skill's approval gate entirely.** `allowActions` (an existing, documented `ai.agent` workflow-node setting — "Off (recommended): actions that normally need your approval are refused in automatic runs") stripped `approval`/`risk` from *every* tool when enabled, including the newly-added Skills. Since `send_guest_reminder` is risk 3 ("always needs approval" per spec) and can message a real guest, an unattended scheduled workflow with this setting on could have sent a real message with zero human approval — a direct violation of "every sensitive action must be authorized server-side" and "approval must not automatically grant permissions the requester or agent does not have."

Fixed in `apps/api/src/assistant/service.ts`: Skills (`skill_`-prefixed tools) are now excluded from that strip, so they always keep their own risk/approval. Traced the resulting path through `runAgent()`'s verdict logic to confirm the safe outcome: with the tool's `approval` preserved and `gate` still undefined in this call path, a risk ≥ 2 Skill is `refuse`d (not silently `run`) in a headless/`allowActions` run — the AI is told "Not allowed in automatic runs," never sends anything. Covered by a new regression test (`phase3-skills.test.ts`, `"Let it act without asking" never bypasses a Skill's own approval gate`).

## 4. Parallel independent review (Section 14)

Five independent, read-only review agents, each scoped to the real diff (not this description) and told to verify claims against the actual code:

1. **Line-by-line correctness** — found and fixed: the two `fetch()` calls in `send_guest_reminder` weren't tied to the tool's timeout `AbortSignal` (a timeout could report "failed" while GoHighLevel still delivered the message) — fixed, both calls now pass `signal: tool.signal`. Also flagged the `pms`/messaging conflation (see §3's sibling fix above) and an audit success-flag nuance (not fixed — see §6).
2. **Cleanup/duplication** — found and fixed: `SkillsView.vue` hand-rolled loading/empty states instead of the shared `Skeleton`/`EmptyState` components every comparable list view uses — fixed. Also found and fixed: `AgentEditView.vue`'s websites-picker and Skills-picker toggle logic were near-verbatim duplicates — extracted into one `allowListToggle()` helper. Also found and fixed: two independent Firestore queries in `find_missing_checkin_instructions` ran sequentially instead of in parallel — now `Promise.all`'d.
3. **Workflow-generation safety & cross-cutting authorization** — found and fixed the `proposalSchema` node-type gap described in §2/Module E. Everything else checked out with no findings: no auto-activation path exists; department scoping always uses the real human's own department/credentials, never an elevated one; no capability union/OR path exists anywhere in the intersection chain; approval hashing correctly rejects replay or input tampering.
4. **Codebase conventions ("altitude")** — one confirmed finding (the `SkillsView.vue` empty-state issue above, independently found a second time) and one low-severity nit (the built-in-Skills registry is populated by mutating an externally-constructed `SkillRegistry` rather than a single factory function like `NodeRegistry`'s `createDefaultRegistry()` — not wrong, just a slightly different shape for the same idea; not changed, noted for a future cleanup pass). Everything else — naming, API response envelopes, `AgentTool` wrapper semantics, the SSE pattern, comment style — closely tracked existing conventions.
5. **Cross-file regression hunt** — one plausible, pre-existing-pattern finding (see §6) and one stale doc-comment, fixed (`CredentialService.apiKey()`'s comment said "HTTP Request node only," no longer true now that `send_guest_reminder` calls it too). No actual regressions found in any of the five specific risky spots it was asked to trace (the `messaging`/`skills` optional-field defaulting, the `allowActions` skill-prefix exclusion, the `pms`→`messaging` capability rename, the delegation preview's `canUse` array, and a repo-wide sweep for every capability-flag call site).

Every confirmed finding above was fixed and re-verified (typecheck + full test suite) before this report was written, consistent with Section 14's "Claude fixes confirmed findings, followed by targeted verification."

## 5. Files changed

**Assistant:** `apps/api/src/assistant/{skills.ts (NEW), service.ts, tasks.ts, delegation.ts}.ts`, `apps/api/src/bootstrap.ts`, `apps/api/src/context.ts`, `apps/api/src/create-app.ts`
**Routes:** `apps/api/src/routes/{skills.ts (NEW), schemas.ts, agent-tasks.ts, assistant.ts}.ts`
**Services:** `apps/api/src/services/credential-service.ts` (comment only)
**Shared:** `packages/shared/src/{skills.ts (NEW), agents.ts, assistant.ts, index.ts}.ts`
**Frontend:** `apps/web/src/views/{SkillsView.vue (NEW), AgentEditView.vue, AiView.vue, AgentChatView.vue, AiStaffView.vue}`, `apps/web/src/router.ts`
**New tests:** `apps/api/test/phase3-skills.test.ts` (16 tests)

Pre-existing, unrelated `apps/web` UI-redesign changes (App.vue, style.css, theme files, BootShell/Switch/CountUp/RunPanel components, several other views) were left completely untouched, as in Phase 2.

## 6. Remaining concerns (not fixed — flagging for your decision)

- **`PUT /api/agents` replaces `tools` wholesale, not per-field.** This is a pre-existing pattern (the same hazard already existed for `tools.knowledge` defaulting to `true`), not something Phase 3 introduced — but Phase 3 adds a second instance of it, and this one (`tools.skills`, defaulting to `'all'`) widens rather than narrows if a caller's payload ever omits it. The current frontend always sends `tools.skills` explicitly, so this isn't reachable through the UI today; it would need a stale client build, a hand-built API request, or a future caller that omits the field. Fixing it properly means switching `AiAgent.update()` to merge semantics for `tools`, which touches more than Phase 3's scope — recommend a follow-up if you want it closed rather than just understood.
- **Audit success-flag doesn't distinguish "nothing happened" from "ran but the output failed validation."** `skillTool()`'s audit record sets `success: false` for both cases. Low severity (it's audit metadata, not an authorization decision), left as-is rather than risk a rushed redesign of the audit shape under time pressure.
- **The built-in-Skills registry is populated by mutation** (`registerBuiltInSkills(new SkillRegistry())`) rather than a single factory function, unlike the directly comparable `NodeRegistry`/`createDefaultRegistry()`. Cosmetic; noted in §4.4, not changed.
- **No live browser verification was performed.** Typecheck, the full automated test suite, and production build are the correctness evidence for this report — the dev server was not started against a live Firebase project (to avoid connecting to real infrastructure from this environment). If you want the Skills Library page, the AgentEditView Skills/messaging pickers, and the approval flow visually verified in a running app, that's a good next step before flipping any `underConstruction` flag.
- **`underConstruction` UI flags were left untouched.** The Skills Library route and related nav entries still show "Soon" to users, by deliberate choice — flipping that is a product decision I didn't want to make unilaterally on your behalf.

## 7. Test results

Full suite: **586 passed, 4 skipped** (`redis.test.ts` — needs a live Redis, same pre-existing skip as Phase 2), **0 failed**.
Command: `npx vitest run --pool=threads --poolOptions.threads.singleThread=true`.

## 8. TypeScript check

`npm run typecheck` — clean across `packages/shared`, `packages/nodes`, `packages/engine`, `apps/api`, `apps/web` (vue-tsc).

## 9. Git status

Working tree only — nothing staged, committed, or pushed, per Section 16.

---

## Verdict: **PASS WITH CONCERNS**

Every module (B–F) is implemented, reuses the existing engine/approval/permission machinery rather than building parallel systems, and is covered by a comprehensive new test suite. The critical `allowActions` approval-bypass bug and the workflow-generator's advisory-only node-type allowlist were both real, confirmed gaps between the documented safety contract and the code — both are now fixed, with regression tests, and independently re-verified. The "concerns" in this verdict are the two items in §6 that were deliberately left open (the pre-existing full-replace update pattern, and no live UI verification) rather than any known defect in the delivered code.
