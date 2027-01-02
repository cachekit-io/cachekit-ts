import * as core from '@cachekit-io/cachekit-core-ts';
import { logError } from '../logger.js';
import {
  hashesInJs,
  setJsBlake2b,
  setKeyHashBinding,
  type Blake2bHex,
  type JsBlake2b,
} from './blake2b.js';

// Node's BLAKE2b, set up by importing this module: the NAPI binding, and
// @noble/hashes only in a process whose binding cannot hash. Every Node entry
// that hashes imports it.

let noble: JsBlake2b | undefined;

/**
 * @noble/hashes' BLAKE2b, loaded on first use. It is ESM-only and hashing is
 * synchronous, so it goes through require(esm), which needs Node.js 22.12. It
 * is required from this file's own path, so that it resolves as the package's
 * dependency. The path comes from the call stack because one source file serves
 * both builds, and neither `import.meta.url` nor `__filename` exists in both.
 * Node has util.getCallSites wherever it has require(esm).
 *
 * The builtins are fetched here, not imported. Importing them as the package
 * first loads inside a request kept that request's AsyncLocalStorage context
 * for the life of the process, and an esbuild ESM bundle's usual banner already
 * declares `createRequire`.
 *
 * The require can fail while the app is itself loading @noble/hashes. Nothing
 * is kept then, so the next hash tries again.
 */
function loadNoble(): JsBlake2b {
  if (noble !== undefined) return noble;
  try {
    const { getCallSites } = process.getBuiltinModule('node:util');
    const { createRequire } = process.getBuiltinModule('node:module');
    const here = getCallSites(1)[0].scriptName;
    const loaded = createRequire(here)('@noble/hashes/blake2.js') as { blake2b: JsBlake2b };
    noble = loaded.blake2b;
    return noble;
  } catch (error) {
    throw new Error(
      '[cachekit] the native binding cannot hash, and @noble/hashes, which would hash instead, ' +
        'did not load (it needs Node.js 22.12 or later)',
      { cause: error }
    );
  }
}

setJsBlake2b(loadNoble);

// The hashes are read off the namespace, never imported by name: a core-ts
// published before one of them lacks the export, and a named import of a
// missing export fails the whole entry. Without it, that digest stays in JS.
const { blake2b256Hex, blake2b128Hex } = core as {
  blake2b256Hex?: Blake2bHex;
  blake2b128Hex?: Blake2bHex;
};
setKeyHashBinding(blake2b256Hex, blake2b128Hex);

// Without a working binding, load @noble/hashes now, not inside a request or
// while the app imports it later.
if (hashesInJs()) {
  try {
    loadNoble();
  } catch (error) {
    // Not fatal: the next hash in JS tries again, and throws if it must.
    logError(
      '[cachekit] the native binding lacks a working hash and @noble/hashes did not load; the next hash in JS tries again',
      error
    );
  }
}
