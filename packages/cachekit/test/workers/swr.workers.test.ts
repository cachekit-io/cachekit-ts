/**
 * SWR on Workers via ctx.waitUntil — runs inside real workerd.
 *
 * Workers used to force SWR off: workerd cancels
 * fire-and-forget work at response return, so a background refresh died
 * mid-flight and left its key wedged in a permanent "refreshing" state.
 * It is now re-enabled behind a per-request binding —
 * `cache.withExecutionContext(ctx)` — that registers each refresh with the
 * platform via `ctx.waitUntil`. These tests prove, against real
 * ExecutionContexts (`createExecutionContext` /
 * `waitOnExecutionContext` from cloudflare:test):
 *
 * - a stale L1 hit serves immediately and the refresh completes under
 *   waitUntil (L1 and L2 both updated);
 * - concurrent stale hits single-flight (one refresh, not N);
 * - a failing refresh clears its marker instead of wedging the key;
 * - without a bound context, reads fail safe to plain (no-SWR) L1 gets —
 *   no refresh is scheduled, and the key stays refreshable for later
 *   context-bound calls.
 *
 * `swrThresholdRatio: 2` makes every live L1 entry deterministically stale
 * (threshold = originalTtl * ratio * jitter ≥ 1.8×ttl > remaining TTL), so
 * no clock manipulation is needed inside workerd.
 */

import { describe, it, expect } from 'vitest';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { createCache, type Backend, type Cache } from '../../src/workers/index.js';
import { BackendError } from '../../src/errors.js';
import { generateKey } from '../../src/serialization/key-generator.js';

/** In-memory Backend that counts writes, so L2 persistence is observable. */
function memoryBackend(): Backend & { store: Map<string, Uint8Array>; setCalls: number } {
  const store = new Map<string, Uint8Array>();
  return {
    store,
    setCalls: 0,
    async get(key) {
      return store.get(key) ?? null;
    },
    async set(key, value) {
      this.setCalls++;
      store.set(key, value);
    },
    async delete(key) {
      return store.delete(key);
    },
    async exists(key) {
      return store.has(key);
    },
    async close() {},
  };
}

const ALWAYS_STALE_L1 = { swrEnabled: true, swrThresholdRatio: 2 };

describe('SWR via ctx.waitUntil inside workerd', () => {
  it('serves the stale value immediately and completes the refresh under waitUntil', async () => {
    const backend = memoryBackend();
    const cache = createCache({ backend, defaultTtl: 60, l1: ALWAYS_STALE_L1 });
    const ctx = createExecutionContext();
    const bound = cache.withExecutionContext(ctx);

    let calls = 0;
    const fn = bound.wrap(
      async (id: number) => {
        calls++;
        return { id, gen: calls };
      },
      { namespace: 'swr:refresh', ttl: 60 }
    );

    expect(await fn(1)).toEqual({ id: 1, gen: 1 }); // cold miss computes
    expect(backend.setCalls).toBe(1);

    // Stale L1 hit: the OLD value is returned immediately even though the
    // refresh (gen 2) has already been scheduled.
    expect(await fn(1)).toEqual({ id: 1, gen: 1 });

    // waitUntil keeps the refresh alive to completion: L2 re-written…
    await waitOnExecutionContext(ctx);
    expect(backend.setCalls).toBe(2);

    // …and L1 now holds the refreshed value.
    expect(await fn(1)).toEqual({ id: 1, gen: 2 });

    await waitOnExecutionContext(ctx); // drain the refresh that read scheduled
    await cache.close();
  });

  it('single-flights concurrent stale hits — one refresh, not N', async () => {
    const backend = memoryBackend();
    const cache = createCache({ backend, defaultTtl: 60, l1: ALWAYS_STALE_L1 });
    const ctx = createExecutionContext();
    const bound = cache.withExecutionContext(ctx);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    let calls = 0;
    const fn = bound.wrap(
      async () => {
        calls++;
        if (calls > 1) await gate; // hold every refresh in flight
        return { gen: calls };
      },
      { namespace: 'swr:singleflight', ttl: 60 }
    );

    expect(await fn()).toEqual({ gen: 1 }); // cold miss

    // Three stale hits while the first refresh is held in flight: all serve
    // the stale value, and the refresh marker prevents piling on.
    expect(await fn()).toEqual({ gen: 1 });
    expect(await fn()).toEqual({ gen: 1 });
    expect(await fn()).toEqual({ gen: 1 });
    expect(calls).toBe(2); // initial compute + exactly ONE refresh

    release();
    await waitOnExecutionContext(ctx);
    expect(await fn()).toEqual({ gen: 2 });

    await waitOnExecutionContext(ctx);
    await cache.close();
  });

  it('a failing refresh clears its marker instead of wedging the key', async () => {
    const backend = memoryBackend();
    const cache = createCache({ backend, defaultTtl: 60, l1: ALWAYS_STALE_L1 });
    const ctx = createExecutionContext();
    const bound = cache.withExecutionContext(ctx);

    let calls = 0;
    let failNext = false;
    const fn = bound.wrap(
      async () => {
        calls++;
        if (failNext) {
          failNext = false;
          throw new Error('refresh boom');
        }
        return { gen: calls };
      },
      { namespace: 'swr:failure', ttl: 60 }
    );

    expect(await fn()).toEqual({ gen: 1 }); // cold miss

    failNext = true;
    expect(await fn()).toEqual({ gen: 1 }); // stale hit schedules refresh #1 (call 2 — fails)
    await waitOnExecutionContext(ctx);

    // The failed refresh cancelled its marker, so the key is refreshable
    // again — the next stale hit schedules refresh #2 (call 3), which lands.
    expect(await fn()).toEqual({ gen: 1 }); // L1 untouched by the failed refresh
    expect(calls).toBe(3);
    await waitOnExecutionContext(ctx);
    expect(await fn()).toEqual({ gen: 3 });

    await waitOnExecutionContext(ctx);
    await cache.close();
  });

  it('does not overwrite an interleaved explicit write with a stale refresh', async () => {
    const backend = memoryBackend();
    const cache = createCache({ backend, defaultTtl: 60, l1: ALWAYS_STALE_L1 });
    const ctx = createExecutionContext();
    const bound = cache.withExecutionContext(ctx);
    const cacheKey = generateKey('swr:write-race', [1]);

    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let calls = 0;
    const fn = bound.wrap(
      async (id: number) => {
        calls++;
        if (calls > 1) await refreshGate;
        return { id, source: calls === 1 ? 'initial' : 'refresh' };
      },
      { namespace: 'swr:write-race', ttl: 60 }
    );

    expect(await fn(1)).toEqual({ id: 1, source: 'initial' });
    expect(await fn(1)).toEqual({ id: 1, source: 'initial' });
    expect(calls).toBe(2); // the stale refresh is now paused in computeFn

    const newer = { id: 1, source: 'explicit-write' };
    await cache.set(cacheKey, newer, { ttl: 60, namespace: 'swr:write-race' });
    releaseRefresh();
    await waitOnExecutionContext(ctx);

    // Refresh persistence is L2-only; completeRefresh sees the newer L1
    // version and rejects the stale result instead of resurrecting it.
    expect(await cache.get(cacheKey)).toEqual(newer);

    await cache.close();
  });

  // Workers does not wait for a write of the key already in flight, so the
  // refresh must see a newer one from the moment it is issued, not once it lands.
  const newerWrites: Record<string, (cache: Cache, key: string) => Promise<unknown>> = {
    'set()': (cache, key) => cache.set(key, { gen: 999 }, { ttl: 60, namespace: 'swr:l2-race' }),
    'delete()': (cache, key) => cache.delete(key),
    'invalidate("params")': (cache, key) => cache.invalidate('params', { key }),
  };
  it.each(
    Object.keys(newerWrites).flatMap((op) => [
      [op, 'landed'],
      [op, 'still in flight'],
    ])
  )('a refresh still computing at a newer %s sends nothing to L2: %s', async (op, state) => {
    const backend = memoryBackend();
    const cache = createCache({ backend, defaultTtl: 60, l1: ALWAYS_STALE_L1 });
    const ctx = createExecutionContext();
    const namespace = 'swr:l2-race';
    const cacheKey = generateKey(namespace, []);

    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let calls = 0;
    const fn = cache.withExecutionContext(ctx).wrap(
      async () => {
        calls++;
        if (calls > 1) await refreshGate;
        return { gen: calls };
      },
      { namespace, ttl: 60 }
    );
    expect(await fn()).toEqual({ gen: 1 });
    expect(await fn()).toEqual({ gen: 1 }); // the refresh parks in its compute
    expect(calls).toBe(2);

    // The store applies the newer op at once; only its response is held back.
    let land!: () => void;
    const gate = new Promise<void>((resolve) => {
      land = resolve;
    });
    const { set, delete: remove } = backend;
    backend.set = async (...args) => {
      backend.set = set;
      await backend.set(...args);
      await gate;
    };
    backend.delete = async (...args) => {
      backend.delete = remove;
      const existed = await backend.delete(...args);
      await gate;
      return existed;
    };
    if (state === 'landed') land();
    const newer = newerWrites[op]!(cache, cacheKey);
    if (state === 'landed') await newer;
    const isSet = op === 'set()';
    if (!isSet) backend.set = set; // only the newer op is held back

    releaseRefresh();
    await waitOnExecutionContext(ctx);
    land();
    await newer;

    expect(backend.setCalls).toBe(isSet ? 2 : 1); // the refresh's PUT never went out
    const l2View = createCache({ backend, defaultTtl: 60, l1: { enabled: false } });
    expect(await l2View.get(cacheKey)).toEqual(isSet ? { gen: 999 } : null);
    await l2View.close();
    await cache.close();
  });

  it('a refresh whose first PUT failed does not retry over a set() that landed meanwhile', async () => {
    const backend = memoryBackend();
    const cache = createCache({
      backend,
      defaultTtl: 60,
      l1: ALWAYS_STALE_L1,
      reliability: { retry: { maxAttempts: 2, baseDelay: 100, jitter: false } },
    });
    const ctx = createExecutionContext();
    const namespace = 'swr:retry-race';
    const cacheKey = generateKey(namespace, []);
    let calls = 0;
    const fn = cache
      .withExecutionContext(ctx)
      .wrap(async () => ({ gen: ++calls }), { namespace, ttl: 60 });
    expect(await fn()).toEqual({ gen: 1 });

    const put = backend.set.bind(backend);
    let failed!: () => void;
    const firstAttempt = new Promise<void>((resolve) => {
      failed = resolve;
    });
    backend.set = async () => {
      backend.set = put;
      failed();
      throw new BackendError('unavailable', 'transient');
    };
    expect(await fn()).toEqual({ gen: 1 }); // starts the refresh
    await firstAttempt; // it now backs off
    await cache.set(cacheKey, { gen: 999 }, { ttl: 60, namespace });
    const writes = backend.setCalls;
    await waitOnExecutionContext(ctx);

    expect(backend.setCalls).toBe(writes); // no second attempt
    const l2View = createCache({ backend, defaultTtl: 60, l1: { enabled: false } });
    expect(await l2View.get(cacheKey)).toEqual({ gen: 999 });
    await l2View.close();
    await cache.close();
  });

  it('fails safe without a bound context: plain L1 reads, no refresh, no wedge', async () => {
    const backend = memoryBackend();
    const cache = createCache({ backend, defaultTtl: 60, l1: ALWAYS_STALE_L1 });

    let calls = 0;
    const compute = async () => {
      calls++;
      return { gen: calls };
    };
    const options = { namespace: 'swr:unbound', ttl: 60 } as const;

    const unbound = cache.wrap(compute, options);
    expect(await unbound()).toEqual({ gen: 1 }); // cold miss
    expect(await unbound()).toEqual({ gen: 1 }); // plain L1 hit — no SWR read

    // Nothing was scheduled fire-and-forget: the compute count stays put
    // even after pending microtasks/macrotasks drain.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toBe(1);

    // The unbound reads took no refresh marker, so the same key refreshes
    // normally once a request context IS bound (same namespace + args ⇒
    // same cache key, shared L1).
    const ctx = createExecutionContext();
    const boundFn = cache.withExecutionContext(ctx).wrap(compute, options);
    expect(await boundFn()).toEqual({ gen: 1 }); // stale hit, schedules refresh
    await waitOnExecutionContext(ctx);
    expect(await boundFn()).toEqual({ gen: 2 });

    await waitOnExecutionContext(ctx);
    await cache.close();
  });
});

/**
 * Server stale-grace (WrapOptions.staleTtl) inside workerd: a server-stale L2
 * read is served at once and revalidated under ctx.waitUntil; without a bound
 * context it is a plain miss, recomputed in the request.
 */
describe('server stale-grace inside workerd', () => {
  /** The server's view: `stale` keys answer from their stale window; a write freshens. */
  function staleGraceBackend() {
    const store = new Map<string, Uint8Array>();
    const stale = new Set<string>();
    const writes: { ttl: number; staleTtl: number }[] = [];
    const backend: Backend = {
      async get(key) {
        return store.get(key) ?? null;
      },
      async getWithTtl(key) {
        const value = store.get(key);
        return value ? { value, ttlSeconds: null, isStale: stale.has(key) } : null;
      },
      async set() {
        throw new Error('a stale-grace wrap writes through setWithStaleTtl');
      },
      async setWithStaleTtl(key, value, ttl, staleTtl) {
        writes.push({ ttl, staleTtl });
        store.set(key, value);
        stale.delete(key);
      },
      async delete(key) {
        return store.delete(key);
      },
      async exists(key) {
        return store.has(key);
      },
      async close() {},
    };
    const expire = () => store.forEach((_value, key) => stale.add(key));
    return { backend, writes, expire };
  }

  const options = { namespace: 'swr:grace', ttl: 10, staleTtl: 60 } as const;

  it('serves stale and completes the revalidation under waitUntil', async () => {
    const { backend, writes, expire } = staleGraceBackend();
    const seed = createCache({ backend });
    await seed.wrap(async () => 'v1', options)();
    await seed.close();
    expire();

    const reader = createCache({ backend });
    const ctx = createExecutionContext();
    let calls = 0;
    const fn = reader.withExecutionContext(ctx).wrap(async () => `v${++calls + 1}`, options);

    expect(await fn()).toBe('v1');
    await waitOnExecutionContext(ctx);
    expect(calls).toBe(1);
    expect(writes).toEqual([
      { ttl: 10, staleTtl: 60 },
      { ttl: 10, staleTtl: 60 },
    ]);
    expect(await fn()).toBe('v2'); // read from L2; the revalidation's write skipped L1

    await reader.close();
  });

  it('recomputes in the request without a bound context', async () => {
    const { backend, writes, expire } = staleGraceBackend();
    const seed = createCache({ backend });
    await seed.wrap(async () => 'v1', options)();
    await seed.close();
    expire();

    const reader = createCache({ backend });
    expect(await reader.wrap(async () => 'v2', options)()).toBe('v2');
    expect(writes).toHaveLength(2);

    await reader.close();
  });
});
