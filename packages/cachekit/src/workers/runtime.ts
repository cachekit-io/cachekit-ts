/**
 * Cloudflare Workers runtime wiring: CachekitIO backend + wasm32
 * cachekit-core bindings (@cachekit-io/cachekit-core-wasm), with AES-256-GCM
 * through WebCrypto (./webcrypto.ts).
 *
 * Everything protocol-critical (AAD construction, envelope semantics,
 * interop) is shared with Node via cache-core.ts / manager-core.ts — this
 * file only swaps the platform bindings.
 *
 * Semantics deltas vs Node (documented in the README Workers section):
 * - wasm cachekit-core derives the keys; each derived AES key is then
 *   imported once as a non-extractable CryptoKey, and its JS copy and the
 *   wasm key handle are wiped at init. The master key, like on Node, stays
 *   in the JS heap as the configured hex string.
 * - wasm instantiation is a one-time synchronous cost per isolate.
 */

import {
  ensureInitialized,
  ByteStorage as WasmByteStorage,
  deriveKey,
  deriveTenantKeys,
} from '@cachekit-io/cachekit-core-wasm';
import * as core from '@cachekit-io/cachekit-core-wasm';
import * as cloudflareWorkers from 'cloudflare:workers';
import { blake2b } from '@noble/hashes/blake2.js';
import type { CacheOptions, SecureCache } from '../types/cache.js';
import type { CachekitIOBackendConfig } from '../backends/types.js';
import { cachekitio } from '../backends/cachekitio-factory.js';
import { CacheImpl, type CacheRuntime, type ExecutionContextLike } from '../cache-core.js';
import { EncryptionManagerCore, type EncryptionBindings } from '../encryption/manager-core.js';
import { webCryptoEncryptionBindings } from './webcrypto.js';
import { ConfigurationError } from '../errors.js';
import { KEY_GEN_MAX_SIZE } from '../constants.js';
import { setTelemetryBindingsReader } from '../backends/telemetry.js';
import {
  jsBlake2bHex,
  setJsBlake2b,
  setKeyHashBinding,
  type Blake2bHex,
} from '../serialization/blake2b.js';

// Keys hash in JS until something here instantiates the wasm module.
setJsBlake2b(() => blake2b);

// CACHEKIT_TELEMETRY is read from the Worker's bindings as well as from
// process.env (API-94), through the env that cloudflare:workers exports.
// Under disallow_importable_env that env is empty, so a binding set to off
// would go unread: the reader throws instead, and an unreadable source is off.
// The module is read through its namespace, so a workerd without the
// importable env still loads this entry; it reads as unreadable too.
setTelemetryBindingsReader(() => {
  const flags = (globalThis as { Cloudflare?: { compatibilityFlags?: Record<string, boolean> } })
    .Cloudflare?.compatibilityFlags;
  const env = cloudflareWorkers.env;
  if (flags?.disallow_importable_env) {
    throw new Error("disallow_importable_env hides the Worker's bindings");
  }
  if (flags === undefined || env == null) {
    throw new Error("this workerd does not say whether it exports the Worker's bindings");
  }
  return env.CACHEKIT_TELEMETRY;
});

let keyHashBindingTried = false;

/**
 * Instantiate the wasm module, and hash cache keys through it from then on.
 * Until something here first needs the module (a compression-on cache, or
 * encryption), keys are hashed in JS, with the same result.
 *
 * The hashes are read off the namespace, never imported by name: a core-wasm
 * published before one of them lacks the export, and that digest then stays in
 * JS. They copy their input into wasm memory, which never shrinks, so input
 * past the key size limit (a large interop argument list, a large binary
 * argument's bytes, or a very long key) is hashed in JS instead.
 */
function initWasm(): void {
  ensureInitialized();
  if (keyHashBindingTried) return;
  keyHashBindingTried = true;
  const { blake2b256Hex, blake2b128Hex } = core as {
    blake2b256Hex?: Blake2bHex;
    blake2b128Hex?: Blake2bHex;
  };
  setKeyHashBinding(upToKeySize(blake2b256Hex, 32), upToKeySize(blake2b128Hex, 16));
}

/** `wasmHash` for input up to the key size limit, and JS past it. */
function upToKeySize(wasmHash: Blake2bHex | undefined, dkLen: number): Blake2bHex | undefined {
  if (typeof wasmHash !== 'function') return undefined;
  return (data) => (data.length <= KEY_GEN_MAX_SIZE ? wasmHash(data) : jsBlake2bHex(data, dkLen));
}

function workersEncryptionBindings(): EncryptionBindings {
  initWasm();
  return webCryptoEncryptionBindings({ deriveKey, deriveTenantKeys });
}

/**
 * High-level encryption manager: keys derived by the wasm32 cachekit-core
 * build, AES-256-GCM through WebCrypto.
 *
 * Same protocol behavior as the Node EncryptionManager (AAD v0x03,
 * HKDF-SHA256 tenant keys, counter nonces, getEncryptionCount monitoring) —
 * both subclass EncryptionManagerCore and differ only in bindings.
 */
export class EncryptionManager extends EncryptionManagerCore {
  /**
   * @param masterKey - Hex-encoded master key (exactly 32 bytes = 64 hex chars)
   * @param tenantId - Optional tenant ID for key derivation isolation
   * @param previousMasterKeys - Decrypt-only previous master keys (max 3,
   *   same hex format) for a key-rotation grace window; reads attempt keys
   *   sequentially, current first, writes always use masterKey
   * @throws {ConfigurationError} on invalid configuration, as listed on the
   *   {@link EncryptionManagerCore} constructor
   */
  constructor(masterKey: string, tenantId?: string, previousMasterKeys?: readonly string[]) {
    super(masterKey, tenantId, async () => workersEncryptionBindings(), previousMasterKeys);
  }
}

/**
 * ByteStorage envelope codec (LZ4 + xxHash3-64) backed by the wasm build.
 * Byte-identical output to the NAPI ByteStorage.
 */
export class ByteStorage extends WasmByteStorage {
  constructor() {
    initWasm();
    super();
  }
}

const workersRuntime: CacheRuntime = {
  resolveBackend(config: CacheOptions['backend']) {
    if ('get' in config) {
      return config;
    }
    if ('apiKey' in config) {
      return cachekitio(config as CachekitIOBackendConfig);
    }
    // RedisBackendConfig — ioredis is TCP + Node-only, never bundled here.
    throw new ConfigurationError(
      'Redis backends are not supported on Cloudflare Workers. ' +
        'Use the CachekitIO backend (createCache.io / backend: { apiKey }), ' +
        'Workers KV (backend: workersKV({ kv: env.MY_KV })), ' +
        'the Cache API (backend: workersCacheAPI()), ' +
        'or pass a custom Backend instance.'
    );
  },
  createByteStorage: () => new ByteStorage(),
  createEncryption: (config) =>
    new EncryptionManager(config.masterKey, config.tenantId, config.previousMasterKeys),
  // No createInvalidationChannel: Redis Pub/Sub is Node-only. cache-core
  // fails fast with a ConfigurationError if `invalidation` is configured.

  // workerd cancels fire-and-forget work when the response returns, and a
  // cancelled refresh never clears its "refreshing" marker — so SWR
  // refreshes only schedule through a request context bound via
  // cache.withExecutionContext(ctx) (they ride ctx.waitUntil). Reads
  // without a bound context fall back to plain L1 gets: no marker taken,
  // nothing to wedge. writeBehind follows the same rule: without a bound
  // context its L2 write stays on the caller's path.
  swrRequiresWaitUntil: true,
};

/**
 * The Workers cache surface: SecureCache plus the per-request context
 * binding that enables SWR background refreshes (see withExecutionContext).
 */
export interface WorkersCache extends SecureCache {
  /**
   * Bind the current request's ExecutionContext, returning a request-scoped
   * view (shared state, same nonce counters) whose SWR refreshes are kept
   * alive past response return via `ctx.waitUntil`, as are its
   * distributed-lock releases and `writeBehind` L2 writes. Wrap functions
   * through the view inside the fetch handler; without it, reads are plain
   * L1 gets (no SWR, fail-safe), a lock release can be cancelled, holding
   * the lease for lockTimeoutMs, and `writeBehind` writes on the caller's
   * path.
   */
  withExecutionContext(ctx: ExecutionContextLike): SecureCache;
}

/**
 * Create a configured cache instance on Cloudflare Workers.
 *
 * Same API as the Node createCache, with the Workers backend surface:
 * CachekitIO, Workers KV (`workersKV`), the Cache API (`workersCacheAPI`),
 * or any custom Backend instance — compression and zero-knowledge
 * encryption included. Redis backends and cross-instance invalidation are
 * Node-only. SWR background refresh requires binding the request's
 * ExecutionContext per request — `cache.withExecutionContext(ctx)` — so
 * workerd keeps the refresh alive past response return; so does deferring
 * a `writeBehind` L2 write.
 */
export function createWorkersCache(options: CacheOptions): WorkersCache {
  return new CacheImpl(options, workersRuntime);
}
