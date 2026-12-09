import { computed, ref } from 'vue';

/**
 * App-wide loading feedback.
 *
 *  - Top progress bar: shown while a page loads or any request to the server is running
 *    (after a short delay, so quick actions don't flicker).
 *  - Button spinners: when you click a button and that click starts requests, the button shows
 *    a spinner and ignores more clicks until they finish. No code needed per button.
 *
 *  - Done tick: when a button's change (save, test, connect…) finishes without an error, the button
 *    shows a tick for a moment, so people see it worked.
 *
 * Background polling (e.g. the Assistant checking for progress) passes `quiet` to api() and is ignored.
 */

const pending = ref(0);
export const isBusy = computed(() => pending.value > 0);

/* ----------------------------------------------------------- button spinners */

const SHOW_AFTER_MS = 150;
let lastButton: { el: HTMLElement; at: number } | null = null;
const counts = new WeakMap<HTMLElement, number>();
const timers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
/** Per button: did any of its requests change something, and did any fail? */
const outcome = new WeakMap<HTMLElement, { changed: boolean; failed: boolean }>();
const DONE_MS = 900;

/** Remembers which button was just clicked (capture phase, before the click handler runs). */
export function installClickTracking() {
  document.addEventListener(
    'click',
    (e) => {
      const el = (e.target as HTMLElement | null)?.closest?.('button, [role="button"]') as HTMLElement | null;
      lastButton = el && !el.hasAttribute('data-no-loading') ? { el, at: Date.now() } : null;
    },
    true,
  );
}

function claimButton(): HTMLElement | null {
  // Requests started within half a second of a click belong to that button.
  if (!lastButton || Date.now() - lastButton.at > 500 || !lastButton.el.isConnected) return null;
  return lastButton.el;
}

function buttonStart(el: HTMLElement) {
  const n = (counts.get(el) ?? 0) + 1;
  counts.set(el, n);
  el.setAttribute('aria-busy', 'true');
  if (n === 1) {
    outcome.set(el, { changed: false, failed: false });
    el.classList.remove('is-done');
    timers.set(
      el,
      setTimeout(() => {
        if ((counts.get(el) ?? 0) > 0) el.classList.add('is-loading');
      }, SHOW_AFTER_MS),
    );
  }
}

function buttonEnd(el: HTMLElement, ok: boolean, changed: boolean) {
  const o = outcome.get(el) ?? { changed: false, failed: false };
  o.changed ||= changed;
  o.failed ||= !ok;
  outcome.set(el, o);
  const n = Math.max(0, (counts.get(el) ?? 1) - 1);
  counts.set(el, n);
  if (n === 0) {
    clearTimeout(timers.get(el));
    el.classList.remove('is-loading');
    el.removeAttribute('aria-busy');
    // A change that worked: a short tick (not for plain loading, and not if the button is gone).
    if (o.changed && !o.failed && el.isConnected) {
      el.classList.add('is-done');
      setTimeout(() => el.classList.remove('is-done'), DONE_MS);
    }
  }
}

/**
 * Wraps one piece of work (a request or a page load). Returns the function to call when it ends.
 * `quiet` work (background polling) shows nothing.
 */
export function track(opts: { quiet?: boolean; changes?: boolean } = {}): (ok?: boolean) => void {
  if (opts.quiet) return () => undefined;
  pending.value++;
  const btn = claimButton();
  if (btn) buttonStart(btn);
  let done = false;
  return (ok = true) => {
    if (done) return;
    done = true;
    pending.value = Math.max(0, pending.value - 1);
    if (btn) buttonEnd(btn, ok, !!opts.changes);
  };
}
