import { createHash } from 'node:crypto';

/**
 * Fallback idempotency key for a trigger payload when the caller sent no explicit
 * Idempotency-Key header (and, for named events, no discoverable stable event id — see
 * `stableEventId` below).
 *
 * This is NOT a permanent identity for the payload: the content hash is bucketed into a
 * fixed time window, so a byte-identical retry *within* the window collapses onto the same
 * execution (RETRY-04: today a webhook/event retry with no header gets a fresh random id and
 * can double-run a workflow — e.g. send a guest the same message twice), but the same-looking
 * payload arriving again once the window has elapsed gets a fresh key and runs as a new event.
 *
 * Trade-off, stated plainly: two genuinely distinct business events whose payloads are
 * byte-identical AND arrive within the same window are merged into one execution. A caller
 * that can tell its own events apart (an Idempotency-Key header, or a stable id field in the
 * payload) should always prefer that over this fallback — this only turns "no protection at
 * all" into "protected against the common case of the same call retried a few times in a row."
 */
export function fallbackDedupKey(raw: Buffer | string, windowMs: number, now = Date.now()): string {
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 32);
  const bucket = Math.floor(now / Math.max(1, windowMs));
  return `fallback:${hash}:${bucket}`;
}

/** A conventional stable id field on an inbound named-event body, if the sender included one — preferred over the content-hash fallback above, since a real id survives a payload that legitimately changes between a retry and the next send (e.g. an updated timestamp field). */
export function stableEventId(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const obj = body as Record<string, unknown>;
  for (const field of ['eventId', 'event_id', 'id']) {
    const v = obj[field];
    if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 200);
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return null;
}
