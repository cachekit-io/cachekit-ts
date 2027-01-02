import { afterAll, beforeAll, expect } from 'vitest';
import * as napi from '@cachekit-io/cachekit-core-ts';
import {
  hashesInJs,
  setKeyHashBinding,
  usingKeyHashBinding,
} from '../../src/serialization/blake2b.js';

/**
 * The two ways Node hashes a cache key or names a File backend file: through
 * the NAPI binding, and in JS when no binding is set. Vectors must come out
 * byte for byte the same in both. The Workers lane runs the wasm binding
 * (test/workers).
 */
// Without an export, the NAPI lane would hash in JS and still pass.
for (const name of ['blake2b256Hex', 'blake2b128Hex'] as const) {
  if (typeof napi[name] !== 'function') {
    throw new Error(`the NAPI binding has no ${name}: rebuild it`);
  }
}

export const KEY_HASH_LANES = [
  ['NAPI binding', true],
  ['pure JS', false],
] as const;

/** Hash the enclosing describe's keys through the binding or not, and drop it afterwards. */
export function useKeyHashLane(native: boolean): void {
  // A lane that silently fell back to JS, at once or on some vector, would pass
  // and prove nothing.
  const expectLane = () => {
    expect(usingKeyHashBinding()).toBe(native);
    expect(hashesInJs()).toBe(!native);
  };
  beforeAll(() => {
    if (native) setKeyHashBinding(napi.blake2b256Hex, napi.blake2b128Hex);
    else setKeyHashBinding(undefined);
    expectLane();
  });
  afterAll(() => {
    try {
      expectLane();
    } finally {
      setKeyHashBinding(undefined);
    }
  });
}
