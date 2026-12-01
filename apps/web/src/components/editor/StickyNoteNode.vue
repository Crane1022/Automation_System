<script setup lang="ts">
import { inject, ref } from 'vue';
import type { NodeProps } from '@vue-flow/core';
import { Trash2 } from '@lucide/vue';
import { STICKY_COLORS, type StickyColor } from '@widebed/shared';
import type { WbStickyData } from './types';

/** A note on the canvas. It never runs; it explains the workflow to people. */
const props = defineProps<NodeProps<WbStickyData>>();

interface StickyApi {
  canEdit: { value: boolean };
  update: (id: string, patch: Partial<WbStickyData>, soon?: boolean) => void;
  remove: (id: string) => void;
}
const api = inject<StickyApi>('wbSticky')!;

const COLORS: Record<StickyColor, { bg: string; border: string; label: string }> = {
  yellow: { bg: 'var(--wb-sticky-yellow)', border: 'var(--wb-sticky-yellow-line)', label: 'Yellow' },
  blue: { bg: 'var(--wb-sticky-blue)', border: 'var(--wb-sticky-blue-line)', label: 'Blue' },
  green: { bg: 'var(--wb-sticky-green)', border: 'var(--wb-sticky-green-line)', label: 'Green' },
  pink: { bg: 'var(--wb-sticky-pink)', border: 'var(--wb-sticky-pink-line)', label: 'Pink' },
  gray: { bg: 'var(--wb-sticky-gray)', border: 'var(--wb-sticky-gray-line)', label: 'Gray' },
};

/* Resize from the bottom-right corner. */
const resizing = ref(false);
function startResize(e: PointerEvent) {
  if (!api.canEdit.value) return;
  e.stopPropagation();
  e.preventDefault();
  const el = (e.currentTarget as HTMLElement).closest('.wb-sticky') as HTMLElement;
  const zoom = el.getBoundingClientRect().width / props.data.width || 1;
  const start = { x: e.clientX, y: e.clientY, w: props.data.width, h: props.data.height };
  resizing.value = true;
  const move = (ev: PointerEvent) => {
    const w = Math.round(Math.min(1600, Math.max(140, start.w + (ev.clientX - start.x) / zoom)) / 10) * 10;
    const h = Math.round(Math.min(1600, Math.max(80, start.h + (ev.clientY - start.y) / zoom)) / 10) * 10;
    api.update(props.id, { width: w, height: h }, true);
  };
  const up = () => {
    resizing.value = false;
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    api.update(props.id, {});
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
}
</script>

<template>
  <div
    class="wb-sticky group relative rounded-md border shadow-[var(--shadow-card)] flex flex-col"
    :class="[selected ? 'ring-2 ring-brand/60' : '', resizing ? 'select-none' : '']"
    :style="{ width: data.width + 'px', height: data.height + 'px', background: COLORS[data.color].bg, borderColor: COLORS[data.color].border }"
  >
    <div class="flex items-center gap-1 px-2 pt-1.5 h-7 shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity" :class="selected ? 'opacity-100' : ''">
      <span class="text-[10px] font-semibold uppercase tracking-wide text-[#5b4a12] dark:text-ink/70 flex-1">Note</span>
      <template v-if="api.canEdit.value">
        <button
          v-for="c in STICKY_COLORS"
          :key="c"
          type="button"
          class="nodrag size-4 rounded-full border"
          :class="c === data.color ? 'ring-2 ring-offset-1 ring-brand' : ''"
          :style="{ background: COLORS[c].bg, borderColor: COLORS[c].border }"
          :aria-label="`${COLORS[c].label} note`"
          :title="COLORS[c].label"
          @click.stop="api.update(id, { color: c })"
        />
        <button type="button" class="nodrag ml-1 size-6 grid place-items-center rounded text-[#5b4a12] dark:text-ink/70 hover:text-bad" aria-label="Delete note" title="Delete note" @click.stop="api.remove(id)"><Trash2 class="size-3.5" /></button>
      </template>
    </div>
    <textarea
      :value="data.text"
      :readonly="!api.canEdit.value"
      class="nodrag nowheel flex-1 min-h-0 w-full resize-none bg-transparent px-3 pb-3 text-[13px] leading-relaxed text-[#3b2f0b] dark:text-ink placeholder:text-[#7a6a35] outline-none"
      placeholder="Write a note for your team: what this part does, who to ask…"
      aria-label="Sticky note text"
      @input="api.update(id, { text: ($event.target as HTMLTextAreaElement).value.slice(0, 5000) }, true)"
    />
    <span
      v-if="api.canEdit.value"
      class="nodrag absolute right-0 bottom-0 size-4 cursor-se-resize"
      aria-hidden="true"
      @pointerdown="startResize"
    >
      <svg viewBox="0 0 10 10" class="size-full text-[#8a7530]/70"><path d="M9 3 3 9M9 6 6 9" stroke="currentColor" stroke-width="1.2" fill="none" /></svg>
    </span>
  </div>
</template>
