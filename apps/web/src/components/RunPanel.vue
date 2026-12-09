<script setup lang="ts">
// Executions › side panel (Dec 2026): a run's story without leaving the list.
// The words come from buildRunPreview (the same as the full page's "Step by step" tab).
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ChevronDown, ExternalLink, Pencil, X } from '@lucide/vue';
import type { Execution, ExecutionStep } from '@widebed/shared';
import { TERMINAL_STATUSES, buildRunPreview } from '@widebed/shared';
import { api } from '@/lib/api';
import { formatDate, formatDuration } from '@/lib/format';
import { runResult, runSentence, startedBy } from '@/lib/run-words';
import { useAuthStore } from '@/stores/auth';

const props = defineProps<{ executionId: string | null }>();
const emit = defineEmits<{ close: [] }>();
const auth = useAuthStore();

const exec = ref<Execution | null>(null);
const steps = ref<ExecutionStep[]>([]);
const error = ref<string | null>(null);
const showSkipped = ref(false);
/** Bumped on every new run, so the timeline draws again. */
const drawKey = ref(0);
let poll: number | undefined;

async function load(id: string, quiet = false) {
  if (!quiet) {
    error.value = null;
    showSkipped.value = false;
  }
  try {
    const res = await api<Execution & { steps: ExecutionStep[] }>(`/executions/${id}`, { quiet });
    if (props.executionId !== id) return; // another run was opened meanwhile
    const { steps: s, ...e } = res;
    exec.value = e;
    steps.value = s;
    if (!quiet) drawKey.value++;
    clearTimeout(poll);
    // A run still going: look again in a few seconds.
    if (!TERMINAL_STATUSES.includes(e.status)) poll = window.setTimeout(() => load(id, true), 3000);
  } catch (err) {
    if (!quiet) error.value = (err as Error).message;
  }
}

watch(
  () => props.executionId,
  (id) => {
    clearTimeout(poll);
    if (id) load(id);
  },
  { immediate: true },
);

const p = computed(() => (exec.value ? buildRunPreview(exec.value, steps.value) : null));
const result = computed(() => (exec.value ? runResult(exec.value) : null));
const failed = computed(() => exec.value?.status === 'failed' || steps.value.some((s) => s.status === 'failed'));
/** A failed run leads with why it stopped (it may have stopped before any step ran). */
const headline = computed(() => (exec.value && failed.value ? runSentence(exec.value) : p.value?.headline ?? ''));
const detail = computed(() => (failed.value && exec.value?.errorSummary ? exec.value.errorSummary : p.value?.detail ?? ''));
const dot = (status: string) =>
  status === 'failed' ? 'bg-bad ring-bad/25' : status === 'success' ? 'bg-ok ring-ok/25' : status === 'running' ? 'bg-info ring-info/25 animate-pulse' : 'bg-line-strong ring-line';

const onKey = (e: KeyboardEvent) => e.key === 'Escape' && props.executionId && emit('close');
onMounted(() => window.addEventListener('keydown', onKey));
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey);
  clearTimeout(poll);
});
</script>

<template>
  <Teleport to="body">
    <Transition name="drawer">
      <div v-if="executionId" class="fixed inset-0 z-50 flex justify-end">
        <div class="drawer-backdrop absolute inset-0 bg-[#0f1a33]/30" @click="emit('close')" />
        <section class="drawer-panel relative h-full w-full max-w-[540px] bg-surface shadow-[-24px_0_48px_-16px_rgb(15_23_42/0.3)] flex flex-col" role="dialog" aria-label="Run details">
          <header class="flex items-start justify-between gap-3 px-6 pt-5 pb-4 border-b border-line">
            <div class="min-w-0">
              <div v-if="exec" class="text-[12px] text-muted">
                {{ formatDate(exec.startedAt ?? exec.createdAt) }} · {{ startedBy(exec, auth.profile?.uid) }}<template v-if="exec.duration"> · took {{ formatDuration(exec.duration) }}</template>
              </div>
              <div v-else class="skeleton h-3.5 w-48" />
              <h2 class="mt-1 text-[18px] font-semibold tracking-tight truncate">{{ exec?.workflowName ?? ' ' }}</h2>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <span v-if="result" class="chip border-transparent h-6 px-2 text-[12px]" :class="result.cls">{{ result.label }}</span>
              <button class="btn-secondary btn-icon" aria-label="Close" data-no-loading @click="emit('close')"><X class="size-4" /></button>
            </div>
          </header>

          <div class="flex-1 overflow-y-auto px-6 py-5">
            <p v-if="error" class="text-bad text-[13px]">{{ error }}</p>
            <template v-else-if="p">
              <div class="rounded-xl p-4 transition-colors duration-300" :class="failed ? 'bg-bad-soft text-bad' : 'bg-ok-soft/70 text-ink'">
                <p class="text-[14px] font-semibold">{{ headline }}</p>
                <p class="text-[13px] mt-1 opacity-80 break-words">{{ detail }}</p>
              </div>

              <h3 class="section-title mt-6 mb-2">What happened, step by step</h3>
              <ol :key="drawKey" class="relative pl-7">
                <span class="run-line absolute left-[9px] top-3 bottom-3 w-0.5 rounded bg-line" aria-hidden="true" />
                <li v-for="(s, i) in p.steps" :key="s.stepId" class="animate-in relative py-2" :style="{ '--i': i + 2 }">
                  <span class="absolute -left-[25px] top-[13px] size-3.5 rounded-full ring-4 border-2 border-surface" :class="dot(s.status)" aria-hidden="true" />
                  <div class="text-[13.5px] font-medium leading-snug">{{ s.name }}</div>
                  <div class="text-[12.5px] mt-0.5" :class="s.status === 'failed' ? 'text-bad' : 'text-muted'">{{ s.text }}</div>
                </li>
              </ol>
              <p v-if="!p.steps.length" class="text-[13px] text-muted">No step has run yet.</p>

              <div v-if="p.skipped.length" class="mt-2">
                <button class="btn-secondary h-8 text-[12.5px]" data-no-loading :aria-expanded="showSkipped" @click="showSkipped = !showSkipped">
                  <ChevronDown class="size-3.5 transition-transform duration-300" :class="{ 'rotate-180': showSkipped }" />
                  {{ showSkipped ? 'Hide' : 'Show' }} {{ p.skipped.length }} skipped {{ p.skipped.length === 1 ? 'step' : 'steps' }}
                </button>
                <!-- Opens smoothly: the row grows from 0fr to 1fr -->
                <div class="grid transition-[grid-template-rows] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]" :class="showSkipped ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'">
                  <div class="overflow-hidden"><p class="pt-2.5 text-[12.5px] text-muted leading-relaxed">Not needed this time: {{ p.skipped.join(', ') }}.</p></div>
                </div>
              </div>
            </template>
            <div v-else class="space-y-3">
              <div class="skeleton h-16 rounded-xl" />
              <div v-for="n in 5" :key="n" class="skeleton h-9" />
            </div>
          </div>

          <footer class="px-6 py-4 border-t border-line flex justify-end gap-2">
            <RouterLink v-if="exec" :to="`/workflows/${exec.workflowId}/edit`" class="btn-secondary"><Pencil class="size-4" />Open workflow</RouterLink>
            <RouterLink v-if="exec" :to="`/executions/${exec.executionId}`" class="btn-primary"><ExternalLink class="size-4" />Full details, retry…</RouterLink>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.drawer-enter-active .drawer-backdrop, .drawer-leave-active .drawer-backdrop { transition: opacity 0.24s var(--ease-out); }
.drawer-enter-active .drawer-panel { transition: transform 0.38s var(--ease-out); }
.drawer-leave-active .drawer-panel { transition: transform 0.24s ease-in; }
.drawer-enter-active, .drawer-leave-active { transition: opacity 0.38s; }
.drawer-enter-from .drawer-backdrop, .drawer-leave-to .drawer-backdrop { opacity: 0; }
.drawer-enter-from .drawer-panel, .drawer-leave-to .drawer-panel { transform: translateX(104%); }
/* The timeline line draws downward once per run */
.run-line { transform-origin: top; animation: wb-grow-down 0.7s var(--ease-out) 0.1s backwards; }
@keyframes wb-grow-down { from { transform: scaleY(0); } to { transform: scaleY(1); } }
</style>
