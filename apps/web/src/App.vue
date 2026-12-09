<script setup lang="ts">
import { useAuthStore } from '@/stores/auth';
import ToastHost from '@/components/ui/ToastHost.vue';
import TopProgress from '@/components/ui/TopProgress.vue';
import BootShell from '@/components/ui/BootShell.vue';

const auth = useAuthStore();
</script>

<template>
  <TopProgress />
  <Transition name="page" mode="out-in">
    <!-- Starting up: the app's outline (or the logo, for someone signed out) while sign-in is checked -->
    <BootShell v-if="!auth.ready" key="boot" />
    <!-- RouterView sits inside a wrapper and owns its own Transition (Vue Router's rule). -->
    <div v-else key="app" class="h-full">
      <RouterView v-slot="{ Component, route }">
        <Transition name="page" mode="out-in">
          <component :is="Component" :key="route.matched[0]?.path" />
        </Transition>
      </RouterView>
    </div>
  </Transition>
  <ToastHost />
</template>
