<script setup lang="ts">
import Skeleton from '@/components/ui/Skeleton.vue';
import GuideButton from '@/components/ui/GuideButton.vue';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { Activity, RefreshCw } from '@lucide/vue';
import type { Execution } from '@widebed/shared';
import { api } from '@/lib/api';
import { useAuthStore } from '@/stores/auth';
import { formatDuration, timeAgo, triggerLabels } from '@/lib/format';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import DailyRunsChart from '@/components/DailyRunsChart.vue';
import type { AttentionReport, DailyRunStats } from '@widebed/shared';
import TodayPanel from '@/components/today/TodayPanel.vue';
import CountUp from '@/components/ui/CountUp.vue';

const RANGES = ['1', '7', '30', '90'] as const;

interface Stats {
  workflows: { total: number; active: number; inactive: number } | null;
  executions: { total: number; success: number; failed: number; successRate: number | null };
  running: { running: number; queued: number };
  recent: Execution[];
}
interface Health {
  status: string;
  uptimeSeconds: number;
  firestore: { ok: boolean; latencyMs?: number; error?: string };
  queue: { mode: string; waiting: number; active: number; concurrency: number };
  memoryMb: number;
}

const auth = useAuthStore();
const router = useRouter();
const range = ref<'1' | '7' | '30' | '90'>('30');
const stats = ref<Stats | null>(null);
const health = ref<Health | null>(null);
const daily = ref<DailyRunStats[] | null>(null);
const attention = ref<AttentionReport | null>(null);
/** Today's runs for the "What ran today" list (independent of the range buttons). */
const today = ref<Execution[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);

async function load(quiet = false) {
  if (!quiet) loading.value = true;
  error.value = null;
  try {
    const from = new Date(Date.now() - Number(range.value) * 86400_000).toISOString();
    const [s, h] = await Promise.all([api<Stats>('/dashboard/stats', { query: { from }, quiet }), api<Health>('/system/health', { quiet })]);
    stats.value = s;
    health.value = h;
    // "Today" is loaded on its own: if it fails, the numbers below still show.
    api<AttentionReport>('/dashboard/attention', { quiet: true }).then((r) => (attention.value = r)).catch(() => undefined);
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    api<{ items: Execution[] }>('/executions', { query: { from: midnight.toISOString(), limit: 25 }, quiet: true }).then((r) => (today.value = r.items)).catch(() => undefined);
    // The chart is a nice-to-have: if it fails, the rest of the page still shows.
    api<{ days: DailyRunStats[] }>('/dashboard/daily', { query: { days: 14, tz: Intl.DateTimeFormat().resolvedOptions().timeZone }, quiet: true })
      .then((r) => (daily.value = r.days))
      .catch(() => undefined);
  } catch (err) {
    error.value = (err as Error).message;
  } finally {
    loading.value = false;
  }
}

watch(range, () => load());
let timer: number;
onMounted(() => {
  load();
  timer = window.setInterval(() => load(true), 20_000);
});
onBeforeUnmount(() => clearInterval(timer));

const rangeLabel = computed(() => (range.value === '1' ? 'the last 24 hours' : `the last ${range.value} days`));
const firstName = computed(() => auth.profile?.name?.split(' ')[0] ?? '');

/** The one sentence under the greeting: how many things need someone, or all clear. */
const summary = computed(() => {
  const n = attention.value?.items.length;
  if (n === undefined) return `Here is how your automations ran in ${rangeLabel.value}.`;
  if (!n) return `Nothing needs you right now. Here is how things ran in ${rangeLabel.value}.`;
  return `${n} thing${n === 1 ? '' : 's'} need${n === 1 ? 's' : ''} you, most urgent first. Below that: how things ran in ${rangeLabel.value}.`;
});

/** Success-rate ring in the hero. */
const RING_R = 46;
const RING_C = 2 * Math.PI * RING_R;
const rate = computed(() => stats.value?.executions.successRate ?? null);
const ringOffset = computed(() => RING_C * (1 - (rate.value ?? 0) / 100));

const live = computed(() => {
  if (!health.value) return { label: 'Connecting…', dot: 'bg-white/60', pill: 'bg-white/10 text-white/80' };
  return health.value.status === 'ok'
    ? { label: 'Operational · live', dot: 'bg-[#4cc38a]', pill: 'bg-[#4cc38a]/15 text-[#c9f0d8]' }
    : { label: 'Degraded · live', dot: 'bg-[#e5b04f]', pill: 'bg-[#e5b04f]/15 text-[#f6dfaa]' };
});

const uptime = computed(() => {
  const s = health.value?.uptimeSeconds ?? 0;
  return s > 86400 ? `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
});
/** Worker slots as small segments: filled = busy. Capped so a big pool still fits. */
const slots = computed(() => {
  const q = health.value?.queue;
  if (!q) return [];
  const n = Math.min(Math.max(q.concurrency, 1), 12);
  return Array.from({ length: n }, (_, i) => i < Math.min(q.active, n));
});
</script>

<template>
  <div class="p-4 sm:p-6 lg:p-8 max-w-[1280px] mx-auto">
    <!-- Hero: greeting, live state, range and the headline numbers -->
    <section class="wb-hero relative overflow-hidden rounded-2xl text-white px-5 sm:px-8 pt-6 sm:pt-7 pb-20" aria-labelledby="overview-title">
      <div class="relative flex flex-wrap items-center justify-between gap-x-8 gap-y-6">
        <div class="min-w-0 flex-[1_1_380px]">
          <span class="inline-flex items-center gap-2 h-7 px-3 rounded-full text-[12px] font-medium" :class="live.pill">
            <span class="relative size-2" aria-hidden="true">
              <span v-if="health" class="absolute inset-0 rounded-full animate-ping-soft" :class="live.dot" />
              <span class="absolute inset-0 rounded-full" :class="live.dot" />
            </span>
            {{ live.label }}<span class="text-white/60">· refreshes every 20 s</span>
          </span>
          <h1 id="overview-title" class="mt-3.5 text-[26px] sm:text-[32px] font-semibold tracking-tight leading-tight">Good to see you{{ firstName ? `, ${firstName}` : '' }}</h1>
          <p class="mt-1.5 text-[14px] text-[#c3cee4] max-w-[560px]">{{ summary }}</p>

          <div class="mt-5 flex flex-wrap items-center gap-2">
            <!-- Range picker: the highlight slides to the chosen button -->
            <div class="relative flex rounded-[10px] border border-white/15 bg-white/[0.07] p-[3px]" role="group" aria-label="Time range">
              <span
                class="absolute top-[3px] bottom-[3px] w-11 rounded-[7px] bg-white transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
                :style="{ transform: `translateX(${RANGES.indexOf(range) * 44}px)` }"
                aria-hidden="true"
              />
              <button
                v-for="r in RANGES"
                :key="r"
                class="relative w-11 h-7 rounded-[7px] text-[12px] font-medium transition-colors duration-200 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-white"
                :class="range === r ? 'text-[#13234a] font-semibold' : 'text-[#c3cee4] hover:text-white'"
                :aria-pressed="range === r"
                data-no-loading
                @click="range = r"
              >
                {{ r === '1' ? '24h' : r + 'd' }}
              </button>
            </div>
            <button
              class="inline-flex items-center justify-center size-[36px] rounded-[10px] border border-white/15 bg-white/[0.07] text-white hover:bg-white/15 transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-white"
              title="Refresh"
              aria-label="Refresh"
              data-no-loading
              @click="load()"
            >
              <RefreshCw class="size-4" :class="{ 'animate-spin': loading }" />
            </button>
            <GuideButton />
          </div>
        </div>

        <!-- Headline numbers -->
        <div v-if="stats" class="flex items-center gap-6 sm:gap-8">
          <svg
            class="shrink-0"
            width="124"
            height="124"
            viewBox="0 0 124 124"
            role="img"
            :aria-label="rate === null ? 'Success rate: no finished runs yet' : `Success rate ${rate} percent`"
          >
            <circle cx="62" cy="62" :r="RING_R" fill="none" stroke="rgb(255 255 255 / 0.12)" stroke-width="10" />
            <circle
              v-if="rate !== null"
              class="wb-ring"
              cx="62"
              cy="62"
              :r="RING_R"
              fill="none"
              stroke="#6aa0ff"
              stroke-width="10"
              stroke-linecap="round"
              :stroke-dasharray="RING_C"
              :stroke-dashoffset="ringOffset"
              :style="{ '--ring-c': RING_C }"
              transform="rotate(-90 62 62)"
            />
            <text x="62" y="62" text-anchor="middle" fill="#fff" font-size="21" font-weight="600" class="tabular-nums">{{ rate === null ? '—' : `${rate}%` }}</text>
            <text x="62" y="80" text-anchor="middle" fill="#c3cee4" font-size="11">success</text>
          </svg>
          <dl class="grid grid-cols-1 gap-3 text-[13px]">
            <div class="flex flex-col-reverse">
              <dt class="text-[#c3cee4] mt-1">runs · {{ stats.executions.success.toLocaleString() }} succeeded</dt>
              <dd class="text-[24px] font-semibold tabular-nums leading-none"><CountUp :value="stats.executions.total" /></dd>
            </div>
            <div class="flex flex-col-reverse">
              <dt class="text-[#c3cee4] mt-1">failed</dt>
              <dd class="text-[24px] font-semibold tabular-nums leading-none" :class="stats.executions.failed ? 'text-[#ffb3a8]' : ''"><CountUp :value="stats.executions.failed" /></dd>
            </div>
            <div class="flex flex-col-reverse" v-if="stats.workflows">
              <dt class="text-[#c3cee4] mt-1">active of {{ stats.workflows.total }} workflows</dt>
              <dd class="text-[24px] font-semibold tabular-nums leading-none"><CountUp :value="stats.workflows.active" /></dd>
            </div>
          </dl>
        </div>
        <div v-else-if="!error" class="flex items-center gap-6" aria-hidden="true">
          <div class="size-[124px] rounded-full border-[10px] border-white/10" />
          <div class="space-y-3"><div class="h-6 w-20 rounded bg-white/10" /><div class="h-6 w-14 rounded bg-white/10" /></div>
        </div>
      </div>
    </section>

    <!-- Needs attention: lifted over the bottom of the hero so it is the first thing read -->
    <div class="relative z-10 -mt-12 px-3 sm:px-5 mb-6">
      <p v-if="error" class="card p-4 text-bad text-[13px] mb-3 shadow-[var(--shadow-pop)]">{{ error }}</p>
      <TodayPanel part="attention" :report="attention" />
    </div>

    <!-- Run activity and system health -->
    <h2 class="text-[12px] font-semibold uppercase tracking-[0.08em] text-subtle mb-3">Run activity &amp; system health</h2>
    <Skeleton v-if="!stats && !error" kind="tiles" :rows="4" class="mb-4" />
    <div v-else class="grid gap-4 grid-cols-1 md:grid-cols-2 xl:grid-cols-4 mb-4">
      <DailyRunsChart v-if="daily" :days="daily" class="md:col-span-2 animate-in lift" />
      <div v-else class="card p-4 md:col-span-2 text-[13px] text-muted">Loading the daily chart…</div>

      <section v-if="stats" class="card lift p-4 flex flex-col animate-in" style="--i: 1" aria-labelledby="queue-title">
        <h2 id="queue-title" class="section-title">Worker queue</h2>
        <div class="flex items-baseline gap-6 mt-3">
          <div><div class="text-[28px] font-semibold tabular-nums leading-none">{{ stats.running.running }}</div><div class="text-[12px] text-subtle mt-1">running</div></div>
          <div><div class="text-[28px] font-semibold tabular-nums leading-none">{{ stats.running.queued }}</div><div class="text-[12px] text-subtle mt-1">queued</div></div>
        </div>
        <template v-if="health">
          <div class="flex gap-1 mt-4" role="img" :aria-label="`Worker capacity ${health.queue.active} of ${health.queue.concurrency} busy`">
            <span v-for="(busy, i) in slots" :key="i" class="h-2 flex-1 rounded-full transition-colors duration-500" :class="busy ? 'bg-brand' : 'bg-line'" />
          </div>
          <div class="text-[12px] text-subtle mt-2">Capacity {{ health.queue.active }}/{{ health.queue.concurrency }} · {{ health.queue.mode }} queue</div>
        </template>
        <div class="mt-auto pt-4 text-[12px] text-subtle" v-if="rate !== null">
          <div class="h-1.5 rounded-full bg-bad-soft overflow-hidden" aria-hidden="true">
            <div class="h-full bg-ok rounded-full transition-[width] duration-700 ease-[cubic-bezier(0.22,1,0.36,1)]" :style="{ width: rate + '%' }" />
          </div>
          <div class="mt-1.5">{{ rate }}% of finished runs succeeded</div>
        </div>
      </section>

      <TodayPanel part="checks" :report="attention" :health="health" class="animate-in" style="--i: 2">
        <dl v-if="health" class="mt-auto pt-3 border-t border-line grid grid-cols-2 gap-y-1.5 text-[12px]">
          <dt class="text-subtle">Database speed</dt>
          <dd class="text-right tabular-nums" :class="health.firestore.ok ? 'text-muted' : 'text-bad font-medium'">{{ health.firestore.ok ? `${health.firestore.latencyMs} ms` : 'Unreachable' }}</dd>
          <dt class="text-subtle">API uptime</dt><dd class="text-right text-muted tabular-nums">{{ uptime }}</dd>
          <dt class="text-subtle">Memory</dt><dd class="text-right text-muted tabular-nums">{{ health.memoryMb }} MB</dd>
        </dl>
      </TodayPanel>

      <TodayPanel part="today" :report="attention" :recent="today" class="md:col-span-2 animate-in" style="--i: 3" />
      <TodayPanel part="upcoming" :report="attention" class="md:col-span-2 animate-in" style="--i: 4" />
    </div>

    <!-- Recent activity across the chosen range -->
    <div class="card" v-if="stats">
      <div class="flex items-center justify-between px-4 h-12 border-b border-line">
        <h2 class="section-title">Recent activity</h2>
        <RouterLink to="/executions" class="text-[12px] font-medium text-brand hover:underline">View all executions</RouterLink>
      </div>
      <EmptyState v-if="!stats.recent.length" :icon="Activity" title="No executions yet" text="Run a workflow from the editor to see it here." />
      <div v-else class="overflow-x-auto">
        <table class="w-full">
          <thead>
            <tr>
              <th class="table-head">Workflow</th>
              <th class="table-head">Status</th>
              <th class="table-head hidden md:table-cell">Trigger</th>
              <th class="table-head hidden md:table-cell">Duration</th>
              <th class="table-head text-right">Started</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="e in stats.recent"
              :key="e.executionId"
              class="hover:bg-surface-2 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand"
              tabindex="0"
              @click="router.push(`/executions/${e.executionId}`)"
              @keydown.enter="router.push(`/executions/${e.executionId}`)"
            >
              <td class="table-cell font-medium">
                {{ e.workflowName }}
                <span v-if="e.isTestRun" class="chip ml-1.5">test</span>
              </td>
              <td class="table-cell"><StatusBadge :status="e.status" /></td>
              <td class="table-cell hidden md:table-cell text-muted">{{ triggerLabels[e.triggerType] }}</td>
              <td class="table-cell hidden md:table-cell text-muted tabular-nums">{{ formatDuration(e.duration) }}</td>
              <td class="table-cell text-right text-muted">{{ timeAgo(e.createdAt) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* The navy band itself (.wb-hero) lives in style.css, shared with PageHero. */
/* The ring draws itself in once, then glides when the number changes. */
.wb-ring {
  transition: stroke-dashoffset 0.7s var(--ease-out);
  animation: wb-ring-draw 1.2s var(--ease-out) backwards;
}
@keyframes wb-ring-draw {
  from { stroke-dashoffset: var(--ring-c); }
}
</style>
