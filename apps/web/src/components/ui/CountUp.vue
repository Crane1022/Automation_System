<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';

/**
 * A number that counts to its value: from 0 the first time, then from the old value when it changes
 * (e.g. switching 7d → 30d). Shows the final value straight away for people who ask for less motion.
 */
const props = withDefaults(defineProps<{ value: number; duration?: number; suffix?: string }>(), { duration: 800, suffix: '' });

const shown = ref(0);
let raf = 0;
const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

function run(from: number, to: number) {
  cancelAnimationFrame(raf);
  if (reduced || from === to) {
    shown.value = to;
    return;
  }
  const t0 = performance.now();
  const step = (now: number) => {
    const p = Math.min(1, (now - t0) / props.duration);
    const eased = 1 - (1 - p) ** 4;
    shown.value = Math.round(from + (to - from) * eased);
    if (p < 1) raf = requestAnimationFrame(step);
  };
  raf = requestAnimationFrame(step);
}

onMounted(() => run(0, props.value));
watch(() => props.value, (to, from) => run(shown.value ?? from, to));
onBeforeUnmount(() => cancelAnimationFrame(raf));
</script>

<template>
  <span class="tabular-nums">{{ shown.toLocaleString() }}{{ suffix }}</span>
</template>
