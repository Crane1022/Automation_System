<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { Check, CheckCircle2, FlaskConical, Link2, Loader2, Mail, Rocket, SlidersHorizontal, XCircle } from '@lucide/vue';
import { connectionGroups, fillConnection, type Execution, type Workflow, type WorkflowDefinition } from '@widebed/shared';
import { api } from '@/lib/api';
import { toastError } from '@/lib/toast';
import { useNodeTypesStore } from '@/stores/nodeTypes';
import { useCredentialsStore } from '@/stores/credentials';
import Modal from '@/components/ui/Modal.vue';

/** Guided setup after picking a template: 1 connect accounts, 2 who gets emails, 3 test, 4 turn on. */
const props = defineProps<{ workflowId: string }>();
const emit = defineEmits<{ close: [] }>();
const router = useRouter();
const types = useNodeTypesStore();
const creds = useCredentialsStore();

const STEPS = ['Connect accounts', 'Who gets emails', 'Test', 'Turn on'] as const;
const step = ref(0);
const wf = ref<Workflow | null>(null);
const busy = ref(false);

onMounted(async () => {
  try {
    await Promise.all([types.load(), creds.load(true)]);
    wf.value = await api<Workflow>(`/workflows/${props.workflowId}`);
    for (const g of groups.value) picked.value[g.provider] = firstChoice(g.provider);
  } catch (err) {
    toastError(err);
  }
});
let timer: ReturnType<typeof setTimeout> | null = null;
onBeforeUnmount(() => timer && clearTimeout(timer));

const def = computed<WorkflowDefinition | null>(() => wf.value?.draftDefinition ?? null);
const choices = computed(() => creds.items.map((c) => ({ credentialId: c.credentialId, name: c.name, provider: c.provider, status: c.status, detail: c.details.accountEmail ?? c.details.projectId })));
const groups = computed(() => (def.value ? connectionGroups(def.value.nodes, (t) => types.get(t), choices.value) : []));

/* 1. Connect accounts: one choice per kind of connection. */
const picked = ref<Record<string, string>>({});
function firstChoice(provider: string) {
  const used = def.value?.nodes.find((n) => types.get(n.type)?.credentialProvider === provider && n.credentialId)?.credentialId;
  return used ?? groups.value.find((g) => g.provider === provider)?.fillWith[0]?.credentialId ?? '';
}
/** Every kind of account that has a working choice is chosen (kinds with none are warned about in the checklist). */
const allPicked = computed(() => groups.value.every((g) => picked.value[g.provider] || !g.fillWith.length));
async function saveConnections() {
  if (!def.value || !wf.value) return;
  let nodes = def.value.nodes;
  for (const g of groups.value) {
    const id = picked.value[g.provider];
    if (!id) continue;
    const ids = nodes.filter((n) => !n.disabled && types.get(n.type)?.credentialProvider === g.provider).map((n) => n.id);
    nodes = fillConnection(nodes, ids, id);
  }
  const definition = { ...def.value, nodes };
  await api(`/workflows/${props.workflowId}/draft`, { method: 'PUT', body: { definition } });
  wf.value.draftDefinition = definition;
}

/* 2. Who gets emails: the template's Settings step, when it has one. */
const hasSettings = computed(() => !!def.value?.nodes.some((n) => n.type === 'data.settings'));
const emailSteps = computed(() => def.value?.nodes.filter((n) => n.type === 'comm.gmailSend' && !n.disabled) ?? []);

/* 3. Test: a safe test run (emails go to you, writes are skipped). */
const run = ref<Execution | null>(null);
const testing = computed(() => !!run.value && !['success', 'failed', 'cancelled'].includes(run.value.status));
async function startTest() {
  busy.value = true;
  try {
    const res = await api<{ executionId: string }>(`/workflows/${props.workflowId}/run`, { method: 'POST', body: { mode: 'draft', safeTest: true } });
    run.value = { executionId: res.executionId, status: 'queued' } as Execution;
    poll();
  } catch (err) {
    toastError(err);
  } finally {
    busy.value = false;
  }
}
async function poll() {
  if (!run.value) return;
  try {
    run.value = await api<Execution>(`/executions/${run.value.executionId}`, { quiet: true });
  } catch {
    /* try again */
  }
  if (testing.value) timer = setTimeout(poll, 1500);
}

async function next() {
  busy.value = true;
  try {
    if (step.value === 0) await saveConnections();
    step.value++;
  } catch (err) {
    toastError(err);
  } finally {
    busy.value = false;
  }
}
/* 4. Turn on: the editor opens with the publish checklist. */
function finish() {
  emit('close');
  router.push({ path: `/workflows/${props.workflowId}/edit`, query: { publish: '1' } });
}
function openEditor() {
  emit('close');
  router.push(`/workflows/${props.workflowId}/edit`);
}
</script>

<template>
  <Modal :title="wf ? `Set up “${wf.name}”` : 'Set up your workflow'" width="620px" @close="emit('close')">
    <ol class="flex items-center gap-1.5 text-[12px] mb-5" aria-label="Setup steps">
      <li v-for="(s, i) in STEPS" :key="s" class="flex items-center gap-1.5" :aria-current="i === step ? 'step' : undefined">
        <span class="size-5 rounded-full grid place-items-center text-[11px] font-semibold" :class="i < step ? 'bg-ok text-white' : i === step ? 'bg-brand text-white' : 'bg-surface-2 border border-line text-muted'">
          <Check v-if="i < step" class="size-3" /><template v-else>{{ i + 1 }}</template>
        </span>
        <span :class="i === step ? 'font-medium text-ink' : 'text-muted'">{{ s }}</span>
        <span v-if="i < STEPS.length - 1" class="w-4 h-px bg-line" />
      </li>
    </ol>

    <div v-if="!wf" class="text-[13px] text-muted inline-flex items-center gap-2"><Loader2 class="size-4 animate-spin" />Loading…</div>

    <!-- 1 -->
    <div v-else-if="step === 0" class="space-y-4 text-[13px]">
      <p class="text-muted">Choose which accounts this workflow uses. You can change this later on each step.</p>
      <p v-if="!groups.length" class="flex items-center gap-2"><CheckCircle2 class="size-4 text-ok" />This workflow needs no accounts.</p>
      <div v-for="g in groups" :key="g.provider">
        <label class="label flex items-center gap-1.5" :for="`wiz-${g.provider}`"><Link2 class="size-3.5" />{{ g.label }} <span class="text-subtle font-normal">· used by {{ g.total }} {{ g.total === 1 ? 'step' : 'steps' }}</span></label>
        <select :id="`wiz-${g.provider}`" v-model="picked[g.provider]" class="input">
          <option value="">Choose…</option>
          <option v-for="c in choices.filter((x) => x.provider === g.provider)" :key="c.credentialId" :value="c.credentialId" :disabled="c.status === 'error'">
            {{ c.name }}{{ c.detail ? ` (${c.detail})` : '' }}{{ c.status === 'error' ? ' — signed out' : '' }}
          </option>
        </select>
        <p v-if="!g.fillWith.length" class="text-[12px] text-warn mt-1">You have no working {{ g.label }} yet. <RouterLink to="/credentials" target="_blank" class="text-brand hover:underline">Add one</RouterLink>, then come back.</p>
      </div>
    </div>

    <!-- 2 -->
    <div v-else-if="step === 1" class="space-y-3 text-[13px]">
      <template v-if="hasSettings">
        <p>This workflow has a settings page. Fill in who gets the emails and the other details there.</p>
        <RouterLink :to="`/workflows/${workflowId}/settings`" target="_blank" class="btn-secondary w-fit"><SlidersHorizontal class="size-4" />Open the settings page</RouterLink>
        <p class="text-subtle text-[12px]">It opens in a new tab. Save there, then come back and press Next.</p>
      </template>
      <template v-else-if="emailSteps.length">
        <p>This workflow sends {{ emailSteps.length === 1 ? 'one kind of email' : `${emailSteps.length} kinds of email` }}:</p>
        <ul class="space-y-1">
          <li v-for="s in emailSteps" :key="s.id" class="flex items-center gap-2"><Mail class="size-3.5 text-subtle" />{{ s.name }}</li>
        </ul>
        <p class="text-muted">Who gets them is set in each email step (the “To” box). You can check it in the editor.</p>
      </template>
      <p v-else class="flex items-center gap-2"><CheckCircle2 class="size-4 text-ok" />This workflow sends no emails. Nothing to fill in here.</p>
    </div>

    <!-- 3 -->
    <div v-else-if="step === 2" class="space-y-3 text-[13px]">
      <p>Run a safe test. Emails go to you, not to guests, and nothing is written to your systems.</p>
      <button class="btn-secondary" :disabled="busy || testing" @click="startTest">
        <Loader2 v-if="testing" class="size-4 animate-spin" /><FlaskConical v-else class="size-4" />{{ run ? 'Test again' : 'Run a safe test' }}
      </button>
      <div v-if="run" class="rounded-md border border-line p-3">
        <p class="flex items-center gap-2 font-medium">
          <Loader2 v-if="testing" class="size-4 animate-spin text-info" />
          <CheckCircle2 v-else-if="run.status === 'success'" class="size-4 text-ok" />
          <XCircle v-else class="size-4 text-bad" />
          {{ testing ? 'Testing…' : run.status === 'success' ? 'The test worked.' : 'The test did not work.' }}
        </p>
        <p v-if="!testing && (run.summary || run.errorSummary)" class="text-muted mt-1">{{ run.summary || run.errorSummary }}</p>
        <RouterLink v-if="!testing" :to="`/executions/${run.executionId}`" target="_blank" class="text-brand hover:underline text-[12px]">See what it did</RouterLink>
      </div>
    </div>

    <!-- 4 -->
    <div v-else class="space-y-3 text-[13px]">
      <p>Last step: publish it and turn it on. You will see a short checklist first, so nothing goes out by surprise.</p>
      <p class="text-muted">Not ready yet? Open the editor instead. Nothing runs until you publish.</p>
    </div>

    <template #footer>
      <button class="btn-ghost mr-auto" @click="openEditor">Open the editor</button>
      <button v-if="step > 0" class="btn-secondary" :disabled="busy" @click="step--">Back</button>
      <button v-if="step < 3" class="btn-primary" :disabled="busy || !wf || (step === 0 && !allPicked)" @click="next">
        {{ step === 2 && !run ? 'Skip the test' : 'Next' }}
      </button>
      <button v-else class="btn-primary" @click="finish"><Rocket class="size-4" />Publish and turn on…</button>
    </template>
  </Modal>
</template>
