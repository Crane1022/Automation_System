import type { FileService } from './file-service.js';
import type {
  ExecutionEvent,
  ExecutionStatus,
  ExecutionStep,
  Item,
  TriggerType,
  Workflow,
  WorkflowDefinition,
} from '@widebed/shared';
import { MAX_SUBWORKFLOW_DEPTH, TERMINAL_STATUSES, WORKFLOW_FAILED_EVENT, WORKFLOW_SCHEMA_VERSION, customStepVisible, redactSecrets, redactUrlQuery, searchTokensOf, summarizeRun, explainError } from '@widebed/shared';
import type { RunSummaryStep } from '@widebed/shared';
import type { RunResult } from '@widebed/engine';
import { readFileContent } from './text-extract.js';
import { createHash } from 'node:crypto';
import type { AgentRunRequest, AgentRunResult, ChatMemoryAccess, FirestoreAccess, MessagingComplianceServices, NodeRegistry, NodeServices, SafeHttpClient } from '@widebed/nodes';
import { NodeError } from '@widebed/nodes';
import { runWorkflow, validateWorkflow, WorkflowValidationError } from '@widebed/engine';
import type { Repositories, StoredExecution } from '../repositories/types.js';
import type { EventBus } from './event-bus.js';
import type { ExecutionQueue } from './queue.js';
import type { CredentialService } from './credential-service.js';
import type { AuditFn } from './audit.js';
import { deterministicId, newId, nowIso } from '../lib/ids.js';
import { conflict, HttpError, notFound, unprocessable } from '../lib/http-error.js';

export interface StartExecutionInput {
  workflow: Workflow;
  /** "published" runs the immutable snapshot; "draft" runs a frozen copy of the editor draft. */
  mode: 'published' | 'draft';
  triggerType: TriggerType;
  triggerNodeId?: string;
  triggerItems?: Item[];
  initiatedBy: string | null;
  idempotencyKey?: string | null;
  untilNodeId?: string;
  retryOf?: string | null;
  /** Draft runs (and the workflows they call): send emails to this address and skip writes and sends. */
  safeTest?: { emailTo: string; dryRun?: boolean } | null;
  /** “Run another workflow”: the calling run, and how deep this one is. */
  parentExecutionId?: string | null;
  depth?: number;
  /** Don't queue: the caller runs it itself right away (used by “Run another workflow”). */
  noQueue?: boolean;
  /** Re-run from the failed step: the run started again, and the outputs taken over (JSON). */
  resumedFrom?: string | null;
  reuseJson?: string | null;
}

export interface ExecutionServiceDeps {
  repos: Repositories;
  registry: NodeRegistry;
  bus: EventBus;
  queue: ExecutionQueue;
  http: SafeHttpClient;
  credentials: CredentialService | null;
  /** Guest-messaging opt-out enforcement and communication audit (Milestone 3.3/3.4). */
  comms?: MessagingComplianceServices;
  runCode: NodeServices['runCode'];
  timeoutMs: number;
  waitMaxMs: number;
  /** Webhook uploads and AI pictures. */
  files?: FileService | null;
  /** Max size of trigger data + draft definition stored on the execution document. */
  maxPayloadBytes?: number;
  /** For links in “When a workflow fails” items. */
  publicBaseUrl?: string;
  /** AUDIT-02: records a schedule-triggered run (both the in-process timer and /cron/run-schedules go through fireSchedule()). */
  audit?: AuditFn;
}

/**
 * Owns the life-cycle of an execution:
 *   pending → queued → running (⇄ waiting) → success | failed | cancelled
 *
 * `start()` runs in the API. `process()` runs wherever jobs are processed
 * (the same process in dev, worker containers in production). Everything a run
 * needs is stored on the execution document, so they never share memory.
 */
export class ExecutionService {
  private controllers = new Map<string, AbortController>();
  private reconcileTimer: NodeJS.Timeout | undefined;

  constructor(private deps: ExecutionServiceDeps) {
    deps.bus.onCancelRequest((id) => this.controllers.get(id)?.abort(new Error('cancelled')));
  }

  get queue() {
    return this.deps.queue;
  }

  /** Begin consuming jobs in this process. */
  startWorker() {
    this.deps.queue.startProcessing(
      (id) => this.process(id),
      (id, reason) => this.handleLost(id, reason),
    );
    // In-process mode has recoverInterrupted()/failAbandoned(); Redis mode needs its own
    // sweep because a job can go missing (crash between the Firestore write and queue.add)
    // without BullMQ ever calling handleLost().
    if (this.deps.queue.mode === 'redis' && !this.reconcileTimer) {
      this.reconcileTimer = setInterval(
        () => void this.reconcileQueue().catch((err) => console.error('[reconcile]', (err as Error).message)),
        5 * 60_000,
      );
      this.reconcileTimer.unref?.();
    }
  }

  /** Stops the periodic Redis-mode reconciliation sweep started by startWorker(). */
  stopWorker() {
    clearInterval(this.reconcileTimer);
    this.reconcileTimer = undefined;
  }

  /* ------------------------------------------------------------------ start */

  async start(input: StartExecutionInput): Promise<{ executionId: string; deduplicated: boolean }> {
    const { repos, registry } = this.deps;
    const wf = input.workflow;

    let definition: WorkflowDefinition;
    let versionNumber: number | null = null;
    let versionId: string | null = null;
    if (input.mode === 'published') {
      if (!wf.publishedVersionId) throw unprocessable('This workflow has not been published yet');
      const version = await repos.versions.get(wf.publishedVersionId);
      if (!version) throw unprocessable('Published version is missing');
      definition = { schemaVersion: WORKFLOW_SCHEMA_VERSION, nodes: version.nodes, connections: version.connections, settings: version.settings };
      versionNumber = version.versionNumber;
      versionId = version.versionId;
    } else {
      definition = wf.draftDefinition;
    }

    const triggerNodeId = input.triggerNodeId ?? pickTrigger(definition, registry, input.triggerType);
    if (!triggerNodeId) throw unprocessable('Add a trigger node to start the workflow');

    // Fail fast with a clear message instead of queueing a run that cannot start.
    const blocking = validateWorkflow(definition, registry).filter((i) => i.severity === 'error' && !i.nodeId);
    if (blocking.length) throw unprocessable('Workflow is invalid', blocking);

    const triggerItems = input.triggerItems ?? [];
    const definitionJson = input.mode === 'draft' ? JSON.stringify(definition) : null;
    const size = JSON.stringify(triggerItems).length + (definitionJson?.length ?? 0) + (input.reuseJson?.length ?? 0);
    if (size > (this.deps.maxPayloadBytes ?? 700 * 1024)) throw new HttpError(413, 'Trigger data is too large to start a run');

    // Idempotency: same key for the same workflow → same id; createIfAbsent is atomic.
    const executionId = input.idempotencyKey ? deterministicId('exe', wf.workflowId, input.idempotencyKey) : newId('exe');

    const exec: StoredExecution = {
      executionId,
      workflowId: wf.workflowId,
      workflowName: wf.name,
      department: wf.department,
      workflowVersion: versionNumber,
      workflowVersionId: versionId,
      isTestRun: input.mode === 'draft',
      status: 'pending',
      triggerType: input.triggerType,
      initiatedBy: input.initiatedBy,
      idempotencyKey: input.idempotencyKey ?? null,
      retryOf: input.retryOf ?? null,
      createdAt: nowIso(),
      startedAt: null,
      completedAt: null,
      duration: null,
      errorSummary: null,
      stepCount: 0,
      triggerItems,
      triggerNodeId,
      definitionJson,
      untilNodeId: input.untilNodeId ?? null,
      safeTest: input.safeTest ? { emailTo: input.safeTest.emailTo, ...(input.safeTest.dryRun ? { dryRun: true } : {}) } : null,
      parentExecutionId: input.parentExecutionId ?? null,
      depth: input.depth ?? 0,
      ...(input.resumedFrom ? { resumedFrom: input.resumedFrom, reuseJson: input.reuseJson ?? null } : {}),
    };

    if (!(await repos.executions.createIfAbsent(exec))) return { executionId, deduplicated: true };
    if (input.noQueue) {
      await repos.executions.update(executionId, { status: 'queued' });
      return { executionId, deduplicated: false };
    }

    try {
      await repos.executions.update(executionId, { status: 'queued' });
      await this.deps.queue.add(executionId);
      this.emit({ type: 'execution.status', executionId, status: 'queued' });
    } catch (err) {
      await repos.executions.update(executionId, { status: 'failed', errorSummary: (err as Error).message, completedAt: nowIso() });
      throw err;
    }
    return { executionId, deduplicated: false };
  }

  /**
   * Called by the scheduler (and /cron/run-schedules) for each occurrence of a Schedule Trigger.
   * Returns the run, or null when the workflow / trigger is no longer active.
   */
  async fireSchedule(workflowId: string, nodeId: string, scheduledFor: string, occurrenceKey: string): Promise<{ executionId: string; deduplicated: boolean } | null> {
    const wf = await this.deps.repos.workflows.get(workflowId);
    if (!wf || wf.status !== 'active' || !wf.publishedVersionId) return null;
    const version = await this.deps.repos.versions.get(wf.publishedVersionId);
    const node = version?.nodes.find((n) => n.id === nodeId && n.type === 'trigger.schedule');
    if (!node) return null;
    const result = await this.start({
      workflow: wf,
      mode: 'published',
      triggerType: 'schedule',
      triggerNodeId: nodeId,
      triggerItems: [{ json: { scheduledFor, timezone: (node.config.timezone as string) ?? null } }],
      initiatedBy: null,
      idempotencyKey: occurrenceKey,
    });
    // Only a genuinely new execution is recorded — a second tick for the same occurrence
    // (two overlapping timers, a retried /cron/run-schedules call) is deduplicated above and
    // must not create a second audit entry for work that never actually ran again.
    if (!result.deduplicated) {
      await this.deps.audit?.({ actorId: null, action: 'schedule.triggered', resourceType: 'execution', resourceId: result.executionId, metadata: { workflowId, nodeId, scheduledFor } });
    }
    return result;
  }

  /* ------------------------------------------------------------------ cancel / retry */

  async cancel(executionId: string): Promise<{ status: 'cancelled' | 'requested' }> {
    const exec = await this.deps.repos.executions.get(executionId);
    if (!exec) throw notFound('Execution not found');
    if (TERMINAL_STATUSES.includes(exec.status)) throw conflict(`Execution already ${exec.status}`);
    if (exec.status === 'pending' || exec.status === 'queued') {
      if (await this.deps.queue.remove(executionId)) {
        await this.finalize(executionId, 'cancelled', 'Cancelled before start', null);
        return { status: 'cancelled' };
      }
    }
    // Without Redis, a run this process doesn't own and that is past its time limit can't still be
    // running: the server that ran it was stopped or paused (e.g. Vercel). Close it now.
    if (this.isAbandoned(exec)) {
      await this.finalize(executionId, 'cancelled', 'Cancelled. The server running it had stopped (it was stuck).', exec.startedAt, exec.stepCount);
      return { status: 'cancelled' };
    }
    // Running (or just picked up): ask whichever process runs it to stop.
    await this.deps.bus.requestCancel(executionId);
    return { status: 'requested' };
  }

  /** In-process mode: not running here and older than the time limit (+2 min) → nobody is running it. */
  private isAbandoned(exec: StoredExecution, now = Date.now()) {
    if (this.deps.queue.mode !== 'in-process' || this.controllers.has(exec.executionId)) return false;
    if (!['pending', 'queued', 'running'].includes(exec.status)) return false;
    const since = Date.parse(exec.startedAt ?? exec.createdAt);
    return Number.isFinite(since) && now - since > this.deps.timeoutMs + 120_000;
  }

  /**
   * Marks runs that were left "running" by a stopped/paused server as failed, so they don't
   * stay "Running" forever. Called by /cron/run-schedules. Returns how many were closed.
   */
  async failAbandoned(now = Date.now()): Promise<number> {
    if (this.deps.queue.mode !== 'in-process') return 0;
    const open = await this.deps.repos.executions.listByStatus(['pending', 'queued', 'running'], 200);
    let n = 0;
    for (const e of open) {
      if (!this.isAbandoned(e, now)) continue;
      await this.finalize(e.executionId, 'failed', 'Stopped: the server running it was paused or restarted before it finished (it went over the time limit).', e.startedAt, e.stepCount);
      n++;
    }
    return n;
  }

  async retry(executionId: string, actorId: string, confirmDuplicateSideEffects = false): Promise<{ executionId: string }> {
    const { repos, registry } = this.deps;
    const exec = await repos.executions.get(executionId);
    if (!exec) throw notFound('Execution not found');
    if (exec.status !== 'failed' && exec.status !== 'cancelled') throw conflict('Only failed or cancelled executions can be retried');
    if (exec.isTestRun) throw conflict('Test runs cannot be retried. Run the workflow again from the editor.');
    if (!exec.triggerItems) throw conflict('This execution cannot be retried safely (trigger data was not kept)');
    // Retry replays the whole workflow from its trigger — unlike Resume, it does NOT skip steps
    // that already succeeded. A step that already sent a message or wrote to another system
    // (category "communication", not retryable — see NodeDescriptor.retryable's own doc: "idempotent
    // or read-only operations") would run again and repeat that real-world effect. Refuse by default;
    // the caller must either use Resume (when available — it correctly skips finished steps) or pass
    // confirmDuplicateSideEffects to proceed anyway with full awareness.
    if (!confirmDuplicateSideEffects) {
      const steps = await repos.executions.listSteps(executionId);
      const repeated = steps.find((s) => s.status === 'success' && sideEffecting(registry, s.nodeType));
      if (repeated) {
        const what = `“${repeated.nodeName}” already ran successfully (e.g. sent a message or wrote to another system) — retrying from the start would do it again.`;
        throw new HttpError(409, exec.resumeJson ? `${what} Use “Run again from where it stopped” instead.` : what, { code: 'DUPLICATE_SIDE_EFFECT', resumable: !!exec.resumeJson });
      }
    }
    const wf = await repos.workflows.get(exec.workflowId);
    if (!wf) throw notFound('Workflow no longer exists');
    // Pin the retry to the exact version that failed, not the newest one.
    const pinned: Workflow = { ...wf, publishedVersionId: exec.workflowVersionId, publishedVersion: exec.workflowVersion };
    const res = await this.start({
      workflow: pinned,
      mode: 'published',
      triggerType: 'retry',
      triggerNodeId: exec.triggerNodeId ?? undefined,
      triggerItems: exec.triggerItems,
      initiatedBy: actorId,
      retryOf: exec.executionId,
      // Deterministic on the source execution: concurrent or repeated Retry calls for the
      // same failed/cancelled run all resolve to the one resulting execution, not a new one each time.
      idempotencyKey: `retry:${exec.executionId}`,
    });
    return { executionId: res.executionId };
  }

  /**
   * Starts a failed run again from its failed step, with the same data and version:
   * steps that finished keep their results and are not repeated (no second email).
   */
  async resume(executionId: string, actorId: string): Promise<{ executionId: string }> {
    const { repos } = this.deps;
    const exec = await repos.executions.get(executionId);
    if (!exec) throw notFound('Execution not found');
    if (exec.status !== 'failed' && exec.status !== 'cancelled') throw conflict('Only failed or stopped runs can start again from the failed step');
    if (exec.isTestRun) throw conflict('Test runs cannot be started again. Run the workflow again from the editor.');
    if (!exec.resumeJson || !exec.triggerItems) throw conflict('This run did not keep its steps’ results (it is too big, or older than this feature). Use Retry to run it from the start.');
    const wf = await repos.workflows.get(exec.workflowId);
    if (!wf) throw notFound('Workflow no longer exists');
    const pinned: Workflow = { ...wf, publishedVersionId: exec.workflowVersionId, publishedVersion: exec.workflowVersion };
    const res = await this.start({
      workflow: pinned,
      mode: 'published',
      triggerType: 'retry',
      triggerNodeId: exec.triggerNodeId ?? undefined,
      triggerItems: exec.triggerItems,
      initiatedBy: actorId,
      retryOf: exec.executionId,
      resumedFrom: exec.executionId,
      reuseJson: exec.resumeJson,
      // Distinct prefix from retry's key: Resume and Retry of the same source execution
      // are different operations and must not collide on the same deterministic id.
      idempotencyKey: `resume:${exec.executionId}`,
    });
    return { executionId: res.executionId };
  }

  /**
   * In-process mode only: runs left "queued"/"running" by a previous process
   * cannot resume (the queue lived in memory), so they are marked failed.
   * With Redis, queued jobs survive and stalled ones are handled by handleLost().
   */
  async recoverInterrupted(): Promise<number> {
    if (this.deps.queue.mode !== 'in-process') return 0;
    const stale = await this.deps.repos.executions.listByStatus(['pending', 'queued', 'running', 'waiting'], 500);
    let n = 0;
    for (const e of stale) {
      if (this.controllers.has(e.executionId)) continue;
      await this.deps.repos.executions.update(e.executionId, { status: 'failed', errorSummary: 'Interrupted by a server restart', completedAt: nowIso() });
      n++;
    }
    return n;
  }

  /**
   * Redis mode only: finds executions left "queued"/"running"/"waiting" whose BullMQ job
   * is gone — most commonly a crash between the Firestore "queued" write and queue.add()
   * in start(), which recoverInterrupted()/failAbandoned() (in-process only) and BullMQ's
   * own stall detection (handleLost(), which needs a job to have existed) both miss.
   *
   * A missing job never proves the run is safe to replay — it may already have sent an
   * email or made a booking elsewhere before the queue write failed — so this only ever
   * marks a stale execution failed, never re-enqueues it. Genuinely active jobs (still
   * known to the queue, or running in this very process) and anything still within its
   * time budget are left alone. finalize()'s atomic CAS makes repeated or concurrent
   * calls from multiple instances safe: at most one of them wins per execution.
   *
   * "Run another workflow" children are started with `noQueue: true` (runChildWorkflow()),
   * so they never have a BullMQ job and their AbortController lives only in whichever
   * instance is running their parent — a sibling instance's sweep must not mistake that
   * for abandonment while the parent might still genuinely be running it. A child is only
   * ever considered here once its parent has itself reached a terminal status (or no longer
   * exists), at which point nothing will ever come back to finish it and it's safe to sweep.
   *
   * A single execution's lookup failing (e.g. a transient Redis hiccup) is logged and
   * skipped, not allowed to abort the rest of the sweep.
   */
  async reconcileQueue(now = Date.now()): Promise<{ checked: number; recovered: number }> {
    if (this.deps.queue.mode !== 'redis') return { checked: 0, recovered: 0 };
    const open = await this.deps.repos.executions.listByStatus(['queued', 'running', 'waiting'], 500);
    let recovered = 0;
    for (const e of open) {
      try {
        if (this.controllers.has(e.executionId)) continue; // genuinely running right here
        const since = Date.parse(e.startedAt ?? e.createdAt);
        if (!Number.isFinite(since) || now - since <= this.deps.timeoutMs + 120_000) continue; // still within its time budget
        if (e.parentExecutionId) {
          const parent = await this.deps.repos.executions.get(e.parentExecutionId);
          if (parent && !TERMINAL_STATUSES.includes(parent.status)) continue; // parent may still be running it, elsewhere
        }
        if (await this.deps.queue.has(e.executionId)) continue; // the queue still knows about it
        const won = await this.finalize(
          e.executionId,
          'failed',
          'Marked failed by reconciliation: its queue job was missing and the run was stale. Use Retry if it is safe to run again.',
          e.startedAt,
          e.stepCount,
        );
        if (won) recovered++;
      } catch (err) {
        console.error(`[reconcile] could not check execution ${e.executionId}:`, (err as Error).message);
      }
    }
    if (recovered) console.log(`[reconcile] checked ${open.length} open execution(s), recovered ${recovered} stale one(s) with no queue job`);
    return { checked: open.length, recovered };
  }

  /** BullMQ reports a job that failed outside our code (e.g. the worker process died). */
  async handleLost(executionId: string, reason: string) {
    const e = await this.deps.repos.executions.get(executionId);
    if (!e || TERMINAL_STATUSES.includes(e.status)) return;
    const won = await this.finalize(executionId, 'failed', `The worker stopped during the run (${reason || 'unknown reason'})`, e.startedAt, e.stepCount);
    // Defense in depth for a false stall: if this process is still actually running the
    // execution (lock renewal was merely late, not a real crash), stop it now that the
    // stored status is final, instead of letting it keep going and do further work
    // against an execution the store already considers failed.
    if (won) this.controllers.get(executionId)?.abort(new Error('lost'));
  }

  /* ------------------------------------------------------------------ run */

  private emit(e: ExecutionEvent) {
    this.deps.bus.publish(e);
  }

  private async setStatus(id: string, status: ExecutionStatus) {
    await this.deps.repos.executions.update(id, { status });
    this.emit({ type: 'execution.status', executionId: id, status });
  }

  /**
   * Moves an execution to a terminal status exactly once. Uses an atomic conditional
   * update (Firestore transaction / in-memory CAS, never read-then-write) so that if
   * two code paths race to finalize the same execution — e.g. the real run finishing
   * while handleLost() thinks it stalled — only one of them actually changes the stored
   * status, and only that one fires the failure alert / "when workflow fails" workflows.
   * Returns false when another finalize already won (the execution was already terminal).
   */
  private async finalize(id: string, status: 'success' | 'failed' | 'cancelled', errorSummary: string | null, startedAt: string | null, stepCount?: number, summary?: string): Promise<boolean> {
    const completedAt = nowIso();
    const duration = startedAt ? Date.parse(completedAt) - Date.parse(startedAt) : 0;
    // A plain sentence for the run history; runs that end without step data get one from the error alone.
    const plain = summary ?? summarizeRun({ status, errorSummary, steps: [] });
    const won = await this.deps.repos.executions.finalizeIfNotTerminal(id, {
      status,
      errorSummary,
      summary: plain,
      completedAt,
      duration,
      ...(stepCount !== undefined ? { stepCount } : {}),
    });
    if (!won) return false;
    this.emit({ type: 'execution.status', executionId: id, status, errorSummary, duration });
    if (status === 'failed' && this.failureHook) void this.failureHook(id).catch(() => undefined);
    if (status === 'failed') void this.startErrorWorkflows(id).catch((err) => console.error('[error workflows]', (err as Error).message));
    return true;
  }

  /**
   * “When a workflow fails”: starts every active workflow with that trigger that watches the
   * failed workflow. Test runs, runs called by another workflow (their caller fails too) and
   * failures of error workflows themselves never start one, so there are no loops.
   */
  async startErrorWorkflows(executionId: string): Promise<string[]> {
    const { repos, registry } = this.deps;
    const e = await repos.executions.get(executionId);
    if (!e || e.status !== 'failed' || e.isTestRun || e.triggerType === 'workflow_error' || e.parentExecutionId) return [];
    const handlers = await repos.workflows.listActiveByEvent(WORKFLOW_FAILED_EVENT, 50);
    const started: string[] = [];
    const steps = await repos.executions.listSteps(executionId).catch(() => []);
    const failed = steps.find((s) => s.status === 'failed');
    for (const h of handlers) {
      if (h.workflowId === e.workflowId || !h.publishedVersionId) continue;
      const version = await repos.versions.get(h.publishedVersionId);
      const node = version?.nodes.find((n) => n.type === 'trigger.workflowError' && !n.disabled);
      if (!node) continue;
      const scope = String(node.config.scope ?? 'team');
      const chosen = ((node.config.workflowIds as { workflowId?: string }[] | undefined) ?? []).map((w) => String(w?.workflowId ?? ''));
      const watches = scope === 'chosen' ? chosen.includes(e.workflowId) : h.department === null || h.department === e.department;
      if (!watches) continue;
      try {
        const r = await this.start({
          workflow: h,
          mode: 'published',
          triggerType: 'workflow_error',
          triggerNodeId: node.id,
          triggerItems: [{
            json: {
              workflowId: e.workflowId,
              workflowName: e.workflowName,
              executionId: e.executionId,
              error: e.errorSummary ?? 'failed',
              failedStep: failed?.nodeName ?? null,
              failedStepError: failed?.error?.message ?? null,
              triggerType: e.triggerType,
              department: e.department,
              failedAt: e.completedAt ?? new Date().toISOString(),
              url: this.deps.publicBaseUrl ? `${this.deps.publicBaseUrl.replace(/\/$/, '')}/executions/${e.executionId}` : null,
            },
          }],
          initiatedBy: null,
          idempotencyKey: `failed:${e.executionId}`,
        });
        started.push(r.executionId);
      } catch (err) {
        console.error(`[error workflows] could not start ${h.workflowId}:`, (err as Error).message);
      }
    }
    return started;
  }

  /**
   * “Run another workflow”: runs the published version of `workflowId` (which must start with
   * “When called by another workflow”) as its own run, right here, and returns what its last
   * steps output.
   */
  private async runChildWorkflow(parent: StoredExecution, workflowId: string, items: Item[], signal: AbortSignal): Promise<{ items: Item[]; executionId: string }> {
    const depth = (parent.depth ?? 0) + 1;
    if (depth > MAX_SUBWORKFLOW_DEPTH) throw new NodeError(`Workflows may call other workflows at most ${MAX_SUBWORKFLOW_DEPTH} levels deep`, { code: 'TOO_DEEP' });
    const wf = await this.deps.repos.workflows.get(workflowId);
    if (!wf) throw new NodeError('The workflow to run no longer exists', { code: 'WORKFLOW_NOT_FOUND' });
    if (wf.workflowId === parent.workflowId) throw new NodeError('A workflow cannot run itself', { code: 'SELF_CALL' });
    // Teams stay apart: only workflows of the same department, or company-wide ones.
    if (wf.department !== null && wf.department !== parent.department) throw new NodeError(`“${wf.name}” belongs to another team`, { code: 'OTHER_TEAM' });
    if (!wf.publishedVersionId) throw new NodeError(`“${wf.name}” is not published yet — publish it first`, { code: 'NOT_PUBLISHED' });
    const version = await this.deps.repos.versions.get(wf.publishedVersionId);
    const trigger = version?.nodes.find((n) => n.type === 'trigger.workflowCall' && !n.disabled);
    if (!trigger) throw new NodeError(`“${wf.name}” does not start with “When Called by Another Workflow”`, { code: 'NO_CALL_TRIGGER' });

    const { executionId } = await this.start({
      workflow: wf,
      mode: 'published',
      triggerType: 'workflow',
      triggerNodeId: trigger.id,
      triggerItems: items,
      initiatedBy: parent.initiatedBy,
      safeTest: parent.safeTest ?? null,
      parentExecutionId: parent.executionId,
      depth,
      noQueue: true,
    });
    const stop = () => this.controllers.get(executionId)?.abort(new Error('cancelled'));
    signal.addEventListener('abort', stop, { once: true });
    try {
      const ran = await this.runExecution(executionId);
      const child = await this.deps.repos.executions.get(executionId);
      if (!ran || child?.status !== 'success') {
        throw new NodeError(`“${wf.name}” ${child?.status === 'cancelled' ? 'was stopped' : 'failed'}: ${child?.errorSummary ?? 'no details'}`, { code: 'CHILD_FAILED' });
      }
      return { items: lastOutputs(ran.definition, ran.result), executionId };
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  private failureHook: ((executionId: string) => Promise<unknown>) | null = null;
  /** Called (without waiting) whenever a run ends as failed. Used for alert emails. */
  onFailure(fn: (executionId: string) => Promise<unknown>) {
    this.failureHook = fn;
  }

  private async loadDefinition(exec: StoredExecution): Promise<WorkflowDefinition> {
    if (exec.isTestRun) {
      if (!exec.definitionJson) throw new Error('Test run has no stored definition');
      return JSON.parse(exec.definitionJson);
    }
    const v = exec.workflowVersionId ? await this.deps.repos.versions.get(exec.workflowVersionId) : null;
    if (!v) throw new Error('Published version is missing');
    return { schemaVersion: WORKFLOW_SCHEMA_VERSION, nodes: v.nodes, connections: v.connections, settings: v.settings };
  }

  private agentRunner: ((exec: StoredExecution, req: AgentRunRequest) => Promise<AgentRunResult>) | null = null;
  /** Set by bootstrap once the assistant exists (it needs this service, so it cannot be a constructor argument). */
  setAgentRunner(fn: (exec: StoredExecution, req: AgentRunRequest) => Promise<AgentRunResult>) {
    this.agentRunner = fn;
  }

  private servicesFor(exec: StoredExecution): NodeServices {
    const self = this;
    const { credentials, http, runCode, waitMaxMs, comms } = this.deps;
    const dept = exec.department;
    const runner = this.agentRunner;
    const safe = exec.safeTest ?? null;
    let answered = false;
    // F2: record that a credential was used by this execution, once per credential per run.
    const usageRecorded = new Set<string>();
    const trackUsage = <T>(credentialId: string, p: Promise<T>): Promise<T> =>
      p.then(
        (v) => {
          self.recordCredentialUsage(usageRecorded, credentialId, exec, dept, true);
          return v;
        },
        (err) => {
          self.recordCredentialUsage(usageRecorded, credentialId, exec, dept, false);
          throw err;
        },
      );
    return {
      // Safe test: the AI Agent may look things up but never act.
      agent: runner ? (req) => runner(exec, safe ? { ...req, allowActions: false } : req) : undefined,
      http: safe ? safeTestHttp(http) : http,
      safeTest: safe ?? undefined,
      comms,
      runCode,
      runWorkflow: (workflowId, items, signal) => self.runChildWorkflow(exec, workflowId, items, signal),
      readFile: async (file, want) => readFileContent({ ...file, data: Buffer.from(file.data) }, want),
      firestore: credentials ? async (id) => {
        const access = await trackUsage(id, credentials.firestoreAccess(id, dept));
        return safe ? safeTestFirestore(access) : access;
      } : undefined,
      googleToken: credentials ? (id) => trackUsage(id, credentials.googleToken(id, dept)) : undefined,
      ai: credentials ? (id, req) => trackUsage(id, credentials.ai(id, dept, req)) : undefined,
      aiImage: credentials ? (id, req) => trackUsage(id, credentials.aiImage(id, dept, req)) : undefined,
      files: this.deps.files ? this.deps.files.accessFor(exec.workflowId, exec.executionId) : undefined,
      apiKey: credentials ? (id) => trackUsage(id, credentials.apiKey(id, dept)) : undefined,
      chatMemory: chatMemoryFor(this.deps.repos, exec.workflowId),
      // Team steps: only ones shared with everyone or with this workflow's team.
      customStep: async (stepId) => {
        const step = await this.deps.repos.customSteps.get(stepId);
        return step && customStepVisible(step, dept, false) ? step : null;
      },
      // Only the first answer of a webhook run counts (the caller gets one response).
      respond: exec.triggerType === 'webhook' ? async (r) => {
        if (answered) return;
        answered = true;
        await this.deps.repos.executions.update(exec.executionId, { webhookResponseJson: JSON.stringify(r).slice(0, 1_000_000) });
      } : undefined,
      wait: async (ms, signal) => {
        if (ms > waitMaxMs) throw new NodeError(`Wait is longer than the allowed maximum (${Math.round(waitMaxMs / 60000)} min)`, { code: 'WAIT_TOO_LONG' });
        if (ms <= 0) return;
        await this.setStatus(exec.executionId, 'waiting');
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, ms);
          signal.addEventListener('abort', () => (clearTimeout(t), reject(new NodeError('Cancelled during wait', { code: 'CANCELLED' }))), { once: true });
        });
        await this.setStatus(exec.executionId, 'running');
      },
    };
  }

  /** F2: best-effort, fire-and-forget usage record — never blocks or fails the node that used the credential. */
  private recordCredentialUsage(seen: Set<string>, credentialId: string, exec: StoredExecution, department: string | null, success: boolean) {
    if (seen.has(credentialId)) return;
    seen.add(credentialId);
    void this.deps.repos.credentialUsage
      .record({
        usageId: newId('cu'),
        credentialId,
        workflowId: exec.workflowId,
        executionId: exec.executionId,
        department,
        success,
        createdAt: nowIso(),
      })
      .catch((err) => console.error('[credential usage]', (err as Error).message));
  }

  /** Queue worker: runs one execution end-to-end. */
  async process(executionId: string) {
    await this.runExecution(executionId);
  }

  /** Runs one execution end-to-end; returns the engine result (null when it did not run). */
  private async runExecution(executionId: string): Promise<{ result: RunResult; definition: WorkflowDefinition } | null> {
    const { repos, registry } = this.deps;
    const exec = await repos.executions.get(executionId);
    if (!exec) return null;
    if (exec.status === 'running' || exec.status === 'waiting') {
      // Picked up again after a crash: never re-run nodes that may have had side effects.
      await this.finalize(executionId, 'failed', 'The worker stopped during the run', exec.startedAt, exec.stepCount);
      return null;
    }
    if (exec.status !== 'queued' && exec.status !== 'pending') return null; // cancelled meanwhile

    const ctrl = new AbortController();
    this.controllers.set(executionId, ctrl);
    const startedAt = nowIso();
    let stepCount = 0;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    try {
      const definition = await this.loadDefinition(exec);
      const effectiveTimeout = Math.min(definition.settings?.timeoutMs ?? this.deps.timeoutMs, this.deps.timeoutMs);
      timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort(new Error('timeout'));
      }, effectiveTimeout);

      await repos.executions.update(executionId, { status: 'running', startedAt });
      this.emit({ type: 'execution.status', executionId, status: 'running' });

      const saveStep = async (step: ExecutionStep, kind: 'step.started' | 'step.finished') => {
        await repos.executions.upsertStep(step);
        this.emit({ type: kind, executionId, step: JSON.parse(JSON.stringify(step)) });
      };

      const result = await runWorkflow({
        executionId,
        workflowId: exec.workflowId,
        definition,
        registry,
        services: this.servicesFor(exec),
        triggerNodeId: exec.triggerNodeId ?? undefined,
        triggerItems: exec.triggerItems ?? [],
        untilNodeId: exec.untilNodeId ?? undefined,
        reuse: exec.reuseJson ? JSON.parse(exec.reuseJson) : undefined,
        signal: ctrl.signal,
        hooks: {
          onStepStart: (s) => saveStep(s, 'step.started'),
          onStepFinish: (s) => {
            stepCount++;
            return saveStep(s, 'step.finished');
          },
        },
      });

      await repos.executions.update(executionId, keepForLater(exec, result)).catch((err) => console.error('[executions] could not keep search data', (err as Error).message));

      const failedStep = result.steps.find((s) => s.nodeId === result.failedNodeId);
      const plain = (status: 'success' | 'failed' | 'cancelled', errorSummary: string | null) =>
        exec.safeTest?.dryRun
          ? previewSummary(status, result, failedStep?.nodeName ?? null, errorSummary)
          : summarizeRun({ status, errorSummary, steps: summaryStepsOf(result), failedStepName: failedStep?.nodeName ?? null });
      if (result.status === 'cancelled' && timedOut) {
        const msg = `Execution timed out after ${effectiveTimeout} ms`;
        await this.finalize(executionId, 'failed', msg, startedAt, stepCount, plain('failed', msg));
      } else if (result.status === 'success') {
        await this.finalize(executionId, 'success', null, startedAt, stepCount, plain('success', null));
      } else {
        const summary = result.status === 'cancelled' ? 'Cancelled by user' : `${failedStep?.nodeName ?? 'Node'}: ${result.error?.message ?? 'failed'}`;
        await this.finalize(executionId, result.status, summary, startedAt, stepCount, plain(result.status, summary));
      }
      return { result, definition };
    } catch (err) {
      const message = err instanceof WorkflowValidationError ? err.message : `Engine error: ${(err as Error).message}`;
      await this.finalize(executionId, 'failed', message.slice(0, 1000), startedAt, stepCount).catch(() => undefined);
      return null;
    } finally {
      clearTimeout(timer);
      this.controllers.delete(executionId);
    }
  }
}

/** “Preview (send nothing)” runs: how many emails would have gone out. Nothing was sent or written. */
export function previewSummary(status: 'success' | 'failed' | 'cancelled', result: RunResult, failedStepName: string | null, errorSummary: string | null): string {
  const emails = result.steps.filter((s) => s.nodeType === 'comm.gmailSend').reduce((n, s) => n + (result.outputs[s.nodeId]?.preview?.length ?? 0), 0);
  const would = emails ? `${emails} email${emails === 1 ? '' : 's'} would go out` : 'No email would go out';
  if (status === 'success') return `Preview: ${would}. Nothing was sent and nothing was changed.`;
  if (status === 'cancelled') return 'Preview cancelled. Nothing was sent and nothing was changed.';
  return `Preview stopped at “${failedStepName ?? 'a step'}”: ${explainError(errorSummary).title.toLowerCase()}. Nothing was sent and nothing was changed.`;
}

/**
 * The steps of a finished run, with how many items each passed on, for the plain-language summary.
 * Steps reused from an earlier run ("start again from the failed step") are left out: they did not
 * send anything this time.
 */
export function summaryStepsOf(result: RunResult): RunSummaryStep[] {
  return result.steps
    .filter((s) => !(s.outputData && typeof s.outputData === 'object' && (s.outputData as Record<string, unknown>).reusedFromEarlierRun))
    .map((s) => ({
      nodeName: s.nodeName,
      nodeType: s.nodeType,
      status: s.status,
      itemCount: Object.entries(result.outputs[s.nodeId] ?? {}).filter(([handle]) => handle !== 'preview' && handle !== 'error').reduce((n, [, items]) => n + items.length, 0),
    }));
}

/** The largest kept step results for “start again from the failed step”. Bigger runs can only be retried from the start. */
export const MAX_RESUME_BYTES = 600 * 1024;

/**
 * After a run: its search tokens (secret-looking fields left out), and for failed published
 * runs, what each finished step output so the run can start again from the failed step.
 */
export function keepForLater(exec: StoredExecution, result: RunResult): Partial<StoredExecution> {
  const data = [exec.triggerItems?.map((i) => i.json) ?? [], ...Object.values(result.outputs).map((o) => Object.values(o).map((l) => l.map((i) => i.json)))];
  const out: Partial<StoredExecution> = { searchTokens: searchTokensOf(redactSecrets(data)) };
  if (result.status !== 'success' && !exec.isTestRun && !exec.untilNodeId) {
    const done = new Set(result.steps.filter((s) => s.status === 'success').map((s) => s.nodeId));
    const kept = Object.fromEntries(Object.entries(result.outputs).filter(([id]) => done.has(id)));
    const json = JSON.stringify(kept);
    // Firestore documents hold at most 1 MB, together with the trigger data.
    const room = 900 * 1024 - JSON.stringify(exec.triggerItems ?? []).length;
    out.resumeJson = done.size && json.length <= Math.min(MAX_RESUME_BYTES, room) ? json : null;
  }
  return out;
}

/**
 * What a called workflow sends back: the items of its last steps (steps that ran and have
 * no line going out of them), in the order they ran.
 */
export function lastOutputs(def: WorkflowDefinition, result: RunResult): Item[] {
  const hasLineOut = new Set(def.connections.map((c) => c.source));
  const ran = result.steps.filter((s) => s.status === 'success').map((s) => s.nodeId);
  const sinks = [...new Set(ran)].filter((id) => !hasLineOut.has(id));
  const pick = sinks.length ? sinks : ran.slice(-1);
  return pick.flatMap((id) => result.outputs[id]?.main ?? Object.values(result.outputs[id] ?? {}).flat());
}

/**
 * Safe test mode: only reading requests go out. Anything that could send or change
 * something elsewhere (POST/PUT/PATCH/DELETE) is answered here with a note instead.
 * Gmail sending is allowed: the Gmail step already sends it to the person testing.
 */
export function safeTestHttp(http: SafeHttpClient): SafeHttpClient {
  return {
    async request(req) {
      const method = req.method.toUpperCase();
      const gmailSend = /^https:\/\/gmail\.googleapis\.com\/gmail\/v1\/users\/me\/messages\/send$/.test(req.url);
      if (['GET', 'HEAD', 'OPTIONS'].includes(method) || gmailSend) return http.request(req);
      return {
        status: 200,
        statusText: 'OK (safe test)',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ safeTest: `Not sent: safe test mode skipped this ${method} request.` }),
        // Defensive: the HTTP Request node doesn't echo this back into step output today, but the
        // URL can carry a secret query param (e.g. "?api_key=..."), so it's never worth returning raw.
        url: redactUrlQuery(req.url),
      };
    },
  };
}

/** Safe test mode: Firebase reads work, writes are skipped (nothing changes in the PMS). */
export function safeTestFirestore(access: FirestoreAccess): FirestoreAccess {
  let n = 0;
  return {
    get: (p) => access.get(p),
    query: (c, o) => access.query(c, o),
    async create(collection, _data, docId) {
      const id = docId ?? `safe-test-${++n}`;
      return { id, path: `${collection}/${id}` };
    },
    async update() {},
    async delete() {},
    // Only look at the counter: the number is not used up.
    ...(access.nextNumber ? { nextNumber: (p: string, f: string, start: number) => access.nextNumber!(p, f, start, { peek: true }) } : {}),
  };
}

/** A step that sends/writes to another system and is not idempotent (e.g. comm.ghlMessage, comm.gmailSend,
 * comm.sheetsCreateRow) — repeating it on a blind Retry would repeat that real-world effect. Pure/internal
 * steps (logic, triggers, transforms) are "not retryable" for a different reason (no benefit to retrying
 * them, not unsafe to repeat) and are correctly excluded by also requiring category "communication". */
function sideEffecting(registry: NodeRegistry, nodeType: string): boolean {
  const d = registry.get(nodeType)?.descriptor;
  return !!d && d.category === 'communication' && !d.retryable;
}

function pickTrigger(def: WorkflowDefinition, registry: NodeRegistry, triggerType: TriggerType): string | undefined {
  const triggers = def.nodes.filter((n) => registry.get(n.type)?.descriptor.isTrigger);
  const wanted: Record<string, string> = { webhook: 'trigger.webhook', schedule: 'trigger.schedule', http_event: 'trigger.event' };
  // Manual runs prefer a Manual Trigger but can also start any other trigger with its test data.
  return (triggers.find((t) => t.type === (wanted[triggerType] ?? 'trigger.manual')) ?? triggers[0])?.id;
}

/**
 * Conversation memory of AI Chatbot nodes. One document per workflow + conversation id
 * (hashed, so phone numbers or emails are not visible in document ids).
 */
export function chatMemoryFor(repos: Repositories, workflowId: string): ChatMemoryAccess {
  const id = (conversationId: string) => createHash('sha256').update(`${workflowId}\n${conversationId}`).digest('hex').slice(0, 40);
  return {
    async load(conversationId) {
      const doc = await repos.chatMemory.get(id(conversationId));
      return doc && doc.workflowId === workflowId ? doc.turns : [];
    },
    async save(conversationId, turns) {
      await repos.chatMemory.set(id(conversationId), { workflowId, turns, updatedAt: new Date().toISOString() });
    },
    async clear(conversationId) {
      await repos.chatMemory.delete(id(conversationId));
    },
  };
}
