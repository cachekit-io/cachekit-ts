import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Core from '@cachekit-io/cachekit-core-ts';
import { FULL_PATH_KEYS, PINNED_NAMESPACE } from '../../test/fixtures/auto-mode-keys.js';
import fileBackend from '../../test/protocol/fixtures/file-backend.json' with { type: 'json' };

/**
 * What importing node-blake2b.ts sets up, for a core with and without its
 * hashes. test/node-entry/hash-binding.test.ts runs the same cases on the built
 * entries in real processes, where a load of @noble/hashes can be seen.
 */

const CORE = '@cachekit-io/cachekit-core-ts';
const { args, key } = FULL_PATH_KEYS[0]!;
const { key_utf8, filename } = fileBackend.vectors[0]!;

/** A fresh copy of the hashing modules, set up over `core`'s hashes. */
async function setUp(hashes: (core: typeof Core) => object) {
  const core = await vi.importActual<typeof Core>(CORE);
  vi.doMock(CORE, () => ({ blake2b256Hex: undefined, blake2b128Hex: undefined, ...hashes(core) }));
  const log = vi.fn();
  (await import('../logger.js')).setLogger(log);
  await import('./node-blake2b.js');
  const { hashesInJs } = await import('./blake2b.js');
  const { blake2b16Hex, generateKey } = await import('./key-generator.js');
  return { log, hashesInJs, blake2b16Hex, key: () => generateKey(PINNED_NAMESPACE, [...args]) };
}

beforeEach(() => vi.resetModules());
afterEach(() => {
  vi.doUnmock(CORE);
  vi.restoreAllMocks();
});

describe('node-blake2b', () => {
  it('is what gives blake2b.ts a hash: without an entry there is none', async () => {
    const { blake2b256Hex } = await import('./blake2b.js');
    expect(() => blake2b256Hex(new Uint8Array(1))).toThrow('no BLAKE2b is set up');
  });

  it('hashes through a core that has both hashes', async () => {
    const node = await setUp(({ blake2b256Hex, blake2b128Hex }) => ({
      blake2b256Hex,
      blake2b128Hex,
    }));
    expect(node.hashesInJs()).toBe(false);
    expect(node.key()).toBe(key);
    expect(node.blake2b16Hex(key_utf8)).toBe(filename);
  });

  it('hashes in JS, with the same result, for a core that has neither', async () => {
    const node = await setUp(() => ({}));
    expect(node.hashesInJs()).toBe(true);
    expect(node.key()).toBe(key);
    expect(node.blake2b16Hex(key_utf8)).toBe(filename);
    expect(node.log).not.toHaveBeenCalled();
  });

  it('reports at import that nothing can hash, and hashes once @noble/hashes loads', async () => {
    const builtin = vi.spyOn(process, 'getBuiltinModule').mockImplementation(() => {
      throw new Error('not yet');
    });
    const node = await setUp(() => ({}));
    expect(node.log).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('@noble/hashes did not load'),
      expect.objectContaining({ cause: expect.objectContaining({ message: 'not yet' }) })
    );
    expect(() => node.key()).toThrow('did not load');
    builtin.mockRestore();
    expect(node.key()).toBe(key);
  });
});
