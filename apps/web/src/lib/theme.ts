import { ref } from 'vue';

/** light, dark, or follow the computer's setting (nothing saved; public/theme-init.js reads the same key). */
export type ThemeMode = 'light' | 'dark' | 'system';

const media = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-color-scheme: dark)') : undefined;

function savedMode(): ThemeMode {
  try {
    const t = localStorage.getItem('wb-theme');
    return t === 'dark' || t === 'light' ? t : 'system';
  } catch {
    return 'system';
  }
}

const mode = ref<ThemeMode>(savedMode());
const isDark = ref(document.documentElement.classList.contains('dark'));

function apply() {
  isDark.value = mode.value === 'dark' || (mode.value === 'system' && !!media?.matches);
  document.documentElement.classList.toggle('dark', isDark.value);
}
// "Match system" follows the computer when it switches between light and dark.
media?.addEventListener?.('change', () => mode.value === 'system' && apply());

export function useTheme() {
  function setMode(m: ThemeMode) {
    mode.value = m;
    try {
      if (m === 'system') localStorage.removeItem('wb-theme');
      else localStorage.setItem('wb-theme', m);
    } catch {
      /* storage unavailable */
    }
    apply();
  }
  /** The sidebar's sun/moon button: flips between light and dark. */
  function toggle() {
    setMode(isDark.value ? 'light' : 'dark');
  }
  return { isDark, mode, setMode, toggle };
}
