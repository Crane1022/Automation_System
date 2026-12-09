<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { RISK_LEVELS, SKILL_CATEGORY_LABELS, type SkillCategory, type SkillSummary } from '@widebed/shared';
import { ClipboardList, ShieldCheck } from '@lucide/vue';
import PageHeader from '@/components/ui/PageHeader.vue';
import StatusBadge from '@/components/ui/StatusBadge.vue';
import Skeleton from '@/components/ui/Skeleton.vue';
import EmptyState from '@/components/ui/EmptyState.vue';
import { api } from '@/lib/api';
import { toastError } from '@/lib/toast';

/**
 * Skills Library — a read-only catalogue of the ready-made jobs AI staff can be given.
 * Nothing here runs anything: a Skill only ever runs inside a chat or task, through the
 * same risk/approval gate as any other tool (AI Staff → an employee's "What they may use").
 */
const skills = ref<SkillSummary[]>([]);
const loading = ref(true);
const category = ref<SkillCategory | 'all'>('all');

onMounted(async () => {
  try {
    const res = await api<{ items: SkillSummary[] }>('/skills');
    skills.value = res.items;
  } catch (err) {
    toastError(err);
  } finally {
    loading.value = false;
  }
});

const categories = computed<(SkillCategory | 'all')[]>(() => ['all', ...(Object.keys(SKILL_CATEGORY_LABELS) as SkillCategory[])]);
const filtered = computed(() => (category.value === 'all' ? skills.value : skills.value.filter((s) => s.category === category.value)));
</script>

<template>
  <div class="p-6 lg:p-8 max-w-[1100px] mx-auto">
    <PageHeader title="Skills Library" subtitle="Ready-made jobs an AI employee can be given, each one checked and approved the same way as any other tool." />

    <div class="flex flex-wrap gap-1.5 mb-4">
      <button
        v-for="c in categories"
        :key="c"
        type="button"
        class="chip h-7 px-2.5"
        :class="category === c ? 'bg-brand-soft text-brand border-brand' : ''"
        @click="category = c"
      >
        {{ c === 'all' ? 'All' : SKILL_CATEGORY_LABELS[c] }}
      </button>
    </div>

    <Skeleton v-if="loading" kind="cards" :rows="6" />
    <div v-else-if="!filtered.length" class="card">
      <EmptyState :icon="ClipboardList" title="No Skills in this category" text="Try another category." />
    </div>
    <div v-else class="grid md:grid-cols-2 gap-3">
      <div v-for="s in filtered" :key="s.id" class="card p-4">
        <div class="flex items-start gap-2">
          <span class="size-8 rounded-lg bg-[#efe8f5] text-[#6c4a8f] dark:bg-[#2a2233] dark:text-[#b99ad6] grid place-items-center shrink-0"><ClipboardList class="size-4" /></span>
          <div class="flex-1 min-w-0">
            <div class="flex items-center gap-2">
              <h3 class="font-medium text-[13.5px] truncate">{{ s.name }}</h3>
              <StatusBadge :status="s.status" />
            </div>
            <p class="text-[12.5px] text-muted mt-1 leading-relaxed">{{ s.description }}</p>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-1.5 mt-3 text-[11px]">
          <span class="chip h-6 px-2">{{ SKILL_CATEGORY_LABELS[s.category] }}</span>
          <span class="chip h-6 px-2 flex items-center gap-1" :title="RISK_LEVELS[s.risk].explain"><ShieldCheck class="size-3" />{{ RISK_LEVELS[s.risk].short }}</span>
          <span class="chip h-6 px-2">v{{ s.version }}</span>
          <span v-for="cap in s.requiredCapabilities" :key="cap" class="chip h-6 px-2 text-subtle">needs: {{ cap }}</span>
        </div>
      </div>
    </div>
  </div>
</template>
