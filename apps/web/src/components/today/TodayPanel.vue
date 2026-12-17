<script setup lang="ts">
/**
 * "Today" on the home page: is everything fine, what needs someone, what ran and what's next.
 * Written for staff with no technical background: sentences, not codes.
 *
 * The Overview lays these out as separate tiles, so one instance draws one `part`:
 * attention (cards under the hero), checks, today or upcoming.
 */
import { computed } from 'vue';
import { AlertTriangle, CalendarClock, CheckCircle2, CircleAlert, Clock } from '@lucide/vue';
import type { AttentionReport, Execution } from '@widebed/shared';
import { explainError } from '@widebed/shared';
import { friendlyTime, minutesAgo } from '@/lib/when';

const props = defineProps<{
  part: 'attention' | 'checks' | 'today' | 'upcoming';
  report: AttentionReport | null;
  recent?: Execution[];
  health?: { firestore: { ok: boolean } } | null;
}>();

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
  return (props.recent ?? []).filter((e) => !e.isTestRun && Date.parse(e.createdAt) >= start.getTime()).slice(0, 6);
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
const toneText: Record<string, string> = { ok: 'text-muted', warn: 'text-warn font-medium', bad: 'text-bad font-medium' };
</script>

<template>
  <!-- Needs attention: one card per item, most urgent first; an all-clear card when there are none -->
  <section v-if="part === 'attention'" aria-labelledby="attention-title">
    <h2 id="attention-title" class="sr-only">Needs your attention</h2>
    <div v-if="!report" class="card p-4 text-[13px] text-muted shadow-[var(--shadow-pop)]">Checking how things are…</div>
    <div v-else-if="!report.items.length" class="animate-in card shadow-[var(--shadow-pop)] p-4 flex items-start gap-3">
      <span class="relative shrink-0 mt-0.5 size-5 text-ok">
        <span class="absolute inset-[3px] rounded-full bg-current animate-ping-soft" aria-hidden="true" />
        <CheckCircle2 class="relative size-5" />
      </span>
      <div>
        <div class="font-semibold text-[15px] text-ok">Everything is running normally</div>
        <div class="text-[13px] text-muted">No signed-out connections, no missed schedules and no unsolved failures in the last 24 hours.</div>
      </div>
    </div>
    <ul v-else class="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
      <li
        v-for="(it, i) in report.items"
        :key="i"
        class="animate-in lift card shadow-[var(--shadow-pop)] p-4 border-t-[3px] flex flex-col"
        :class="it.severity === 'urgent' ? 'border-t-bad' : 'border-t-warn'"
        :style="{ '--i': i }"
      >
        <div class="flex items-center gap-2">
          <span class="chip border-transparent font-semibold" :class="it.severity === 'urgent' ? 'bg-bad-soft text-bad' : 'bg-warn-soft text-warn'">
            <AlertTriangle class="size-3" />{{ it.severity === 'urgent' ? 'Urgent' : 'Check' }}
          </span>
        </div>
        <h3 class="text-[14px] font-semibold mt-2.5 leading-snug">{{ it.title }}</h3>
        <p class="text-[13px] text-muted mt-1 flex-1">{{ it.detail }}</p>
        <div v-if="it.actions.length" class="flex flex-wrap gap-2 mt-3">
          <RouterLink v-for="(a, j) in it.actions" :key="a.to" :to="a.to" :class="j === 0 ? 'btn-primary' : 'btn-secondary'" class="h-8 text-[12px]">{{ a.label }}</RouterLink>
        </div>
      </li>
    </ul>
  </section>

  <!-- Health checks -->
  <section v-else-if="part === 'checks'" class="card lift p-4 flex flex-col" aria-labelledby="checks-title">
    <h2 id="checks-title" class="section-title">Health checks</h2>
    <p v-if="!report" class="text-[13px] text-muted mt-3">Checking…</p>
    <ul v-else class="mt-3 mb-4 space-y-2.5 text-[13px]">
      <li v-for="c in checks" :key="c.label" class="flex items-start gap-2.5 min-w-0">
        <span class="size-2 rounded-full shrink-0 mt-1.5" :class="tone[c.tone]" aria-hidden="true" />
        <span class="min-w-0">
          <span class="block text-[12px] text-subtle leading-tight">{{ c.label }}</span>
          <span class="block leading-snug" :class="toneText[c.tone] === 'text-muted' ? 'text-ink' : toneText[c.tone]">{{ c.value }}</span>
        </span>
      </li>
    </ul>
    <slot />
  </section>

  <!-- What ran today -->
  <section v-else-if="part === 'today'" class="card lift" aria-labelledby="today-title">
    <div class="flex items-center justify-between px-4 h-12 border-b border-line">
      <h2 id="today-title" class="section-title">What ran today</h2>
      <RouterLink to="/executions" class="text-[12px] font-medium text-brand hover:underline">All runs</RouterLink>
    </div>
    <p v-if="!ranToday.length" class="px-4 py-4 text-[13px] text-muted">Nothing has run yet today.</p>
    <ul v-else>
      <li v-for="(e, i) in ranToday" :key="e.executionId" class="animate-in" :style="{ '--i': i + 2 }">
        <RouterLink :to="`/executions/${e.executionId}`" class="flex items-start gap-3 px-4 py-2.5 border-b border-line last:border-0 hover:bg-surface-2 transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand">
          <span class="text-[12px] text-subtle tabular-nums w-16 shrink-0 pt-0.5">{{ time(e.createdAt) }}</span>
          <div class="min-w-0 flex-1">
            <div class="text-[13px] font-medium truncate">{{ e.workflowName }}</div>
            <div class="text-[12px] text-muted line-clamp-2">{{ sentence(e) }}</div>
          </div>
          <span class="chip shrink-0 border-transparent" :class="(pill[e.status] ?? pill.cancelled)![1]">{{ (pill[e.status] ?? pill.cancelled)![0] }}</span>
        </RouterLink>
      </li>
    </ul>
  </section>

  <!-- Coming up: a small timeline -->
  <section v-else class="card lift" aria-labelledby="upcoming-title">
    <div class="flex items-center justify-between px-4 h-12 border-b border-line">
      <h2 id="upcoming-title" class="section-title">Coming up</h2>
      <RouterLink to="/schedules" class="text-[12px] font-medium text-brand hover:underline">Schedules</RouterLink>
    </div>
    <p v-if="!report" class="px-4 py-4 text-[13px] text-muted">Checking…</p>
    <p v-else-if="!report.upcoming.length" class="px-4 py-4 text-[13px] text-muted">No workflow is scheduled. Scheduled workflows appear here once they are published and switched on.</p>
    <ol v-else class="mx-4 my-3 pl-4 border-l-2 border-brand-soft space-y-3">
      <li v-for="(u, i) in report.upcoming" :key="u.workflowId + u.schedule" class="relative">
        <span class="absolute -left-[23px] top-1 size-3 rounded-full ring-2 ring-surface" :class="i === 0 && u.nextRunAt ? 'bg-brand' : 'bg-line-strong'" aria-hidden="true" />
        <div class="flex items-start gap-2 min-w-0">
          <component :is="u.nextRunAt ? CalendarClock : Clock" class="size-3.5 text-subtle shrink-0 mt-0.5" aria-hidden="true" />
          <div class="min-w-0">
            <div class="text-[13px] font-medium truncate">{{ u.workflowName }}</div>
            <div class="text-[12px] text-muted">{{ u.nextRunAt ? friendlyTime(u.nextRunAt) : 'No more runs planned' }} · {{ u.schedule }}</div>
          </div>
        </div>
      </li>
    </ol>
    <p v-if="report && report.timer.kind === 'outside' && report.timer.state !== 'ok' && report.upcoming.length" class="px-4 py-2.5 text-[12px] text-bad flex gap-2 border-t border-line">
      <CircleAlert class="size-4 shrink-0" />These only start if the schedule timer is checking in.
    </p>
  </section>
</template>
