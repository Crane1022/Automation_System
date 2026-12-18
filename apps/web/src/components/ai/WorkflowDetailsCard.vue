<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { ArrowRight, Check, CheckCircle2, Hammer, Sparkles } from '@lucide/vue';
import type { WorkflowDetailsForm, WorkflowDetailsQuestion } from '@widebed/shared';
import { api } from '@/lib/api';
import { toastError } from '@/lib/toast';

/**
 * The "a few details before I build it" card under an AI reply that drafted a workflow.
 * Every choice comes from the server (the person's connections, a connection's allowed collections,
 * fields found in real records); the server checks the answers again and saves the workflow only
 * when it is complete and ready to publish (apps/api/src/assistant/workflow-details.ts).
 */
const props = defineProps<{ chatId: string; messageId: string; form: WorkflowDetailsForm }>();
const emit = defineEmits<{ built: [workflowId: string] }>();

const NEW = '__new__';
const answers = reactive<Record<string, string>>({});
const typedNew = reactive<Record<string, string>>({});
const building = ref(false);
const error = ref('');
const builtId = ref<string | null>(props.form.workflowId ?? null);
const done = computed(() => props.form.status === 'done' || !!builtId.value);

/** The choices a question offers once the questions it depends on are answered (same rule as the server). */
function optionsFor(q: WorkflowDetailsQuestion) {
  if (!q.options) return [];
  if (!q.dependsOn?.length) return q.options;
  const key = q.dependsOn.map((id) => answers[id] ?? '').join('|');
  return q.options.filter((o) => (o.for ?? '') === key);
}

for (const q of props.form.questions) answers[q.id] = props.form.answers?.[q.id] ?? q.value ?? '';

/** When a connection or collection changes, a later answer that is no longer one of its choices is cleared (or reset to the AI's own field when that one exists there). */
watch(
  () => props.form.questions.map((q) => answers[q.id]).join('\u0001'),
  () => {
    for (const q of props.form.questions) {
      if (!q.dependsOn?.length || answers[q.id] === NEW) continue;
      const opts = optionsFor(q);
      if (answers[q.id] && !opts.some((o) => o.value === answers[q.id])) answers[q.id] = '';
      if (!answers[q.id] && q.value && opts.some((o) => o.value === q.value)) answers[q.id] = q.value;
      if (!answers[q.id] && opts.length === 1) answers[q.id] = opts[0]!.value;
    }
  },
  { immediate: true },
);

const shown = computed(() => props.form.questions.filter((q) => !q.auto));
const picked = computed(() => props.form.questions.filter((q) => q.auto));
const finalAnswer = (q: WorkflowDetailsQuestion) => (answers[q.id] === NEW ? (typedNew[q.id] ?? '').trim() : (answers[q.id] ?? '').trim());
const missing = computed(() => props.form.questions.filter((q) => !q.optional && !finalAnswer(q)));
const labelOf = (q: WorkflowDetailsQuestion, v: string) => q.options?.find((o) => o.value === v)?.label ?? v;

async function build() {
  error.value = '';
  if (missing.value.length) {
    error.value = `Answer ${missing.value.length === 1 ? 'the last question' : `the ${missing.value.length} questions left`} first.`;
    return;
  }
  building.value = true;
  try {
    const body: Record<string, string> = {};
    for (const q of props.form.questions) body[q.id] = finalAnswer(q);
    const out = await api<{ workflowId: string }>(`/assistant/chats/${props.chatId}/messages/${props.messageId}/workflow-details`, { method: 'POST', body: { answers: body } });
    builtId.value = out.workflowId;
    emit('built', out.workflowId);
  } catch (err) {
    error.value = (err as Error).message;
    toastError(err);
  } finally {
    building.value = false;
  }
}
</script>

<template>
  <section class="wd-card mt-2" :class="done ? 'wd-built' : ''" :aria-label="`Details for ${form.workflowName}`">
    <header class="flex items-start gap-2.5 px-4 pt-3.5 pb-3 border-b border-line">
      <span class="wd-icon"><CheckCircle2 v-if="done" class="size-4" /><Sparkles v-else class="size-4" /></span>
      <div class="min-w-0">
        <div class="text-[13.5px] font-semibold leading-snug">{{ done ? 'Built and ready to publish' : 'A few details before I build it' }}</div>
        <div class="text-[12px] text-subtle mt-0.5 truncate">“{{ form.workflowName }}” · {{ done ? 'every connection and field is set' : 'choices come from your real connections and records' }}</div>
      </div>
    </header>

    <!-- Picked automatically (only one choice) -->
    <div v-if="picked.length" class="px-4 pt-3 flex flex-wrap gap-1.5">
      <span v-for="q in picked" :key="q.id" class="wd-auto" :title="q.help"><Check class="size-3" />{{ q.label }}: <b class="font-medium">{{ labelOf(q, answers[q.id] ?? '') }}</b></span>
    </div>

    <ol v-if="!done" class="px-4 py-2">
      <li v-for="(q, i) in shown" :key="q.id" class="wd-q">
        <label :for="`wd-${form.formId}-${q.id}`" class="min-w-0">
          <span class="block text-[13px] font-medium"><span class="text-subtle tabular-nums mr-1">{{ i + 1 }}.</span>{{ q.label }}</span>
          <span v-if="q.help" class="block text-[11.5px] text-subtle mt-0.5">{{ q.help }}</span>
        </label>
        <div class="min-w-0">
          <template v-if="q.kind === 'text'">
            <input :id="`wd-${form.formId}-${q.id}`" v-model="answers[q.id]" class="input h-9 w-full" :placeholder="q.id.startsWith('fld_') ? 'fieldName' : 'Type the value'" />
          </template>
          <template v-else>
            <select :id="`wd-${form.formId}-${q.id}`" v-model="answers[q.id]" class="input h-9 w-full" :disabled="!optionsFor(q).length && !q.allowNew">
              <option value="" disabled>{{ optionsFor(q).length || q.allowNew ? 'Choose…' : 'Answer the question above first' }}</option>
              <option v-for="o in optionsFor(q)" :key="o.value" :value="o.value">{{ o.label }}</option>
              <option v-if="q.allowNew" :value="NEW">A new field…</option>
            </select>
            <input v-if="answers[q.id] === NEW" v-model="typedNew[q.id]" class="input h-9 w-full mt-1.5" placeholder="newFieldName" aria-label="New field name" />
          </template>
        </div>
      </li>
    </ol>
    <dl v-else class="px-4 py-2.5 grid gap-1 text-[12.5px]">
      <div v-for="q in shown" :key="q.id" class="flex gap-2"><dt class="text-subtle min-w-0 truncate">{{ q.label }}</dt><dd class="font-medium ml-auto shrink-0">{{ labelOf(q, form.answers?.[q.id] ?? finalAnswer(q)) }}</dd></div>
    </dl>

    <footer class="flex flex-wrap items-center gap-2 px-4 py-3 border-t border-line bg-surface-2/60">
      <template v-if="!done">
        <span class="text-[11.5px] text-subtle" :class="error ? 'text-bad' : ''" role="status">{{ error || 'Checked like Publish before it’s saved. Nothing runs until you publish.' }}</span>
        <button class="btn-primary ml-auto" :disabled="building" @click="build"><Hammer class="size-4" />Build workflow</button>
      </template>
      <template v-else>
        <span class="text-[11.5px] text-subtle">Saved as an unpublished workflow. Try “Run once”, then Publish.</span>
        <RouterLink :to="`/workflows/${builtId ?? form.workflowId}/edit`" class="btn-primary ml-auto">Open workflow<ArrowRight class="size-4" /></RouterLink>
      </template>
    </footer>
  </section>
</template>

<style scoped>
.wd-card { border: 1px solid color-mix(in srgb, var(--color-brand) 28%, var(--color-line)); border-radius: 14px; background: var(--color-surface); overflow: hidden; box-shadow: 0 10px 26px -18px color-mix(in srgb, var(--color-brand) 70%, transparent); }
.wd-card.wd-built { border-color: color-mix(in srgb, var(--color-ok) 35%, var(--color-line)); }
.wd-icon { display: grid; place-items: center; width: 28px; height: 28px; border-radius: 9px; flex: none; background: var(--color-brand-soft); color: var(--color-brand); }
.wd-built .wd-icon { background: var(--color-ok-soft); color: var(--color-ok); }
.wd-q { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; padding: 10px 0; border-top: 1px solid var(--color-line); }
.wd-q:first-child { border-top: 0; }
@media (min-width: 640px) { .wd-q { grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr); gap: 14px; align-items: center; } }
.wd-auto { display: inline-flex; align-items: center; gap: 4px; height: 24px; padding: 0 9px; border-radius: 9999px; font-size: 11.5px; background: var(--color-ok-soft); color: var(--color-ok); }
</style>
