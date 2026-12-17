<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  Activity,
  Bot,
  CalendarClock,
  KeyRound,
  LayoutDashboard,
  LayoutTemplate,
  LogOut,
  Menu,
  MessageSquare,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Settings,
  Sun,
  Users,
  Workflow,
  History,
} from '@lucide/vue';
import { useAuthStore } from '@/stores/auth';
import { useTheme } from '@/lib/theme';
import { roleLabels } from '@/lib/format';
import NotificationBell from '@/components/NotificationBell.vue';
import MochiLauncher from '@/components/MochiLauncher.vue';
import UnderConstruction from '@/components/ui/UnderConstruction.vue';
import { stopNotifications } from '@/lib/notifications';

const auth = useAuthStore();
const route = useRoute();
const router = useRouter();
const { isDark, toggle } = useTheme();
const mobileOpen = ref(false);

/** Desktop only: the sidebar can shrink to an icon rail. Remembered on this device. */
const COLLAPSE_KEY = 'wb-nav-collapsed';
const collapsed = ref(typeof localStorage !== 'undefined' && localStorage.getItem(COLLAPSE_KEY) === '1');
watch(collapsed, (v) => {
  try { localStorage.setItem(COLLAPSE_KEY, v ? '1' : '0'); } catch { /* private mode */ }
  // Re-measure the active marker once the width animation has finished.
  window.setTimeout(placeMarker, 320);
});
/** Classes that only apply on desktop while collapsed (the mobile drawer is always full width). */
const mini = (cls: string) => (collapsed.value ? cls : '');

interface NavItem { to: string; label: string; icon: unknown; phase?: number }
interface NavGroup { key: string; label: string; items: NavItem[] }

/** The menu, grouped by area. Every group is always shown. */
const groups = computed<NavGroup[]>(() =>
  [
    {
      key: 'automation',
      label: 'Automation',
      items: [
        { to: '/workflows', label: 'Workflows', icon: Workflow },
        { to: '/executions', label: 'Executions', icon: Activity },
        { to: '/schedules', label: 'Schedules', icon: CalendarClock },
        { to: '/templates', label: 'Templates', icon: LayoutTemplate },
      ],
    },
    {
      key: 'ai',
      label: 'AI workspace',
      items: [
        { to: '/ai-group', label: 'AI Group Chat', icon: MessageSquare },
        ...(auth.can('agent.manage') ? [{ to: '/ai-staff', label: 'AI Employees', icon: Users }] : []),
      ],
    },
    {
      key: 'connections',
      label: 'Connections',
      items: [
        { to: '/integrations', label: 'Integrations', icon: Plug },
        { to: '/credentials', label: 'Credentials', icon: KeyRound },
        { to: '/ai-agents', label: 'AI Settings', icon: Bot },
      ],
    },
    {
      key: 'admin',
      label: 'Admin',
      items: [
        ...(auth.can('user.manage') ? [{ to: '/users', label: 'Users & Permissions', icon: Users }] : []),
        ...(auth.can('audit.view') ? [{ to: '/activity', label: 'Activity log', icon: History }] : []),
        { to: '/settings', label: 'Settings', icon: Settings },
      ],
    },
  ].filter((g) => g.items.length),
);

const isActive = (to: string) => (to === '/' ? route.path === '/' : route.path.startsWith(to));
/** Active item: brighter text. Its lighter-navy background and blue bar are one shared marker that slides between items. */
const itemClass = (to: string) => [
  'relative z-[1] flex items-center gap-2.5 h-[34px] px-2.5 rounded-lg text-[13px] transition-[background-color,color,transform] duration-150 active:scale-[0.98] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--wb-nav-accent)]',
  mini('lg:justify-center lg:px-0'),
  isActive(to) ? 'text-[var(--wb-nav-ink)] font-medium' : 'text-muted hover:bg-surface-2/60 hover:text-ink',
];

/* The sliding marker: measured from the active link, so it follows the menu however it is grouped. */
const navEl = ref<HTMLElement | null>(null);
const marker = ref<{ top: number; height: number } | null>(null);
/** No slide on the first placement, only when moving between items. */
const markerReady = ref(false);
function placeMarker() {
  const el = navEl.value?.querySelector<HTMLElement>('[data-nav-active="true"]');
  marker.value = el ? { top: el.offsetTop, height: el.offsetHeight } : null;
}
watch(() => route.path, () => nextTick(placeMarker));
watch(groups, () => nextTick(placeMarker));
onMounted(() => {
  placeMarker();
  requestAnimationFrame(() => (markerReady.value = true));
  window.addEventListener('resize', placeMarker);
});
onBeforeUnmount(() => window.removeEventListener('resize', placeMarker));
const initials = computed(() =>
  (auth.profile?.name ?? '?').split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase(),
);

async function logout() {
  stopNotifications();
  await auth.logout();
  router.push('/login');
}
</script>

<template>
  <div class="h-full flex">
    <!-- Sidebar -->
    <aside
      class="wb-nav fixed inset-y-0 left-0 z-40 w-[232px] border-r border-line flex flex-col transition-[transform,width] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] lg:static lg:translate-x-0"
      :class="[mobileOpen ? 'translate-x-0' : '-translate-x-full', collapsed ? 'lg:w-[68px]' : '']"
      aria-label="Main menu"
    >
      <div class="h-[60px] flex items-center gap-2.5 px-4 border-b border-line" :class="mini('lg:justify-center lg:px-0')">
        <img src="/favicon.svg" alt="" class="size-7 shrink-0" />
        <div class="leading-tight flex-1 min-w-0" :class="mini('lg:hidden')">
          <div class="text-[13.5px] font-semibold">Widebed</div>
          <div class="text-[11px] text-subtle">Automation</div>
        </div>
        <NotificationBell class="hidden lg:block" :class="mini('lg:hidden')" placement="sidebar" />
      </div>
      <nav ref="navEl" class="relative flex-1 overflow-y-auto p-2">
        <div
          v-if="marker"
          class="absolute left-2 right-2 rounded-lg bg-[var(--wb-nav-active)] pointer-events-none"
          :class="markerReady ? 'transition-[top,height] duration-[340ms] ease-[cubic-bezier(0.22,1,0.36,1)]' : ''"
          :style="{ top: marker.top + 'px', height: marker.height + 'px' }"
          aria-hidden="true"
        >
          <span class="absolute left-0 inset-y-[7px] w-[3px] rounded-full bg-[var(--wb-nav-accent)]" />
        </div>
        <div class="h-7 px-2.5 flex items-center text-[11px] font-semibold uppercase tracking-[0.06em] text-subtle" :class="mini('lg:hidden')">Overview</div>
        <RouterLink to="/" :class="itemClass('/')" :data-nav-active="isActive('/')" :title="collapsed ? 'Home' : undefined" @click="mobileOpen = false">
          <LayoutDashboard class="size-4 shrink-0" /><span class="flex-1 truncate" :class="mini('lg:sr-only')">Home</span>
        </RouterLink>
        <div v-for="g in groups" :key="g.key" class="mt-4">
          <div class="h-7 px-2.5 flex items-center text-[11px] font-semibold uppercase tracking-[0.06em] text-subtle" :class="mini('lg:hidden')">{{ g.label }}</div>
          <div v-if="collapsed" class="hidden lg:block mx-3 mb-2 border-t border-line" aria-hidden="true" />
          <div class="space-y-0.5">
            <RouterLink v-for="item in g.items" :key="item.to" :to="item.to" :class="itemClass(item.to)" :data-nav-active="isActive(item.to)" :title="collapsed ? item.label : undefined" @click="mobileOpen = false">
              <component :is="item.icon" class="size-4 shrink-0" />
              <span class="flex-1 truncate" :class="mini('lg:sr-only')">{{ item.label }}</span>
              <span v-if="item.phase" class="text-[10px] text-subtle" :class="mini('lg:hidden')">P{{ item.phase }}</span>
            </RouterLink>
          </div>
        </div>
      </nav>
      <!-- Collapse / expand (desktop only) -->
      <div class="hidden lg:block px-2 pb-2">
        <button
          type="button"
          class="w-full flex items-center gap-2.5 h-[34px] px-2.5 rounded-lg text-[13px] text-muted hover:bg-surface-2/60 hover:text-ink transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--wb-nav-accent)]"
          :class="mini('justify-center px-0')"
          :aria-label="collapsed ? 'Expand menu' : 'Collapse menu'"
          :aria-expanded="!collapsed"
          :title="collapsed ? 'Expand menu' : 'Collapse menu'"
          @click="collapsed = !collapsed"
        >
          <PanelLeftOpen v-if="collapsed" class="size-4 shrink-0" />
          <template v-else><PanelLeftClose class="size-4 shrink-0" /><span class="flex-1 text-left">Collapse menu</span></template>
        </button>
      </div>
      <div class="p-3 border-t border-line" :class="mini('lg:px-2')">
        <div class="flex items-center gap-2.5" :class="mini('lg:flex-col lg:gap-1.5')">
          <div class="size-8 rounded-full bg-[var(--wb-nav-active)] text-[var(--wb-nav-accent)] grid place-items-center text-[12px] font-semibold shrink-0" :title="collapsed ? auth.profile?.name : undefined">{{ initials }}</div>
          <NotificationBell v-if="collapsed" class="hidden lg:block" placement="sidebar" />
          <div class="min-w-0 flex-1" :class="mini('lg:hidden')">
            <div class="text-[13px] font-medium truncate">{{ auth.profile?.name }}</div>
            <div class="text-[11px] text-subtle truncate">{{ roleLabels[auth.profile?.role ?? ''] }}<template v-if="auth.profile?.department"> · {{ auth.profile.department }}</template></div>
          </div>
          <button class="btn-ghost btn-icon" :title="isDark ? 'Light mode' : 'Dark mode'" @click="toggle">
            <Sun v-if="isDark" class="size-4" /><Moon v-else class="size-4" />
          </button>
          <button class="btn-ghost btn-icon" title="Sign out" @click="logout"><LogOut class="size-4" /></button>
        </div>
      </div>
    </aside>
    <div v-if="mobileOpen" class="fixed inset-0 z-30 bg-black/30 lg:hidden" @click="mobileOpen = false" />

    <!-- Main -->
    <div class="flex-1 min-w-0 flex flex-col">
      <header class="lg:hidden h-12 flex items-center gap-2 px-3 border-b border-line bg-surface">
        <button class="btn-ghost btn-icon" aria-label="Open menu" @click="mobileOpen = true"><Menu class="size-4" /></button>
        <span class="text-[13px] font-semibold flex-1">{{ route.meta.title }}</span>
        <NotificationBell placement="header" />
      </header>
      <main class="relative flex-1 overflow-y-auto">
        <!-- Pages cross-fade (the old one fades while the new one rises in), so the screen never goes blank.
             Keyed by the page (not its id), so switching Assistant chats doesn't reload the page. -->
        <RouterView v-slot="{ Component, route: r }">
          <Transition name="route">
            <div v-if="r.meta.underConstruction" :key="'uc-' + r.path" class="max-w-4xl mx-auto p-6"><div class="card p-5 overflow-hidden"><UnderConstruction /></div></div>
            <component :is="Component" v-else :key="r.matched[r.matched.length - 1]?.path" />
          </Transition>
        </RouterView>
      </main>
    </div>
    <MochiLauncher />
  </div>
</template>
