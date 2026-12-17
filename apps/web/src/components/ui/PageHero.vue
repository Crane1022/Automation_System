<script setup lang="ts">
import GuideButton from '@/components/ui/GuideButton.vue';
import type { GuideKey } from '@/lib/guides';

/**
 * The navy gradient header at the top of the main pages: title + short line on the left,
 * the page's buttons on the right, and anything else (key numbers, search, filters) below.
 * Same slots as PageHeader, so a page can switch between the two. Buttons and chips inside it
 * use the usual classes (btn-primary, btn-secondary, chip): .wb-hero re-colours them for navy.
 */
defineProps<{ title?: string; subtitle?: string; guide?: GuideKey; compact?: boolean }>();
</script>

<template>
  <header class="wb-hero relative overflow-hidden rounded-2xl mb-6" :class="compact ? 'px-5 py-4' : 'px-5 sm:px-7 py-6'">
    <div class="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
      <div class="min-w-0 flex-[1_1_320px]">
        <slot name="eyebrow" />
        <slot name="title"><h1 class="font-semibold tracking-tight leading-tight" :class="compact ? 'text-[18px]' : 'text-[24px] sm:text-[26px]'">{{ title }}</h1></slot>
        <p v-if="subtitle" class="text-[13.5px] text-[#c3cee4] mt-1 max-w-[680px]">{{ subtitle }}</p>
      </div>
      <div class="flex flex-wrap items-center gap-2 ml-auto">
        <slot />
        <GuideButton :guide="guide" />
      </div>
    </div>
    <div v-if="$slots.below" class="mt-4"><slot name="below" /></div>
  </header>
</template>
