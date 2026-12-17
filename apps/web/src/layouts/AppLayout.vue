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

/* Collapsed rail: a label pops out beside the hovered or focused icon (instant, unlike a title tooltip). */
const tip = ref<{ label: string; top: number } | null>(null);
function showTip(e: Event, label: string) {
  if (!collapsed.value) return;
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  tip.value = { label, top: r.top + r.height / 2 };
}
const hideTip = () => (tip.value = null);
watch(collapsed, hideTip);
/* The notification popover is teleported to <body>, so it reads the sidebar width from here. */
watch(collapsed, (c) => document.documentElement.style.setProperty('--wb-nav-w', c ? '72px' : '240px'), { immediate: true });

/* Collapsed rail: the avatar opens a small menu with the theme switch and sign out. */
const userMenu = ref(false);
watch(() => route.path, () => (userMenu.value = false));

/** Ctrl/Cmd + B toggles the menu, like most editors. */
function onKey(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
    const t = e.target as HTMLElement | null;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    e.preventDefault();
    collapsed.value = !collapsed.value;
  }
  if (e.key === 'Escape') userMenu.value = false;
}
onMounted(() => window.addEventListener('keydown', onKey));
onBeforeUnmount(() => window.removeEventListener('keydown', onKey));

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
  'relative z-[1] flex items-center gap-3 h-9 px-[15px] rounded-lg whitespace-nowrap text-[13px] transition-[background-color,color,transform] duration-150 active:scale-[0.98] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--wb-nav-accent)]',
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
      class="wb-nav fixed inset-y-0 left-0 z-40 w-[240px] border-r border-line flex flex-col transition-[transform,width] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] lg:relative lg:translate-x-0"
      :class="[mobileOpen ? 'translate-x-0' : '-translate-x-full', collapsed ? 'lg:w-[72px]' : '']"
      aria-label="Main menu"
    >
      <!-- Brand + collapse. Open: the toggle sits at the end of the logo row.
           Collapsed: pointing at the logo swaps it for the expand icon, in the very same spot. -->
      <div class="group/brand relative h-16 shrink-0 flex items-center gap-3 px-5 whitespace-nowrap">
        <RouterLink
          to="/"
          class="flex items-center gap-3 min-w-0 rounded-lg transition-opacity focus-visible:outline-2 focus-visible:outline-[var(--wb-nav-accent)]"
          :class="mini('lg:group-hover/brand:opacity-0 lg:group-has-[:focus-visible]/brand:opacity-0')"
          :tabindex="collapsed ? -1 : undefined"
          aria-label="Widebed Automation home"
          @click="mobileOpen = false"
        >
          <img src="/favicon.svg" alt="" class="size-8 shrink-0 rounded-[10px] shadow-[0_6px_16px_-6px_rgb(76_124_240/0.8)]" />
          <span class="leading-tight min-w-0" :class="mini('lg:hidden')">
            <span class="block text-[14px] font-semibold">Widebed</span>
            <span class="block text-[10.5px] tracking-[0.12em] uppercase text-subtle">Automation</span>
          </span>
        </RouterLink>
        <button
          type="button"
          class="hidden lg:grid place-items-center size-8 rounded-lg text-muted hover:text-ink hover:bg-surface-2/70 transition-[opacity,background-color,color] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--wb-nav-accent)]"
          :class="collapsed ? 'absolute left-5 top-4 opacity-0 group-hover/brand:opacity-100 focus-visible:opacity-100 bg-[var(--wb-nav-active)] text-ink' : 'ml-auto'"
          :aria-label="collapsed ? 'Expand menu' : 'Collapse menu'"
          :aria-expanded="!collapsed"
          :title="collapsed ? undefined : 'Collapse menu (Ctrl+B)'"
          @mouseenter="showTip($event, 'Expand menu  ·  Ctrl+B')"
          @focus="showTip($event, 'Expand menu  ·  Ctrl+B')"
          @mouseleave="hideTip"
          @blur="hideTip"
          @click="collapsed = !collapsed"
        >
          <PanelLeftOpen v-if="collapsed" class="size-[18px]" /><PanelLeftClose v-else class="size-[18px]" />
        </button>
      </div>

      <nav ref="navEl" class="relative flex-1 overflow-y-auto overflow-x-hidden px-3 pb-3" :class="mini('lg:px-3')" @scroll="hideTip">
        <div
          v-if="marker"
          class="absolute left-3 right-3 rounded-lg bg-[var(--wb-nav-active)] pointer-events-none"
          :class="markerReady ? 'transition-[top,height] duration-[340ms] ease-[cubic-bezier(0.22,1,0.36,1)]' : ''"
          :style="{ top: marker.top + 'px', height: marker.height + 'px' }"
          aria-hidden="true"
        >
          <span class="absolute left-0 inset-y-[8px] w-[3px] rounded-full bg-[var(--wb-nav-accent)]" />
        </div>
        <RouterLink to="/" :class="itemClass('/')" :data-nav-active="isActive('/')" :aria-label="collapsed ? 'Home' : undefined" @mouseenter="showTip($event, 'Home')" @focus="showTip($event, 'Home')" @mouseleave="hideTip" @blur="hideTip" @click="mobileOpen = false">
          <LayoutDashboard class="size-[18px] shrink-0" /><span class="flex-1 truncate" :class="mini('lg:hidden')">Home</span>
        </RouterLink>
        <div v-for="g in groups" :key="g.key" class="mt-3">
          <div class="h-6 px-3 flex items-center text-[10.5px] font-semibold uppercase tracking-[0.1em] text-subtle" :class="mini('lg:hidden')">{{ g.label }}</div>
          <div v-if="collapsed" class="hidden lg:flex h-6 items-center px-3" aria-hidden="true"><span class="w-full border-t border-line" /></div>
          <div class="space-y-0.5">
            <RouterLink
              v-for="item in g.items"
              :key="item.to"
              :to="item.to"
              :class="itemClass(item.to)"
              :data-nav-active="isActive(item.to)"
              :aria-label="collapsed ? item.label : undefined"
              @mouseenter="showTip($event, item.label)"
              @focus="showTip($event, item.label)"
              @mouseleave="hideTip"
              @blur="hideTip"
              @click="mobileOpen = false"
            >
              <component :is="item.icon" class="size-[18px] shrink-0" />
              <span class="flex-1 truncate" :class="mini('lg:hidden')">{{ item.label }}</span>
              <span v-if="item.phase" class="text-[10px] text-subtle" :class="mini('lg:hidden')">P{{ item.phase }}</span>
            </RouterLink>
          </div>
        </div>
      </nav>

      <!-- Hover label for the collapsed rail -->
      <div
        v-if="collapsed && tip"
        class="hidden lg:block fixed left-[80px] z-50 -translate-y-1/2 pointer-events-none whitespace-nowrap rounded-md bg-[#0b1429] px-2.5 py-1.5 text-[12px] font-medium text-white shadow-[0_8px_20px_rgb(0_0_0/0.35)] ring-1 ring-white/10 animate-pop"
        :style="{ top: tip.top + 'px' }"
        role="tooltip"
      >{{ tip.label }}</div>

      <!-- You -->
      <div class="relative shrink-0 p-3 border-t border-line">
        <div v-if="!collapsed" class="flex items-center gap-1.5 rounded-xl p-2 bg-white/[0.04]">
          <div class="size-8 mr-1 rounded-full bg-[var(--wb-nav-active)] text-[var(--wb-nav-accent)] grid place-items-center text-[12px] font-semibold shrink-0">{{ initials }}</div>
          <div class="min-w-0 flex-1">
            <div class="text-[13px] font-medium truncate">{{ auth.profile?.name }}</div>
            <div class="text-[11px] text-subtle truncate">{{ roleLabels[auth.profile?.role ?? ''] }}<template v-if="auth.profile?.department"> · {{ auth.profile.department }}</template></div>
          </div>
          <NotificationBell class="hidden lg:block" placement="sidebar" />
          <button class="btn-ghost btn-icon" :title="isDark ? 'Light mode' : 'Dark mode'" :aria-label="isDark ? 'Light mode' : 'Dark mode'" @click="toggle">
            <Sun v-if="isDark" class="size-4" /><Moon v-else class="size-4" />
          </button>
          <button class="btn-ghost btn-icon" title="Sign out" aria-label="Sign out" @click="logout"><LogOut class="size-4" /></button>
        </div>
        <!-- Collapsed (desktop): bell + avatar; the avatar opens a small menu -->
        <div v-else class="flex items-center gap-2.5 lg:flex-col lg:gap-2 lg:-mx-3 lg:w-[72px]">
          <NotificationBell class="hidden lg:block" placement="sidebar" />
          <button
            type="button"
            class="size-9 rounded-full bg-[var(--wb-nav-active)] text-[var(--wb-nav-accent)] grid place-items-center text-[12px] font-semibold shrink-0 hover:ring-2 hover:ring-[var(--wb-nav-accent)]/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--wb-nav-accent)]"
            :aria-label="`${auth.profile?.name ?? 'Your account'}: menu`"
            :aria-expanded="userMenu"
            @click="userMenu = !userMenu"
          >{{ initials }}</button>
          <div class="min-w-0 flex-1 lg:hidden">
            <div class="text-[13px] font-medium truncate">{{ auth.profile?.name }}</div>
          </div>
          <div v-if="userMenu" class="animate-pop absolute bottom-3 left-[calc(100%+10px)] z-50 w-56 rounded-xl border border-line bg-[var(--wb-nav-bg)] p-1.5 shadow-[0_16px_40px_rgb(0_0_0/0.45)]">
            <div class="px-2.5 py-2">
              <div class="text-[13px] font-medium truncate">{{ auth.profile?.name }}</div>
              <div class="text-[11px] text-subtle truncate">{{ roleLabels[auth.profile?.role ?? ''] }}</div>
            </div>
            <button class="w-full flex items-center gap-2.5 h-9 px-2.5 rounded-lg text-[13px] text-white/85 hover:bg-white/10 hover:text-white" @click="toggle">
              <Sun v-if="isDark" class="size-4" /><Moon v-else class="size-4" />{{ isDark ? 'Light mode' : 'Dark mode' }}
            </button>
            <button class="w-full flex items-center gap-2.5 h-9 px-2.5 rounded-lg text-[13px] text-white/85 hover:bg-white/10 hover:text-white" @click="logout"><LogOut class="size-4" />Sign out</button>
          </div>
        </div>
      </div>
    </aside>
    <div v-if="userMenu" class="fixed inset-0 z-30 hidden lg:block" @click="userMenu = false" />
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
