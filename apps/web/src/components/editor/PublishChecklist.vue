<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { AlertTriangle, CalendarClock, CheckCircle2, CircleDashed, FlaskConical, GitCompare, Link2, ListChecks, Loader2, Mail, Rocket, XCircle } from '@lucide/vue';
import {
  connectionGroups,
  diffDefinitions,
  fillAllLabel,
  publishReadiness,
  replaceSentence,
  stepNoun,
  summarizeChanges,
  testStatus,
  type ConnectionChoice,
  type LastTest,
  type ValidationIssue,
  type WorkflowDefinition,
  type WorkflowVersion,
} from '@widebed/shared';
import { api } from '@/lib/api';
import { friendlyTime } from '@/lib/when';
import { useNodeTypesStore } from '@/stores/nodeTypes';
import { useCredentialsStore } from '@/stores/credentials';
import Modal from '@/components/ui/Modal.vue';
import VersionCompare from './VersionCompare.vue';

/**
 * The checklist shown when someone presses Publish: connections, problems, last test,
 * when it runs next, what changed, and the workflow's own reminders.
 */
const props = defineProps<{
  workflowId: string;
  definition: WorkflowDefinition;
  issues: ValidationIssue[];
  publishedVersion: number | null;
  active: boolean;
  /** A test run started from the editor is still going. */
  testing: boolean;
  hasSettingsStep: boolean;
  busy?: boolean;
}>();
const emit = defineEmits<{
  close: [];
  select: [nodeId: string];
  fill: [nodeIds: string[], credentialId: string];
  test: [];
  publish: [turnOn: boolean];
}>();

const types = useNodeTypesStore();
const creds = useCredentialsStore();

interface Check {
  draftSavedAt: string | null;
  lastTest: (LastTest & { summary: string | null; safeTest: boolean }) | null;
  schedules: { nodeId: string; nodeName: string; description: string | null; timezone: string | null; nextRunAt: string | null }[];
}
const check = ref<Check | null>(null);
const loadError = ref<string | null>(null);
const live = ref<WorkflowVersion | null>(null);
const showDiff = ref(false);

async function refresh() {
  loadError.value = null;
  try {
    check.value = await api<Check>(`/workflows/${props.workflowId}/publish-check`);
  } catch (err) {
    loadError.value = (err as Error).message;
  }
}
onMounted(async () => {
  creds.load(true).catch(() => undefined);
  await refresh();
  if (props.publishedVersion) {
    try {
      live.value = await api<WorkflowVersion>(`/workflows/${props.workflowId}/versions/${props.publishedVersion}`);
    } catch {
      live.value = null;
    }
  }
});
// A test started from here finished: look again.
watch(() => props.testing, (now, before) => before && !now && refresh());

/* 1. Connections */
const choices = computed<ConnectionChoice[]>(() =>
  creds.items.map((c) => ({ credentialId: c.credentialId, name: c.name, provider: c.provider, status: c.status, detail: c.details.accountEmail ?? c.details.projectId })),
);
const groups = computed(() => connectionGroups(props.definition.nodes, (t) => types.get(t), choices.value));
const connectionsOk = computed(() => groups.value.every((g) => !g.missing.length && !g.signedOut.length));

/* 2. Problems */
const errors = computed(() => props.issues.filter((i) => i.severity === 'error'));
const warningsList = computed(() => props.issues.filter((i) => i.severity === 'warning'));
const stepName = (id?: string) => props.definition.nodes.find((n) => n.id === id)?.name;
/** “Email: Welcome: To is required” → “To is required” (the step name is shown separately). */
const plain = (i: ValidationIssue) => {
  const name = stepName(i.nodeId);
  return name && i.message.startsWith(`${name}: `) ? i.message.slice(name.length + 2) : i.message;
};

/* 3. Last test */
const test = computed(() => (check.value ? testStatus(check.value.lastTest, check.value.draftSavedAt) : { state: 'none' as const, text: 'Checking…' }));
const testState = computed(() => (props.testing ? 'running' : test.value.state));

/* 4. When it runs next */
const firstRun = computed(() => {
  const list = (check.value?.schedules ?? []).filter((s) => s.nextRunAt).sort((a, b) => a.nextRunAt!.localeCompare(b.nextRunAt!));
  return list[0] ?? null;
});

/* 5. What changed */
const changes = computed(() => {
  if (!props.publishedVersion) return summarizeChanges(diffDefinitions({ nodes: [], connections: [] }, props.definition), true);
  if (!live.value) return ['Loading…'];
  return summarizeChanges(diffDefinitions(live.value, props.definition));
});

/* 6. Reminders */
const reminders = computed(() => props.definition.settings?.publishReminders ?? []);
const ticked = ref<boolean[]>([]);
watch(reminders, (r) => (ticked.value = r.map(() => false)), { immediate: true });

/* Decision */
const readiness = computed(() => publishReadiness({ issues: props.issues, reminders: reminders.value, ticked: ticked.value, connections: groups.value, test: { state: testState.value } }));
const accept = ref(false);
watch(() => readiness.value.warnings.join('|'), () => (accept.value = false));
const canGo = computed(() => !!check.value && readiness.value.canPublish && (!readiness.value.warnings.length || accept.value) && !props.busy);

const pickFor = ref<Record<string, string>>({});
function fillGroup(provider: string, ids: string[]) {
  const id = pickFor.value[provider] || groups.value.find((g) => g.provider === provider)?.fillWith[0]?.credentialId;
  if (id) emit('fill', ids, id);
}
const choiceName = (provider: string) => {
  const g = groups.value.find((x) => x.provider === provider);
  const id = pickFor.value[provider] || g?.fillWith[0]?.credentialId;
  return g?.fillWith.find((c) => c.credentialId === id)?.name ?? '';
};
</script>

<template>
  <Modal title="Before you publish" width="680px" @close="emit('close')">
    <p v-if="loadError" class="rounded-md bg-bad-soft text-bad text-[13px] p-2.5 mb-3">Could not load the checklist: {{ loadError }}</p>

    <ol class="space-y-4 text-[13px]">
      <!-- 1. Connections -->
      <li class="flex gap-3">
        <CheckCircle2 v-if="connectionsOk" class="size-5 text-ok shrink-0" />
        <AlertTriangle v-else class="size-5 text-warn shrink-0" />
        <div class="flex-1 min-w-0">
          <h3 class="font-semibold flex items-center gap-1.5"><Link2 class="size-3.5" />Connections</h3>
          <p v-if="!groups.length" class="text-muted">No step needs a connection.</p>
          <div v-for="g in groups" :key="g.provider" class="mt-1.5">
            <p v-if="!g.missing.length && !g.signedOut.length" class="text-muted">{{ g.label }}: all {{ g.total }} {{ stepNoun(g.provider, g.total) }} are connected.</p>
            <template v-else>
              <p v-if="g.missing.length" class="text-warn">
                {{ g.missing.length }} {{ stepNoun(g.provider, g.missing.length) }} {{ g.missing.length === 1 ? 'has' : 'have' }} no {{ g.label }} chosen:
                <button v-for="(m, k) in g.missing.slice(0, 5)" :key="m.nodeId" class="underline" @click="emit('select', m.nodeId)">{{ m.name }}{{ k < Math.min(g.missing.length, 5) - 1 ? ', ' : '' }}</button>
                <span v-if="g.missing.length > 5"> and {{ g.missing.length - 5 }} more</span>.
              </p>
              <div v-if="g.missing.length && g.fillWith.length" class="flex flex-wrap items-center gap-1.5 mt-1.5">
                <select v-if="g.fillWith.length > 1" v-model="pickFor[g.provider]" class="input h-8 w-auto text-[12.5px]" :aria-label="`Which ${g.label}`">
                  <option v-for="c in g.fillWith" :key="c.credentialId" :value="c.credentialId">{{ c.name }}{{ c.detail ? ` (${c.detail})` : '' }}</option>
                </select>
                <button class="btn-secondary h-8 text-[12.5px]" @click="fillGroup(g.provider, g.missing.map((m) => m.nodeId))">
                  <Mail v-if="g.provider === 'google_oauth'" class="size-3.5" />{{ fillAllLabel(choiceName(g.provider), g.provider, g.missing.length) }}
                </button>
              </div>
              <p v-else-if="g.missing.length" class="text-subtle text-[12px] mt-1">You have no working {{ g.label }} yet. <RouterLink to="/credentials" target="_blank" class="text-brand hover:underline">Add one</RouterLink>.</p>
              <p v-if="g.signedOut.length" class="text-warn mt-1">
                Signed out, so these steps will fail:
                <button v-for="(m, k) in g.signedOut" :key="m.nodeId" class="underline" @click="emit('select', m.nodeId)">{{ m.name }}{{ k < g.signedOut.length - 1 ? ', ' : '' }}</button>.
                <RouterLink to="/credentials" target="_blank" class="text-brand hover:underline">Sign in again</RouterLink>
              </p>
            </template>
          </div>
        </div>
      </li>

      <!-- 2. Problems -->
      <li class="flex gap-3">
        <CheckCircle2 v-if="!errors.length" class="size-5 text-ok shrink-0" />
        <XCircle v-else class="size-5 text-bad shrink-0" />
        <div class="flex-1 min-w-0">
          <h3 class="font-semibold">Problems</h3>
          <p v-if="!errors.length && !warningsList.length" class="text-muted">No problems found.</p>
          <p v-else-if="!errors.length" class="text-muted">Nothing that stops publishing.</p>
          <ul class="mt-1 space-y-1">
            <li v-for="(i, k) in [...errors, ...warningsList].slice(0, 12)" :key="k" class="flex items-start gap-2">
              <span class="size-1.5 rounded-full mt-2 shrink-0" :class="i.severity === 'error' ? 'bg-bad' : 'bg-warn'" />
              <span class="flex-1"><b v-if="stepName(i.nodeId)" class="font-medium">{{ stepName(i.nodeId) }}:</b> {{ plain(i) }}</span>
              <button v-if="i.nodeId" class="btn-ghost h-6 px-2 text-[12px]" @click="emit('select', i.nodeId)">Show me</button>
            </li>
          </ul>
          <p v-if="errors.length + warningsList.length > 12" class="text-subtle text-[12px] mt-1">And {{ errors.length + warningsList.length - 12 }} more.</p>
        </div>
      </li>

      <!-- 3. Last test -->
      <li class="flex gap-3">
        <Loader2 v-if="testState === 'running'" class="size-5 text-info animate-spin shrink-0" />
        <CheckCircle2 v-else-if="testState === 'ok'" class="size-5 text-ok shrink-0" />
        <AlertTriangle v-else class="size-5 text-warn shrink-0" />
        <div class="flex-1 min-w-0">
          <h3 class="font-semibold flex items-center gap-1.5"><FlaskConical class="size-3.5" />Last test</h3>
          <p :class="testState === 'ok' ? 'text-muted' : 'text-warn'">
            {{ testing ? 'Testing now…' : test.text }}
            <template v-if="check?.lastTest && !testing">
              <RouterLink :to="`/executions/${check.lastTest.executionId}`" target="_blank" class="text-brand hover:underline">Open it</RouterLink>
              <span class="text-subtle"> · {{ friendlyTime(check.lastTest.startedAt ?? check.lastTest.createdAt) }}</span>
            </template>
          </p>
          <p v-if="check?.lastTest?.summary && !testing && testState !== 'stale'" class="text-subtle text-[12px] mt-0.5">{{ check.lastTest.summary }}</p>
          <div class="flex flex-wrap gap-1.5 mt-1.5">
            <button v-if="testState !== 'ok'" class="btn-secondary h-8 text-[12.5px]" :disabled="testing" title="Emails go to you, not to guests. Database writes are skipped." @click="emit('test')">
              <FlaskConical class="size-3.5" />Run a safe test
            </button>
            <RouterLink v-if="hasSettingsStep" :to="`/workflows/${workflowId}/settings`" target="_blank" class="btn-ghost h-8 text-[12.5px]"><Mail class="size-3.5" />Preview today's emails</RouterLink>
          </div>
        </div>
      </li>

      <!-- 4. When it runs next -->
      <li v-if="check?.schedules.length" class="flex gap-3">
        <CalendarClock class="size-5 text-brand shrink-0" />
        <div class="flex-1 min-w-0">
          <h3 class="font-semibold">When it runs next</h3>
          <template v-if="firstRun">
            <p>
              {{ firstRun.description }} — next: <b class="font-medium">{{ friendlyTime(firstRun.nextRunAt) }}</b>.
              <span v-if="!active" class="text-warn">It is switched off, so it only runs there if you turn it on.</span>
            </p>
            <p class="text-muted">{{ replaceSentence(publishedVersion) }}</p>
          </template>
          <p v-else class="text-warn">The schedule will not run again (the date has passed or the time is incomplete).</p>
        </div>
      </li>

      <!-- 5. What changed -->
      <li class="flex gap-3">
        <GitCompare class="size-5 text-brand shrink-0" />
        <div class="flex-1 min-w-0">
          <h3 class="font-semibold">What changed since the live version</h3>
          <p v-for="(c, k) in changes" :key="k" class="text-muted">{{ c }}</p>
          <button v-if="live" class="btn-ghost h-7 px-2 text-[12px] mt-1" @click="showDiff = !showDiff">{{ showDiff ? 'Hide details' : 'See details' }}</button>
          <div v-if="showDiff && live" class="mt-2 rounded-md border border-line p-3">
            <VersionCompare :before="live" :after="definition" :before-label="`Live v${publishedVersion}`" after-label="Your draft" />
          </div>
        </div>
      </li>

      <!-- 6. Reminders -->
      <li v-if="reminders.length" class="flex gap-3">
        <CheckCircle2 v-if="ticked.every(Boolean)" class="size-5 text-ok shrink-0" />
        <ListChecks v-else class="size-5 text-warn shrink-0" />
        <div class="flex-1 min-w-0">
          <h3 class="font-semibold">Reminders for this workflow</h3>
          <label v-for="(r, k) in reminders" :key="k" class="flex items-start gap-2 mt-1.5 cursor-pointer">
            <input v-model="ticked[k]" type="checkbox" class="mt-0.5 size-4 accent-[var(--wb-brand)]" />
            <span>{{ r }}</span>
          </label>
        </div>
      </li>
    </ol>

    <template #footer>
      <div class="flex-1 min-w-0 text-[12.5px] self-center">
        <p v-for="b in readiness.blockers" :key="b" class="text-bad">{{ b }}</p>
        <label v-if="readiness.canPublish && readiness.warnings.length" class="flex items-start gap-2 text-warn cursor-pointer">
          <input v-model="accept" type="checkbox" class="mt-0.5 accent-[var(--wb-warn)]" />
          <span>{{ readiness.warnings.join(' ') }} Publish anyway.</span>
        </label>
        <p v-if="!check && !loadError" class="text-subtle inline-flex items-center gap-1"><CircleDashed class="size-3.5 animate-spin" />Checking…</p>
      </div>
      <button class="btn-ghost" @click="emit('close')">Cancel</button>
      <button :class="active ? 'btn-primary' : 'btn-secondary'" :disabled="!canGo" @click="emit('publish', false)"><Rocket class="size-4" />Publish</button>
      <button v-if="!active" class="btn-primary" :disabled="!canGo" @click="emit('publish', true)"><Rocket class="size-4" />Publish and turn on</button>
    </template>
  </Modal>
</template>
