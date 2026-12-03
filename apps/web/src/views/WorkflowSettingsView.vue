<script setup lang="ts">
/**
 * A workflow's Settings page (2 Dec 2026): the values of its "Settings" step as a plain form,
 * so staff can change switches, day numbers and copies lists without opening the editor.
 * "Preview today's emails" runs the draft in send-nothing mode and lists what would go out.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { onBeforeRouteLeave, useRoute } from 'vue-router';
import { Eye, Loader2, Pencil, Plus, Rocket, Save, SlidersHorizontal, X } from '@lucide/vue';
import type { Execution, ExecutionStep, Workflow, WorkflowNode } from '@widebed/shared';
import { TERMINAL_STATUSES, buildRunPreview, explainError } from '@widebed/shared';
import { api } from '@/lib/api';
import { toast, toastError } from '@/lib/toast';
import PageHeader from '@/components/ui/PageHeader.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import { friendlyTime } from '@/lib/when';

type WorkflowWithPerms = Workflow & { permissions: { edit: boolean; run: boolean; publish: boolean } };
interface Setting { key: string; label?: string; kind?: 'switch' | 'number' | 'numbers' | 'emails' | 'text'; value?: unknown; help?: string; group?: string }

const route = useRoute();
const id = computed(() => String(route.params.id));
const wf = ref<WorkflowWithPerms | null>(null);
const error = ref<string | null>(null);
/** Working copy of every Settings step's list, by node id. */
const values = ref<Record<string, Setting[]>>({});
const saved = ref('');
const busy = ref<'' | 'save' | 'publish' | 'preview'>('');
const newEmail = ref<Record<string, string>>({});

const settingNodes = computed<WorkflowNode[]>(() => (wf.value?.draftDefinition.nodes ?? []).filter((n) => n.type === 'data.settings' && !n.disabled));
const canEdit = computed(() => !!wf.value?.permissions.edit);
const dirty = computed(() => JSON.stringify(values.value) !== saved.value);
/** The settings of the live (published) version, to say when saved changes are not live yet. */
const live = ref<string | null>(null);
const notLive = computed(() => live.value !== null && saved.value !== live.value);
async function loadLive() {
  live.value = null;
  if (!wf.value?.publishedVersion) return;
  try {
    const v = await api<{ nodes: WorkflowNode[] }>(`/workflows/${wf.value.workflowId}/versions/${wf.value.publishedVersion}`, { quiet: true });
    const out: Record<string, Setting[]> = {};
    for (const n of settingNodes.value) {
      const l = v.nodes.find((x) => x.id === n.id && x.type === 'data.settings');
      out[n.id] = (l?.config.settings as Setting[] | undefined) ?? [];
    }
    live.value = JSON.stringify(out);
  } catch {
    live.value = null;
  }
}

async function load() {
  error.value = null;
  try {
    wf.value = await api<WorkflowWithPerms>(`/workflows/${id.value}`);
    const v: Record<string, Setting[]> = {};
    for (const n of settingNodes.value) v[n.id] = JSON.parse(JSON.stringify((n.config.settings as Setting[] | undefined) ?? []));
    values.value = v;
    saved.value = JSON.stringify(v);
    loadLive();
  } catch (err) {
    error.value = (err as Error).message;
  }
}

/** Settings shown under a switch: "Rent payment reminder: days before…" goes under "Rent payment reminder". */
interface Row { s: Setting; label: string; under: Setting | null }
function sections(list: Setting[]) {
  const out: { title: string; rows: Row[] }[] = [];
  let lastSwitch: Setting | null = null;
  for (const s of list) {
    const title = s.group?.trim() || 'Settings';
    let sec = out.find((x) => x.title === title);
    if (!sec) out.push((sec = { title, rows: [] }));
    const label = s.label?.trim() || s.key;
    if (s.kind === 'switch') {
      lastSwitch = s;
      sec.rows.push({ s, label, under: null });
      continue;
    }
    const parent = lastSwitch && label.toLowerCase().startsWith(`${(lastSwitch.label ?? lastSwitch.key).toLowerCase()}:`) ? lastSwitch : null;
    sec.rows.push({ s, label: parent ? label.slice((parent.label ?? parent.key).length + 1).trim() : label, under: parent });
  }
  return out;
}

const isOn = (s: Setting) => s.value === true || /^(true|yes|on|1)$/i.test(String(s.value ?? '').trim());
const emailsOf = (s: Setting) => String(s.value ?? '').split(/[\s,;]+/).filter(Boolean);
const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
function addEmail(nodeId: string, s: Setting) {
  const k = `${nodeId}:${s.key}`;
  const add = (newEmail.value[k] ?? '').split(/[\s,;]+/).filter(Boolean);
  if (!add.length) return;
  const bad = add.find((e) => !EMAIL.test(e));
  if (bad) return toast(`“${bad}” is not an email address`, 'error');
  s.value = [...new Set([...emailsOf(s), ...add])].join(', ');
  newEmail.value[k] = '';
}
const removeEmail = (s: Setting, e: string) => (s.value = emailsOf(s).filter((x) => x !== e).join(', '));

/** Problems a person can fix before saving, in plain words. */
const problems = computed(() => {
  const out: string[] = [];
  for (const list of Object.values(values.value))
    for (const s of list) {
      const name = s.label || s.key;
      const t = String(s.value ?? '').trim();
      if (s.kind === 'number' && t !== '' && !Number.isFinite(Number(t))) out.push(`“${name}” must be a number.`);
      if (s.kind === 'numbers' && t.split(/[\s,;]+/).filter(Boolean).some((p) => !Number.isFinite(Number(p)))) out.push(`“${name}”: write numbers separated by commas, like 7, 3, 1.`);
      if (s.kind === 'emails') for (const e of emailsOf(s)) if (!EMAIL.test(e)) out.push(`“${name}”: “${e}” is not an email address.`);
    }
  return out;
});

async function saveDraft(quiet = false): Promise<boolean> {
  if (!wf.value) return false;
  if (problems.value.length) {
    toast(problems.value[0]!, 'error');
    return false;
  }
  if (!dirty.value) return true;
  const def = JSON.parse(JSON.stringify(wf.value.draftDefinition)) as typeof wf.value.draftDefinition;
  for (const n of def.nodes) if (values.value[n.id]) n.config = { ...n.config, settings: values.value[n.id] };
  try {
    await api(`/workflows/${wf.value.workflowId}/draft`, { method: 'PUT', body: { definition: def } });
    wf.value.draftDefinition = def;
    saved.value = JSON.stringify(values.value);
    if (!quiet) toast('Saved. Press Publish to use these settings in the live workflow.', 'success');
    return true;
  } catch (err) {
    toastError(err);
    return false;
  }
}

async function save() {
  busy.value = 'save';
  try { await saveDraft(); } finally { busy.value = ''; }
}

async function publish() {
  if (!wf.value) return;
  if (!confirm('Publish now? The live workflow will use these settings from its next run. Any other unpublished changes made in the editor are published too.')) return;
  busy.value = 'publish';
  try {
    if (!(await saveDraft(true))) return;
    const res = await api<{ version: { versionNumber: number; versionId: string; publishedAt: string } }>(`/workflows/${wf.value.workflowId}/publish`, { method: 'POST' });
    wf.value.publishedVersion = res.version.versionNumber;
    wf.value.publishedVersionId = res.version.versionId;
    wf.value.publishedAt = res.version.publishedAt;
    toast(`Published as version ${res.version.versionNumber}. The next run uses these settings.`, 'success');
    live.value = saved.value;
  } catch (err) {
    toastError(err);
  } finally {
    busy.value = '';
  }
}

/* ---------------- Preview today's emails ---------------- */
const previewExec = ref<Execution | null>(null);
const previewSteps = ref<ExecutionStep[]>([]);
let pollTimer: number | undefined;
const preview = computed(() => (previewExec.value ? buildRunPreview(previewExec.value, previewSteps.value) : null));
const previewDone = computed(() => !!previewExec.value && TERMINAL_STATUSES.includes(previewExec.value.status));
const previewProblem = computed(() => (previewExec.value?.status === 'failed' ? explainError(previewExec.value.errorSummary) : null));
const stepLabel = (name: string) => name.replace(/^Email( owner)?:\s*/i, (_m, o) => (o ? 'Owner: ' : ''));

async function runPreview() {
  if (!wf.value) return;
  busy.value = 'preview';
  clearTimeout(pollTimer);
  previewExec.value = null;
  previewSteps.value = [];
  try {
    if (!(await saveDraft(true))) return void (busy.value = '');
    const { executionId } = await api<{ executionId: string }>(`/workflows/${wf.value.workflowId}/run`, { method: 'POST', body: { mode: 'draft', preview: true } });
    const started = Date.now();
    const poll = async () => {
      try {
        const res = await api<Execution & { steps: ExecutionStep[] }>(`/executions/${executionId}`, { quiet: true });
        const { steps, ...e } = res;
        previewExec.value = e;
        previewSteps.value = steps;
        if (TERMINAL_STATUSES.includes(e.status)) return void (busy.value = '');
      } catch (err) {
        if (Date.now() - started > 15_000) {
          busy.value = '';
          return toastError(err);
        }
      }
      if (Date.now() - started > 5 * 60_000) return void (busy.value = '');
      pollTimer = window.setTimeout(poll, 1500);
    };
    poll();
  } catch (err) {
    busy.value = '';
    toastError(err);
  }
}

onMounted(load);
onBeforeUnmount(() => clearTimeout(pollTimer));
onBeforeRouteLeave(() => (dirty.value ? confirm('You have changes that are not saved. Leave anyway?') : true));
</script>

<template>
  <div class="p-6 lg:p-8 max-w-[880px] mx-auto">
    <PageHeader :title="wf ? `${wf.name} settings` : 'Settings'" subtitle="No code needed. Changes are used by the live workflow once you publish them.">
      <RouterLink v-if="wf" :to="`/workflows/${wf.workflowId}/edit`" class="btn-secondary"><Pencil class="size-4" />Open the editor</RouterLink>
    </PageHeader>

    <p v-if="error" class="card p-4 text-bad text-[13px]">{{ error }}</p>
    <Skeleton v-else-if="!wf" kind="tiles" :rows="3" />

    <EmptyState
      v-else-if="!settingNodes.length"
      :icon="SlidersHorizontal"
      title="This workflow has no settings to change here"
      text="Ask whoever built it to add a “Settings” step for the values staff should be able to change (for example days or copies lists)."
    />

    <template v-else>
      <p v-if="!canEdit" class="card p-3 mb-4 text-[13px] text-muted">You can look at these settings. Changing them needs edit access to this workflow.</p>
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-muted mb-4">
        <span>{{ wf.publishedVersion ? `Live: version ${wf.publishedVersion}${wf.publishedAt ? `, published ${friendlyTime(wf.publishedAt)}` : ''}` : 'Not published yet' }}</span>
        <span :class="wf.status === 'active' ? 'text-ok' : 'text-warn'">{{ wf.status === 'active' ? 'Switched on' : 'Switched off' }}</span>
      </div>

      <p v-if="notLive && !dirty" class="rounded-lg bg-warn-soft text-warn p-3 mb-4 text-[13px]">
        <b>Saved, but not live yet.</b> The live workflow still uses the published settings. Press <b>Save and publish</b> when you are happy with the preview.
      </p>

      <div v-for="n in settingNodes" :key="n.id" class="space-y-4">
        <section v-for="sec in sections(values[n.id] ?? [])" :key="sec.title" class="card p-4">
          <h2 class="section-title mb-1">{{ sec.title }}</h2>
          <div v-for="r in sec.rows" :key="r.s.key" class="py-2.5 border-t border-line first-of-type:border-t-0" :class="{ 'pl-12 -mt-1.5 !border-t-0 pt-0': r.under, 'opacity-50': r.under && !isOn(r.under) }">
            <!-- On / off -->
            <label v-if="r.s.kind === 'switch'" class="flex items-start gap-3 cursor-pointer">
              <button
                type="button"
                role="switch"
                :aria-checked="isOn(r.s)"
                :disabled="!canEdit"
                class="relative w-9 h-5 mt-0.5 rounded-full transition-colors shrink-0"
                :class="isOn(r.s) ? 'bg-brand' : 'bg-line-strong'"
                @click="r.s.value = isOn(r.s) ? 'no' : 'yes'"
              >
                <span class="absolute top-0.5 size-4 rounded-full bg-white shadow transition-all" :class="isOn(r.s) ? 'left-[18px]' : 'left-0.5'" />
              </button>
              <span class="min-w-0">
                <span class="text-[14px] font-medium">{{ r.label }}</span>
                <span v-if="r.s.help" class="block text-[12px] text-muted">{{ r.s.help }}</span>
              </span>
            </label>

            <!-- Number(s) -->
            <div v-else-if="r.s.kind === 'number' || r.s.kind === 'numbers'" class="flex flex-wrap items-center gap-2 text-[13px]" :class="{ 'pl-12': !r.under }">
              <input
                :value="String(r.s.value ?? '')"
                :disabled="!canEdit"
                :inputmode="r.s.kind === 'number' ? 'numeric' : 'text'"
                class="input h-8 text-[13px] tabular-nums"
                :class="r.s.kind === 'number' ? 'w-16 text-center' : 'w-28'"
                :aria-label="r.s.label || r.s.key"
                @input="r.s.value = ($event.target as HTMLInputElement).value"
              />
              <span class="text-muted">{{ r.label }}</span>
              <span v-if="r.s.help" class="basis-full text-[12px] text-subtle">{{ r.s.help }}</span>
            </div>

            <!-- Email list -->
            <div v-else-if="r.s.kind === 'emails'">
              <div class="text-[13px] font-medium mb-1.5">{{ r.label }}</div>
              <div class="flex flex-wrap items-center gap-1.5 rounded-md border border-line-strong bg-surface px-2 py-1.5 min-h-9">
                <span v-for="e in emailsOf(r.s)" :key="e" class="chip gap-1" :class="EMAIL.test(e) ? '' : 'bg-bad-soft text-bad border-transparent'">
                  {{ e }}
                  <button v-if="canEdit" type="button" class="text-subtle hover:text-bad" :aria-label="`Remove ${e}`" @click="removeEmail(r.s, e)"><X class="size-3" /></button>
                </span>
                <span v-if="!emailsOf(r.s).length" class="text-[12px] text-subtle">Nobody</span>
                <template v-if="canEdit">
                  <input
                    v-model="newEmail[`${n.id}:${r.s.key}`]"
                    type="email"
                    class="flex-1 min-w-[160px] bg-transparent text-[13px] outline-none"
                    placeholder="Add an email address"
                    @keydown.enter.prevent="addEmail(n.id, r.s)"
                    @blur="addEmail(n.id, r.s)"
                  />
                  <button type="button" class="btn-ghost h-7 text-[12px]" @click="addEmail(n.id, r.s)"><Plus class="size-3.5" />Add</button>
                </template>
              </div>
              <p v-if="r.s.help" class="text-[12px] text-subtle mt-1">{{ r.s.help }}</p>
            </div>

            <!-- Text -->
            <div v-else>
              <label class="text-[13px] font-medium mb-1.5 block">{{ r.label }}</label>
              <input :value="String(r.s.value ?? '')" :disabled="!canEdit" class="input h-9 text-[13px] w-full" @input="r.s.value = ($event.target as HTMLInputElement).value" />
              <p v-if="r.s.help" class="text-[12px] text-subtle mt-1">{{ r.s.help }}</p>
            </div>
          </div>
        </section>
      </div>

      <div v-if="problems.length" class="card p-3 mt-4 text-[13px] text-bad">
        <p v-for="p in problems" :key="p">{{ p }}</p>
      </div>

      <div v-if="canEdit" class="sticky bottom-0 mt-4 -mx-2 px-2 py-3 bg-canvas/90 backdrop-blur flex flex-wrap items-center gap-2 border-t border-line">
        <span class="text-[12px] mr-auto" :class="dirty ? 'text-warn' : 'text-muted'">{{ dirty ? 'You have changes that are not saved' : 'All changes saved' }}</span>
        <button class="btn-secondary" :disabled="!!busy" @click="runPreview"><Loader2 v-if="busy === 'preview'" class="size-4 animate-spin" /><Eye v-else class="size-4" />Preview today's emails</button>
        <button class="btn-secondary" :disabled="!!busy || !dirty" @click="save"><Save class="size-4" />Save</button>
        <button v-if="wf.permissions.publish" class="btn-primary" :disabled="!!busy" @click="publish"><Loader2 v-if="busy === 'publish'" class="size-4 animate-spin" /><Rocket v-else class="size-4" />Save and publish</button>
      </div>

      <!-- Preview results -->
      <section v-if="previewExec || busy === 'preview'" class="card mt-4" aria-live="polite">
        <div class="flex items-center justify-between px-4 h-11 border-b border-line">
          <h2 class="section-title">Preview today's emails</h2>
          <RouterLink v-if="previewExec" :to="`/executions/${previewExec.executionId}`" class="text-[12px] text-brand hover:underline">See every step</RouterLink>
        </div>
        <p v-if="!previewDone" class="px-4 py-4 text-[13px] text-muted flex items-center gap-2"><Loader2 class="size-4 animate-spin" />Reading the bookings and working out today's emails… Nothing is sent.</p>
        <template v-else-if="previewProblem">
          <div class="px-4 py-3 text-[13px]">
            <p class="font-medium text-bad">The preview stopped: {{ previewProblem.title.toLowerCase() }}.</p>
            <p class="text-muted mt-1">{{ previewProblem.why }}</p>
            <ol class="list-decimal pl-5 mt-1 text-muted"><li v-for="t in previewProblem.todo" :key="t.text">{{ t.text }}</li></ol>
          </div>
        </template>
        <template v-else-if="preview">
          <p v-if="!preview.emails.length" class="px-4 py-4 text-[13px] text-muted">No email would go out today with these settings.</p>
          <div v-else class="overflow-x-auto">
            <table class="w-full text-[13px]">
              <thead><tr><th class="table-head">To</th><th class="table-head">Email</th><th class="table-head">Why today</th></tr></thead>
              <tbody>
                <tr v-for="(e, i) in preview.emails" :key="i" class="align-top">
                  <td class="table-cell whitespace-nowrap">{{ e.meantFor || e.to }}</td>
                  <td class="table-cell">{{ stepLabel(e.step) }}<div class="text-[12px] text-subtle line-clamp-1" :title="e.subject">{{ e.subject }}</div></td>
                  <td class="table-cell text-muted">{{ e.why || '—' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p class="px-4 py-2.5 text-[12px] text-muted border-t border-line">
            {{ preview.emails.length }} email{{ preview.emails.length === 1 ? '' : 's' }} would go out. This was a preview: nothing was sent (not even to you) and nothing in the PMS was changed.
            The live run sends only after you publish.
          </p>
        </template>
      </section>
    </template>
  </div>
</template>
