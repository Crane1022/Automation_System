<script setup lang="ts">
import Skeleton from '@/components/ui/Skeleton.vue';
import PageHero from '@/components/ui/PageHero.vue';
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Activity, ChevronRight, RefreshCw, Search, X } from '@lucide/vue';
import type { Execution } from '@widebed/shared';
import { api } from '@/lib/api';
import { toastError } from '@/lib/toast';
import { formatDate, formatDuration, triggerLabels } from '@/lib/format';
import { useAuthStore } from '@/stores/auth';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import RunPanel from '@/components/RunPanel.vue';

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

/* Status tabs above the list. The underline slides to the chosen tab (measured, so the words can change). */
const statusTabs = [
  { value: '', label: 'All' },
  { value: 'running', label: 'Running' },
  { value: 'failed', label: 'Failed' },
  { value: 'success', label: 'Succeeded' },
  { value: 'cancelled', label: 'Cancelled' },
];
const tabsEl = ref<HTMLElement | null>(null);
const underline = ref({ left: 0, width: 0 });
const underlineReady = ref(false);
function placeUnderline() {
  const el = tabsEl.value?.querySelector<HTMLElement>('[aria-selected="true"]');
  if (el) underline.value = { left: el.offsetLeft, width: el.offsetWidth };
}
watch(() => f.value.status, () => nextTick(placeUnderline));

/* A run opens in a side panel (?run=<id>), so the list keeps its place. Back closes it. */
const openRun = computed(() => (typeof route.query.run === 'string' ? route.query.run : null));
function showRun(id: string) {
  router.push({ query: { ...route.query, run: id } });
}
function closeRun() {
  const { run: _run, ...rest } = route.query;
  router.push({ query: rest });
}
onMounted(async () => {
  load();
  placeUnderline();
  requestAnimationFrame(() => (underlineReady.value = true));
  try {
    workflows.value = (await api<{ items: { workflowId: string; name: string }[] }>('/workflows')).items;
  } catch {
    /* filter list is optional */
  }
});
</script>

<template>
  <div class="p-4 sm:p-6 lg:p-8 max-w-[1280px] mx-auto">
    <PageHero title="Executions" subtitle="Every workflow run, newest first. Retained for a limited period.">
      <button class="btn-secondary" data-no-loading @click="load()"><RefreshCw class="size-4" :class="{ 'animate-spin': loading }" />Refresh</button>
      <template #below>
        <!-- The search box stays white on the navy band, so it reads as the main thing to do here -->
        <label class="px-4 h-12 rounded-xl bg-white text-[#0f172a] flex items-center gap-2.5 shadow-[0_10px_30px_-12px_rgb(0_0_0/0.5)] focus-within:ring-2 focus-within:ring-[#6aa0ff]">
          <Search class="size-4 text-[#66758c] shrink-0" />
          <span class="sr-only">Search inside runs</span>
          <input v-model="search" class="flex-1 min-w-0 bg-transparent outline-none text-[14px] placeholder:text-[#66758c]" placeholder="Search inside runs: phone, email, booking or unit code, guest name…" />
          <button v-if="search" type="button" class="inline-flex items-center justify-center size-8 rounded-md text-[#4f5d73] hover:bg-[#eef1f6]" aria-label="Clear search" @click="search = ''"><X class="size-4" /></button>
        </label>
        <div ref="tabsEl" role="tablist" aria-label="Show runs by status" class="relative flex gap-6 mt-3 overflow-x-auto">
          <button
            v-for="t in statusTabs"
            :key="t.value"
            role="tab"
            :aria-selected="f.status === t.value || (!statusTabs.some((x) => x.value === f.status) && t.value === '')"
            class="h-9 shrink-0 text-[13px] font-medium transition-colors duration-200"
            :class="f.status === t.value ? 'text-white' : 'text-[#c3cee4] hover:text-white'"
            data-no-loading
            @click="f.status = t.value"
          >{{ t.label }}</button>
          <span
            class="absolute bottom-0 h-0.5 rounded-full bg-white"
            :class="underlineReady ? 'transition-[left,width] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]' : ''"
            :style="{ left: underline.left + 'px', width: underline.width + 'px' }"
            aria-hidden="true"
          />
        </div>
      </template>
    </PageHero>

    <p v-if="searched" class="text-[12px] text-muted mb-3 px-1">
      {{ items.length }}{{ items.length === 100 ? '+' : '' }} run{{ items.length === 1 ? '' : 's' }} with “{{ searched }}” in their data (newest first). Whole values are matched: a full phone number, email or code.
    </p>

    <div class="card p-3 mb-4 grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-2">
      <select v-model="f.workflowId" class="input"><option value="">All workflows</option><option v-for="w in workflows" :key="w.workflowId" :value="w.workflowId">{{ w.name }}</option></select>
      <select v-model="f.triggerType" class="input"><option value="">All triggers</option><option v-for="(l, k) in triggerLabels" :key="k" :value="k">{{ l }}</option></select>
      <input v-if="auth.can('execution.viewAll')" v-model.lazy="f.department" class="input" placeholder="Department" />
      <input v-model="f.from" type="date" class="input" aria-label="From date" />
      <input v-model="f.to" type="date" class="input" aria-label="To date" />
    </div>

    <div class="card overflow-x-auto">
      <Skeleton v-if="loading && !items.length" kind="table" :rows="8" />
      <EmptyState v-else-if="!loading && !items.length" :icon="Activity" title="No executions match" text="Try different filters, or run a workflow." />
      <ul v-else-if="items.length" class="md:hidden divide-y divide-line">
        <li v-for="(e, idx) in items" :key="'m-' + e.executionId" :style="{ '--i': idx }" class="animate-in">
          <RouterLink :to="`/executions/${e.executionId}`" class="flex items-start gap-3 px-3 py-3 active:bg-surface-2" @click.prevent="showRun(e.executionId)">
            <div class="min-w-0 flex-1">
              <div class="text-[14px] font-medium truncate">{{ e.workflowName }}</div>
              <div class="text-[12px] text-muted mt-0.5">{{ formatDate(e.startedAt ?? e.createdAt) }} · {{ triggerLabels[e.triggerType] }}<template v-if="e.duration"> · {{ formatDuration(e.duration) }}</template></div>
              <div v-if="e.errorSummary" class="text-[12px] text-bad mt-1 line-clamp-2">{{ e.errorSummary }}</div>
            </div>
            <StatusBadge :status="e.status" />
          </RouterLink>
        </li>
      </ul>
      <table v-if="items.length" class="hidden md:table w-full min-w-[820px]">
        <thead>
          <tr>
            <th class="table-head">Execution ID</th>
            <th class="table-head">Workflow</th>
            <th class="table-head">Trigger</th>
            <th class="table-head">Started</th>
            <th class="table-head">Duration</th>
            <th class="table-head">Status</th>
            <th class="table-head">Initiated by</th>
            <th class="table-head w-8"><span class="sr-only">Open</span></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(e, idx) in items" :key="e.executionId" :style="{ '--i': idx }" class="group animate-in hover:bg-surface-2 transition-colors cursor-pointer" :class="openRun === e.executionId ? 'bg-brand-soft/60' : ''" @click="showRun(e.executionId)">
            <td class="table-cell font-mono text-[12px] text-muted">{{ e.executionId }}</td>
            <td class="table-cell font-medium">
              {{ e.workflowName }}
              <span v-if="e.isTestRun" class="chip ml-1" :class="e.safeTest ? 'bg-warn-soft text-warn border-transparent' : ''">{{ e.safeTest ? 'safe test' : 'test' }}</span>
              <span v-else-if="e.workflowVersion" class="chip ml-1">v{{ e.workflowVersion }}</span>
            </td>
            <td class="table-cell text-muted">{{ triggerLabels[e.triggerType] }}</td>
            <td class="table-cell text-muted">{{ formatDate(e.startedAt ?? e.createdAt) }}</td>
            <td class="table-cell text-muted tabular-nums">{{ formatDuration(e.duration) }}</td>
            <td class="table-cell"><StatusBadge :status="e.status" /></td>
            <td class="table-cell text-muted text-[12px]">{{ e.initiatedBy === auth.profile?.uid ? 'You' : e.initiatedBy ?? (e.triggerType === 'schedule' ? 'Schedule' : 'External (webhook)') }}</td>
            <td class="table-cell pr-3"><ChevronRight class="size-4 text-brand opacity-0 -translate-x-1 transition-[opacity,transform] duration-200 group-hover:opacity-100 group-hover:translate-x-0" /></td>
          </tr>
        </tbody>
      </table>
      <div v-if="cursor" class="p-3 text-center border-t border-line">
        <button class="btn-secondary" :disabled="loading" @click="load(true)">Load more</button>
      </div>
    </div>

    <RunPanel :execution-id="openRun" @close="closeRun" />
  </div>
</template>
