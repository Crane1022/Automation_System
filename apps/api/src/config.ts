import { z } from 'zod';

/**
 * All configuration comes from environment variables (see .env.example).
 * The server refuses to start if something required is missing.
 */
const bool = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1');
const list = z
  .string()
  .optional()
  .transform((v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : []));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(4000),
  /** Public base URL used to build webhook URLs, e.g. https://automation.widebed.com */
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:4000'),
  CORS_ORIGINS: list,
  TRUST_PROXY: bool,

  FIREBASE_PROJECT_ID: z.string().min(1, 'FIREBASE_PROJECT_ID is required'),
  /** Path to a service-account JSON mounted as a secret (never committed). */
  GOOGLE_APPLICATION_CREDENTIALS: z.string().optional(),
  /** Alternative: base64 of the service-account JSON. */
  FIREBASE_SERVICE_ACCOUNT_BASE64: z.string().optional(),

  /** 32 random bytes, base64. Used for AES-256-GCM secret encryption. */
  ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'ENCRYPTION_KEY must be 32 bytes, base64-encoded'),

  /** Emails that become super_admin on first login (bootstrap). */
  SUPER_ADMIN_EMAILS: list,

  EXECUTION_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(5),
  /** AI Staff background tasks run at once per worker, and the longest one task may take. */
  AI_TASK_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(3),
  AI_TASK_TIMEOUT_MS: z.coerce.number().int().min(30_000).max(3_600_000).default(600_000),
  EXECUTION_TIMEOUT_MS: z.coerce.number().int().min(1000).default(5 * 60 * 1000),
  EXECUTION_RETENTION_DAYS: z.coerce.number().int().min(1).default(30),
  MAX_QUEUE_LENGTH: z.coerce.number().int().min(1).default(1000),

  HTTP_ALLOW_PRIVATE_NETWORKS: bool,
  HTTP_ALLOWED_PRIVATE_HOSTS: list,
  HTTP_MAX_RESPONSE_BYTES: z.coerce.number().int().default(5 * 1024 * 1024),

  /** Redis for the durable queue, schedules and live events. Empty = single-process mode (dev/tests). */
  REDIS_URL: z.string().optional(),
  /** Whether this process runs jobs. Production: false on the API, true on worker containers. */
  PROCESS_JOBS: z
    .string()
    .optional()
    .transform((v) => v !== 'false' && v !== '0'),
  /** Longest pause a Wait node may take. */
  WAIT_MAX_MS: z.coerce.number().int().min(1000).default(60 * 60 * 1000),
  CODE_MAX_MEMORY_MB: z.coerce.number().int().min(16).max(1024).default(128),
  /** Time zone used by `new Date()` inside Code nodes. */
  CODE_TIMEZONE: z.string().default('Asia/Kuala_Lumpur'),
  /** Assistant: where downloaded files (e.g. bills) are kept for 7 days. Default: the system temp folder. */
  ASSISTANT_FILES_DIR: z.string().optional(),
  /** Assistant: allow the web browser (needs Playwright + Chromium installed). */
  ASSISTANT_BROWSER: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),

  /** Google OAuth client (Google Cloud console → APIs & Services → Credentials) for Gmail. */
  GOOGLE_OAUTH_CLIENT_ID: z.string().optional(),
  GOOGLE_OAUTH_CLIENT_SECRET: z.string().optional(),

  /**
   * Secret for GET /cron/run-schedules (an outside timer such as cron-job.org calls it so
   * schedules run on hosting that sleeps, e.g. Vercel). Empty = the link is turned off.
   */
  CRON_SECRET: z
    .string()
    .optional()
    .refine((v) => !v || v.length >= 24, 'CRON_SECRET must be at least 24 characters'),
  /** How late a missed schedule may still be started by /cron/run-schedules. */
  CRON_CATCHUP_MINUTES: z.coerce.number().int().min(1).max(1440).default(180),
  /** How long /cron/run-schedules waits for the runs to finish (without Redis). */
  CRON_WAIT_SECONDS: z.coerce.number().int().min(0).max(800).default(240),
  /**
   * The timer service gives up after 30 seconds (cron-job.org). /cron/run-schedules answers within this
   * time; runs that are still going keep running in the background (Vercel waitUntil) up to CRON_WAIT_SECONDS.
   */
  CRON_ANSWER_SECONDS: z.coerce.number().int().min(1).max(800).default(20),

  WEBHOOK_MAX_BODY_BYTES: z.coerce.number().int().default(1024 * 1024),
  /** Webhook calls with files (multipart/form-data, e.g. photos from a chat box). Vercel accepts at most 4.5 MB per request. */
  WEBHOOK_MAX_UPLOAD_BYTES: z.coerce.number().int().default(4 * 1024 * 1024),
  /** Webhook uploads and AI pictures are kept this many days (their links stop working after). */
  FILE_RETENTION_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  /**
   * On Vercel without Redis: how long a webhook call stays open while its run finishes (e.g. a
   * chatbot reply). Vercel pauses a function once it has answered, which would leave the run stuck.
   * 0 = answer at once. Ignored when a worker (Redis) runs the jobs.
   */
  WEBHOOK_WAIT_SECONDS: z.coerce.number().int().min(0).max(300).default(25),
  /** Webhooks set to "Wait and send back the reply" (chat boxes): the longest a caller waits. */
  WEBHOOK_REPLY_SECONDS: z.coerce.number().int().min(1).max(120).default(30),
  /** Set by Vercel itself. */
  VERCEL: z.string().optional(),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().default(300),
  WEBHOOK_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().default(120),
  /**
   * When a webhook/event call carries no Idempotency-Key header (and, for named events, no
   * discoverable stable event id), retries within this window are deduplicated by payload
   * content instead of each getting its own execution (see lib/dedup.ts). Short by design:
   * long enough to absorb a retry storm, short enough that two distinct events with the same
   * payload shape arriving minutes apart are not merged into one.
   */
  DEDUP_FALLBACK_WINDOW_MS: z.coerce.number().int().min(1000).max(5 * 60_000).default(10_000),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // On Vercel without PUBLIC_BASE_URL, links (webhooks, picture files, Google sign-in) use the production domain.
  const vercelHost = String(env.VERCEL_PROJECT_PRODUCTION_URL ?? '').trim();
  if (!env.PUBLIC_BASE_URL && /^[a-z0-9.-]+$/i.test(vercelHost)) env = { ...env, PUBLIC_BASE_URL: `https://${vercelHost}` };
  else if (env.PUBLIC_BASE_URL && vercelHost && !env.PUBLIC_BASE_URL.includes(vercelHost)) {
    console.warn(`[config] PUBLIC_BASE_URL is ${env.PUBLIC_BASE_URL} but this Vercel project's domain is ${vercelHost}. Webhook and picture links use PUBLIC_BASE_URL.`);
  }
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${lines}`);
  }
  if (parsed.data.NODE_ENV === 'production' && parsed.data.HTTP_ALLOW_PRIVATE_NETWORKS) {
    console.warn('[config] HTTP_ALLOW_PRIVATE_NETWORKS is enabled in production — SSRF protection is weakened.');
  }
  return parsed.data;
}
