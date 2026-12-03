import type { Execution } from '@widebed/shared';
import { explainError } from '@widebed/shared';

/** Plain words for a run's result, with the badge colours. */
export function runResult(e: Pick<Execution, 'status' | 'isTestRun'>): { label: string; cls: string } {
  switch (e.status) {
    case 'success': return { label: e.isTestRun ? 'Test passed' : 'Done', cls: 'bg-ok-soft text-ok' };
    case 'failed': return e.isTestRun ? { label: 'Test failed', cls: 'bg-warn-soft text-warn' } : { label: 'Stopped, needs you', cls: 'bg-bad-soft text-bad' };
    case 'cancelled': return { label: 'Cancelled', cls: 'bg-surface-2 text-muted' };
    case 'running': return { label: 'Running', cls: 'bg-info-soft text-info' };
    case 'waiting': return { label: 'Paused (waiting)', cls: 'bg-warn-soft text-warn' };
    default: return { label: 'Waiting to start', cls: 'bg-surface-2 text-muted' };
  }
}

/** One sentence about the run. Older runs have no saved summary, so one is made from the error. */
export function runSentence(e: Pick<Execution, 'status' | 'summary' | 'errorSummary'>): string {
  if (e.summary) return e.summary;
  if (e.status === 'failed') return `Stopped: ${explainError(e.errorSummary).title.toLowerCase()}.`;
  if (e.status === 'success') return 'Finished.';
  if (e.status === 'cancelled') return 'Cancelled.';
  return 'Running now…';
}

/** Who or what started it. */
export function startedBy(e: Pick<Execution, 'initiatedBy' | 'triggerType' | 'isTestRun'>, myUid: string | undefined): string {
  if (e.initiatedBy && e.initiatedBy === myUid) return e.isTestRun ? 'You (test)' : 'You';
  if (e.initiatedBy) return e.isTestRun ? 'A colleague (test)' : 'A colleague';
  switch (e.triggerType) {
    case 'schedule': return 'The schedule';
    case 'webhook': return 'A website or app';
    case 'http_event': return 'An event from another system';
    case 'workflow': return 'Another workflow';
    case 'workflow_error': return 'A failure alert workflow';
    case 'retry': return 'Run again';
    default: return 'Someone';
  }
}
