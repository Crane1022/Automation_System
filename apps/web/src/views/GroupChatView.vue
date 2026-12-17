<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Check, MessageSquare, RotateCcw, Send, ShieldQuestion, Square, Users } from '@lucide/vue';
import { AI_SERVICE_INFO, type AgentSummary, type AssistantChat, type AssistantMessage, type GroupChatMode } from '@widebed/shared';
import PageHeader from '@/components/ui/PageHeader.vue';
import PageHero from '@/components/ui/PageHero.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import AgentAvatar from '@/components/ai/AgentAvatar.vue';
import RiskBadge from '@/components/ai/RiskBadge.vue';
import { api } from '@/lib/api';
import { toastError } from '@/lib/toast';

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

function togglePicked(id: string) {
  const i = picked.value.indexOf(id);
  if (i >= 0) picked.value.splice(i, 1);
  else if (picked.value.length < 4) picked.value.push(id);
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
  sending.value = true;
  try {
    await api(`/group-chats/${chatId.value}/messages`, {
      method: 'POST',
      body: { text, mode: mode.value, respondentIds: respondents.value.length ? respondents.value : undefined },
    });
    await loadChat();
    startPolling();
  } catch (err) {
    toastError(err);
  } finally {
    sending.value = false;
  }
}
function onEnter(e: KeyboardEvent) {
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
    loadingChat.value = true;
    await loadChat();
    if (chat.value?.status === 'running') startPolling();
  },
  { immediate: true },
);
onBeforeUnmount(stopPolling);
</script>

<template>
  <div class="p-6 lg:p-8 max-w-[900px] mx-auto">
    <template v-if="!chatId">
      <PageHero title="AI Group Chat" subtitle="Pick 2 to 4 AI employees to share one thread — they reply to you and to each other." />

      <div v-if="groups.length" class="mb-6 space-y-2">
        <div class="text-[12px] font-semibold uppercase tracking-[0.06em] text-subtle mb-1">Your groups</div>
        <button v-for="g in groups" :key="g.chatId" class="card w-full text-left p-3 flex items-center gap-2 hover:bg-surface-2 transition-colors" @click="router.push(`/ai-group/${g.chatId}`)">
          <Users class="size-4 text-subtle shrink-0" />
          <span class="flex-1 truncate text-[13px] font-medium">{{ g.title }}</span>
          <span v-if="g.status === 'running'" class="chip">talking…</span>
          <span v-else-if="g.status === 'waiting'" class="chip">waiting for you</span>
        </button>
      </div>

      <Skeleton v-if="loadingList" kind="cards" :rows="3" />
      <div v-else-if="agents.length < 2" class="card">
        <EmptyState :icon="Users" title="Not enough AI employees yet" text="An Admin needs to switch on at least 2 AI employees, each connected to an AI provider, before a group chat can start." />
      </div>
      <div v-else class="card p-4 space-y-4">
        <div class="text-[13px] font-medium">Start a new group</div>
        <input v-model="title" class="input" placeholder="Group name (optional)" maxlength="80" />
        <div class="grid sm:grid-cols-2 gap-2">
          <button
            v-for="a in agents"
            :key="a.agentId"
            class="flex items-center gap-2.5 p-2.5 rounded-lg border text-left transition-colors"
            :class="picked.includes(a.agentId) ? 'border-brand bg-brand-soft' : 'border-line hover:bg-surface-2'"
            @click="togglePicked(a.agentId)"
          >
            <AgentAvatar :avatar="a.avatar" :color="a.color" :size="32" />
            <span class="min-w-0 flex-1">
              <span class="block text-[13px] font-medium truncate">{{ a.name }}</span>
              <span class="block text-[11.5px] truncate" :class="a.aiService ? 'text-subtle' : 'text-warn'">{{ providerLabel(a) }}</span>
            </span>
          </button>
        </div>
        <p class="text-[12px] text-subtle">{{ picked.length }} of up to 4 chosen (at least 2 needed).</p>
        <button class="btn-primary" :disabled="picked.length < 2 || starting" @click="start">Start group chat</button>
      </div>
    </template>

    <template v-else>
      <PageHeader :title="chat?.title ?? 'AI Group Chat'">
        <template #below>
          <div class="flex flex-wrap items-center gap-1.5 mt-1.5">
            <span v-for="a in roster" :key="a.agentId" class="chip text-[11px] h-5" :class="a.status !== 'active' ? 'opacity-60' : ''">{{ a.name }} · {{ providerLabel(a) }}</span>
          </div>
        </template>
        <button v-if="chat?.status === 'running'" class="btn-secondary" @click="stop"><Square class="size-3.5" />Stop</button>
        <button class="btn-secondary" @click="router.push('/ai-group')">All groups</button>
      </PageHeader>

      <div class="card flex flex-col h-[65vh]">
        <div ref="list" class="flex-1 overflow-y-auto p-4 space-y-3">
          <Skeleton v-if="loadingChat" kind="cards" :rows="4" />
          <template v-for="m in messages" :key="m.messageId">
            <div v-if="m.role === 'user'" class="flex justify-end">
              <div class="max-w-[80%] rounded-xl rounded-br-sm bg-brand text-white px-3 py-2 text-[13px] whitespace-pre-wrap">{{ m.text }}</div>
            </div>
            <div v-else class="flex justify-start gap-2">
              <AgentAvatar :avatar="rosterFor(m.agentId)?.avatar ?? '🤖'" :color="rosterFor(m.agentId)?.color ?? 'brand'" :size="28" :muted="m.status === 'error'" />
              <div class="max-w-[78%] min-w-0 space-y-0.5">
                <div class="text-[11.5px] font-medium text-subtle flex items-center gap-1.5">
                  {{ rosterFor(m.agentId)?.name ?? 'AI employee' }}
                  <span v-if="rosterFor(m.agentId)" class="text-subtle font-normal">· {{ providerLabel(rosterFor(m.agentId)!) }}</span>
                </div>

                <div v-if="m.status !== 'waiting_approval'" class="rounded-xl rounded-bl-sm px-3 py-2 text-[13px] whitespace-pre-wrap" :class="m.status === 'error' ? 'bg-bad-soft text-bad' : 'bg-surface-2'">
                  {{ m.text }}
                </div>

                <!-- structured action proposal -->
                <div v-else-if="m.pending" class="animate-pop rounded-xl border p-4" :class="m.pending.level === 4 ? 'border-bad/50 bg-bad-soft' : 'border-warn bg-warn-soft'">
                  <div class="flex flex-wrap items-center gap-2 font-medium text-[13.5px]">
                    <ShieldQuestion class="size-4" :class="m.pending.level === 4 ? 'text-bad' : 'text-warn'" />
                    {{ rosterFor(m.agentId)?.name ?? 'This AI employee' }} needs {{ m.pending.level === 4 ? 'approval for a critical action' : 'your OK' }}
                    <RiskBadge v-if="m.pending.level" :level="m.pending.level" />
                  </div>
                  <p class="text-[13px] mt-1.5">{{ m.pending.details }}</p>
                  <p v-if="m.pending.expiresAt" class="text-[11.5px] text-subtle mt-1">Expires {{ new Date(m.pending.expiresAt).toLocaleString() }} — after that nothing is done.</p>
                  <div v-if="m.messageId === last?.messageId" class="mt-3">
                    <template v-if="m.pending.level === 4">
                      <p class="text-[12px] text-muted mb-2">Only an Admin or a named approver can approve this. If that's you, type <b>APPROVE</b>. Otherwise it waits in the Approval Center.</p>
                      <input v-model="confirmWord" class="input h-8 max-w-[200px] mb-2" placeholder="APPROVE" autocomplete="off" />
                    </template>
                    <div class="flex flex-wrap items-center gap-2">
                      <button class="btn-primary h-8" :disabled="m.pending.level === 4 && confirmWord.trim().toUpperCase() !== 'APPROVE'" @click="decide(true)"><Check class="size-4" />Approve</button>
                      <button class="btn-secondary h-8" @click="decide(false)">Don't do it</button>
                    </div>
                  </div>
                </div>

                <p v-if="m.status === 'stopped'" class="text-[12px] text-subtle">Stopped.</p>
              </div>
            </div>
          </template>
          <div v-if="chat?.status === 'running'" class="text-[12px] text-subtle pl-1 flex items-center gap-2"><span class="dots text-brand"><span /><span /><span /></span>The group is talking…</div>
          <div v-if="chat?.status === 'waiting'" class="text-[12px] text-warn pl-1">Waiting for your decision above.</div>
          <div v-if="canRetry" class="pl-1">
            <button class="btn-ghost h-7 px-2 text-[12px]" @click="retry"><RotateCcw class="size-3.5" />Retry</button>
          </div>
        </div>

        <div class="border-t border-line px-3.5 pt-2.5 pb-3 shrink-0 space-y-2">
          <!-- who will get this message, and how -->
          <div class="flex flex-wrap items-center gap-1.5 text-[11.5px] text-subtle">
            <span class="shrink-0">To:</span>
            <button
              v-for="a in activeRoster"
              :key="a.agentId"
              type="button"
              class="chip h-5 text-[11px] transition-colors"
              :class="!respondents.length || respondents.includes(a.agentId) ? 'bg-brand-soft text-brand border-brand/30' : 'opacity-60'"
              @click="toggleRespondent(a.agentId)"
            >
              {{ a.name }}
            </button>
            <label class="ml-auto flex items-center gap-1.5 shrink-0">
              <MessageSquare class="size-3.5" />
              <select v-model="mode" class="input h-6 text-[11.5px] py-0 pr-6">
                <option value="discussion">Discussion</option>
                <option value="individual">Compare answers</option>
              </select>
            </label>
          </div>
          <div class="flex items-end gap-2">
            <textarea
              v-model="input"
              rows="1"
              :placeholder="`Say something to ${toLabel}…`"
              class="flex-1 resize-none rounded-md border border-line bg-surface px-3 py-2 text-[13px] leading-snug max-h-24"
              :disabled="chat?.status !== 'idle'"
              @keydown="onEnter"
            />
            <button class="btn-icon size-9 rounded-md bg-brand text-white disabled:opacity-40" :disabled="!input.trim() || sending || chat?.status !== 'idle'" @click="send"><Send class="size-4" /></button>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>
