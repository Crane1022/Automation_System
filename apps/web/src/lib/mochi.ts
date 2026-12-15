import { ref } from 'vue';
import type { MochiAnswer } from '@widebed/shared';
import { api, ApiError } from './api';

export interface MochiMessage {
  id: string;
  role: 'user' | 'mochi';
  text: string;
  answer?: MochiAnswer;
  error?: boolean;
}

/** Session-only: cleared on reload, shared by every open launcher instance. */
const open = ref(false);
const messages = ref<MochiMessage[]>([]);
const sending = ref(false);

let seq = 0;
function nextId() {
  return `m${++seq}`;
}

export const MOCHI_STARTERS = [
  'How do I publish a workflow?',
  'Why did my last execution fail?',
  'What connections do I have set up?',
  'How do I make a workflow run on a schedule?',
];

export function useMochi() {
  async function ask(question: string) {
    const text = question.trim();
    if (!text || sending.value) return;
    messages.value.push({ id: nextId(), role: 'user', text });
    sending.value = true;
    try {
      const answer = await api<MochiAnswer>('/mochi/ask', { method: 'POST', body: { message: text } });
      messages.value.push({ id: nextId(), role: 'mochi', text: answer.text, answer });
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Something went wrong asking Mochi. Try again.';
      messages.value.push({ id: nextId(), role: 'mochi', text: msg, error: true });
    } finally {
      sending.value = false;
    }
  }

  return { open, messages, sending, ask };
}
