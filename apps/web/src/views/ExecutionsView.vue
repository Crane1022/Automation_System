<script setup lang="ts">
import Skeleton from '@/components/ui/Skeleton.vue';
import PageHeader from '@/components/ui/PageHeader.vue';
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Activity, RefreshCw, Search, SlidersHorizontal, X } from '@lucide/vue';
import type { Execution } from '@widebed/shared';
import { EXECUTION_STATUSES } from '@widebed/shared';
import { api } from '@/lib/api';
import { toastError } from '@/lib/toast';
import { triggerLabels } from '@/lib/format';
import { useAuthStore } from '@/stores/auth';
import { runResult, runSentence, startedBy } from '@/lib/run-words';
import { friendlyTime } from '@/lib/when';
import EmptyState from '@/components/ui/EmptyState.vue';

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const items = ref<Execution[]>([]);
const cursor = ref<string | null>(null);
const loading = ref(false);
const workflows = ref<{ workflowId: string; name: string }[]>([]);

/** Search inside runs (phone, email, booking code, name). */
const search = ref((route.query.search as string) ?? '');
const searched = ref('');
let searchTimer: ReturnType<typeof setTimeout> | undefined;
watch(search, () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => load(), 400);
});

const f = ref({
  workflowId: (route.query.workflowId as string) ?? '',
  status: (route.query.status as string) ?? '',
  triggerType: '',
  department: '',
  from: '',
  to: '',
});

/** Quick views staff use most; the detailed filters stay under "More filters". */
type Quick = 'all' | 'attention' | 'today' | 'week' | 'tests';
const quick = ref<Quick>(route.query.status === 'failed' ? 'attention' : 'all');
const moreFilters = ref(false);
const quickViews: { id: Quick; label: string }[] = [
  { id: 'all', label: 'All runs' },
  { id: 'attention', label: 'Needs attention' },
  { id: 'today', label: 'Today' },
  { id: 'week', label: 'Last 7 days' },
  { id: 'tests', label: 'Tests only' },
];
function quickFilter(): Record<string, unknown> {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  switch (quick.value) {
    case 'attention': return { status: 'failed' };
    case 'today': return { from: midnight.toISOString() };
    case 'week': return { from: new Date(Date.now() - 7 * 86_400_000).toISOString() };
    default: return {};
  }
}
/** Needs attention leaves out tests (a failed test is part of building, not a problem); "Tests only" shows just them. */
const shown = computed(() => (quick.value === 'attention' ? items.value.filter((e) => !e.isTestRun) : quick.value === 'tests' ? items.value.filter((e) => e.isTestRun) : items.value));
watch(quick, () => load());

function query(extra: Record<string, unknown> = {}) {
  return {
    workflowId: f.value.workflowId,
    status: f.value.status,
    triggerType: f.value.triggerType,
    department: f.value.department,
    from: f.value.from ? new Date(f.value.from).toISOString() : undefined,
    to: f.value.to ? new Date(f.value.to + 'T23:59:59').toISOString() : undefined,
    limit: 25,
    search: search.value.trim() || undefined,
    ...Object.fromEntries(Object.entries(quickFilter()).filter(([k]) => !(f.value as Record<string, string>)[k])),
    ...extra,
  };
}

async function load(more = false) {
  loading.value = true;
  try {
    const res = await api<{ items: Execution[]; nextCursor: string | null }>('/executions', { query: query(more && cursor.value ? { cursor: cursor.value } : {}) });
    items.value = more ? [...items.value, ...res.items] : res.items;
    cursor.value = res.nextCursor;
    searched.value = search.value.trim();
  } catch (err) {
    toastError(err);
  } finally {
    loading.value = false;
  }
}

watch(f, () => load(), { deep: true });
onMounted(async () => {
  load();
  try {
    workflows.value = (await api<{ items: { workflowId: string; name: string }[] }>('/workflows')).items;
  } catch {
    /* filter list is optional */
  }
});
</script>

<template>
  <div class="p-4 sm:p-6 lg:p-8 max-w-[1280px] mx-auto">
    <PageHeader title="Run history" subtitle="Every time a workflow ran, newest first, with what it did. Kept for 30 days.">
      <button class="btn-secondary" data-no-loading @click="load()"><RefreshCw class="size-4" :class="{ 'animate-spin': loading }" />Refresh</button>
    </PageHeader>

    <div class="flex flex-wrap items-center gap-2 mb-3" role="group" aria-label="Show">
      <button
        v-for="q in quickViews"
        :key="q.id"
        class="h-8 px-3 rounded-full border text-[13px]"
        :class="quick === q.id ? 'bg-brand text-white border-brand' : 'bg-surface border-line text-ink hover:bg-surface-2'"
        :aria-pressed="quick === q.id"
        @click="quick = q.id"
      >{{ q.label }}</button>
      <button class="btn-ghost h-8 text-[13px] ml-auto" :aria-expanded="moreFilters" @click="moreFilters = !moreFilters"><SlidersHorizontal class="size-4" />More filters</button>
    </div>

    <label class="card px-3 h-12 mb-2 flex items-center gap-2 focus-within:ring-2 focus-within:ring-brand/40">
      <Search class="size-4 text-subtle shrink-0" />
      <span class="sr-only">Search inside runs</span>
      <input v-model="search" class="flex-1 min-w-0 bg-transparent outline-none text-[14px]" placeholder="Search a guest name, phone, email, booking or unit code…" />
      <button v-if="search" type="button" class="btn-ghost btn-icon size-8" aria-label="Clear search" @click="search = ''"><X class="size-4" /></button>
    </label>
    <p v-if="searched" class="text-[12px] text-muted mb-3 px-1">
      {{ items.length }}{{ items.length === 100 ? '+' : '' }} run{{ items.length === 1 ? '' : 's' }} with “{{ searched }}” in their data (newest first). Whole values are matched: a full phone number, email or code.
    </p>

    <div v-if="moreFilters" class="card p-3 mb-4 grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-2">
      <select v-model="f.workflowId" class="input" aria-label="Workflow"><option value="">All workflows</option><option v-for="w in workflows" :key="w.workflowId" :value="w.workflowId">{{ w.name }}</option></select>
      <select v-model="f.status" class="input" aria-label="Result"><option value="">Any result</option><option v-for="s in EXECUTION_STATUSES" :key="s" :value="s">{{ runResult({ status: s, isTestRun: false }).label }}</option></select>
      <select v-model="f.triggerType" class="input" aria-label="Started by"><option value="">Started by anything</option><option v-for="(l, k) in triggerLabels" :key="k" :value="k">{{ l }}</option></select>
      <input v-if="auth.can('execution.viewAll')" v-model.lazy="f.department" class="input" placeholder="Department" />
      <input v-model="f.from" type="date" class="input" aria-label="From date" />
      <input v-model="f.to" type="date" class="input" aria-label="To date" />
    </div>

    <div class="card overflow-x-auto">
      <Skeleton v-if="loading && !items.length" kind="table" :rows="8" />
      <EmptyState
        v-else-if="!loading && !shown.length"
        :icon="Activity"
        :title="quick === 'attention' ? 'Nothing needs attention' : 'No runs match'"
        :text="quick === 'attention' ? 'No real run has stopped with a problem in this period.' : 'Try another view or filter, or run a workflow.'"
      />
      <ul v-else-if="shown.length" class="divide-y divide-line">
        <li v-for="(e, idx) in shown" :key="e.executionId" :style="{ '--i': idx }" class="animate-in">
          <RouterLink :to="`/executions/${e.executionId}`" class="grid grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[150px_minmax(0,1fr)_auto] gap-x-4 gap-y-1 px-4 py-3 hover:bg-surface-2 transition-colors">
            <div class="text-[12px] text-muted tabular-nums md:pt-0.5 order-2 md:order-none col-span-2 md:col-span-1">{{ friendlyTime(e.startedAt ?? e.createdAt) }} · {{ startedBy(e, auth.profile?.uid) }}</div>
            <div class="min-w-0">
              <div class="text-[14px] font-medium truncate">
                {{ e.workflowName }}
                <span v-if="e.workflowVersion && !e.isTestRun" class="text-[11px] text-subtle font-normal ml-1">version {{ e.workflowVersion }}</span>
              </div>
              <div class="text-[13px] mt-0.5 line-clamp-2" :class="e.status === 'failed' && !e.isTestRun ? 'text-bad' : 'text-muted'">{{ runSentence(e) }}</div>
            </div>
            <span class="chip shrink-0 self-start border-transparent" :class="runResult(e).cls">{{ runResult(e).label }}</span>
          </RouterLink>
        </li>
      </ul>
      <div v-if="cursor" class="p-3 text-center border-t border-line">
        <button class="btn-secondary" :disabled="loading" @click="load(true)">Load more</button>
      </div>
    </div>
  </div>
</template>
