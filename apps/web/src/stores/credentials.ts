import { defineStore } from 'pinia';
import { ref } from 'vue';
import type { Credential } from '@widebed/shared';
import { api } from '@/lib/api';

/** Connections (metadata only — secrets never reach the browser). */
export const useCredentialsStore = defineStore('credentials', () => {
  const items = ref<Credential[]>([]);
  const google = ref<{ configured: boolean; redirectUri: string }>({ configured: false, redirectUri: '' });
  const loaded = ref(false);

  async function load(force = false) {
    if (loaded.value && !force) return;
    // The API paginates (so a large credential table is never fetched in one unbounded call) —
    // loop pages here so every existing consumer of `items` keeps seeing the full visible list.
    const all: Credential[] = [];
    let cursor: string | undefined;
    for (;;) {
      const res = await api<{ items: Credential[]; nextCursor: string | null; google: typeof google.value }>('/credentials', { query: { cursor } });
      all.push(...res.items);
      google.value = res.google;
      if (!res.nextCursor) break;
      cursor = res.nextCursor;
    }
    items.value = all;
    loaded.value = true;
  }
  const byProvider = (provider: string) => items.value.filter((c) => c.provider === provider);
  return { items, google, loaded, load, byProvider };
});
