import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as napi from '@cachekit-io/cachekit-core-ts';
import { InMemoryBackend } from '../test/fixtures/metrics.js';
import type { GetWithTtlResult } from './backends/types.js';
import { createCache } from './cache.js';
import { BackendError } from './errors.js';
import { setLogger } from './logger.js';
import { setJsBlake2b, setKeyHashBinding } from './serialization/blake2b.js';
import { blake2b16Hex } from './serialization/key-generator.js';

/**
 * A core without blake2b128Hex in a process that cannot load @noble/hashes:
 * cache keys still hash, and the short hash that log lines name a key by does
 * not. The line must go out without it. Most of these reports are made inside
 * a catch, so a throw from one would replace the handled failure, and from a
 * background task it would exit the process as an unhandled rejection.
 */

const OPTIONS = { metrics: false, l1: { enabled: false } } as const;
const down = (classification: 'timeout' | 'authentication') => async (): Promise<never> => {
  throw new BackendError('refused', classification);
};

let lines: string[];
const unhandled = vi.fn();

beforeEach(() => {
  lines = [];
  setLogger((message) => void lines.push(message));
  setKeyHashBinding(napi.blake2b256Hex, undefined);
  setJsBlake2b(() => {
    throw new Error('no JS hash');
  });
  expect(() => blake2b16Hex('key')).toThrow('no JS hash');
  unhandled.mockClear();
  process.on('unhandledRejection', unhandled);
});

afterEach(async () => {
  // Node reports an unhandled rejection after the microtasks drain.
  await new Promise((resolve) => setImmediate(resolve));
  process.off('unhandledRejection', unhandled);
  setLogger(null);
  setKeyHashBinding(undefined);
  expect(unhandled).not.toHaveBeenCalled();
});

const reported = (text: string) =>
  vi.waitFor(() => {
    expect(lines).toEqual([expect.stringContaining(text)]);
    expect(lines[0]).toContain('keyHash=unavailable');
  });

describe('a report whose key cannot be hashed', () => {
  it('survives a failed stale revalidation', async () => {
    class Stale extends InMemoryBackend {
      stale = false;
      async getWithTtl(key: string): Promise<GetWithTtlResult | null> {
        const value = await this.get(key);
        if (!value) return null;
        return { value, ttlSeconds: null, isStale: this.stale, ...(this.stale && { freshFor: 0 }) };
      }
      async setWithStaleTtl(key: string, value: Uint8Array): Promise<void> {
        await this.set(key, value);
      }
    }
    const backend = new Stale();
    const origin = vi.fn().mockResolvedValueOnce('v1').mockRejectedValue(new Error('origin down'));
    const wrapped = createCache({ ...OPTIONS, backend }).wrap(origin, {
      namespace: 'svc',
      ttl: 60,
      staleTtl: 60,
    });
    expect(await wrapped()).toBe('v1');
    backend.stale = true;
    expect(await wrapped()).toBe('v1');
    await reported('stale revalidation failed');
  });

  it('reports a get the backend rejects for its credentials', async () => {
    const backend = new InMemoryBackend();
    backend.get = down('authentication');
    expect(await createCache({ ...OPTIONS, backend }).get('k')).toBeNull();
    await reported('backend rejected get as an authentication failure');
  });

  it('reports a set whose value cannot be encoded', async () => {
    await createCache({ ...OPTIONS, backend: new InMemoryBackend() }).set('k', () => 1);
    await reported('set rejected');
  });

  it('reports a failed write-behind', async () => {
    const backend = new InMemoryBackend();
    backend.set = down('timeout');
    const wrapped = createCache({ ...OPTIONS, backend }).wrap(async () => 'v', {
      namespace: 'svc',
      ttl: 60,
      writeBehind: true,
    });
    expect(await wrapped()).toBe('v');
    await reported('write-behind L2 write failed');
  });

  it("reports a failed delete from invalidate('params')", async () => {
    const backend = new InMemoryBackend();
    backend.delete = down('timeout');
    await createCache({ ...OPTIONS, backend }).invalidate('params', { key: 'k' });
    await reported('invalidate("params") L2 delete failed');
  });
});
