/** What the home page and Schedules page show under "Needs your attention" (built by the API, see attention.ts). */

export interface CronHeartbeat {
  lastCheckAt: string;
  /** Runs started by that visit. */
  started: number;
  errors: number;
}

export interface TimerStatus {
  /** outside = an outside service (cron-job.org) must call the timer link; built-in = the server keeps time itself. */
  kind: 'outside' | 'built-in';
  state: 'ok' | 'late' | 'never';
  lastCheckAt: string | null;
}

export interface ConnectionProblem {
  credentialId: string;
  name: string;
  kind: string;
  problem: string;
  usedBy: { workflowId: string; name: string }[];
}

export interface MissedRun {
  workflowId: string;
  /** The Schedule Trigger step. */
  nodeId: string;
  workflowName: string;
  nodeName: string;
  schedule: string;
  /** The latest occurrence that did not run. */
  scheduledFor: string;
  /** How many occurrences in the lookback window did not run. */
  count: number;
}

export interface FailureGroup {
  workflowId: string;
  workflowName: string;
  count: number;
  lastExecutionId: string;
  lastAt: string;
  title: string;
}

export interface UpcomingRun {
  workflowId: string;
  workflowName: string;
  schedule: string;
  nextRunAt: string | null;
}

export interface AttentionItem {
  severity: 'urgent' | 'check';
  title: string;
  detail: string;
  actions: { label: string; to: string }[];
}

export interface AttentionReport {
  generatedAt: string;
  timer: TimerStatus;
  connections: ConnectionProblem[];
  missed: MissedRun[];
  failures: FailureGroup[];
  upcoming: UpcomingRun[];
  items: AttentionItem[];
}

