<script setup lang="ts">
/**
 * "Today" on the home page: is everything fine, what needs someone, what ran and what's next.
 * Written for staff with no technical background: sentences, not codes.
 */
import { computed } from 'vue';
import { AlertTriangle, CalendarClock, CheckCircle2, CircleAlert, Clock } from '@lucide/vue';
import type { AttentionReport, Execution } from '@widebed/shared';
import { explainError } from '@widebed/shared';
import { friendlyTime, minutesAgo } from '@/lib/when';

const props = defineProps<{ report: AttentionReport | null; recent: Execution[]; health: { firestore: { ok: boolean } } | null }>();

const urgent = computed(() => props.report?.items.filter((i) => i.severity === 'urgent').length ?? 0);
const count = computed(() => props.report?.items.length ?? 0);

const googleProblem = computed(() => props.report?.connections.some((c) => /google/i.test(c.kind)) ?? false);
const otherProblem = computed(() => props.report?.connections.some((c) => !/google/i.test(c.kind)) ?? false);

const checks = computed(() => {
  const r = props.report;
  if (!r) return [];
  const timer = r.timer.kind === 'built-in'
    ? { label: 'Schedule timer', value: 'Running on the server', tone: 'ok' }
    : r.timer.state === 'ok'
      ? { label: 'Schedule timer', value: `Checked ${minutesAgo(r.timer.lastCheckAt)}`, tone: 'ok' }
      : r.timer.state === 'never'
        ? { label: 'Schedule timer', value: 'Never checked in', tone: r.upcoming.length ? 'bad' : 'warn' }
        : { label: 'Schedule timer', value: `Last check ${minutesAgo(r.timer.lastCheckAt)}`, tone: 'bad' };
  return [
    timer,
    { label: 'Google (Gmail, Sheets)', value: googleProblem.value ? 'Signed out' : 'No problems found', tone: googleProblem.value ? 'bad' : 'ok' },
    { label: 'Other connections', value: otherProblem.value ? 'Need attention' : 'No problems found', tone: otherProblem.value ? 'bad' : 'ok' },
    { label: 'Database', value: props.health ? (props.health.firestore.ok ? 'Working' : 'Not reachable') : '…', tone: props.health && !props.health.firestore.ok ? 'bad' : 'ok' },
  ];
});

/** Today's real runs (tests left out), newest first. */
const ranToday = computed(() => {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return props.recent.filter((e) => !e.isTestRun && Date.parse(e.createdAt) >= start.getTime()).slice(0, 6);
});

function sentence(e: Execution) {
  if (e.summary) return e.summary;
  if (e.status === 'failed') return `Stopped: ${explainError(e.errorSummary).title.toLowerCase()}.`;
  if (e.status === 'success') return 'Finished.';
  return e.status === 'running' || e.status === 'queued' ? 'Running now…' : 'Cancelled.';
}
const pill: Record<string, [string, string]> = {
  success: ['Done', 'bg-ok-soft text-ok'],
  failed: ['Stopped', 'bg-bad-soft text-bad'],
  cancelled: ['Cancelled', 'bg-surface-2 text-muted'],
  running: ['Running', 'bg-info-soft text-info'],
  queued: ['Waiting', 'bg-surface-2 text-muted'],
  pending: ['Waiting', 'bg-surface-2 text-muted'],
  waiting: ['Paused', 'bg-warn-soft text-warn'],
};
const time = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const tone: Record<string, string> = { ok: 'bg-ok', warn: 'bg-warn', bad: 'bg-bad' };
</script>

<template>
  <section class="space-y-4 mb-6" aria-label="Today">
    <!-- One sentence: all good, or how many things need someone -->
    <div v-if="report" class="animate-in rounded-xl p-4 flex items-start gap-3 transition-colors duration-300" :class="count ? (urgent ? 'bg-bad-soft text-bad' : 'bg-warn-soft text-warn') : 'bg-ok-soft text-ok'">
      <!-- All clear: a slow ring spreads from the tick, so the page reads as live -->
      <span class="relative shrink-0 mt-0.5 size-5">
        <span v-if="!count" class="absolute inset-[3px] rounded-full bg-current animate-ping-soft" aria-hidden="true" />
        <component :is="count ? AlertTriangle : CheckCircle2" class="relative size-5" />
      </span>
      <div>
        <div class="font-semibold text-[15px]">{{ count ? `${count} thing${count === 1 ? '' : 's'} need${count === 1 ? 's' : ''} your attention` : 'Everything is running normally' }}</div>
        <div class="text-[13px] text-ink/80">{{ count ? 'They are listed below, most urgent first, with what to do.' : 'No signed-out connections, no missed schedules and no unsolved failures in the last 24 hours.' }}</div>
      </div>
    </div>
    <div v-else class="card p-4 text-[13px] text-muted">Checking how things are…</div>

    <!-- Health line -->
    <div v-if="report" class="grid grid-cols-2 lg:grid-cols-4 gap-3">
      <div v-for="(c, i) in checks" :key="c.label" class="animate-in card px-3 py-2.5 min-w-0" :style="{ '--i': i + 1 }">
        <div class="text-[11px] text-subtle">{{ c.label }}</div>
        <div class="flex items-center gap-2 text-[13px] font-medium mt-0.5"><span class="size-2 rounded-full shrink-0" :class="tone[c.tone]" /><span class="truncate">{{ c.value }}</span></div>
      </div>
    </div>

    <!-- Needs attention -->
    <div v-if="report && report.items.length" class="card">
      <h2 class="section-title px-4 h-11 flex items-center border-b border-line">Needs your attention</h2>
      <ul>
        <li v-for="(it, i) in report.items" :key="i" class="flex items-start gap-3 px-4 py-3 border-b border-line last:border-0">
          <span class="chip shrink-0 border-transparent" :class="it.severity === 'urgent' ? 'bg-bad-soft text-bad' : 'bg-warn-soft text-warn'">{{ it.severity === 'urgent' ? 'Urgent' : 'Check' }}</span>
          <div class="min-w-0 flex-1">
            <div class="text-[14px] font-medium">{{ it.title }}</div>
            <p class="text-[13px] text-muted mt-0.5">{{ it.detail }}</p>
            <div class="flex flex-wrap gap-2 mt-2">
              <RouterLink v-for="(a, j) in it.actions" :key="a.to" :to="a.to" :class="j === 0 ? 'btn-primary' : 'btn-secondary'" class="h-8 text-[12px]">{{ a.label }}</RouterLink>
            </div>
          </div>
        </li>
      </ul>
    </div>

    <div v-if="report" class="grid lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] gap-4">
      <div class="card">
        <div class="flex items-center justify-between px-4 h-11 border-b border-line">
          <h2 class="section-title">What ran today</h2>
          <RouterLink to="/executions" class="text-[12px] text-brand hover:underline">All runs</RouterLink>
        </div>
        <p v-if="!ranToday.length" class="px-4 py-4 text-[13px] text-muted">Nothing has run yet today.</p>
        <ul v-else>
          <li v-for="(e, i) in ranToday" :key="e.executionId" class="animate-in" :style="{ '--i': i + 2 }">
            <RouterLink :to="`/executions/${e.executionId}`" class="flex items-start gap-3 px-4 py-2.5 border-b border-line hover:bg-surface-2 transition-colors">
              <span class="text-[12px] text-subtle tabular-nums w-16 shrink-0 pt-0.5">{{ time(e.createdAt) }}</span>
              <div class="min-w-0 flex-1">
                <div class="text-[13px] font-medium truncate">{{ e.workflowName }}</div>
                <div class="text-[12px] text-muted line-clamp-2">{{ sentence(e) }}</div>
              </div>
              <span class="chip shrink-0 border-transparent" :class="(pill[e.status] ?? pill.cancelled)![1]">{{ (pill[e.status] ?? pill.cancelled)![0] }}</span>
            </RouterLink>
          </li>
        </ul>
      </div>
      <div class="card">
        <div class="flex items-center justify-between px-4 h-11 border-b border-line">
          <h2 class="section-title">Coming up</h2>
          <RouterLink to="/schedules" class="text-[12px] text-brand hover:underline">Schedules</RouterLink>
        </div>
        <p v-if="!report.upcoming.length" class="px-4 py-4 text-[13px] text-muted">No workflow is scheduled. Scheduled workflows appear here once they are published and switched on.</p>
        <ul v-else>
          <li v-for="u in report.upcoming" :key="u.workflowId + u.schedule" class="flex items-start gap-3 px-4 py-2.5 border-b border-line last:border-0">
            <component :is="u.nextRunAt ? CalendarClock : Clock" class="size-4 text-subtle shrink-0 mt-0.5" />
            <div class="min-w-0 flex-1">
              <div class="text-[13px] font-medium truncate">{{ u.workflowName }}</div>
              <div class="text-[12px] text-muted">{{ u.nextRunAt ? friendlyTime(u.nextRunAt) : 'No more runs planned' }} · {{ u.schedule }}</div>
            </div>
          </li>
        </ul>
        <p v-if="report.timer.kind === 'outside' && report.timer.state !== 'ok' && report.upcoming.length" class="px-4 py-2.5 text-[12px] text-bad flex gap-2 border-t border-line">
          <CircleAlert class="size-4 shrink-0" />These only start if the schedule timer is checking in.
        </p>
      </div>
    </div>
  </section>
</template>
