<script setup lang="ts">
// Execution page › Preview tab (1 Dec 2026): the run in plain words for people who do not read JSON.
// The words come from buildRunPreview in @widebed/shared; this file only lays them out.
import { computed } from 'vue';
import type { Execution, ExecutionStep } from '@widebed/shared';
import { buildRunPreview } from '@widebed/shared';
import StatusBadge from '@/components/ui/StatusBadge.vue';

const props = defineProps<{ exec: Execution; steps: ExecutionStep[] }>();
const emit = defineEmits<{ (e: 'open-step', stepId: string): void }>();
const p = computed(() => buildRunPreview(props.exec, props.steps));
const failed = computed(() => props.steps.some((s) => s.status === 'failed'));
</script>

<template>
  <div class="space-y-4">
    <div class="rounded-lg border p-4" :class="failed ? 'bg-bad-soft border-bad/40' : 'bg-info-soft/40 border-line'">
      <p class="text-[15px] font-semibold" :class="failed ? 'text-bad' : 'text-ink'">{{ p.headline }}</p>
      <p class="text-[13px] text-muted mt-1">{{ p.detail }}</p>
    </div>

    <div class="grid lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] gap-4">
      <section class="card p-4 self-start">
        <h2 class="section-title mb-2">What happened, step by step</h2>
        <ol>
          <li v-for="s in p.steps" :key="s.stepId" class="flex gap-3 py-2.5 border-b border-line last:border-0">
            <span class="size-6 shrink-0 rounded-full grid place-items-center text-[11px] font-semibold tabular-nums"
              :class="s.status === 'failed' ? 'bg-bad-soft text-bad' : s.status === 'success' ? 'bg-ok-soft text-ok' : 'bg-surface-2 text-muted'">{{ s.no }}</span>
            <div class="min-w-0 flex-1 text-[13px] leading-snug">
              <button class="font-medium hover:text-brand hover:underline text-left" title="Open this step's details" @click="emit('open-step', s.stepId)">{{ s.name }}</button>
              <span class="text-muted"> — </span>
              <span :class="s.status === 'failed' ? 'text-bad' : ''">{{ s.text }}</span>
            </div>
            <StatusBadge v-if="s.status !== 'success'" :status="s.status" />
          </li>
        </ol>
        <p v-if="!p.steps.length" class="text-[13px] text-muted">No step has run yet.</p>
        <details v-if="p.skipped.length" class="mt-2 text-[13px] text-muted">
          <summary class="cursor-pointer py-1.5">{{ p.skipped.length }} skipped {{ p.skipped.length === 1 ? 'step' : 'steps' }} (not needed this time)</summary>
          <p class="mt-1">{{ p.skipped.join(', ') }}</p>
        </details>
      </section>

      <div class="space-y-4 min-w-0">
        <section v-if="p.chat.length" class="card p-4 space-y-3">
          <h2 class="section-title">The conversation</h2>
          <template v-for="(c, i) in p.chat" :key="i">
            <p v-if="c.who === 'event'" class="mx-auto w-fit rounded-full bg-surface-2 px-3 py-1 text-[12px] text-muted">{{ c.text }}</p>
            <div v-else class="flex flex-col gap-1 max-w-[88%]" :class="c.who === 'visitor' ? 'ml-auto items-end' : 'items-start'">
              <span class="text-[11px] text-subtle">{{ c.name }}{{ c.who === 'visitor' ? ' · visitor' : '' }}</span>
              <div class="rounded-2xl px-3.5 py-2.5 text-[13px] leading-relaxed whitespace-pre-line"
                :class="c.who === 'visitor' ? 'bg-ink text-surface rounded-br-md' : 'bg-surface-2 rounded-bl-md'">
                <template v-if="c.answers">
                  <span class="block text-[11px] opacity-75 mb-1">Form answers</span>
                  <span v-for="a in c.answers" :key="a.label" class="block">{{ a.label }} <b>{{ a.value }}</b></span>
                </template>
                <template v-else>{{ c.text }}</template>
              </div>
              <div v-if="c.formBoxes?.length" class="rounded-lg border border-line px-3 py-2 text-[12px] text-muted">
                Form shown with: <b class="text-ink">{{ c.formBoxes.join(' · ') }}</b>
              </div>
            </div>
          </template>
        </section>

        <section v-if="p.saved.length" class="card p-4 space-y-3">
          <h2 class="section-title">Saved</h2>
          <div v-for="g in p.saved" :key="g.where" class="rounded-lg border border-line p-3">
            <div class="flex items-center justify-between gap-2">
              <b class="text-[13px]">{{ g.where }}<span v-if="g.count > 1" class="ml-1.5 rounded-full bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-muted">{{ g.count }} records</span></b>
              <span class="text-[11px] text-muted">{{ g.note }}</span>
            </div>
            <details v-for="(r, i) in g.records" :key="r.id + i" class="mt-2 text-[13px]" :open="g.records.length === 1">
              <summary class="cursor-pointer text-muted">{{ r.id }}</summary>
              <dl v-if="r.fields.length" class="mt-1.5 grid grid-cols-[120px_minmax(0,1fr)] gap-x-3 gap-y-1">
                <template v-for="f in r.fields" :key="f.label"><dt class="text-muted">{{ f.label }}</dt><dd class="break-words">{{ f.value }}</dd></template>
              </dl>
              <p v-else class="mt-1 text-[12px] text-subtle">No field details kept for this record.</p>
            </details>
          </div>
        </section>
        <p v-if="!p.chat.length && !p.saved.length && !p.emails.length && !p.emailStepsNotRecorded.length" class="card p-4 text-[13px] text-muted">Nothing was sent or saved in this run.</p>
      </div>
    </div>

    <section v-if="p.emailStepsNotRecorded.length" class="card p-4">
      <h2 class="section-title">Emails sent</h2>
      <p class="text-[13px] text-muted mt-1.5">
        {{ p.emailStepsNotRecorded.length === 1 ? 'An email step ran' : `${p.emailStepsNotRecorded.length} email steps ran` }}
        ({{ p.emailStepsNotRecorded.join(', ') }}), but this run is from before email previews were added, so no copy of the email was kept.
        Newer runs show each email here as it was sent. To see one now, use <b>Test run</b> with Safe test on.
      </p>
    </section>
    <section v-if="p.emails.length" class="card p-4 space-y-3">
      <div class="flex items-center justify-between gap-2">
        <h2 class="section-title">Emails sent ({{ p.emails.length }})</h2>
        <span class="text-[12px] text-muted">Exactly as the recipient saw them</span>
      </div>
      <details v-for="(e, i) in p.emails" :key="i" class="rounded-lg border border-line" :open="i === 0">
        <summary class="cursor-pointer px-3.5 py-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
          <b class="min-w-0 truncate">{{ e.subject || '(no subject)' }}</b>
          <span class="text-muted">to {{ e.meantFor || e.to }}</span>
          <span class="ml-auto text-[11px] text-subtle">{{ e.step }}</span>
        </summary>
        <div class="border-t border-line">
          <dl class="grid grid-cols-[64px_minmax(0,1fr)] gap-x-3 gap-y-1 px-3.5 py-2.5 text-[13px] bg-surface-2/60">
            <dt class="text-muted">From</dt><dd class="break-words">{{ e.from }}</dd>
            <dt class="text-muted">To</dt><dd class="break-words">{{ e.to }}<span v-if="e.meantFor" class="text-warn"> (safe test — meant for {{ e.meantFor }})</span></dd>
            <template v-if="e.cc"><dt class="text-muted">Cc</dt><dd class="break-words">{{ e.cc }}</dd></template>
            <template v-if="e.bcc"><dt class="text-muted">Bcc</dt><dd class="break-words">{{ e.bcc }}</dd></template>
            <dt class="text-muted">Subject</dt><dd class="break-words font-medium">{{ e.subject }}</dd>
          </dl>
          <!-- HTML email in a locked frame: no scripts, no forms, links cannot open from here. -->
          <iframe v-if="e.html" sandbox="" :srcdoc="e.body" :title="`Email: ${e.subject}`" class="block w-full h-[420px] bg-white border-0 rounded-b-lg" />
          <p v-else class="px-3.5 py-3 text-[13px] leading-relaxed whitespace-pre-line break-words">{{ e.body }}</p>
        </div>
      </details>
    </section>
    <p class="text-[11px] text-subtle">Click a step's name to see its full details. Runs from before this update have no record of the emails, reply text or saved fields. Door passcodes and other secret values are hidden.</p>
  </div>
</template>
