<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { MessageCircle, RotateCcw, Send, Sparkles, X } from '@lucide/vue';
import { MOCHI_STARTERS, useMochi, type MochiMessage } from '@/lib/mochi';

/**
 * Mochi: a floating, read-only help guide available on every signed-in page. It only ever
 * explains and points — see apps/api/src/services/mochi.ts for what grounds its answers and why
 * it can never take an action.
 */
const router = useRouter();
const { open, messages, sending, ask } = useMochi();
const input = ref('');
const list = ref<HTMLElement | null>(null);
const inputEl = ref<HTMLTextAreaElement | null>(null);
const lastFailed = ref('');

function toggle() {
  open.value = !open.value;
}
function close() {
  open.value = false;
}
function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && open.value) close();
}
onMounted(() => document.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => document.removeEventListener('keydown', onKeydown));

watch(open, (v) => {
  if (v) nextTick(() => inputEl.value?.focus());
});
watch(
  () => messages.value.length,
  () => nextTick(() => { if (list.value) list.value.scrollTop = list.value.scrollHeight; }),
);

async function send(text?: string) {
  const q = text ?? input.value;
  if (!q.trim() || sending.value) return;
  input.value = '';
  lastFailed.value = '';
  await ask(q);
  const last = messages.value[messages.value.length - 1];
  if (last?.error) lastFailed.value = q;
}
function retry() {
  const q = lastFailed.value;
  lastFailed.value = '';
  if (q) send(q);
}
function onEnter(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    send();
  }
}
function openRoute(m: MochiMessage) {
  const to = m.answer?.openRoute?.to;
  if (!to) return;
  close();
  router.push(to);
}
const empty = computed(() => messages.value.length === 0);
</script>

<template>
  <div class="fixed bottom-4 right-4 z-40">
    <button
      class="size-12 rounded-full bg-brand text-white grid place-items-center shadow-[var(--shadow-pop)] hover:brightness-110 active:scale-95 transition-[filter,transform] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
      :aria-label="open ? 'Close Mochi' : 'Ask Mochi'"
      aria-haspopup="dialog"
      :aria-expanded="open"
      data-no-loading
      @click="toggle"
    >
      <X v-if="open" class="size-5" />
      <MessageCircle v-else class="size-5" />
    </button>
  </div>

  <Teleport to="body">
    <Transition name="pop">
      <div
        v-if="open"
        role="dialog"
        aria-label="Mochi, your Widebed guide"
        class="fixed z-40 bottom-[4.75rem] right-4 w-[min(380px,calc(100vw-2rem))] h-[min(600px,calc(100vh-7rem))] card shadow-[var(--shadow-pop)] overflow-hidden flex flex-col"
      >
        <div class="flex items-center gap-2.5 px-4 h-14 border-b border-line shrink-0">
          <div class="size-8 rounded-full bg-brand-soft text-brand grid place-items-center shrink-0"><Sparkles class="size-4" /></div>
          <div class="min-w-0 flex-1">
            <div class="text-[13.5px] font-semibold leading-tight">Mochi</div>
            <div class="text-[11.5px] text-subtle leading-tight truncate">Your Widebed guide</div>
          </div>
          <button class="btn-ghost btn-icon size-7" aria-label="Close Mochi" data-no-loading @click="close"><X class="size-4" /></button>
        </div>

        <div ref="list" class="flex-1 overflow-y-auto px-3.5 py-3.5 space-y-3">
          <div v-if="empty" class="space-y-3">
            <p class="text-[13px] text-muted">
              Hi, I'm Mochi. I can explain how things work in Widebed and point you to the right screen — I only read what's already set up, I never change anything for you.
            </p>
            <div class="space-y-1.5">
              <button
                v-for="s in MOCHI_STARTERS"
                :key="s"
                class="w-full text-left px-3 py-2 rounded-md border border-line text-[12.5px] text-muted hover:bg-surface-2 hover:text-ink transition-colors"
                data-no-loading
                @click="send(s)"
              >
                {{ s }}
              </button>
            </div>
          </div>

          <template v-for="m in messages" :key="m.id">
            <div v-if="m.role === 'user'" class="flex justify-end">
              <div class="max-w-[85%] rounded-xl rounded-br-sm bg-brand text-white px-3 py-2 text-[13px] whitespace-pre-wrap">{{ m.text }}</div>
            </div>
            <div v-else class="flex justify-start">
              <div class="max-w-[90%] space-y-1.5">
                <div
                  class="rounded-xl rounded-bl-sm px-3 py-2 text-[13px] whitespace-pre-wrap"
                  :class="m.error ? 'bg-bad/10 text-bad' : 'bg-surface-2 text-ink'"
                >{{ m.text }}</div>
                <div v-if="m.answer?.openRoute" class="pl-0.5">
                  <button class="chip hover:bg-brand-soft hover:text-brand transition-colors" data-no-loading @click="openRoute(m)">{{ m.answer.openRoute.label }}</button>
                </div>
                <button v-if="m.error && lastFailed" class="chip hover:bg-brand-soft hover:text-brand transition-colors" data-no-loading @click="retry"><RotateCcw class="size-3" />Retry</button>
              </div>
            </div>
          </template>

          <div v-if="sending" class="flex justify-start">
            <div class="rounded-xl rounded-bl-sm bg-surface-2 px-3 py-2.5 flex items-center gap-1" aria-live="polite" aria-label="Mochi is answering">
              <span class="wb-dot" style="--d: 0ms" /><span class="wb-dot" style="--d: 150ms" /><span class="wb-dot" style="--d: 300ms" />
            </div>
          </div>
        </div>

        <div class="px-3.5 pt-2.5 pb-2 border-t border-line shrink-0">
          <div class="flex items-end gap-2">
            <textarea
              ref="inputEl"
              v-model="input"
              rows="1"
              placeholder="Ask Mochi something..."
              class="flex-1 resize-none rounded-md border border-line bg-surface px-3 py-2 text-[13px] leading-snug max-h-24 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-brand"
              @keydown="onEnter"
            />
            <button
              class="btn-icon size-9 rounded-md bg-brand text-white disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
              aria-label="Send"
              :disabled="!input.trim() || sending"
              data-no-loading
              @click="send()"
            >
              <Send class="size-4" />
            </button>
          </div>
          <p class="mt-2 text-[10.5px] text-subtle text-center">Mochi answers using Widebed help guides and information you're allowed to see.</p>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.wb-dot { width: 6px; height: 6px; border-radius: 999px; background: currentColor; opacity: 0.35; color: var(--wb-muted); animation: wb-dot-bounce 1.2s ease-in-out infinite; animation-delay: var(--d); }
@keyframes wb-dot-bounce { 0%, 80%, 100% { opacity: 0.35; transform: translateY(0); } 40% { opacity: 0.9; transform: translateY(-2px); } }
@media (prefers-reduced-motion: reduce) { .wb-dot { animation: none; opacity: 0.6; } }
</style>
