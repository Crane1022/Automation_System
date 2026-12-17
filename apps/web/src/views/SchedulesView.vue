<script setup lang="ts">
import Skeleton from '@/components/ui/Skeleton.vue';
import PageHero from '@/components/ui/PageHero.vue';
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { AlertTriangle, CalendarClock, Play } from '@lucide/vue';
import type { MissedRun, TimerStatus } from '@widebed/shared';
import { api } from '@/lib/api';
import { toast, toastError } from '@/lib/toast';
import { friendlyTime, friendlyTimeInSentence, minutesAgo } from '@/lib/when';
import { runResult } from '@/lib/run-words';
import EmptyState from '@/components/ui/EmptyState.vue';

interface Row {
  workflowId: string;
  workflowName: string;
  department: string | null;
  nodeId: string;
  nodeName: string;
  description: string;
  timezone: string;
  nextRunAt: string | null;
}
interface LastRun { executionId: string; status: 'success' | 'failed' | 'cancelled' | 'running' | 'queued' | 'pending' | 'waiting'; createdAt: string; summary: string | null }
const items = ref<Row[]>([]);
const mode = ref('');
const timer = ref<TimerStatus | null>(null);
const missed = ref<MissedRun[]>([]);
const lastRuns = ref<Record<string, LastRun>>({});
const loading = ref(true);
const starting = ref<string | null>(null);
const router = useRouter();

async function load() {
  try {
    const res = await api<{ items: Row[]; mode: string; timer?: TimerStatus; missed?: MissedRun[]; lastRuns?: Record<string, LastRun> }>('/schedules');
    items.value = res.items;
    mode.value = res.mode;
    timer.value = res.timer ?? null;
    missed.value = res.missed ?? [];
    lastRuns.value = res.lastRuns ?? {};
  } catch (err) {
    toastError(err);
  } finally {
    loading.value = false;
  }
}
onMounted(load);

/** The next schedule to start, for the header. */
const next = computed(() =>
  items.value
    .filter((r) => r.nextRunAt)
    .sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!))[0] ?? null,
);
/** The timer's state as one short line for the header pill. */
const timerPill = computed(() => {
  const t = timer.value;
  if (!t || !items.value.length) return null;
  if (t.kind === 'built-in' || mode.value === 'in-process') return { ok: true, text: 'The server keeps time itself' };
  if (t.state === 'ok') return { ok: true, text: `The schedule timer is working · checked ${minutesAgo(t.lastCheckAt)}` };
  return { ok: false, text: t.state === 'never' ? 'The schedule timer has never checked in' : 'The schedule timer stopped checking in' };
});

/** Starts the published workflow now, from its Schedule Trigger (for a missed run). */
async function runNow(m: MissedRun) {
  if (!confirm(`Run “${m.workflowName}” now?\n\nIt runs the live (published) version, exactly as the schedule would have.`)) return;
  starting.value = m.workflowId + m.nodeId;
  try {
    const r = await api<{ executionId: string }>(`/workflows/${m.workflowId}/run`, { method: 'POST', body: { mode: 'published', triggerNodeId: m.nodeId } });
    toast('Started. Opening the run…', 'success');
    router.push(`/executions/${r.executionId}`);
  } catch (err) {
    toastError(err);
  } finally {
    starting.value = null;
  }
}
</script>

<template>
  <div class="p-6 lg:p-8 max-w-[1100px] mx-auto">
    <PageHero title="Schedules" subtitle="Workflows that run by themselves at set times. To add one, put a Schedule Trigger in a workflow, publish it and switch it on.">
      <template v-if="timerPill" #eyebrow>
        <span class="inline-flex items-center gap-2 h-7 px-3 mb-3 rounded-full text-[12px] font-medium" :class="timerPill.ok ? 'bg-[#4cc38a]/15 text-[#c9f0d8]' : 'bg-[#f07c74]/20 text-[#ffd2cd]'">
          <span class="relative size-2" aria-hidden="true">
            <span v-if="timerPill.ok" class="absolute inset-0 rounded-full bg-[#4cc38a] animate-ping-soft" />
            <span class="absolute inset-0 rounded-full" :class="timerPill.ok ? 'bg-[#4cc38a]' : 'bg-[#f07c74]'" />
          </span>
          {{ timerPill.text }}
        </span>
      </template>
      <template v-if="next" #below>
        <div class="flex flex-wrap items-end justify-between gap-3 pt-4 border-t border-white/10">
          <div>
            <div class="text-[12px] text-[#c3cee4]">Next run</div>
            <div class="text-[22px] font-semibold tracking-tight">{{ friendlyTime(next.nextRunAt!) }}</div>
            <div class="text-[13px] text-[#c3cee4]">{{ next.workflowName }} · {{ next.description }}</div>
          </div>
          <div class="text-[12px] text-[#c3cee4]">{{ items.length }} active schedule{{ items.length === 1 ? '' : 's' }}</div>
        </div>
      </template>
    </PageHero>

    <!-- Is the timer working? -->
    <template v-if="timer && items.length">
      <div v-if="timer.kind === 'outside' && timer.state !== 'ok'" class="rounded-lg bg-bad-soft text-bad p-3 mb-4 flex gap-3">
        <AlertTriangle class="size-5 shrink-0" />
        <div>
          <div class="font-semibold text-[14px]">{{ timer.state === 'never' ? 'The schedule timer has never checked in' : `The schedule timer stopped checking in (last check ${minutesAgo(timer.lastCheckAt)})` }}</div>
          <div class="text-[13px] text-ink/80">Scheduled workflows only start when the outside timer service (cron-job.org) calls this system. Sign in to cron-job.org and check that the Widebed job is switched on and its last calls succeeded. If you are not sure, ask IT.</div>
        </div>
      </div>
    </template>

    <!-- Runs that never started -->
    <div v-for="m in missed" :key="m.workflowId + m.nodeId" class="rounded-lg bg-bad-soft text-bad p-3 mb-4 flex gap-3">
      <AlertTriangle class="size-5 shrink-0" />
      <div class="min-w-0">
        <div class="font-semibold text-[14px]">Missed: {{ m.workflowName }} did not start {{ friendlyTimeInSentence(m.scheduledFor) }}</div>
        <div class="text-[13px] text-ink/80">{{ m.count > 1 ? `${m.count} scheduled runs in the last 2 days did not start.` : 'The scheduled run did not start.' }} This usually means the schedule timer did not call in time.</div>
        <div class="flex flex-wrap gap-2 mt-2">
          <button class="btn-primary h-8 text-[12px]" :disabled="starting === m.workflowId + m.nodeId" @click="runNow(m)"><Play class="size-4" />Run it now</button>
          <RouterLink :to="`/workflows/${m.workflowId}/edit`" class="btn-secondary h-8 text-[12px]">Open the workflow</RouterLink>
        </div>
      </div>
    </div>

    <div class="card overflow-x-auto">
      <Skeleton v-if="loading" kind="table" :rows="4" />
      <EmptyState v-else-if="!items.length" :icon="CalendarClock" title="No active schedules" text="Add a Schedule Trigger to a workflow, publish it and switch it on." />
      <table v-else class="w-full min-w-[760px]">
        <thead>
          <tr>
            <th class="table-head">Workflow</th>
            <th class="table-head">When it runs</th>
            <th class="table-head">Next run</th>
            <th class="table-head">Last run</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(r, idx) in items" :key="r.workflowId + r.nodeName" class="animate-in" :style="{ '--i': idx }">
            <td class="table-cell">
              <RouterLink :to="`/workflows/${r.workflowId}/edit`" class="font-medium hover:text-brand">{{ r.workflowName }}</RouterLink>
              <div class="text-[12px] text-subtle">{{ r.nodeName }}<template v-if="r.department"> · {{ r.department }}</template></div>
            </td>
            <td class="table-cell text-muted">{{ r.description }}<div class="text-[11px] text-subtle">{{ r.timezone === 'Asia/Kuala_Lumpur' ? 'Malaysia time' : r.timezone }}</div></td>
            <td class="table-cell">
              <template v-if="r.nextRunAt">{{ friendlyTime(r.nextRunAt) }}</template>
              <span v-else class="text-subtle">Finished (one-time schedule)</span>
            </td>
            <td class="table-cell">
              <RouterLink v-if="lastRuns[r.workflowId]" :to="`/executions/${lastRuns[r.workflowId]!.executionId}`" class="block hover:underline">
                <span class="chip border-transparent" :class="runResult({ status: lastRuns[r.workflowId]!.status, isTestRun: false }).cls">{{ runResult({ status: lastRuns[r.workflowId]!.status, isTestRun: false }).label }}</span>
                <span class="text-[12px] text-muted ml-1">{{ friendlyTime(lastRuns[r.workflowId]!.createdAt) }}</span>
                <div v-if="lastRuns[r.workflowId]!.summary" class="text-[12px] text-muted line-clamp-2 mt-0.5">{{ lastRuns[r.workflowId]!.summary }}</div>
              </RouterLink>
              <span v-else class="text-subtle text-[12px]">Not run by the schedule yet</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
