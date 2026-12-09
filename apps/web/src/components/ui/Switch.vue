<script setup lang="ts">
/**
 * An on/off switch (role="switch") with a springy knob. Use it for settings that are simply on or off;
 * keep checkboxes for picking items from a list.
 */
const props = defineProps<{ modelValue: boolean; label: string; disabled?: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>();
</script>

<template>
  <button
    type="button"
    role="switch"
    :aria-checked="props.modelValue"
    :aria-label="props.label"
    :disabled="props.disabled"
    data-no-loading
    class="relative inline-flex h-[22px] w-[38px] shrink-0 rounded-full transition-colors duration-200 outline-none focus-visible:ring-2 focus-visible:ring-brand/40 focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:opacity-50 disabled:cursor-not-allowed"
    :class="props.modelValue ? 'bg-brand' : 'bg-line-strong'"
    @click="emit('update:modelValue', !props.modelValue)"
  >
    <span
      class="absolute top-[3px] left-[3px] size-4 rounded-full bg-white shadow-[0_1px_2px_rgb(15_23_42/0.3)] transition-transform duration-[260ms] ease-[cubic-bezier(0.34,1.4,0.64,1)]"
      :class="props.modelValue ? 'translate-x-4' : 'translate-x-0'"
    />
  </button>
</template>
