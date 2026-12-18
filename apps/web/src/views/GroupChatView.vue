<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ArrowLeft, ArrowRight, Check, ClipboardCheck, MessagesSquare, Pencil, Trash2, Plus, RotateCcw, Scale, Send, ShieldQuestion, Sparkles, Square, Users, X } from '@lucide/vue';
import { AI_SERVICE_INFO, type AgentSummary, type AssistantChat, type AssistantMessage, type GroupChatMode } from '@widebed/shared';
import PageHero from '@/components/ui/PageHero.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import AgentAvatar from '@/components/ai/AgentAvatar.vue';
import RiskBadge from '@/components/ai/RiskBadge.vue';
import WorkflowDetailsCard from '@/components/ai/WorkflowDetailsCard.vue';
import { api } from '@/lib/api';
import { toastError } from '@/lib/toast';
import { renderMarkdown } from '@/lib/markdown';

/**
 * AI Group Chat — 2 to 4 AI employees sharing one thread with the person and each other.
 * apps/api/src/assistant/group-chat.ts backs this; everything here (roster, provider badges, modes,
 * proposals, Stop/Retry) reflects real API state — nothing is mocked.
 * With no :chatId this shows existing groups and a "start one" picker; with one it's the live thread.
 */
const route = useRoute();
const router = useRouter();

const chatId = computed(() => route.params.chatId as string | undefined);

function providerLabel(a: Pick<AgentSummary, 'aiService'>) {
  return a.aiService ? AI_SERVICE_INFO[a.aiService].label : 'Not connected';
}
/** Short provider name for badges: "Claude", "ChatGPT", "Gemini". */
const PROVIDER_SHORT: Record<string, string> = { anthropic: 'Claude', openai: 'ChatGPT', gemini: 'Gemini' };
function providerShort(a?: Pick<AgentSummary, 'aiService'> | null) {
  return a?.aiService ? PROVIDER_SHORT[a.aiService] ?? providerLabel(a) : 'Not connected';
}
/** The model part of "Anthropic (Claude) · claude-sonnet-5-5". */
function modelOf(a?: Pick<AgentSummary, 'aiName'> | null) {
  return a?.aiName?.split(' · ')[1] ?? '';
}
/** Each provider gets its own badge colour, so you can see at a glance which AI said what. */
function providerClass(a?: Pick<AgentSummary, 'aiService'> | null) {
  switch (a?.aiService) {
    case 'anthropic': return 'prov prov-claude';
    case 'openai': return 'prov prov-openai';
    case 'gemini': return 'prov prov-gemini';
    default: return 'prov prov-none';
  }
}
/** Accent colour per AI employee (matches AgentAvatar's ring colours). */
const ACCENT: Record<string, string> = { brand: '#2f7d4f', blue: '#2f6db5', amber: '#b7791f', rose: '#c0485a', violet: '#6c4a8f', slate: '#5b6470' };
function accentOf(color?: string | null) {
  return ACCENT[color ?? 'brand'] ?? ACCENT.brand!;
}
function timeOf(iso?: string) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  } catch {
    return '';
  }
}
function whenOf(iso?: string) {
  if (!iso) return '';
  const d = new Date(iso);
  const today = new Date();
  return d.toDateString() === today.toDateString() ? timeOf(iso) : d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}
const escHtml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
/** Markdown (safe — see lib/markdown.ts), with "@Name" of a group member shown as a highlighted tag. */
function richText(text: string, members: AgentSummary[]) {
  let html = renderMarkdown(text);
  for (const a of [...members].sort((x, y) => y.name.length - x.name.length)) {
    const name = escHtml(a.name.trim());
    if (!name) continue;
    html = html.split(`@${name}`).join(`<span class="mention" style="--m:${accentOf(a.color)}">@${name}</span>`);
  }
  return html;
}

/* ------------------------------------------------------------- picker / list */

const agents = ref<AgentSummary[]>([]);
const groups = ref<AssistantChat[]>([]);
const picked = ref<string[]>([]);
const title = ref('');
const loadingList = ref(true);
const starting = ref(false);

async function loadList() {
  loadingList.value = true;
  try {
    const [a, g] = await Promise.all([api<{ items: AgentSummary[] }>('/agents'), api<{ items: AssistantChat[] }>('/group-chats')]);
    agents.value = a.items.filter((x) => x.status === 'active');
    groups.value = g.items;
  } catch (err) {
    toastError(err);
  } finally {
    loadingList.value = false;
  }
}

/** The line under each group in the rail: what it needs from you, else when it last spoke. */
function railLine(g: AssistantChat) {
  if (g.status === 'waiting') return { text: 'Needs you · plan ready', cls: 'text-warn font-medium', dot: 'bg-warn' };
  if (g.status === 'running') return { text: 'Talking now…', cls: 'text-brand font-medium', dot: 'bg-brand animate-pulse' };
  return { text: whenOf(g.updatedAt ?? g.createdAt), cls: 'text-subtle', dot: '' };
}

function togglePicked(id: string) {
  const i = picked.value.indexOf(id);
  if (i >= 0) picked.value.splice(i, 1);
  else if (picked.value.length < 4) picked.value.push(id);
}

/** Delete a group (and everything said in it). Stops it first if it is talking. */
async function removeGroup(g: Pick<AssistantChat, 'chatId' | 'title'>) {
  if (!confirm(`Delete the group chat “${g.title}”?\n\nIts messages are removed for good. Workflows it already made stay in Workflows.`)) return;
  try {
    await api(`/group-chats/${g.chatId}`, { method: 'DELETE' });
    groups.value = groups.value.filter((x) => x.chatId !== g.chatId);
    if (chatId.value === g.chatId) router.push('/ai-group');
  } catch (err) {
    toastError(err);
  }
}

/* ---------------------------------------------------------------- new group / rename */
const nameInput = ref<HTMLInputElement | null>(null);
const newForm = ref<HTMLElement | null>(null);
const flashForm = ref(false);

/** "Start a new group" in the rail: opens the form (also when it is already open), puts the cursor in the name box and points at it. */
async function newGroup() {
  if (chatId.value) await router.push('/ai-group');
  await nextTick();
  newForm.value?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  nameInput.value?.focus();
  flashForm.value = false;
  await nextTick();
  flashForm.value = true;
  setTimeout(() => (flashForm.value = false), 1200);
}

const renamingId = ref<string | null>(null);
const renameWhere = ref<'rail' | 'header'>('rail');
const renameText = ref('');
const renaming = ref(false);

function beginRename(g: Pick<AssistantChat, 'chatId' | 'title'>, where: 'rail' | 'header') {
  renamingId.value = g.chatId;
  renameWhere.value = where;
  renameText.value = g.title;
  nextTick(() => (document.getElementById(`gc-rename-${where}`) as HTMLInputElement | null)?.select());
}

function cancelRename() {
  renamingId.value = null;
}

async function saveRename() {
  const id = renamingId.value;
  if (!id || renaming.value) return;
  const text = renameText.value.replace(/\s+/g, ' ').trim();
  const g = groups.value.find((x) => x.chatId === id);
  const was = g?.title ?? (chat.value?.chatId === id ? chat.value.title : '');
  if (!text || text === was) return cancelRename();
  renaming.value = true;
  try {
    const out = await api<{ title: string }>(`/group-chats/${id}`, { method: 'PATCH', body: { title: text } });
    if (g) g.title = out.title;
    if (chat.value?.chatId === id) chat.value.title = out.title;
    renamingId.value = null;
  } catch (err) {
    toastError(err);
  } finally {
    renaming.value = false;
  }
}

async function start() {
  if (picked.value.length < 2) return;
  starting.value = true;
  try {
    const chat = await api<AssistantChat>('/group-chats', { method: 'POST', body: { title: title.value, agentIds: picked.value } });
    picked.value = [];
    title.value = '';
    router.push(`/ai-group/${chat.chatId}`);
  } catch (err) {
    toastError(err);
  } finally {
    starting.value = false;
  }
}

/* -------------------------------------------------------------------- thread */

const chat = ref<AssistantChat | null>(null);
const roster = ref<AgentSummary[]>([]);
const messages = ref<AssistantMessage[]>([]);
const loadingChat = ref(true);
const input = ref('');
const sending = ref(false);
const mode = ref<GroupChatMode>('discussion');
/** Who the NEXT message goes to — empty means everyone active in the group. */
const respondents = ref<string[]>([]);
const confirmWord = ref('');
const list = ref<HTMLElement | null>(null);
let poll: ReturnType<typeof setInterval> | null = null;

function rosterFor(agentId?: string | null) {
  return roster.value.find((a) => a.agentId === agentId);
}
const activeRoster = computed(() => roster.value.filter((a) => a.status === 'active'));
/** Which AI employees get the next message, for the "to:" line under the composer. */
const toLabel = computed(() => {
  const chosen = respondents.value.length ? activeRoster.value.filter((a) => respondents.value.includes(a.agentId)) : activeRoster.value;
  return chosen.map((a) => a.name).join(', ') || 'nobody — pick at least one';
});
const last = computed(() => messages.value[messages.value.length - 1]);
/** Consecutive replies from the same AI employee share one name line, like a real chat app. */
function sameSpeakerAsBefore(i: number) {
  const m = messages.value[i];
  const prev = messages.value[i - 1];
  return !!m && !!prev && m.role === 'assistant' && prev.role === 'assistant' && prev.agentId === m.agentId;
}
const statusInfo = computed(() => {
  switch (chat.value?.status) {
    case 'running': return { text: 'Talking…', cls: 'bg-info-soft text-info', dot: 'bg-info animate-pulse' };
    case 'waiting': return { text: 'Waiting for you', cls: 'bg-warn-soft text-warn', dot: 'bg-warn' };
    default: return { text: 'Ready', cls: 'bg-ok-soft text-ok', dot: 'bg-ok' };
  }
});
/** Who is (probably) up while the group talks: the people chosen for this message, or everyone. */
const talking = computed(() => (respondents.value.length ? activeRoster.value.filter((a) => respondents.value.includes(a.agentId)) : activeRoster.value));
const SUGGESTIONS = [
  'How should we remind guests about check-out? Discuss and agree on one plan.',
  'Each of you: one idea to get more 5-star reviews.',
  'Plan a workflow that alerts housekeeping when a guest checks out.',
  'What should a great welcome message for a new tenant say?',
];
function useSuggestion(t: string) {
  input.value = t;
  nextTick(() => box.value?.focus());
}

/* ---- @mention autocomplete in the composer ---- */
const box = ref<HTMLTextAreaElement | null>(null);
const mentionQuery = ref<string | null>(null);
const mentionIndex = ref(0);
const mentionMatches = computed(() => {
  if (mentionQuery.value === null) return [];
  const q = mentionQuery.value.toLowerCase();
  return activeRoster.value.filter((a) => a.name.toLowerCase().includes(q)).slice(0, 5);
});
function onInput() {
  const el = box.value;
  if (el) {
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }
  const before = input.value.slice(0, el?.selectionStart ?? input.value.length);
  const m = /(?:^|\s)@([\p{L}\p{N}_ ]{0,24})$/u.exec(before);
  mentionQuery.value = m && !/\s{2}/.test(m[1]!) ? m[1]! : null;
  mentionIndex.value = 0;
}
function pickMention(a: AgentSummary) {
  const el = box.value;
  const pos = el?.selectionStart ?? input.value.length;
  const before = input.value.slice(0, pos).replace(/@([\p{L}\p{N}_ ]{0,24})$/u, `@${a.name} `);
  input.value = before + input.value.slice(pos);
  mentionQuery.value = null;
  nextTick(() => {
    el?.focus();
    el?.setSelectionRange(before.length, before.length);
  });
}

const canRetry = computed(() => chat.value?.status === 'idle' && last.value?.role === 'assistant' && last.value.status === 'error');

function toggleRespondent(id: string) {
  const i = respondents.value.indexOf(id);
  if (i >= 0) respondents.value.splice(i, 1);
  else respondents.value.push(id);
}

async function loadChat(scroll = true) {
  if (!chatId.value) return;
  try {
    const r = await api<{ chat: AssistantChat; messages: AssistantMessage[]; roster: AgentSummary[] }>(`/group-chats/${chatId.value}`, { quiet: true });
    chat.value = r.chat;
    roster.value = r.roster;
    messages.value = r.messages;
    if (scroll) await nextTick(() => { if (list.value) list.value.scrollTop = list.value.scrollHeight; });
  } catch (err) {
    toastError(err);
  } finally {
    loadingChat.value = false;
  }
}

function startPolling() {
  stopPolling();
  poll = setInterval(() => {
    if (chat.value?.status === 'running') loadChat();
  }, 1500);
}
function stopPolling() {
  if (poll) clearInterval(poll);
  poll = null;
}

async function send() {
  const text = input.value.trim();
  if (!text || sending.value || !chatId.value || chat.value?.status !== 'idle' || !activeRoster.value.length) return;
  input.value = '';
  mentionQuery.value = null;
  if (box.value) box.value.style.height = 'auto';
  sending.value = true;
  // Show the message and the "group is talking" indicator right away, instead of waiting on the
  // round trip — the reply is what takes time, not sending; a quiet request skips the top-of-page
  // progress bar, since the chat itself already shows it is working.
  const now = new Date().toISOString();
  const optimistic: AssistantMessage = { messageId: `pending-${now}`, chatId: chatId.value, role: 'user', text, status: 'done', steps: [], createdAt: now, updatedAt: now };
  messages.value.push(optimistic);
  if (chat.value) chat.value.status = 'running';
  await nextTick(() => { if (list.value) list.value.scrollTop = list.value.scrollHeight; });
  try {
    await api(`/group-chats/${chatId.value}/messages`, {
      method: 'POST',
      quiet: true,
      body: { text, mode: mode.value, respondentIds: respondents.value.length ? respondents.value : undefined },
    });
    await loadChat();
    startPolling();
  } catch (err) {
    messages.value = messages.value.filter((m) => m.messageId !== optimistic.messageId);
    if (chat.value) chat.value.status = 'idle';
    input.value = text;
    toastError(err);
  } finally {
    sending.value = false;
  }
}
function onEnter(e: KeyboardEvent) {
  if (mentionMatches.value.length) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = mentionMatches.value.length;
      mentionIndex.value = (mentionIndex.value + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      pickMention(mentionMatches.value[mentionIndex.value]!);
      return;
    }
    if (e.key === 'Escape') {
      mentionQuery.value = null;
      return;
    }
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    send();
  }
}

async function stop() {
  try {
    await api(`/group-chats/${chatId.value}/stop`, { method: 'POST' });
    await loadChat();
  } catch (err) {
    toastError(err);
  }
}
async function retry() {
  try {
    await api(`/group-chats/${chatId.value}/retry`, { method: 'POST' });
    await loadChat();
    startPolling();
  } catch (err) {
    toastError(err);
  }
}
async function decide(approve: boolean) {
  try {
    await api(`/group-chats/${chatId.value}/decision`, { method: 'POST', body: { approve, confirmWord: confirmWord.value || undefined } });
    confirmWord.value = '';
    await loadChat();
    startPolling();
  } catch (err) {
    toastError(err);
  }
}

watch(
  chatId,
  async (id) => {
    stopPolling();
    respondents.value = [];
    if (!id) {
      await loadList();
      return;
    }
    if (!groups.value.length) void loadList();
    loadingChat.value = true;
    await loadChat();
    if (chat.value?.status === 'running') startPolling();
  },
  { immediate: true },
);
watch(
  () => [chat.value?.chatId, chat.value?.status, chat.value?.title] as const,
  () => {
    const c = chat.value;
    if (!c) return;
    const g = groups.value.find((x) => x.chatId === c.chatId);
    if (g) Object.assign(g, { status: c.status, title: c.title, updatedAt: c.updatedAt });
    else void loadList();
  },
);
onBeforeUnmount(stopPolling);
</script>


<template>
  <div class="p-4 lg:p-6 max-w-[1480px] mx-auto">
    <div class="gc-layout">
      <!-- ================================================================ groups rail (always beside the chat) -->
      <aside class="gc-rail card" :class="chatId ? 'hidden lg:flex' : 'flex'" aria-label="Your groups">
        <div class="p-3 border-b border-line">
          <button type="button" class="gc-new w-full" :aria-current="!chatId ? 'page' : undefined" @click="newGroup"><Plus class="size-4" />Start a new group</button>
        </div>
        <div class="flex-1 min-h-0 overflow-y-auto p-2">
          <h2 class="section-label px-2 pt-2">Your groups</h2>
          <Skeleton v-if="loadingList && !groups.length" kind="list" :rows="3" />
          <p v-else-if="!groups.length" class="px-2 pb-2 text-[12.5px] text-subtle">No groups yet. Start one to put 2 to 4 AI employees in one room.</p>
          <ul v-else class="space-y-0.5">
            <li v-for="g in groups" :key="g.chatId" class="gc-group relative" :class="{ 'is-active': g.chatId === chatId }">
              <form v-if="renamingId === g.chatId && renameWhere === 'rail'" class="flex items-center gap-1 px-2 py-2" @submit.prevent="saveRename">
                <input id="gc-rename-rail" v-model="renameText" class="input h-8 flex-1 min-w-0 text-[13px]" maxlength="80" aria-label="Group name" :disabled="renaming" @keydown.esc.prevent="cancelRename" @blur="saveRename" />
                <button type="submit" class="btn-icon size-7 rounded-lg text-ok" title="Save name" aria-label="Save name" @mousedown.prevent><Check class="size-3.5" /></button>
                <button type="button" class="btn-icon size-7 rounded-lg text-subtle" title="Cancel" aria-label="Cancel renaming" @mousedown.prevent @click="cancelRename"><X class="size-3.5" /></button>
              </form>
              <template v-else>
                <RouterLink :to="`/ai-group/${g.chatId}`" class="block rounded-xl pl-3 pr-[68px] py-2.5" :aria-current="g.chatId === chatId ? 'page' : undefined">
                  <span class="block text-[13px] font-semibold truncate">{{ g.title }}</span>
                  <span class="flex items-center gap-1.5 text-[12px] mt-0.5" :class="railLine(g).cls">
                    <span v-if="railLine(g).dot" class="size-1.5 rounded-full shrink-0" :class="railLine(g).dot" />{{ railLine(g).text }}
                  </span>
                </RouterLink>
                <div class="gc-acts absolute right-1.5 top-2 flex items-center gap-0.5">
                  <button type="button" class="btn-icon size-7 rounded-lg text-subtle hover:text-ink hover:bg-surface-2" :title="`Rename “${g.title}”`" :aria-label="`Rename ${g.title}`" @click="beginRename(g, 'rail')"><Pencil class="size-3.5" /></button>
                  <button type="button" class="btn-icon size-7 rounded-lg text-subtle hover:text-bad hover:bg-bad-soft" :title="`Delete “${g.title}”`" :aria-label="`Delete ${g.title}`" @click="removeGroup(g)"><Trash2 class="size-3.5" /></button>
                </div>
              </template>
            </li>
          </ul>
        </div>
      </aside>

      <!-- ================================================================ start a new group -->
      <div v-if="!chatId" class="min-w-0">
        <PageHero compact title="AI Group Chat" subtitle="Put 2 to 4 AI employees in one room — Claude, ChatGPT and Gemini can discuss, disagree and agree on a plan together." />
        <Skeleton v-if="loadingList && !agents.length" kind="cards" :rows="3" />
        <div v-else-if="agents.length < 2" class="card">
          <EmptyState :icon="Users" title="Not enough AI employees yet" text="An Admin needs to switch on at least 2 AI employees, each connected to an AI provider, before a group chat can start." />
        </div>
        <section v-else ref="newForm" class="card overflow-hidden gc-form" :class="{ 'is-flash': flashForm }">
          <div class="px-5 pt-5 pb-4 border-b border-line flex flex-wrap items-end gap-4 justify-between">
            <div>
              <h2 class="text-[15px] font-semibold flex items-center gap-2"><Plus class="size-4 text-brand" />Start a new group</h2>
              <p class="text-[12.5px] text-subtle mt-1">Tip: mix different AIs (e.g. one Claude, one ChatGPT, one Gemini) for a livelier discussion.</p>
            </div>
            <input ref="nameInput" v-model="title" class="input max-w-[280px]" placeholder="Group name (optional)" maxlength="80" aria-label="Group name (optional)" />
          </div>
          <div class="p-5 grid sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <button
              v-for="a in agents"
              :key="a.agentId"
              type="button"
              class="pick relative flex items-center gap-3 p-3 rounded-xl border text-left transition-all"
              :class="picked.includes(a.agentId) ? 'is-picked' : 'border-line hover:border-line-strong hover:bg-surface-2'"
              :style="{ '--accent': accentOf(a.color) }"
              :disabled="!picked.includes(a.agentId) && picked.length >= 4"
              @click="togglePicked(a.agentId)"
            >
              <AgentAvatar :avatar="a.avatar" :color="a.color" :size="40" />
              <span class="min-w-0 flex-1">
                <span class="block text-[13.5px] font-semibold truncate">{{ a.name }}</span>
                <span v-if="a.title" class="block text-[11.5px] text-subtle truncate">{{ a.title }}</span>
                <span class="mt-1 inline-flex" :class="providerClass(a)">{{ providerShort(a) }}</span>
              </span>
              <span class="check grid place-items-center size-5 rounded-full border shrink-0"><Check class="size-3" /></span>
            </button>
          </div>
          <div class="px-5 py-4 border-t border-line bg-surface-2/60 flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center gap-3">
              <div v-if="picked.length" class="flex -space-x-2">
                <span v-for="id in picked" :key="id" class="rounded-full ring-2 ring-surface"><AgentAvatar :avatar="agents.find((x) => x.agentId === id)?.avatar ?? '🤖'" :color="agents.find((x) => x.agentId === id)?.color" :size="28" /></span>
              </div>
              <span class="text-[12.5px] text-subtle">{{ picked.length }} of 4 chosen<span v-if="picked.length < 2"> · pick at least 2</span></span>
            </div>
            <button class="btn-primary" :disabled="picked.length < 2 || starting" @click="start"><MessagesSquare class="size-4" />Start group chat</button>
          </div>
        </section>
      </div>

      <!-- ================================================================ the live thread -->
      <div v-else class="gc-shell min-w-0">
      <!-- chat column -->
      <section class="card gc-main overflow-hidden">
        <header class="wb-hero flex items-center gap-3 px-4 py-3">
          <button class="btn-icon size-8 rounded-lg lg:hidden" title="All groups" aria-label="All groups" @click="router.push('/ai-group')"><ArrowLeft class="size-4" /></button>
          <div class="flex -space-x-2 shrink-0">
            <span v-for="a in roster" :key="a.agentId" class="rounded-full ring-2 ring-surface"><AgentAvatar :avatar="a.avatar" :color="a.color" :size="30" :muted="a.status !== 'active'" /></span>
          </div>
          <div class="min-w-0 flex-1">
            <form v-if="chat && renamingId === chat.chatId && renameWhere === 'header'" class="flex items-center gap-1 max-w-[360px]" @submit.prevent="saveRename">
              <input id="gc-rename-header" v-model="renameText" class="input h-8 flex-1 min-w-0 text-[14px]" maxlength="80" aria-label="Group name" :disabled="renaming" @keydown.esc.prevent="cancelRename" @blur="saveRename" />
              <button type="submit" class="btn-icon size-7 rounded-lg" title="Save name" aria-label="Save name" @mousedown.prevent><Check class="size-3.5" /></button>
              <button type="button" class="btn-icon size-7 rounded-lg" title="Cancel" aria-label="Cancel renaming" @mousedown.prevent @click="cancelRename"><X class="size-3.5" /></button>
            </form>
            <div v-else class="flex items-center gap-1 min-w-0">
              <h1 class="text-[15px] font-semibold truncate">{{ chat?.title ?? 'AI Group Chat' }}</h1>
              <button v-if="chat" type="button" class="btn-icon size-7 rounded-lg shrink-0 opacity-80 hover:opacity-100" title="Rename this group" aria-label="Rename this group" @click="beginRename(chat, 'header')"><Pencil class="size-3.5" /></button>
            </div>
            <div class="text-[11.5px] text-subtle truncate">{{ roster.map((a) => `${a.name} (${providerShort(a)})`).join(' · ') }}</div>
          </div>
          <span v-if="chat" class="pill" :class="statusInfo.cls"><span class="size-1.5 rounded-full" :class="statusInfo.dot" />{{ statusInfo.text }}</span>
          <button v-if="chat?.status === 'running'" class="btn-secondary h-8" @click="stop"><Square class="size-3.5" />Stop</button>
          <button v-if="chat" class="btn-icon size-8 rounded-lg text-subtle hover:text-bad hover:bg-bad-soft" title="Delete this group chat" aria-label="Delete this group chat" @click="removeGroup(chat)"><Trash2 class="size-4" /></button>
        </header>

        <div ref="list" class="gc-log flex-1 overflow-y-auto px-4 lg:px-6 py-5">
          <Skeleton v-if="loadingChat" kind="cards" :rows="4" />

          <!-- empty thread: a friendly start -->
          <div v-else-if="!messages.length" class="h-full grid place-items-center">
            <div class="text-center max-w-[460px] animate-pop">
              <div class="flex justify-center -space-x-3 mb-4">
                <span v-for="a in roster" :key="a.agentId" class="rounded-full ring-4 ring-surface"><AgentAvatar :avatar="a.avatar" :color="a.color" :size="52" /></span>
              </div>
              <h2 class="text-[17px] font-semibold">Start the discussion</h2>
              <p class="text-[13px] text-subtle mt-1.5">Ask anything. Everyone answers in turn and reacts to each other. Type <b class="text-ink">@Name</b> to ask just one of them.</p>
              <div class="mt-5 grid gap-2">
                <button v-for="t in SUGGESTIONS" :key="t" class="suggest" @click="useSuggestion(t)"><Sparkles class="size-3.5 text-brand shrink-0" />{{ t }}</button>
              </div>
            </div>
          </div>

          <template v-for="(m, i) in messages" :key="m.messageId">
            <!-- the person -->
            <div v-if="m.role === 'user'" class="flex justify-end mt-5 first:mt-0 animate-pop">
              <div class="max-w-[78%]">
                <div class="text-[11px] text-subtle text-right mb-1">You · {{ timeOf(m.createdAt) }}</div>
                <div class="bubble-me md" v-html="richText(m.text, roster)" />
              </div>
            </div>

            <!-- an AI employee -->
            <div v-else class="flex gap-3 animate-pop" :class="sameSpeakerAsBefore(i) ? 'mt-1.5' : 'mt-5 first:mt-0'">
              <div class="w-9 shrink-0">
                <AgentAvatar v-if="!sameSpeakerAsBefore(i)" :avatar="rosterFor(m.agentId)?.avatar ?? '🤖'" :color="rosterFor(m.agentId)?.color ?? 'brand'" :size="36" :muted="m.status === 'error'" />
              </div>
              <div class="min-w-0 max-w-[82%]">
                <div v-if="!sameSpeakerAsBefore(i)" class="flex flex-wrap items-center gap-1.5 mb-1">
                  <span class="text-[13px] font-semibold" :style="{ color: accentOf(rosterFor(m.agentId)?.color) }">{{ rosterFor(m.agentId)?.name ?? 'AI employee' }}</span>
                  <span :class="providerClass(rosterFor(m.agentId))">{{ providerShort(rosterFor(m.agentId)) }}</span>
                  <span class="text-[11px] text-subtle">{{ timeOf(m.createdAt) }}</span>
                </div>

                <div v-if="m.kind === 'plan' && m.status !== 'waiting_approval'" class="plan-tag"><ClipboardCheck class="size-3.5" />Agreed plan from the group</div>
                <div
                  v-if="m.status !== 'waiting_approval'"
                  class="bubble-ai md"
                  :class="[m.status === 'error' ? 'is-error' : m.status === 'stopped' ? 'opacity-70' : '', m.kind === 'plan' ? 'is-plan' : '']"
                  :style="{ '--accent': accentOf(rosterFor(m.agentId)?.color) }"
                  v-html="richText(m.text, roster)"
                />
                <WorkflowDetailsCard v-if="m.form && chatId" :chat-id="chatId" :message-id="m.messageId" :form="m.form" @built="loadChat(false)" />
                <div v-if="m.links?.length && !m.form && m.status !== 'waiting_approval'" class="flex flex-wrap gap-2 mt-2">
                  <RouterLink v-for="l in m.links" :key="l.url" :to="l.url" class="open-link"><span class="truncate">{{ l.label }}</span><ArrowRight class="size-3.5 shrink-0" /></RouterLink>
                </div>

                <!-- an action waiting for approval -->
                <div v-else-if="m.pending" class="rounded-2xl border p-4 shadow-[var(--shadow-card)]" :class="m.pending.level === 4 ? 'border-bad/50 bg-bad-soft' : 'border-warn/60 bg-warn-soft'">
                  <div class="flex flex-wrap items-center gap-2 font-semibold text-[13.5px]">
                    <ShieldQuestion class="size-4" :class="m.pending.level === 4 ? 'text-bad' : 'text-warn'" />
                    <template v-if="m.kind === 'plan'">The group agreed — {{ rosterFor(m.agentId)?.name ?? 'the lead' }} needs your OK to start</template>
                    <template v-else>{{ rosterFor(m.agentId)?.name ?? 'This AI employee' }} needs {{ m.pending.level === 4 ? 'approval for a critical action' : 'your OK' }}</template>
                    <RiskBadge v-if="m.pending.level" :level="m.pending.level" />
                  </div>
                  <div v-if="m.text" class="md text-[13px] mt-2 leading-relaxed" v-html="richText(m.text, roster)" />
                  <div class="mt-2.5 rounded-lg bg-surface/70 border border-line px-3 py-2 text-[12.5px]">
                    <div class="text-[11px] font-semibold uppercase tracking-wide text-subtle mb-0.5">What will happen</div>
                    {{ m.pending.details }}
                  </div>
                  <p v-if="m.pending.expiresAt" class="text-[11.5px] text-subtle mt-1.5">Expires {{ new Date(m.pending.expiresAt).toLocaleString() }} — after that nothing is done.</p>
                  <div v-if="m.messageId === last?.messageId" class="mt-3">
                    <template v-if="m.pending.level === 4">
                      <p class="text-[12px] text-muted mb-2">Only an Admin or a named approver can approve this. If that's you, type <b>APPROVE</b>. Otherwise it waits in the Approval Center.</p>
                      <input v-model="confirmWord" class="input h-8 max-w-[200px] mb-2" placeholder="APPROVE" autocomplete="off" />
                    </template>
                    <div class="flex flex-wrap items-center gap-2">
                      <button class="btn-primary h-8" :disabled="m.pending.level === 4 && confirmWord.trim().toUpperCase() !== 'APPROVE'" @click="decide(true)"><Check class="size-4" />{{ m.kind === 'plan' ? 'Approve & start' : 'Approve' }}</button>
                      <button class="btn-secondary h-8" @click="decide(false)">Don't do it</button>
                      <span class="text-[11.5px] text-subtle">Or type a message to change the plan.</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </template>

          <!-- the group is thinking -->
          <div v-if="chat?.status === 'running'" class="flex items-center gap-3 mt-5 animate-pop">
            <div class="flex -space-x-2 w-9 shrink-0">
              <span v-for="a in talking.slice(0, 3)" :key="a.agentId" class="rounded-full ring-2 ring-surface"><AgentAvatar :avatar="a.avatar" :color="a.color" :size="24" working /></span>
            </div>
            <div class="bubble-ai inline-flex items-center gap-2 py-2.5 ml-3"><span class="dots text-brand"><span /><span /><span /></span><span class="text-[12.5px] text-subtle">The group is talking…</span></div>
          </div>
          <div v-if="chat?.status === 'waiting'" class="text-[12.5px] text-warn mt-4 pl-12">Waiting for your decision above.</div>
          <div v-if="canRetry" class="mt-2 pl-12">
            <button class="btn-ghost h-7 px-2 text-[12px]" @click="retry"><RotateCcw class="size-3.5" />Try that reply again</button>
          </div>
        </div>

        <!-- composer -->
        <footer class="px-4 lg:px-6 pb-4 pt-2 shrink-0">
          <div class="composer relative" :class="chat?.status !== 'idle' ? 'opacity-70' : ''">
            <!-- @mention picker -->
            <div v-if="mentionMatches.length" class="absolute left-3 bottom-full mb-2 w-[260px] card shadow-[var(--shadow-pop)] p-1 z-10 animate-pop">
              <div class="text-[11px] text-subtle px-2 pt-1 pb-1.5">Ask one AI</div>
              <button
                v-for="(a, k) in mentionMatches"
                :key="a.agentId"
                type="button"
                class="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg text-left"
                :class="k === mentionIndex ? 'bg-brand-soft' : 'hover:bg-surface-2'"
                @mousedown.prevent="pickMention(a)"
              >
                <AgentAvatar :avatar="a.avatar" :color="a.color" :size="24" />
                <span class="flex-1 min-w-0 text-[13px] font-medium truncate">{{ a.name }}</span>
                <span :class="providerClass(a)">{{ providerShort(a) }}</span>
              </button>
            </div>

            <textarea
              ref="box"
              v-model="input"
              rows="1"
              :placeholder="chat?.status === 'idle' ? `Message ${toLabel}…  (type @ to ask one AI)` : 'Wait for the group to finish, or press Stop…'"
              class="w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-[14px] leading-relaxed outline-none placeholder:text-subtle"
              :disabled="chat?.status !== 'idle'"
              @keydown="onEnter"
              @input="onInput"
              @click="onInput"
            />
            <div class="flex flex-wrap items-center gap-2 px-2.5 pb-2.5">
              <div class="seg" role="radiogroup" aria-label="How should they answer?">
                <button type="button" :class="mode === 'discussion' ? 'on' : ''" title="They reply to you and to each other, for up to 3 rounds" @click="mode = 'discussion'"><MessagesSquare class="size-3.5" />Discuss</button>
                <button type="button" :class="mode === 'individual' ? 'on' : ''" title="Each answers once, without seeing the others — to compare" @click="mode = 'individual'"><Scale class="size-3.5" />Compare</button>
              </div>
              <span class="text-[11.5px] text-subtle hidden sm:inline">To: <b class="font-medium text-muted">{{ respondents.length ? toLabel : 'Everyone' }}</b></span>
              <button class="send ml-auto" :disabled="!input.trim() || sending || chat?.status !== 'idle'" title="Send (Enter)" @click="send"><Send class="size-4" /></button>
            </div>
          </div>
        </footer>
      </section>

      <!-- members panel -->
      <aside class="gc-side space-y-3">
        <div class="card p-4">
          <div class="flex items-center justify-between mb-3">
            <h2 class="section-label !mb-0">In this group</h2>
            <button v-if="respondents.length" class="text-[11.5px] text-brand font-medium hover:underline" @click="respondents = []">Everyone</button>
          </div>
          <div class="space-y-2">
            <button
              v-for="a in roster"
              :key="a.agentId"
              type="button"
              class="member w-full flex items-center gap-3 p-2.5 rounded-xl border text-left transition-all"
              :class="[a.status !== 'active' ? 'opacity-50 cursor-not-allowed' : '', respondents.includes(a.agentId) ? 'is-on' : 'border-line hover:bg-surface-2']"
              :style="{ '--accent': accentOf(a.color) }"
              :disabled="a.status !== 'active'"
              :title="respondents.includes(a.agentId) ? 'Click to stop sending only to them' : 'Click to send the next message only to them (click more to add)'"
              @click="toggleRespondent(a.agentId)"
            >
              <AgentAvatar :avatar="a.avatar" :color="a.color" :size="36" :working="chat?.status === 'running' && talking.some((t) => t.agentId === a.agentId)" :muted="a.status !== 'active'" />
              <span class="min-w-0 flex-1">
                <span class="block text-[13px] font-semibold truncate">{{ a.name }}</span>
                <span class="flex items-center gap-1.5 mt-0.5 min-w-0">
                  <span :class="providerClass(a)">{{ providerShort(a) }}</span>
                  <span v-if="modelOf(a)" class="text-[11px] text-subtle truncate">{{ modelOf(a) }}</span>
                </span>
              </span>
              <span v-if="respondents.includes(a.agentId)" class="text-[10.5px] font-semibold uppercase tracking-wide" :style="{ color: accentOf(a.color) }">Asked</span>
              <span v-else-if="a.status !== 'active'" class="text-[11px] text-subtle">Off</span>
            </button>
          </div>
          <p class="text-[11.5px] text-subtle mt-3 leading-relaxed">Click a member to ask only them. With nobody picked, everyone answers.</p>
        </div>

        <div class="card p-4 text-[12px] text-muted leading-relaxed space-y-1.5">
          <div class="flex items-center gap-1.5 font-semibold text-ink text-[12.5px]"><Sparkles class="size-3.5 text-brand" />Tips</div>
          <p><b class="text-ink">Discuss</b>: they talk it over first (nobody builds anything), then one sends you the agreed plan to approve.</p>
          <p><b class="text-ink">Compare</b>: each answers once on their own, side by side.</p>
          <p>When one writes <b class="text-ink">@Name</b>, that colleague joins in.</p>
          <p>Ask one AI with <b class="text-ink">@Name</b> to skip the discussion.</p>
          <p>Nothing is created, sent or run until you press <b class="text-ink">Approve</b>.</p>
        </div>
      </aside>
      </div>
    </div>
  </div>
</template>

<style scoped>
.section-label { font-size: 11.5px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.06em; color: var(--color-subtle); margin-bottom: 10px; }
.pill { display: inline-flex; align-items: center; gap: 6px; height: 24px; padding: 0 10px; border-radius: 9999px; font-size: 11.5px; font-weight: 600; white-space: nowrap; }

/* provider badges */
.prov { display: inline-flex; align-items: center; height: 18px; padding: 0 7px; border-radius: 9999px; font-size: 10.5px; font-weight: 600; letter-spacing: 0.01em; white-space: nowrap; border: 1px solid transparent; }
.prov-claude { background: #fbeee6; color: #b4532a; border-color: #f1d5c4; }
.prov-openai { background: #e5f4ee; color: #127a55; border-color: #c6e6d8; }
.prov-gemini { background: #e8eefc; color: #2f5fd0; border-color: #cfdbf7; }
.prov-none { background: var(--color-warn-soft); color: var(--color-warn); }
:global(.dark) .prov-claude { background: #3a2419; color: #f0a37c; border-color: #4d2f20; }
:global(.dark) .prov-openai { background: #14302a; color: #6fd3aa; border-color: #1d4339; }
:global(.dark) .prov-gemini { background: #1a2647; color: #92b0ff; border-color: #263763; }

/* new-group picker */
.pick .check { border-color: var(--color-line-strong); color: transparent; background: var(--color-surface); }
.pick.is-picked { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 7%, var(--color-surface)); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 14%, transparent); }
.pick.is-picked .check { background: var(--accent); border-color: var(--accent); color: #fff; }
.pick:disabled { opacity: 0.45; cursor: not-allowed; }

/* page layout: groups rail + main */
.gc-layout { display: grid; gap: 16px; grid-template-columns: minmax(0, 1fr); align-items: start; }
@media (min-width: 1024px) { .gc-layout { grid-template-columns: 260px minmax(0, 1fr); } }
.gc-rail { flex-direction: column; overflow: hidden; }
@media (min-width: 1024px) { .gc-rail { position: sticky; top: 1.5rem; height: calc(100dvh - 3rem); } }
.gc-new { display: flex; align-items: center; justify-content: center; gap: 8px; height: 40px; border-radius: 12px; font-size: 13px; font-weight: 600; color: #fff;
  background: linear-gradient(135deg, #2a4a9a, #13234a); box-shadow: 0 8px 18px -10px rgb(19 35 74 / 0.9); transition: transform 0.15s, box-shadow 0.15s; }
.gc-new:hover { transform: translateY(-1px); box-shadow: 0 10px 22px -10px rgb(19 35 74 / 1); }
.gc-new:focus-visible { outline: 2px solid var(--color-brand); outline-offset: 2px; }
.gc-new[aria-current='page'] { box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-brand) 25%, transparent); }
.gc-group > a { transition: background 0.15s; }
.gc-group > a:hover { background: var(--color-surface-2); }
.gc-group > a:focus-visible { outline: 2px solid var(--color-brand); outline-offset: -2px; }
.gc-group.is-active > a { background: var(--color-brand-soft); box-shadow: inset 3px 0 0 var(--color-brand); }
.gc-group .gc-acts { opacity: 0.45; transition: opacity 0.15s; }
.gc-group:hover .gc-acts, .gc-group .gc-acts:focus-within, .gc-group.is-active .gc-acts { opacity: 1; }
@media (hover: none) { .gc-group .gc-acts { opacity: 1; } }
.gc-form { transition: box-shadow 0.3s; }
.gc-form.is-flash { box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-brand) 35%, transparent); }

/* thread layout */
.gc-shell { display: grid; gap: 16px; grid-template-columns: minmax(0, 1fr); }
.gc-main { display: flex; flex-direction: column; height: calc(100dvh - 2rem); min-height: 480px; }
@media (min-width: 1024px) { .gc-main { height: calc(100dvh - 3rem); } }
.gc-side { display: none; }
@media (min-width: 1280px) {
  .gc-shell { grid-template-columns: minmax(0, 1fr) 270px; }
  .gc-side { display: block; }
}
.gc-log { background: linear-gradient(180deg, var(--color-surface) 0%, color-mix(in srgb, var(--color-surface-2) 55%, var(--color-surface)) 100%); }

/* bubbles */
.bubble-me { background: var(--color-brand); color: #fff; border-radius: 18px 18px 6px 18px; padding: 10px 14px; font-size: 13.5px; line-height: 1.55; box-shadow: 0 6px 16px -10px var(--color-brand); }
.bubble-me :deep(a) { color: #fff; text-decoration: underline; }
.bubble-me :deep(.mention) { background: rgb(255 255 255 / 0.2); color: #fff; }
.bubble-ai { background: var(--color-surface); border: 1px solid var(--color-line); border-left: 3px solid var(--accent, var(--color-brand)); border-radius: 6px 18px 18px 18px; padding: 10px 14px; font-size: 13.5px; line-height: 1.6; box-shadow: var(--shadow-card); }
.bubble-ai.is-error { background: var(--color-bad-soft); color: var(--color-bad); border-color: color-mix(in srgb, var(--color-bad) 30%, transparent); border-left-color: var(--color-bad); }
.md :deep(p) { margin: 0; }
.md :deep(p + p), .md :deep(ul), .md :deep(ol) { margin-top: 6px; }
.md :deep(ul) { padding-left: 18px; list-style: disc; }
.md :deep(ol) { padding-left: 18px; list-style: decimal; }
.md :deep(li + li) { margin-top: 2px; }
:deep(.mention) { display: inline-block; padding: 0 6px; border-radius: 6px; font-weight: 600; background: color-mix(in srgb, var(--m) 13%, transparent); color: var(--m); }

/* empty-state suggestions */
.suggest { display: flex; align-items: center; gap: 8px; text-align: left; width: 100%; padding: 10px 14px; border-radius: 12px; border: 1px solid var(--color-line); background: var(--color-surface); font-size: 13px; color: var(--color-ink); transition: all 0.15s; }
.suggest:hover { border-color: var(--color-brand); background: var(--color-brand-soft); transform: translateY(-1px); }

/* composer */
.composer { border: 1px solid var(--color-line-strong); border-radius: 18px; background: var(--color-surface); box-shadow: var(--shadow-card); transition: border-color 0.15s, box-shadow 0.15s; }
.composer:focus-within { border-color: var(--color-brand); box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-brand) 15%, transparent); }
.seg { display: inline-flex; padding: 2px; border-radius: 10px; background: var(--color-surface-2); border: 1px solid var(--color-line); }
.seg button { display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 10px; border-radius: 8px; font-size: 12px; font-weight: 500; color: var(--color-muted); transition: all 0.15s; }
.seg button.on { background: var(--color-surface); color: var(--color-brand); box-shadow: var(--shadow-card); }
.send { display: grid; place-items: center; width: 36px; height: 36px; border-radius: 12px; background: var(--color-brand); color: #fff; transition: transform 0.15s, opacity 0.15s; }
.send:not(:disabled):hover { transform: translateY(-1px); background: var(--color-brand-hover); }
.send:disabled { opacity: 0.35; cursor: not-allowed; }

/* members */
.plan-tag { display: inline-flex; align-items: center; gap: 5px; margin-bottom: 6px; padding: 2px 9px; border-radius: 9999px; font-size: 11px; font-weight: 600; background: var(--color-ok-soft); color: var(--color-ok); }
.bubble-ai.is-plan { border-color: color-mix(in srgb, var(--color-ok) 35%, var(--color-line)); border-left-color: var(--color-ok); background: color-mix(in srgb, var(--color-ok) 5%, var(--color-surface)); }
.open-link { display: inline-flex; align-items: center; gap: 6px; max-width: 100%; height: 34px; padding: 0 14px; border-radius: 10px; background: var(--color-brand); color: #fff; font-size: 13px; font-weight: 600; box-shadow: 0 6px 16px -10px var(--color-brand); transition: transform 0.15s, background 0.15s; }
.open-link:hover { background: var(--color-brand-hover); transform: translateY(-1px); }
.group-card .del { opacity: 0; transition: opacity 0.15s; }
.group-card:hover .del, .group-card:focus-within .del { opacity: 1; }
@media (hover: none) { .group-card .del { opacity: 1; } }
.member.is-on { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 8%, var(--color-surface)); }
</style>
