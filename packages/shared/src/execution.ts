export const EXECUTION_STATUSES = [
  'pending',
  'queued',
  'running',
  'waiting',
  'success',
  'failed',
  'cancelled',
] as const;
export type ExecutionStatus = (typeof EXECUTION_STATUSES)[number];

export const TERMINAL_STATUSES: ExecutionStatus[] = ['success', 'failed', 'cancelled'];

/** Node steps also have "skipped" (branch not taken / no input items). */
export type StepStatus = 'running' | 'success' | 'failed' | 'skipped' | 'cancelled';

export type TriggerType = 'manual' | 'webhook' | 'schedule' | 'http_event' | 'retry' | 'workflow' | 'workflow_error';

/** Marker kept in Workflow.eventTriggers for workflows with a “When a workflow fails” trigger (found fast on a failure). */
export const WORKFLOW_FAILED_EVENT = '__workflow_failed';
/** “Run another workflow” may go at most this many levels deep. */
export const MAX_SUBWORKFLOW_DEPTH = 3;

export interface Execution {
  executionId: string;
  workflowId: string;
  workflowName: string;
  department: string | null;
  /** Version number executed, or null for a draft test run. */
  workflowVersion: number | null;
  workflowVersionId: string | null;
  /** True when a draft (unpublished) definition was executed from the editor. */
  isTestRun: boolean;
  status: ExecutionStatus;
  triggerType: TriggerType;
  initiatedBy: string | null;
  idempotencyKey: string | null;
  /** When retrying, the execution this one retries. */
  retryOf: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  duration: number | null;
  errorSummary: string | null;
  /** One plain-language sentence about what the run did (saved when it ends; older runs have none). */
  summary?: string | null;
  /** Counts kept on the parent so list pages need no subcollection reads. */
  stepCount: number;
  /** A failed run that can start again from its failed step (the earlier steps' results were kept). */
  resumable?: boolean;
  /** Started again from the failed step of this run (earlier steps were not repeated). */
  resumedFrom?: string | null;
  /** Started by “Run another workflow”: the run that called it. */
  parentExecutionId?: string | null;
  /** Safe test run: emails went to this person, and writes / sends were skipped. */
  safeTest?: { emailTo: string; dryRun?: boolean } | null;
}

export interface StepError {
  message: string;
  code?: string;
  retryable?: boolean;
}

export interface ExecutionStep {
  stepId: string;
  executionId: string;
  nodeId: string;
  nodeName: string;
  nodeType: string;
  status: StepStatus;
  attempt: number;
  /** Redacted and size-limited. */
  inputData: unknown;
  outputData: unknown;
  error: StepError | null;
  startedAt: string;
  completedAt: string | null;
  duration: number | null;
}

/** Events pushed to the frontend over Server-Sent Events. */
export type ExecutionEvent =
  | { type: 'execution.status'; executionId: string; status: ExecutionStatus; errorSummary?: string | null; duration?: number | null }
  | { type: 'step.started'; executionId: string; step: ExecutionStep }
  | { type: 'step.finished'; executionId: string; step: ExecutionStep };
