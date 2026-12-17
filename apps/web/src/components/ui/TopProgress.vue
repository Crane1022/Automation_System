<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import { isBusy } from '@/lib/loading';

/**
 * A thin bar along the top of the window while a page or a request is loading.
 * Waits 200 ms before showing (fast loads stay invisible), creeps towards 90 %, then completes and fades.
 */
const width = ref(0);
const visible = ref(false);
let showTimer: ReturnType<typeof setTimeout> | null = null;
let creep: ReturnType<typeof setInterval> | null = null;
let hideTimer: ReturnType<typeof setTimeout> | null = null;

function start() {
  if (hideTimer) clearTimeout(hideTimer);
  if (visible.value || showTimer) return;
  showTimer = setTimeout(() => {
    showTimer = null;
    visible.value = true;
    width.value = 8;
    creep = setInterval(() => {
      width.value = Math.min(90, width.value + (90 - width.value) * 0.08);
    }, 200);
  }, 200);
}

function finish() {
  if (showTimer) {
    clearTimeout(showTimer);
    showTimer = null;
  }
  if (!visible.value) return;
  if (creep) clearInterval(creep);
  creep = null;
  width.value = 100;
  hideTimer = setTimeout(() => {
    visible.value = false;
    width.value = 0;
  }, 300);
}

watch(isBusy, (b) => (b ? start() : finish()), { immediate: true });
onBeforeUnmount(() => {
  [showTimer, hideTimer].forEach((t) => t && clearTimeout(t));
  if (creep) clearInterval(creep);
});
</script>

<template>
  <!-- The beam: a blue line with a bright head, and a light that keeps travelling along it, so a slow load still looks alive -->
  <div class="fixed top-0 inset-x-0 z-[200] h-[3px] pointer-events-none" aria-hidden="true">
    <div
      class="wb-beam relative h-full rounded-r-full transition-[width,opacity] ease-out"
      :class="visible ? 'opacity-100 duration-200' : 'opacity-0 duration-300'"
      :style="{ width: `${width}%` }"
    />
  </div>
</template>

<style scoped>
.wb-beam {
  background: linear-gradient(90deg, #2f5fd0, #4c7cf0 60%, #8fb3ff);
  box-shadow: 0 0 10px rgb(76 124 240 / 0.7), 0 0 2px rgb(143 179 255 / 0.9);
  overflow: hidden;
}
.wb-beam::before {
  content: '';
  position: absolute;
  inset: 0;
  width: 30%;
  background: linear-gradient(90deg, transparent, rgb(255 255 255 / 0.85), transparent);
  animation: wb-beam-run 1.2s ease-in-out infinite;
}
.wb-beam::after {
  content: '';
  position: absolute;
  right: 0;
  top: 50%;
  width: 8px;
  height: 8px;
  margin-top: -4px;
  border-radius: 9999px;
  background: #fff;
  box-shadow: 0 0 10px 3px rgb(143 179 255 / 0.9);
}
@keyframes wb-beam-run { from { transform: translateX(-100%); } to { transform: translateX(340%); } }
@media (prefers-reduced-motion: reduce) { .wb-beam::before { animation: none; display: none; } }
</style>
