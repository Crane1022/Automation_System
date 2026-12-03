/**
 * Lets work go on after the answer was sent.
 *
 * On Vercel the function may be paused as soon as the response is sent. Vercel's request context
 * offers waitUntil(promise) (the same thing @vercel/functions uses): the function then stays alive
 * until the promise settles (up to its time limit). Elsewhere (a normal Node server) the process
 * keeps running anyway, so the promise simply runs on.
 */
type RequestContext = { get?: () => { waitUntil?: (p: Promise<unknown>) => void } | undefined };

export function keepAlive(work: Promise<unknown>): 'waitUntil' | 'background' {
  const safe = work.catch((err) => console.error('[keep-alive] background work failed:', (err as Error)?.message ?? err));
  const ctx = (globalThis as Record<symbol, unknown>)[Symbol.for('@vercel/request-context')] as RequestContext | undefined;
  const waitUntil = ctx?.get?.()?.waitUntil;
  if (typeof waitUntil === 'function') {
    waitUntil(safe);
    return 'waitUntil';
  }
  return 'background';
}
