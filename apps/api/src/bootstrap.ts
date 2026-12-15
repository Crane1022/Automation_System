import { Redis } from 'ioredis';
import { createDefaultRegistry, createSafeHttpClient } from '@widebed/nodes';
import type { AppContext } from './context.js';
import type { Config } from './config.js';
import type { Repositories } from './repositories/types.js';
import type { TokenVerifier } from './auth/verifier.js';
import type { UserDirectory } from './auth/user-directory.js';
import { SecretBox } from './lib/crypto.js';
import { createLocalEventBus, createRedisEventBus } from './services/event-bus.js';
import { BullExecutionQueue, InProcessQueue } from './services/queue.js';
import { BullScheduler, InProcessScheduler } from './services/scheduler.js';
import { ExecutionService } from './services/execution-service.js';
import { WebhookService } from './services/webhook-service.js';
import { FileService } from './services/file-service.js';
import { CredentialService, type CredentialServiceOptions } from './services/credential-service.js';
import { CommsComplianceService } from './services/comms-compliance.js';
import { createCodeSandbox } from './services/code-sandbox.js';
import { createAuditLogger } from './services/audit.js';
import { AssistantService } from './assistant/service.js';
import { GroupChatService } from './assistant/group-chat.js';
import { SystemService } from './services/system-service.js';
import { AI_SCHEDULE_PREFIX, AgentTaskService } from './assistant/tasks.js';
import { NotificationService } from './services/notifications.js';
import { ApprovalService } from './assistant/approvals.js';
import { BrowserSessions, playwrightLauncher, type BrowserLauncher } from './assistant/browser.js';
import { SkillRegistry, registerBuiltInSkills } from './assistant/skills.js';
import { MOCHI_HELP_GUIDES, MochiService } from './services/mochi.js';
import { newId, nowIso } from './lib/ids.js';

export interface BuildOptions {
  directory?: UserDirectory | null;
  /** Test hooks for the credential service (fake Google / Firestore). */
  credentialOverrides?: Partial<CredentialServiceOptions>;
  /** Test hook: a fake browser instead of Playwright. */
  browserLauncher?: BrowserLauncher;
  /** Test hook: how long the assistant waits for a workflow it ran. */
  assistantWorkflowWait?: { waitMs?: number; pollMs?: number };
  /** Tests: wait before an AI task is retried automatically. */
  agentRetryDelayMs?: number;
  /** Test hook: a fake SafeHttpClient instead of the real one (e.g. to assert on outbound calls without a network). */
  httpOverride?: import('@widebed/nodes').SafeHttpClient;
}

/**
 * Wires all services together. Used by main.ts, worker.ts and the tests.
 * With REDIS_URL: BullMQ queue + scheduler + Redis pub/sub.
 * Without: everything in this process (development / tests).
 */
export function buildContext(config: Config, repos: Repositories, verifier: TokenVerifier, opts: BuildOptions = {}): AppContext {
  const registry = createDefaultRegistry();
  const box = new SecretBox(config.ENCRYPTION_KEY);
  const redis = config.REDIS_URL ? { url: config.REDIS_URL } : null;
  const connection = redis ? { url: redis.url, maxRetriesPerRequest: null } : null;

  const bus = redis ? createRedisEventBus(redis.url) : createLocalEventBus();
  // Shared by the rate limiter so request counts hold across scaled-out instances — the same
  // Redis already required for the queue/event bus, not a new infrastructure dependency.
  const rateLimitRedis = redis ? new Redis(redis.url, { maxRetriesPerRequest: null }) : null;
  rateLimitRedis?.on('error', (err) => console.error('[redis] rate-limit connection error', err.message));
  const queue = connection
    ? new BullExecutionQueue(connection, config.EXECUTION_CONCURRENCY, config.MAX_QUEUE_LENGTH)
    : new InProcessQueue(config.EXECUTION_CONCURRENCY, config.MAX_QUEUE_LENGTH);
  const scheduler = connection ? new BullScheduler(connection) : new InProcessScheduler();

  const http =
    opts.httpOverride ??
    createSafeHttpClient({
      allowPrivateNetworks: config.HTTP_ALLOW_PRIVATE_NETWORKS,
      allowedPrivateHosts: config.HTTP_ALLOWED_PRIVATE_HOSTS,
      maxResponseBytes: config.HTTP_MAX_RESPONSE_BYTES,
      maxRedirects: 5,
      defaultTimeoutMs: 15000,
    });
  const credentials = new CredentialService({
    repos,
    box,
    encryptionKey: config.ENCRYPTION_KEY,
    ownProjectId: config.FIREBASE_PROJECT_ID,
    publicBaseUrl: config.PUBLIC_BASE_URL,
    google: config.GOOGLE_OAUTH_CLIENT_ID && config.GOOGLE_OAUTH_CLIENT_SECRET ? { clientId: config.GOOGLE_OAUTH_CLIENT_ID, clientSecret: config.GOOGLE_OAUTH_CLIENT_SECRET } : undefined,
    ...opts.credentialOverrides,
  });
  const files = new FileService(repos, { publicBaseUrl: config.PUBLIC_BASE_URL, retentionDays: config.FILE_RETENTION_DAYS });
  const audit = createAuditLogger(repos.audit);
  const comms = new CommsComplianceService(repos);
  const executions = new ExecutionService({
    repos,
    files,
    registry,
    bus,
    queue,
    http,
    credentials,
    comms,
    runCode: createCodeSandbox({ memoryMb: config.CODE_MAX_MEMORY_MB, timezone: config.CODE_TIMEZONE }),
    timeoutMs: config.EXECUTION_TIMEOUT_MS,
    waitMaxMs: config.WAIT_MAX_MS,
    publicBaseUrl: config.PUBLIC_BASE_URL,
    audit,
  });

  const browser = config.ASSISTANT_BROWSER ? new BrowserSessions(opts.browserLauncher ?? playwrightLauncher(), config.ASSISTANT_FILES_DIR) : null;
  const skills = registerBuiltInSkills(new SkillRegistry());
  const assistant = new AssistantService({ repos, credentials, executions, browser, registry, skills, audit, http, comms, workflowWait: opts.assistantWorkflowWait });
  const groupChats = new GroupChatService(repos, assistant.agents, assistant);
  // AI Agent workflow steps run the assistant as the workflow's owner.
  executions.setAgentRunner(async (exec, req) => {
    const wf = await repos.workflows.get(exec.workflowId);
    const owner = wf ? await repos.users.get(wf.ownerId) : null;
    if (!owner || owner.status !== 'active') throw new Error('The workflow’s owner is not an active user, so the AI Agent cannot act for them');
    let agentId: string | undefined;
    let found: Awaited<ReturnType<typeof assistant.agents.listAll>>[number] | undefined;
    if (req.agent) {
      const want = req.agent.toLowerCase();
      found = (await assistant.agents.listAll()).find((a) => a.agentId === req.agent || a.name.toLowerCase() === want);
      if (!found) throw new Error(`There is no AI employee called “${req.agent}” (check the name on the AI Staff page)`);
      agentId = found.agentId;
    }
    // F2: an AI Agent step's own model credential is as much "used by this execution" as any
    // node's connection, even though the call itself happens deep inside the assistant engine
    // rather than through one of execution-service's node-service closures — so it is recorded
    // the same way, here at the one place that resolves both the execution and the credential.
    const creditedCredentialId = found?.aiCredentialId ?? (await assistant.settings()).aiCredentialId;
    const recordAgentUsage = (success: boolean) => {
      if (!creditedCredentialId) return;
      void repos.credentialUsage
        .record({ usageId: newId('cu'), credentialId: creditedCredentialId, workflowId: exec.workflowId, executionId: exec.executionId, department: exec.department, success, createdAt: nowIso() })
        .catch((err) => console.error('[credential usage]', (err as Error).message));
    };
    try {
      const result = await assistant.runHeadless(owner, { ...req, agentId });
      recordAgentUsage(true);
      return result;
    } catch (err) {
      recordAgentUsage(false);
      throw err;
    }
  });

  // AI Staff background tasks have their own queue, so long AI jobs never hold up workflow runs.
  const agentQueue = connection
    ? new BullExecutionQueue(connection, config.AI_TASK_CONCURRENCY, config.MAX_QUEUE_LENGTH, 'wb-agent-tasks')
    : new InProcessQueue(config.AI_TASK_CONCURRENCY, config.MAX_QUEUE_LENGTH);
  const notifications = new NotificationService(repos);
  const system = new SystemService({ repos, credentials, publicBaseUrl: config.PUBLIC_BASE_URL, webBaseUrl: config.CORS_ORIGINS[0] });
  const approvals = new ApprovalService({ repos, agents: assistant.agents, notifications, settings: () => system.settings() });
  assistant.useApprovals(approvals);
  groupChats.useApprovals(approvals);
  const agentTasks = new AgentTaskService({ repos, assistant, queue: agentQueue, scheduler, bus, notifications, approvals, audit, timeoutMs: config.AI_TASK_TIMEOUT_MS, retryDelayMs: opts.agentRetryDelayMs });

  executions.onFailure((id) => system.onRunFailed(id));

  const mochi = new MochiService(repos, credentials, assistant.knowledge, assistant, audit);
  // Idempotent (matched by title) — safe to run on every boot; failures are logged, never fatal.
  void assistant.knowledge.seedIfMissing(MOCHI_HELP_GUIDES).catch((err) => console.error('[mochi] seeding help guides failed', (err as Error).message));

  return {
    repos,
    registry,
    executions,
    assistant,
    groupChats,
    agentTasks,
    skills,
    notifications,
    approvals,
    knowledge: assistant.knowledge,
    mochi,
    system,
    browser,
    webhooks: new WebhookService(repos, registry, box, config.PUBLIC_BASE_URL),
    files,
    credentials,
    comms,
    scheduler,
    bus,
    rateLimitRedis,
    audit,
    verifier,
    directory: opts.directory ?? null,
    box,
    config: {
      corsOrigins: config.CORS_ORIGINS,
      superAdminEmails: config.SUPER_ADMIN_EMAILS,
      rateLimitPerMinute: config.RATE_LIMIT_PER_MINUTE,
      webhookRateLimitPerMinute: config.WEBHOOK_RATE_LIMIT_PER_MINUTE,
      webhookMaxBodyBytes: config.WEBHOOK_MAX_BODY_BYTES,
      webhookMaxUploadBytes: config.WEBHOOK_MAX_UPLOAD_BYTES,
      trustProxy: config.TRUST_PROXY,
      nodeEnv: config.NODE_ENV,
      publicBaseUrl: config.PUBLIC_BASE_URL,
      cronSecret: config.CRON_SECRET || null,
      cronCatchUpMs: config.CRON_CATCHUP_MINUTES * 60_000,
      cronWaitMs: config.CRON_WAIT_SECONDS * 1000,
      cronAnswerMs: Math.min(config.CRON_ANSWER_SECONDS, config.CRON_WAIT_SECONDS) * 1000,
      webhookWaitMs: config.VERCEL && !config.REDIS_URL ? config.WEBHOOK_WAIT_SECONDS * 1000 : 0,
      webhookReplyMs: config.WEBHOOK_REPLY_SECONDS * 1000,
      codeMaxMemoryMb: config.CODE_MAX_MEMORY_MB,
      dedupFallbackWindowMs: config.DEDUP_FALLBACK_WINDOW_MS,
    },
    startedAt: Date.now(),
    async shutdown() {
      executions.stopWorker();
      await Promise.allSettled([queue.close(), agentQueue.close(), scheduler.close(), browser?.shutdown()]);
      await bus.close();
      await rateLimitRedis?.quit().catch(() => undefined);
    },
  };
}

/** Starts job processing (executions + schedules) in this process. */
export function startProcessing(ctx: AppContext) {
  ctx.executions.startWorker();
  ctx.agentTasks.startWorker();
  ctx.scheduler.startProcessing(async (wf, node, at, key) => {
    // AI Staff schedules share the scheduler; their ids start with "ai-".
    if (wf.startsWith(AI_SCHEDULE_PREFIX)) await ctx.agentTasks.fire(wf.slice(AI_SCHEDULE_PREFIX.length), at, key);
    else await ctx.executions.fireSchedule(wf, node, at, key);
  });
}

/** Re-registers the schedules of all active workflows (needed for in-process timers after a restart). */
export async function resyncSchedules(ctx: AppContext) {
  const active = await ctx.repos.workflows.listActive(1000);
  for (const wf of active) {
    const version = wf.publishedVersionId ? await ctx.repos.versions.get(wf.publishedVersionId) : null;
    await ctx.scheduler.sync(wf.workflowId, version);
  }
  return active.length + (await ctx.agentTasks.resyncAll());
}
