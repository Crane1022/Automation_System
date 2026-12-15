import type { NextFunction, Request, Response } from 'express';
import type { Redis } from 'ioredis';

/**
 * Fixed-window rate limiter.
 *
 * Without `redis`: counters are kept in memory, per API instance — fine for a single
 * instance, but a deployment that scales to N instances effectively allows `max * N`.
 * With `redis` (reuses the same Redis connection already used for the queue/event bus —
 * no new infrastructure dependency): counters live in Redis, so the limit holds across
 * every instance sharing that Redis. A Redis error for one request fails OPEN to the
 * in-memory counter for that request rather than blocking traffic on a Redis blip —
 * under-limiting briefly is far cheaper than an outage taking the whole API down with it.
 */
export function rateLimit(opts: { windowMs: number; max: number; key?: (req: Request) => string; redis?: Redis | null }) {
  const keyOf = opts.key ?? ((req: Request) => req.ip ?? 'unknown');
  const hits = new Map<string, { count: number; reset: number }>();

  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
  }, opts.windowMs).unref();

  function localHit(k: string, now: number) {
    let e = hits.get(k);
    if (!e || e.reset <= now) {
      e = { count: 0, reset: now + opts.windowMs };
      hits.set(k, e);
    }
    e.count++;
    return e;
  }

  function respond(res: Response, next: NextFunction, count: number, reset: number, now: number) {
    res.setHeader('RateLimit-Limit', String(opts.max));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, opts.max - count)));
    if (count > opts.max) {
      res.setHeader('Retry-After', String(Math.ceil((reset - now) / 1000)));
      return res.status(429).json({ error: 'Too many requests, slow down.' });
    }
    next();
  }

  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const k = keyOf(req);
    if (!opts.redis) {
      const e = localHit(k, now);
      return respond(res, next, e.count, e.reset, now);
    }
    const rk = `wb:rl:${k}`;
    opts.redis
      .pipeline()
      .incr(rk)
      .pttl(rk)
      .exec()
      .then(async (results) => {
        if (!results) throw new Error('redis pipeline returned no results');
        const [[incrErr, count], [, ttl]] = results as [[Error | null, number], [Error | null, number]];
        if (incrErr) throw incrErr;
        let reset = now + (typeof ttl === 'number' && ttl > 0 ? ttl : opts.windowMs);
        // First hit in the window, or the key somehow has no TTL (e.g. it survived a Redis
        // restart without one) — (re)arm the expiry so the window actually ends.
        if (count === 1 || !(typeof ttl === 'number' && ttl > 0)) {
          await opts.redis!.pexpire(rk, opts.windowMs);
          reset = now + opts.windowMs;
        }
        respond(res, next, count, reset, now);
      })
      .catch((err) => {
        console.error('[rate-limit] redis error, falling back to in-memory for this request:', (err as Error).message);
        const e = localHit(k, now);
        respond(res, next, e.count, e.reset, now);
      });
  };
}
