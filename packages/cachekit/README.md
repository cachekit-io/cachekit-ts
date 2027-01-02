# @cachekit-io/cachekit

[![npm](https://img.shields.io/npm/v/@cachekit-io/cachekit.svg)](https://www.npmjs.com/package/@cachekit-io/cachekit) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/cachekit-io/cachekit-ts/blob/main/packages/cachekit/LICENSE)

> **Caching for Python, TypeScript and Rust, with opt-in zero-knowledge encryption, circuit breakers and stampede protection.**

Backend-agnostic caching for TypeScript/Node.js — works with Redis, Memcached, File, Workers KV, or CacheKit Cloud.

> [!NOTE]
> **Status: beta** — This SDK is open source and in beta ahead of 1.0. APIs are stabilising; minor breaking changes may still occur between 0.x releases. CacheKit Cloud, the hosted service, is in closed beta: sign-up is by waitlist at [dash.cachekit.io](https://dash.cachekit.io).

> [!WARNING]
> **Upgrading**: breaking changes are in the [changelog](https://github.com/cachekit-io/cachekit-ts/blob/main/packages/cachekit/CHANGELOG.md). Entries an older release wrote to an encrypted cache (`secure`, `io` with `encryption`, or `createCache()` with `encryption`) that has no `tenantId`, or whose backend keeps a non-empty `keyPrefix`, no longer authenticate. Once no old instance is still writing, delete those entries, or move to a fresh `keyPrefix` where your backend takes one. Do not wait out the TTL: until such an entry expires or is overwritten, every read of it is a miss (an `EncryptionError` where graceful degradation is off), and an entry without a TTL never expires.

## Requirements

- Node.js 22+ (Node entrypoint) or Cloudflare Workers (workerd)
- Redis 6+ (Node Redis backends)

## Installation

```bash
npm install @cachekit-io/cachekit
# or
pnpm add @cachekit-io/cachekit
```

## Quick start

```typescript
import { createCache } from '@cachekit-io/cachekit';

// Create a production cache in one line
const cache = createCache.production({ url: 'redis://localhost:6379' });

// Direct key-value operations
await cache.set('user:123', { name: 'Alice', email: 'alice@example.com' });
const user = await cache.get('user:123');

// Function caching with wrap()
const getUser = cache.wrap(
  async (id: number) => {
    return db.users.findUnique({ where: { id } });
  },
  { namespace: 'users:getUser', ttl: 3600 }
);

// Cached - computes on first call, returns from cache after
const user = await getUser(123);

// Cleanup
await cache.close();
```

## Features

Hybrid TypeScript-Rust design with L1 in-memory cache, SWR, circuit breaker, and optional zero-knowledge encryption.

- **Dual-layer caching**: L1 in-memory + pluggable L2 (Redis, CacheKit Cloud, Memcached, Workers KV, local File); see [Performance](#performance) for what a hit costs
- **Stale-while-revalidate**: Serve stale data while refreshing in background
- **Stampede protection**: Cold-miss single-flight per process (always on) + opt-in cross-process distributed locks
- **Zero-knowledge encryption**: Optional AES-256-GCM client-side encryption
- **Circuit breaker**: Automatic failure isolation with exponential backoff
- **TypeScript-first**: Full type safety with strict mode
- **Cross-language compatible**: Protocol v1.0 compatible with Python SDK

## Intent presets

Instead of manually wiring backends, reliability, and encryption, declare what you want:

```typescript
import { createCache } from '@cachekit-io/cachekit';

// Speed-first — no circuit breaker, retry, or graceful degradation; errors propagate
const fast = createCache.minimal({
  url: 'redis://localhost:6379',
  ttl: 300,
});

// Reliability-first — circuit breaker + retry + degradation (production services)
const reliable = createCache.production({
  url: 'redis://localhost:6379',
  ttl: 600,
});

// Zero-knowledge encryption — production reliability + AES-256-GCM (PII, GDPR)
const encrypted = createCache.secure({
  url: 'redis://localhost:6379',
  masterKey: process.env.CACHEKIT_MASTER_KEY!, // or set CACHEKIT_MASTER_KEY env var
});

// CacheKit Cloud — zero infrastructure, hosted for you
const managed = createCache.io({
  apiKey: process.env.CACHEKIT_API_KEY!, // or set CACHEKIT_API_KEY env var
  ttl: 3600,
});
```

Each intent pre-configures the full stack with sensible defaults:

| Intent       | Backend        | Circuit Breaker   | Retry | Degradation            | L1 SWR | Encryption  | Default TTL |
| ------------ | -------------- | ----------------- | ----- | ---------------------- | ------ | ----------- | ----------- |
| `minimal`    | Redis          | Off               | Off   | Off — errors propagate | Off    | No          | 300s        |
| `production` | Redis          | On (threshold: 5) | On    | On                     | On     | No          | 600s        |
| `secure`     | Redis          | On (threshold: 5) | On    | On                     | On     | AES-256-GCM | 600s        |
| `io`         | CacheKit Cloud | On (threshold: 5) | On    | On                     | On     | Optional    | 3600s       |

Every intent takes `ttl`, `l1`, `serializer`, `compression` and `invalidation`;
`production`, `secure` and `io` also take `reliability` and `metrics`
overrides. `minimal` turns L1 SWR and the namespace index off by default; an
explicit `l1.swrEnabled` or `l1.namespaceIndex` overrides that.

Each intent accepts only the options in its own type (`MinimalOptions`,
`ProductionOptions`, `SecureOptions`, `IOOptions`) and throws
`ConfigurationError` at construction for any other own enumerable option that
is not `undefined`. The check covers plain JavaScript and non-literal objects,
which TypeScript's excess-property check does not reach. The encryption
options below, and `backend` and `url` on `io`, throw however they are
defined: through a prototype, a class getter or a non-enumerable property too.

- `encryption`, `masterKey`, `previousMasterKeys` or `tenantId` on `minimal` or
  `production` throws. For an encrypted cache use `secure`, `io` with
  `encryption`, or `createCache()` with `encryption`.
- `encryption` on `secure` throws: pass `masterKey`, `previousMasterKeys` and
  `tenantId` as top-level options. A `tenantId` that is set must be a non-empty
  string, on every path that takes one.
- `masterKey`, `previousMasterKeys` or `tenantId` at the top level of `io`
  throws: nest them under `encryption`.
- `backend`, `url` and `keyPrefix` on `io` throw, as does `keyPrefix` alongside
  a `backend` instance (set the prefix on the instance).
- `stampede` (distributed locking) is a `createCache()` option; every intent
  rejects it.

## Configuration

The original `createCache(options)` API is still available for full control:

```typescript
const cache = createCache({
  // Required: a backend. Redis here; Memcached, File and CacheKit Cloud also work (see Backends)
  backend: {
    url: 'redis://localhost:6379',
    keyPrefix: 'myapp:',
  },

  // Default TTL in seconds
  defaultTtl: 3600,

  // L1 in-memory cache (enabled by default)
  l1: {
    enabled: true,
    maxEntries: 1000,
    maxMemory: 50 * 1024 * 1024, // 50MB
  },

  // Optional: Client-side encryption. Zero-knowledge covers every layer —
  // L1 holds the same ciphertext L2 does, so an L1 hit costs a decrypt and
  // AAD verify rather than being free, and no plaintext is resident in the
  // heap between reads. Matches cachekit-py and cachekit-rs.
  // Key rotation: see "Master-Key Rotation" below.
  encryption: {
    masterKey: process.env.CACHEKIT_MASTER_KEY!, // hex-encoded, exactly 32 bytes
    tenantId: 'tenant-123', // for multi-tenant key isolation
  },

  // Reliability settings
  reliability: {
    circuitBreaker: {
      failureThreshold: 10,
      timeout: 5000,
    },
    retry: {
      maxAttempts: 3,
      baseDelay: 100,
      deadline: 5000, // optional: one budget in ms for all attempts
    },
  },

  // Serializer DoS-protection limits — see "Value size limits" below.
  serializer: {
    maxEncodedSize: 1024 * 1024, // 1 MiB default; must be a positive safe integer
    maxDecodedSize: 10 * 1024 * 1024, // 10 MiB default; must be a positive safe integer
    maxDepth: 100, // default; must be an integer from 32 to 1024, else ConfigurationError
    maxCollectionSize: 10_000, // default; must be a positive safe integer
  },

  // ByteStorage envelope (LZ4 + integrity). Defaults to true on every
  // built-in backend.
  compression: true,
});
```

### Value size limits — the 1 MiB default is a cache-off switch, not a suggestion

`set()` (and every `wrap()` store) rejects values whose encoded size exceeds
`serializer.maxEncodedSize` — **1 MiB by default** — with `ValueTooLargeError`.
Two things make this rejection easy to miss in production:

- **Graceful degradation is on for `production`, `secure`, and `io`**, and it
  treats a failed `set()` as "skip silently" — the call resolves normally.
- **`minimal` disables graceful degradation**, so an oversized `set()` throws
  `ValueTooLargeError` loudly; the caller's own try/catch is the failure
  boundary. The `minimal` example below raises the limit to avoid that failure.
- Consumers that guard `set()` with try/catch (correctly — cache failures
  shouldn't fail requests) absorb the error the same way.

Either way the result is a cache that quietly never stores exactly its
largest — often hottest — values, while small values keep caching fine. If
your responses can exceed 1 MiB (large API payloads, reports, aggregates),
raise both limits up front:

```typescript
const cache = createCache.minimal({
  backend: workersCacheAPI(),
  serializer: {
    maxEncodedSize: 64 * 1024 * 1024,
    maxDecodedSize: 64 * 1024 * 1024, // must cover reads of what you write
  },
});
```

`maxDecodedSize` is also a **security bound**: backend bytes are untrusted, and
decoding materialises them into objects that cost several times their wire size
in heap (a legal payload can inflate ~40×). Nested forged collection headers
can no longer amplify unbounded — reads are structurally depth-bounded before
the decoder allocates — but `maxDecodedSize` still sets the ceiling
on a single untrusted decode's transient memory. It also bounds decompression:
an envelope that declares more than `maxDecodedSize`, or carries a payload too
large for what it declares, is never unpacked, so the core codec never
allocates for it. Size it against your runtime's memory limit (and, on a shared/concurrent runtime, against peak concurrent
reads), not just your largest value: on a 128 MiB Workers isolate a 10 MiB cap
already permits a multi-hundred-MiB transient.

Every limit is validated when the cache is created. `maxEncodedSize`,
`maxDecodedSize` and `maxCollectionSize` must be positive safe integers;
anything else — `undefined`, `NaN`, `Infinity`, `0`, a negative or a fraction —
throws `ConfigurationError` naming the field, before the cache opens a
connection from a `url` or `apiKey` config. So
`maxDecodedSize: Number(process.env.LIMIT)` fails loudly when the variable is
unset instead of silently switching the bound off. For "no practical limit",
pass `Number.MAX_SAFE_INTEGER`.

The SDK also reports every rejected `set()` through its
[pluggable logger](#observability) as a rate-limited, greppable
`[cachekit] set rejected, value NOT cached (keyHash=...)` line — watch for it
after deploying a new cache. That covers size rejections and every other value
the serializer cannot encode: nesting past `maxDepth`, a collection past
`maxCollectionSize`, an unsupported binary type (see
[Binary values](#binary-values)), or a function or `BigInt`. The line gives
a fixed reason for the class of rejection and never the error's own message,
since an error thrown by the value itself (a getter or a proxy) may carry the
value or key. Only a size rejection's line suggests raising the limits. The rate limit is one line per
minute per cache, not per key. (An interop-mode rejection always throws to the
caller instead, and only its size rejections are logged.)

The line, like every `keyHash=` line the SDK logs, carries a non-reversible
blake2b digest of the cache key rather than the key itself (keys are
caller-controlled and may embed sensitive data); to match a digest to a suspect
key, hash the key with blake2b (16-byte output, hex). This is the same digest
the File backend uses as its on-disk filename, so on that backend a logged
`keyHash` names the entry's cache file directly. (Backends have their own hard
ceilings too: Workers KV values cap at 25 MiB, Memcached items at 1 MiB
server-side, CacheKit Cloud per plan.)

### Binary values

A `Uint8Array`, including a Node `Buffer`, is stored as MessagePack `bin` and
read back as a `Uint8Array` with the same bytes (a `Buffer` may come back as a
plain `Uint8Array`). It counts against `serializer.maxEncodedSize` like any other
value, so the 1 MiB default above applies. Other binary types — `Float32Array`
and the other typed arrays, `DataView`, `ArrayBuffer` — are rejected with
`SerializationError`, because they would read back as a `Uint8Array` rather than
the type you stored. As with a size rejection, graceful degradation absorbs that
error: `set()` resolves and nothing is stored, and the logger gets the same
`[cachekit] set rejected` line. Store the bytes and rebuild the type on read:

```typescript
await cache.set('embedding', new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength));
const bytes = await cache.get<Uint8Array>('embedding');
// Copy first: the result can be an unaligned view into a larger buffer.
const restored = bytes && new Float32Array(new Uint8Array(bytes).buffer);
```

In auto mode, function arguments are different: keys are hashed, never decoded,
so a `wrap()`ed function can take any binary type. A `Uint8Array` or `Buffer` is
hashed by its bytes; any other binary type by its type and a fixed-size digest of
its bytes, so a large `ArrayBuffer` counts only 32 bytes toward the limit below.
The digest reads every byte on the calling thread, so its cost grows with the
buffer: bound a request body's size before passing it as an argument.
All of a call's arguments share one 64 KiB encoded limit; past it, the call
throws `ValueTooLargeError` rather than bypassing the cache. Interop mode accepts
only `Uint8Array` arguments.

### Key size limit on secure caches

A secure cache binds the full cache key it passes to the backend, the
backend's `keyPrefix` included, into the AES-GCM additional authenticated data
(AAD), so ciphertext copied to another key or prefix fails authentication. The
encryption core rejects an AAD over **64 KiB** (`MAX_AAD_SIZE`, 65 536 bytes).
The AAD adds 28 bytes (29 with compression off) plus your tenant id (`default`,
7 bytes, when none is set) to the prefixed key, so the key limit is just under
64 KiB, counted in UTF-8 bytes rather than string length. `get()`, `set()` and `wrap()` on a secure cache throw
`ConfigurationError` for a longer key, before any backend call. Graceful
degradation does not absorb it, and it never counts toward the circuit breaker.
A `wrap()` key is your `namespace`, a `:` and a 64-character hash (65 bytes), so
`wrap()` hits this only through a namespace that fills the rest of the budget:
keep namespaces short, and never build one from raw input. (Interop namespaces
and operations are capped at 64 characters, so interop keys cannot reach it.) If
you key a secure cache by raw input such as a URL or query string, hash it
first. Caches without encryption have no such limit, though a backend may impose
its own.

## Backends

Four backends implement the same `Backend` interface (raw bytes in/out) and plug into `createCache({ backend })` interchangeably:

| Backend        | Import                                                      | Runtime       | Notes                                                                                                                                                                                                                                          |
| -------------- | ----------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Redis          | `redis` from `@cachekit-io/cachekit`                        | Node          | ioredis; TTL inspection + distributed locking                                                                                                                                                                                                  |
| CacheKit Cloud | `cachekitio` from `@cachekit-io/cachekit`                   | Node, Workers | fetch-based; TTL + locking variants; accepts finite TTLs > 0 up to 2,592,000 s (30 days) in the latest release; Unreleased: 7,776,000 s (90 days), fractional values round up; invalid values throw `ConfigurationError` per the protocol spec |
| Memcached      | `memcached` from `@cachekit-io/cachekit/backends/memcached` | Node          | memjs (binary protocol, multi-server); requires the optional `memjs` peer dependency                                                                                                                                                           |
| File           | `file` from `@cachekit-io/cachekit/backends/file`           | Node          | local disk, on-disk format shared with cachekit-py                                                                                                                                                                                             |

The Memcached and File backends are **Node-runtime only** and live behind subpath exports, so the root entry never loads `memjs` or the File backend. The root entry is itself **Node-only**: it loads `node:crypto` and the NAPI core, whose loader requires `node:fs`. ioredis loads when the app creates a Redis backend, not when it imports the package, so an app that never uses Redis never loads it; commands issued before the load finishes wait for it. Bundlers follow that load, so a bundle that uses Redis carries ioredis. ioredis is CommonJS and requires Node builtins, so an esbuild ESM bundle for Node needs `require` defined (the usual `createRequire` banner). The native core hashes cache keys and File backend names. Only if it cannot (it fails its self-test, throws, or is an older core without the hash) does the process load `@noble/hashes` and hash in JS, with the same result. That load needs Node.js 22.12+ and `@noble/hashes` in `node_modules`: bundlers and file tracers do not follow it. If neither can hash, a call that needs a cache key or a File backend name throws, and log lines say `keyHash=unavailable`. Edge code uses the `workerd` export condition or the `@cachekit-io/cachekit/workers` subpath. Bun resolves the root to the Node entry and runs it, NAPI core included (checked on Bun 1.3.8); the `/workers` subpath does not load on Bun. No entry targets Deno, Deno Deploy or Vercel/Next edge.

**CacheKit Cloud TTL and the plan maximum (Unreleased).** The TTL range is 1 to 7,776,000
seconds (90 days); the SDK rejects anything outside it before any request.
Each plan also has a maximum TTL: Free 86,400 s (24 hours), Startup
2,592,000 s (30 days), Professional 7,776,000 s (90 days), Enterprise none.
The SDK does not know your plan, so it sends a TTL inside the range as is,
and the server stores the write with at most the plan maximum (the fresh
window first, then whatever stale window is left). That clamp never rejects
a write. The server reports the lifetime it applied in `X-CacheKit-Fresh-For`
on the write's response, and the writing process's L1 copy expires after
`min(ttl, X-CacheKit-Fresh-For)` seconds, counted from that response; a
malformed or `0` value keeps no L1 copy. A custom backend that wraps the
CacheKit Cloud backend must return the inner `set` result unchanged: it
carries the instant the response arrived (`SetResult.receivedAt`), so work
the wrapper does afterwards shortens the L1 copy instead of restarting it.
The SDK learns that instant only when the wrapper resolves, so a
write-behind copy, which is in L1 before the request is sent, keeps serving
until then, past that bound and even when the response's
`X-CacheKit-Fresh-For` was `0`, though never past `ttl` from its L1 fill (the
protocol's receipt-delay excess, API-103). A wrapper should resolve as soon
as the inner `set` does. One that resolves to nothing drops
`X-CacheKit-Fresh-For`, and the L1 copy keeps the full `ttl` from its L1
write. A write whose error degradation absorbed (a timeout, say) got no
response, and keeps its L1 copy for `ttl`.
`refreshTTL` (`PATCH /ttl`) never changes how long an L1 copy is served.
This SDK always sends a TTL (`defaultTtl`, one hour unless set), so it never
stores a CacheKit Cloud entry without an expiry.

**L1 freshness across processes.** When a plain `get()` hits L2, the value is
re-populated into this process's L1. On backends that surface the entry's
remaining TTL in the same read (`Backend.getWithTtl` — Redis via a pipelined
`GET`+`TTL`, the Workers Cache API via response freshness headers), that L1
copy is capped at the entry's **remaining lifetime**, so it can never outlive
the L2 entry it came from. The CacheKit Cloud backend reads the server's freshness headers
from the same `GET`: a read whose `X-CacheKit-Freshness` is anything other
than exactly `fresh`, or one with `X-CacheKit-Fresh-For: 0`, is returned to the caller but never re-populates L1,
and any other L1 copy expires after `min(declared TTL or defaultTtl,
X-CacheKit-Fresh-For)` seconds and is not served after that, SWR included.
The cost is deliberate: reads of stale or nearly expired keys go to L2 instead
of L1. A CacheKit Cloud response without the header keeps the declared lifetime.
On backends without the capability (KV, Memcached, File, custom backends that
only implement `get`), the L1 copy is
bounded by `defaultTtl` — if you rely on TTLs for correctness across processes
there, set a small `defaultTtl`, disable L1 (`l1: { enabled: false }`), or
implement `getWithTtl` on your custom backend.

How fresh a CacheKit Cloud read is, and how long a deleted project's data stays readable: [Consistency and Deletion](https://docs.cachekit.io/concepts/consistency/).

### Memcached

```typescript
// pnpm add memjs   (optional peer dependency, loaded lazily on first use)
import { createCache } from '@cachekit-io/cachekit';
import { memcached } from '@cachekit-io/cachekit/backends/memcached';

const backend = memcached({
  servers: ['mc1:11211', 'mc2:11211'], // default: ['127.0.0.1:11211']
  keyPrefix: 'myapp:',
});
const cache = createCache({ backend });
```

Semantics match cachekit-py's Memcached backend: TTLs are clamped to the 30-day protocol maximum (larger values would be read as unix timestamps), values over `maxItemSizeBytes` (default 1 MiB, the server's default item-size limit) are rejected client-side with a loud error, `exists()` is GET-based (memcached has no EXISTS command), and omitting `ttl` with no `defaultTtl` means never expire. `refreshTTL(key, ttl)` is available via the `touch` command, but there is no `getTTL` — the memcached protocol cannot read a key's remaining TTL, so this backend deliberately does not implement `TTLBackend`.

`retries` defaults to 1, a single memjs try per operation, so the cache's retry policy is the only retry layer: on `createCache.production` and `.secure`, a server that accepts connections and never answers costs about 3.3 s per operation (three 1 s attempts plus backoff) until the circuit breaker opens. A cache without a retry policy (`createCache.minimal`, or no `reliability.retry`) makes one try per operation, so a single dropped connection surfaces as an error; pass `retries: 2` there to keep memjs's own retry.

Every operation settles within a deadline of `tries × (connectTimeout + timeout) + (tries − 1) × 200 ms + 500 ms`, where `tries` is `retries` (memjs counts total tries, so 0 or 1 means one try): 3.5 s at the defaults (`timeout` 1000 ms, `connectTimeout` 2000 ms, `retries` 1). The deadline exists because memjs can lose the timeout of a request sent just after another request timed out. Against a server that has stopped answering, that op would otherwise hang forever. On expiry the op rejects with `TimeoutError`, which is retryable, so the retry policy and circuit breaker see a bounded failure. The memjs client is also discarded, so the next operation starts on a fresh connection. Every other operation still running on that client rejects with `TimeoutError` at the same moment, and the discarded client never connects again. Connections memjs gives up on are reset rather than left half-open, so a server that never closes its side cannot accumulate them during an outage.

Keys are limited to 250 bytes of UTF-8, key prefix included, which is the memcached protocol limit. A longer key throws `BackendError` (classification `permanent`) before anything is sent and before the reliability stack runs, so it is never retried and never counts toward the circuit breaker. It is thrown to the caller even with graceful degradation on (`production`, `secure`, `io`), because it is a fault in the key rather than an outage: shorten or hash long keys.

If `memjs` is missing or fails to load, the backend reports it once through the library logger (see [Observability](#observability)) and every command rejects with `ConfigurationError`. Each command tries the load again, and with graceful degradation on those rejections become cache misses, so the log line is the only sign of the problem.

### File

```typescript
import { createCache } from '@cachekit-io/cachekit';
import { file } from '@cachekit-io/cachekit/backends/file';

const backend = file({
  cacheDir: '/var/cache/myapp', // default: os.tmpdir() + '/cachekit'
  defaultTtl: 3600, // default: 0 = never expire
});
const cache = createCache({ backend });
```

The on-disk format is shared with cachekit-py's File backend — filenames are `blake2b(key, digestSize=16)` hex and each file carries the same 14-byte header (magic, version, flags, big-endian expiry), so Python and TypeScript processes can point at the same cache directory. Writes are atomic (write-to-temp, fsync, rename), expired or corrupt entries are unlinked on read, and symlinks are rejected (`O_NOFOLLOW`). Implements `TTLBackend` (`getTTL`/`refreshTTL` read and rewrite the on-disk expiry header). Unlike cachekit-py there is no LRU size eviction yet — cap growth with TTLs. The shared format is specified in [cachekit-io/protocol](https://github.com/cachekit-io/protocol/blob/main/spec/file-backend-format.md): version-1 writers set reserved and flags to zero, and this backend fails closed on a future nonzero value (misses without deleting or exposing the payload). An entry is expired once the clock reaches its stored expiry second. The protocol's `file-backend.json` vectors run in this package's tests. The stored expiry is the current second plus the TTL's whole seconds, so an N-second TTL lives between N − 1 and N seconds, and a positive TTL under one second is already expired when read back. A positive TTL never becomes the permanent-entry sentinel.

## Encryption

### Master-key rotation

Rotate the encryption master key without invalidating existing entries:
configure up to **3** decrypt-only previous keys for the grace window. Reads
attempt keys sequentially (current key first, identical AAD every attempt);
writes always use the current `masterKey`. Old-key entries age out via TTL —
nothing is re-encrypted on read, and nothing on the wire changes.

```typescript
// Grace window after promoting k2: old k1 entries stay readable
const cache = createCache.secure({
  url: 'redis://localhost:6379',
  masterKey: process.env.CACHEKIT_MASTER_KEY!, // k2 (current)
  previousMasterKeys: [process.env.OLD_MASTER_KEY!], // k1 (decrypt-only)
});
// or: CACHEKIT_PREVIOUS_MASTER_KEYS=<hex>,<hex> (comma-separated)
```

On Node, the derived keyring lives behind the NAPI boundary and is zeroized
when the GC finalizes the handle after dispose. On Workers, the keys are non-extractable WebCrypto keys that
dispose drops for the garbage collector (see the Workers section). On both
runtimes, the decoded key buffers are wiped as soon as the keyring is built.
The hex key strings themselves (config values, environment variables) live in
JavaScript memory and cannot be reliably scrubbed — treat them as sensitive
for the lifetime of the process.

Rules enforced at load (`ConfigurationError`, never truncated or ignored):

- Each previous key uses the same hex format and length as `masterKey`.
- More than 3 previous keys is rejected.
- `masterKey` must not appear in `previousMasterKeys` — **rotation is
  forward-only, always to a NEW key**. A retired key is never re-promoted:
  that would resume a used, unknowable AES-GCM nonce budget.

Once a previous key is dropped from the list, entries written under it fail
authentication: a miss under the default graceful degradation, an
`EncryptionError` with `reliability: { degradation: false }`.

Full choreography (three-phase zero-miss rotation, compromise response):
see the [key rotation runbook](https://docs.cachekit.io/concepts/key-rotation/).

## Write-behind

**Unreleased.** `writeBehind: true` is an opt-in per wrapped function, off by default and set
by no preset, matching cachekit-py's `write_behind`. A cold miss returns once
the value is encoded (and encrypted) and in L1; its L2 write finishes in the
background. On CacheKit Cloud that takes the miss from `GET`, `PUT` on the
caller's path to `GET` alone. The server still confirms the write; only the
caller stops waiting for it.

```typescript
const getUser = cache.wrap(async (id: number) => fetchUser(id), {
  namespace: 'users:getUser',
  ttl: 300,
  writeBehind: true,
});
```

The cost is visibility. Until the write lands, **another process misses the
key** and recomputes it (on CacheKit Cloud, a billed miss), and so
does this process when L1 is off. Another process's `invalidate` or `delete` is
not ordered against this process's pending write, so a value computed before
that invalidation can be written after it, with its full TTL.

> [!CAUTION]
> Do not enable it for values that must not outlive an invalidation in
> another process, such as authorization decisions or entitlements.

**In this process**, a later `set()`, `delete()` or `invalidate('params')` of
the key waits for its pending write, so on Node a pending write never
overtakes them, and `close()` drains every pending write before it closes the
backend. On Workers the wait is capped at 30 s, because workerd can cancel a
pending write, which then never settles. After the cap the op runs anyway, so
there the ordering holds for 30 s: a write still in flight at the cap can
land after the op.

With or without write-behind, on Node a `set()` or `delete()` of a key whose
`set()` or `delete()` is still in flight waits for it to settle before
sending, so concurrent `set()` calls of a key land in call order (on an
encrypted cache, the order they finish encrypting) and L1 ends on the value L2
holds. On Workers, where workerd can cancel the op in flight, concurrent
`set()` calls of a key with no pending write stay unordered: they can land in
either order, and L1 can serve the older value for up to its TTL.

An SWR refresh computes its value before it writes, so a `set()`, `delete()`
or `invalidate('params')` of the key can come in between. In this process the
newer one wins: a refresh that has not sent its write yet sends nothing to L2,
and it leaves L1 alone. On Node an op issued once that write is out waits for
it and lands after it. On Workers such an op, or one already in flight when
the refresh started, can land on either side of that write. An op in another
process is not seen: L2 keeps whichever write lands last, so a refresh can
still overwrite it there.

**The write stays on the caller's path:**

- while `stampede.distributedLock` holds the lease: a write deferred past the
  release would send every waiter's double-check to an empty L2, and each
  would recompute. A miss that ran without the lock (the lock fell through)
  writes behind as usual;
- on Cloudflare Workers, unless the function was wrapped through
  `cache.withExecutionContext(ctx)`, which registers the write with
  `ctx.waitUntil`. workerd cancels unregistered work at response return;
- while the key already has a write or delete pending or in flight in this
  process: the write runs on the caller's path (behind a pending one, and on
  Node behind one in flight too; on Workers alongside one in flight) and
  fills L1 after its L2 write, as with the
  option off, so a write-behind never fills L1 ahead of an earlier write. On Workers
  a background write queued there would also spend workerd's 30 s
  `waitUntil` budget waiting and be cancelled as it sends; for that reason an
  SWR refresh of such a key on Workers sends no write, and the key's refresh
  is deferred for a minute while the stale value keeps serving;
- when the write would take the pending writes past 64 or 16 MiB on the
  cache: that write is the caller's, and it still waits behind any pending
  write of the same key, so the older value can never land last.

**Failures.** `writeBehind` requires `reliability.degradation` (the default);
with degradation off, `wrap()` throws `ConfigurationError`, because a
background write cannot report its failure to the caller. A failed background
write keeps the value in this process's L1, logs one rate-limited line with a
digest of the key and the error's class (never its text), and counts as `operation="write_behind", status="error"` in
`cachekit_operations_total` (a landed one as `status="success"`).

> [!WARNING]
> Pending writes live in process memory. A process that exits without
> `await cache.close()` (a crash, `process.exit()`, a frozen serverless
> instance) loses them. A lost write is only a later miss: the value is
> recomputed.

## Server stale-grace (CacheKit Cloud)

**Unreleased.** Off by default. A function wrapped with `staleTtl` asks the CacheKit Cloud server to
keep each entry for `staleTtl` seconds past its `ttl` and to serve it labelled
`stale` in that window. A `wrap()` call whose L2 read comes back stale returns
that value at once and re-runs the function in the background, so a call at a
TTL boundary pays one `GET` instead of `GET`, compute and `PUT`.

```typescript
const cache = createCache.io({ apiKey: process.env.CACHEKIT_API_KEY! });

const getReport = cache.wrap(async (id: string) => buildReport(id), {
  namespace: 'reports:get',
  ttl: 300,
  staleTtl: 3600, // serve for up to an hour past the TTL while revalidating
});
```

- Revalidation runs one at a time per key in each cache; one still running
  after 60 seconds no longer blocks a new one. When the backend can lock
  (`cachekitioWithLocking()`, `cachekitioFull()`, or on Node an `apiKey`
  config with `stampede.distributedLock`, a flag that otherwise governs only
  cold misses; on Workers use `cachekitioWithLocking()`),
  it runs only under the server lease, so one process in the fleet
  revalidates and the rest keep serving stale. A process the lease turns away,
  or that cannot reach the lock endpoint, does not ask again for that key
  until the lease could have expired (`stampede.lockTimeoutMs`, at most 60
  seconds). Every write of the key, revalidation included, re-sends the TTL
  and the stale window.
- The lease is released only after the revalidation's write settles. On
  Node the write goes through the same per-key queue as
  [Write-Behind](#write-behind) writes and counts against its 64-write /
  16 MiB bound: a later `set()`, `delete()` or `invalidate('params')` of the
  key in this process waits for it, and `close()` drains it. On Workers,
  where workerd can cancel it, it stays out of that queue and is unordered
  against a later write, as without write-behind.
- When the pending writes are at the bound, or on Workers when the key has a
  write queued, the revalidation is dropped before it takes the lease or
  runs the function (or, past the byte bound, before it writes). A drop logs
  one rate-limited line with a digest of the key and counts as
  `operation="revalidate_dropped"`; the stale entry keeps serving, and the
  key is not revalidated again until the lease could have expired.
- A failed revalidation never reaches the caller: the stale entry stays and
  a later stale read tries again. A function that throws is logged
  (rate-limited); a failed write follows the cache's reliability settings,
  like any write. Past the window the server answers 404 and the call takes
  the ordinary miss path.
- A stale value never enters L1, and the L1 copy of a written value still
  expires at `ttl`, or sooner when the server reports a shorter lifetime
  for the write: the window is served by the server only.
- On Cloudflare Workers the revalidation needs a context bound with
  `withExecutionContext(ctx)`; without one, a stale read is treated as a miss
  and recomputed in the request.
- `wrap()` throws `ConfigurationError` when `staleTtl` is set on an encrypted
  cache (a secure cache's TTL is often a revocation boundary), on a backend
  other than CacheKit Cloud, above 7,775,999 seconds, or when `ttl + staleTtl`
  exceeds 7,776,000 (90 days, the protocol's TTL range). Fractions round up;
  `0` turns it off. A window that does not fit the tenant's plan maximum TTL
  is not an error: the server shortens it (see the CacheKit Cloud TTL note
  below).

> [!WARNING]
> The stale window applies to every reader of the key, not only to this
> function. Any reader that does not set `staleTtl` gets a stale-window value
> back as an ordinary hit, where without the window it would have missed. In
> this SDK that is `cache.get()` and every `wrap()` without `staleTtl`: they
> return the value without revalidating it, and never cache it in L1. Readers
> that do not check the server's freshness label (older cachekit-ts releases)
> also cache it locally as fresh. Do not set `staleTtl` on
> keys whose readers rely on hard expiry, including interop keys. The protocol states this rule
> ([`saas-api.md` § Stale-While-Revalidate](https://github.com/cachekit-io/protocol/blob/main/spec/saas-api.md#stale-while-revalidate)).

## Cross-SDK interop mode

Interop mode lets this SDK share cache entries with the Python and Rust SDKs.
Opt in per function with the paired `interop` (operation name) and
`interopArity` (exact argument count) options on `cache.wrap()`. The
cross-SDK rules — what composes with interop, the argument-list contract, and
the shared-entry contract — are in the
[Using Interop Mode](https://docs.cachekit.io/concepts/using-interop-mode/)
guide on docs.cachekit.io, with the
[interop/v1 spec](https://github.com/cachekit-io/protocol/blob/main/spec/interop-mode.md)
as the normative reference. Both win over this README on any conflict.

> [!WARNING]
> Every service that binds one `(namespace, operation)` must agree on
> encryption: on in all of them or off in all of them, with the same
> `masterKey` and `tenantId` (the decrypt-only `previousMasterKeys` may
> differ). If an unencrypted service shares the operation with an encrypted
> one, values end up **stored unencrypted** at the shared key: the unencrypted
> service writes in the clear whenever it fills the entry, and unless it fails
> closed (`reliability.degradation: false` in this SDK) it also replaces
> ciphertext it cannot decode. See
> [Shared entries are a contract](https://docs.cachekit.io/concepts/using-interop-mode/#shared-entries-are-a-contract).

## Reliability

### Stampede protection

A cold cache key hit by N concurrent callers would normally execute the wrapped
function N times and issue N backend reads — on CacheKit Cloud
that is N billed misses for one key.

**In-process single-flight is always on**: concurrent `wrap()` calls for the
same cache key share one in-flight promise, so the herd costs one L2 read, one
compute, and one write. If the flight fails, every waiting caller receives the
same rejection and the next call retries fresh.

**Cross-process locking is opt-in** via `stampede.distributedLock`, for fleets
where many processes can go cold on the same key simultaneously. It mirrors
cachekit-py's flow: acquire the backend lock, double-check L2, compute, write,
release. Contested processes retry the lock on an interval (never polling
`get()` — on metered-misses backends a poll against a still-cold key is itself
a billed miss), read L2 once more after `lockWaitMs`, and compute if it is
still empty; the lock is best-effort mitigation, never a correctness gate, so
lock-endpoint failures degrade to an unlocked compute.

An uncontended miss skips the double-check: when the first lock request wins
right after a clean L2 miss, nobody held the lock when we asked, so the read
would almost always miss again (and be billed as a miss). On CacheKit Cloud that cuts a
locked miss to `GET`, lock `POST`, `PUT` on the caller's path. A fill that
lands between the miss and the lock grant is recomputed and written again;
last write wins. After a waited grant, or a first read that failed rather
than missed, the double-check still runs. cachekit-py makes the same skip on
its `CachekitIOBackend` only, so on a Redis lock shared by Python and
TypeScript processes only the TypeScript side skips it. The release is sent in the
background; under `withExecutionContext()` on Workers it is registered with
`ctx.waitUntil`, so the platform does not cancel it when the response returns.

```typescript
const cache = createCache({
  backend: { url: 'redis://localhost:6379' }, // Redis and CacheKit Cloud backends support locks
  stampede: {
    distributedLock: true, // default false
    lockTimeoutMs: 30000, // lock lease; size at/above expected recompute time
    lockWaitMs: 5000, // max wait for the lock holder before computing anyway
    lockPollMs: 100, // lock retry interval while contested
  },
});
```

Requires a lock-capable backend: Redis, a `CachekitIOBackendConfig` (the CacheKit Cloud
lock endpoint is selected automatically), `cachekitioWithLocking()`, or
`cachekitioFull()`. `createCache` throws `ConfigurationError` if
`distributedLock` is requested on a backend without `acquireLock`/`releaseLock`.

With `writeBehind` on, a locked miss still waits for its `PUT`: the write
stays inside the lock (see [Write-Behind](#write-behind)).

There is deliberately no general admission-control cap beyond L1's
`maxConcurrentRefreshes`: on Node's single-threaded event loop concurrent
misses don't compete for threads, single-flight collapses the per-key herd,
and distinct-key miss floods are already bounded by backend timeouts plus the
circuit breaker. A global semaphore would add queueing latency without a
failure mode it prevents.

## API reference

### createCache(options)

Create a configured cache instance.

### cache.get<T>(key)

Get a value by key. Returns `null` if not found.

### cache.set<T>(key, value, options?)

Set a value with optional TTL override.

```typescript
await cache.set('key', value, { ttl: 60, namespace: 'custom' });
```

### cache.delete(key)

Delete a key. Returns `true` if the key existed and was deleted. CacheKit Cloud returns `true` on every successful delete, whether or not the key existed: the server does not report existence on `DELETE`.

### cache.wrap(fn, options)

Wrap an async function with caching.

```typescript
const cachedFn = cache.wrap(async (id: number) => fetchData(id), {
  namespace: 'api:getData',
  ttl: 300,
});
```

Options: `namespace`, `ttl`, `skipL1`, `writeBehind` ([Write-Behind](#write-behind), Unreleased),
`staleTtl` ([Server stale-grace](#server-stale-grace-cachekit-cloud), Unreleased), and the
`interop` / `interopArity` pair ([Cross-SDK interop mode](#cross-sdk-interop-mode)).

`skipL1: true` makes a call neither read nor fill L1: it reads the backend even
when L1 holds the key, and the value it reads or computes stays out of L1, so a
scan does not evict the entries L1 keeps hot. An entry L1 already holds stays
there. A call that arrives while another call in this process resolves the same
key's miss still shares that one read and compute
([Stampede Protection](#stampede-protection)), and the call that started the
flight decides whether L1 is filled. This is Unreleased: in the latest release a `skipL1` call
skips only the first L1 lookup, and on a miss still reads and fills L1.

### cache.invalidate(level, options?)

Invalidate cache entries.

```typescript
// Invalidate everything
await cache.invalidate('global');

// Invalidate a namespace
await cache.invalidate('namespace', { namespace: 'users' });

// Invalidate specific key
await cache.invalidate('params', { key: 'users:getUser:abc123...' });
```

`'global'` and `'namespace'` reach other instances through the invalidation
channel. **`'params'` does not** — it deletes the key from L2 and from the
calling instance's L1, but peers keep serving it from their own L1 until it
expires.

Clearing one key fleet-wide therefore takes both calls, `'params'` first so
that no peer can backfill from L2 in between:

```typescript
// L2 + this instance's L1
await cache.invalidate('params', { key: 'users:getUser:abc123...' });
// peers drop their L1 copies
await cache.invalidate('namespace', { namespace: 'users' });
```

The second call evicts the whole namespace from every peer's L1, and neither
`'namespace'` nor `'global'` purges L2 — that needs a Redis `SCAN`.

### cache.close()

Close connections and release resources. It first waits for every pending
L2 write (write-behind, and on Node stale-grace revalidation).

## Error handling

```typescript
import {
  CachekitError,
  BackendError,
  EncryptionError,
  CircuitBreakerOpenError,
  TimeoutError,
} from '@cachekit-io/cachekit';

try {
  await cache.get('key');
} catch (error) {
  if (error instanceof CircuitBreakerOpenError) {
    // Backend is unhealthy, serve degraded response
  } else if (error instanceof BackendError) {
    // Redis operation failed
  }
}
```

### Which errors are retried and trip the circuit breaker

Every `BackendError` carries a `classification`. `transient` and `timeout`
errors (a dropped connection, a 5xx, a 408 or 429) are retried with backoff and
count toward opening the circuit breaker, and so is a `TimeoutError`, which is
how a CacheKit Cloud request timeout surfaces. `permanent` and `authentication`
errors are attempted once and never count toward the breaker, because retrying
cannot fix them and they are not an outage signal. From CacheKit Cloud these are
401 and 403 (a bad or revoked API key) and every other 4xx, for example 400
(a key the service rejects), 409 and 413. The built-in backends also raise them
for client-side validation failures (a value over the File or Memcached size
limit, an out-of-range TTL) and for calls on a closed backend. So a run of keys
the service rejects cannot open the breaker and cut off every other key.

A read whose bytes arrive but will not decode is not a backend failure either.
A decrypt or AAD failure (an entry written under a key no longer in
`previousMasterKeys`, or under the other `compression` setting on a secure
cache), a corrupt or foreign entry, or ciphertext over the size cap is fetched
once and never retried, and it never counts toward the breaker, so a handful of
undecodable entries cannot cut off every other key. It is still counted in
`cachekit_errors_total` and as `cachekit_operations_total{operation="l2_decode",status="error"}`,
and it resolves as a miss with degradation on and rejects with degradation off.

Graceful degradation still applies: under `production`, `secure` and `io` these
`BackendError`s resolve as a miss or a no-op, and with
`reliability: { degradation: false }` they reject with the `BackendError`. With
degradation on, a revoked API key therefore turns L2 into misses at one request
per operation rather than opening the breaker. A write that fails this way, or
under any other L2 failure, still fills L1, so a repeat `wrap()` or `get()` on
that key is served from L1 for its TTL instead of recomputing. With degradation
off the write rejects and L1 stays empty, and so does a write the backend
rejects before anything is sent (the exception below). A `delete()` evicts the L1 copy
whether or not its L2 delete succeeds. When the L2 delete fails the value stays
in L2, so the next read that reaches L2 can return it and fill L1 again. An
encrypted cache's L1 holds only the ciphertext. The value is compressed and
encrypted before the write reaches retry and the breaker, so a write that an
open breaker skips still fills L1 there, with ciphertext. On an encrypted
cache, a value that fails to serialize, compress or encrypt is never stored in
L1. A compress or encrypt failure is not a backend failure: it is attempted
once, never retried or counted toward the breaker, sends nothing to L2, is
counted in `cachekit_errors_total`, and rejects with degradation off. With
degradation on it is logged instead, at most once a minute per cache, as
`[cachekit] set failed to encrypt or compress, value NOT written to L2 (keyHash=…): <reason>`.
The reason is fixed per error class, and for an exhausted nonce budget it says
to rotate forward to a new master key. The line never carries the key or the
error text. An `authentication` failure is logged through the error logger, at most once a
minute per cache, as
`[cachekit] backend rejected <op> as an authentication failure (keyHash=…)`. The
line carries a digest of the key, never the key, the API key or the response
body. `cachekit_errors_total` (see [Observability](#observability)) counts every
failure. The exception is a key the backend rejects before anything is sent,
such as a [Memcached](#memcached) key over 250 bytes: that error is thrown to
the caller even with degradation on.

A custom backend should pass `'permanent'` only for errors that retrying cannot
fix: `new BackendError(message, 'permanent')`. The classification defaults to
`'transient'`, so an error with an unknown cause still trips the breaker during
a real outage. `retry.retryOn` can narrow which errors are retried, but it
cannot make a `permanent` or `authentication` error retry.

### Timeouts and the retry deadline

A CacheKit Cloud request times out after 5 s per attempt by default, the
protocol's `CACHEKIT_TIMEOUT` default and the same as cachekit-py. Change it
with `timeout` on `createCache.io()` or `cachekitio()`. Under `production`,
`secure` and `io`, all attempts of one operation also share a 5 s
`retry.deadline`: no attempt starts once the next one would begin past it. A
request that is accepted and never answered therefore degrades after one 5 s
attempt instead of three, and a caller issuing operations one after another
fills the breaker's 60 s window fast enough to open it. Fast failures (a 503, a
dropped connection) still get all three attempts. The deadline bounds when an
attempt may start, not how long it runs, and it cannot cancel an attempt in
flight. The worst case is the deadline plus one per-attempt timeout, a bound
that holds only when the backend enforces a per-attempt timeout. The
CacheKit Cloud, Redis and Memcached backends do. The `Backend` interface does not
require one, so a custom backend must time out its own operations: one that
never settles holds the caller indefinitely, whatever the deadline. Override
the deadline with `reliability: { retry: { deadline } }`; a retry policy you
configure through `createCache()` has no deadline unless you set one.

## Observability

Optional Prometheus metrics via peer dependency:

```bash
npm install prom-client
```

```typescript
const cache = createCache({
  backend: { url: 'redis://localhost:6379' },
  metrics: true, // or { prefix: 'myapp', defaultLabels: { env: 'prod' }, registry }
});

// Counters:   cachekit_operations_total{operation,status}, cachekit_hits_total{layer},
//             cachekit_misses_total, cachekit_errors_total{error_type}
// Histogram:  cachekit_operation_duration_seconds{operation}
// Gauges:     cachekit_l1_entries, cachekit_l1_memory_bytes, cachekit_circuit_breaker_state
// Every metric also carries the defaultLabels, whose keys cannot be layer,
// operation, status or error_type (createCache throws ConfigurationError).
// Caches sharing a registry and prefix share these metrics, so they must use
// the same defaultLabels keys: the first cache to register sets the schema.
```

Hits, misses and backend operations are counted in plain fields and added to
their counters when the registry is scraped, so a cache hit does no prom-client
work. A backend operation observes its duration and, when the cache has a
circuit breaker, sets the circuit-breaker gauge. Caches that share a registry,
prefix and `defaultLabels` values share one gauge series, which reads the state
of whichever of them finished an operation last; caches with different label
values report separate series. Every L1 write (a set, an L2 hit copied into L1,
a delete, an invalidation) sets the two L1 gauges the same way, so once
prom-client has loaded, a shared series reads the L1 of whichever cache wrote
last.

prom-client loads in the background, starting on the event-loop turn after the
cache is created, and no cache operation waits for it. Metrics recorded while it
loads, including the first operations' durations, are recorded once it has
loaded. For the L1 and circuit-breaker gauges, a cache that set them while
loading publishes only its latest values, when its own load finishes. Until the
next L1 write or operation after loading, a shared series can therefore read a
cache other than the last one to write.

If `metrics` is enabled but `prom-client` is not installed, the SDK reports the
failure once through the library logger and metrics degrade to no-ops — never
silently. (On Cloudflare Workers, where prom-client cannot run, the `metrics`
option degrades to a no-op the same way.)

Internal error reporting (background refresh, invalidation channel, Redis
connection events, and read anomalies such as an envelope-shaped value that
fails its integrity check on an unencrypted compression-off cache) defaults to
`console.error`; route it into your own logging pipeline with `setLogger`:

```typescript
import { setLogger } from '@cachekit-io/cachekit';

setLogger((message, error) => myLogger.warn({ error }, message));
setLogger(null); // restore the default
```

The logger may be `async`. If it throws or its promise rejects, the SDK reports
that failure, with the original message, to `console.error`; it never reaches
the cache operation and never surfaces as an unhandled rejection.

### Telemetry (CacheKit Cloud only)

Only the CacheKit Cloud backend sends telemetry, and only to the API it is
configured with; Redis, Memcached, File, Workers KV and the Cache API send
nothing anywhere. While telemetry is on, the default during
the closed beta, each CacheKit Cloud request carries these optional headers:

- the session headers: `X-CacheKit-Session-ID` and `-Session-Start`, and the
  cache's hit and miss counters `X-CacheKit-L1-Hits`, `-L2-Hits`, `-Misses`
  and `-L1-Hit-Rate`, the share of all counted operations L1 served,
  `L1-Hits / (L1-Hits + L2-Hits + Misses)`;
- unreleased: the L1 hit-latency report, `X-CacheKit-L1-Latency-Buckets`,
  `-Sum-Ns` and `-One-In`. On Node.js the cache times one call in 1024,
  chosen at random before its outcome is known, with `process.hrtime.bigint()`;
  each timed call that L1 serves adds its whole duration to a histogram of
  sixteen buckets. A report rides the backend's next request, never its health
  check, and is never sent twice, not even when Node's `fetch` resends a
  request on its own after a `421`. A report is sent only through an `Agent`
  exactly as `new Agent()` builds it, which Node's own default dispatcher is:
  with any other global dispatcher (`setGlobalDispatcher`), such as a
  `RetryAgent`, a `MockAgent`, a proxy, a subclass of `Agent`, an `Agent`
  composed with interceptors, an `Agent` created with any option set, or, on
  Node.js 22, an `Agent` whose `interceptors` were replaced after it was
  built, the SDK cannot rule out a resend, so the report waits and no latency
  headers are sent. One option is the exception: the undici 6 that Node.js 22 bundles
  keeps `maxRedirections` apart from an `Agent`'s other options, so an
  `Agent` created with only that one still gets a report. That is harmless,
  because `fetch` dispatches every request with `maxRedirections: 0`.
  A report can be lost:
  - when the global dispatcher, or the one an npm undici `fetch` of another
    major than Node's reads, is anything but an `Agent` built with defaults;
  - when npm undici 8 is loaded on Node.js 22 or on a Node.js 24 before
    24.17.0, at any time, or on Node.js 24.17.0 or later before the process
    first uses `fetch` or one of its classes: undici 8 then installs its own
    global dispatcher, wrapped in an adapter where Node's `fetch` reads it, so
    no report is sent;
  - when the `Agent` has to queue the request: on Node.js 26, whose undici
    probes an `https:` API for HTTP/2, requests made while a new connection
    is being set up queue, so reports go missing more often around a cold
    start or a reconnect.

  The SDK cannot see resend code in a `fetch` wrapper you install: one that
  retries with a new init must not resend a request that carries the
  `X-CacheKit-L1-Latency-*` headers. A `fetch` wrapper that spreads the SDK's
  options over its own `dispatcher`, such as a proxy, has it overridden on a
  request that carries a report, which then goes straight to the configured
  API: set a proxy with `setGlobalDispatcher` instead, or turn telemetry off.
  Cloudflare Workers, Bun and Deno send no
  latency report: Workers' clock does not advance during an in-memory hit, and
  the protocol names no clock for the other two.

The counters are wired automatically when the backend is given as a config
(`backend: { apiKey }` or `createCache.io`); a `cachekitio()` instance passed
as `backend` gets them only from its own `metricsProvider`, and the Workers
entry wires none. The latency report needs no wiring: it works in both forms.

Turn telemetry off (unreleased) with `telemetry: false` in the CacheKit Cloud
backend config or `createCache.io` options, or with the environment variable
`CACHEKIT_TELEMETRY` set to `false`, `0`, `off` or `no` (case-insensitive;
`true`, `1`, `on` and `yes` mean on, and any other value means off, with one
warning). On Workers the variable is read from `process.env` and from the
Worker's bindings, through `import { env } from 'cloudflare:workers'`. A
variable the SDK cannot read counts as off, with one warning. Telemetry is
therefore off wherever the variable cannot be read, including under the
`disallow_importable_env` compatibility flag, which hides the bindings, on
a workerd that exposes no `Cloudflare.compatibilityFlags` or no importable
`env`, and on Deno without `--allow-env`. Off from either control wins over on from the other, and
both are read once, when the backend is constructed. With telemetry off a
request carries none of the headers above, only `X-CacheKit-L1-Status`, which
the API requires, and the `User-Agent` below.

```typescript
createCache({ backend: { apiKey: process.env.CACHEKIT_API_KEY!, telemetry: false } });
```

Pass your own `metricsProvider` in the backend config to override the counters. Those counters, and the
Prometheus hit and miss counters, count one outcome per read: a plain `get()` or
`exists()` counts a hit by the layer that served it, or a miss. A plain read
that fails counts nothing, even when degradation returns `null` (`false` from
`exists()`) in its place: a backend failure, or an L2 entry that fails to
decrypt or decode. A `wrap()` call
also counts one outcome: an L1 or L2 hit by the layer that served its value
(a caller that joined another in-process call for the same key counts an L1
hit), or one miss when it runs the function. A call that fails before either,
such as a caller whose joined flight rejects, counts nothing. The reads inside
the call, such as the double-check under the distributed lock, count nothing
themselves. Every CacheKit Cloud request
also sends `User-Agent: cachekit-ts/<version> (<runtime>)`, where the runtime is
`node`, `bun`, `deno`, `workerd`, or `unknown` anywhere else, so the service can tell SDK releases and
runtimes apart.

**Is AES hardware-accelerated on this host?** `isHardwareAccelerated()` on the
encryption manager forwards cachekit-core's detection. Informational only: the
crypto backend picks its implementation independently, so use it to explain
`.secure` latency, not to change behaviour. It initialises the bindings if
needed, and returns `null` (unknown) when the installed binding predates the
accessor, and always on Cloudflare Workers: there AES-GCM runs through the
runtime's WebCrypto, and an isolate cannot see whether that uses the host's
AES instructions. On Node the per-architecture semantics are cachekit-core's: a
runtime AES-NI probe on x86/x86_64, and a runtime probe
for the Armv8 Crypto Extension's AES instructions on aarch64 (a Raspberry Pi 4,
a Cortex-A72 without the Crypto Extension, reports `false`).

```typescript
import { EncryptionManager } from '@cachekit-io/cachekit';

const manager = new EncryptionManager(process.env.CACHEKIT_MASTER_KEY!, 'tenant-123');
try {
  console.log('AES hardware acceleration:', await manager.isHardwareAccelerated());
} finally {
  manager.dispose();
}
```

## Cloudflare Workers

The SDK ships a Workers-native entrypoint: `@cachekit-io/cachekit/workers`
(bare `import '@cachekit-io/cachekit'` also resolves to it under wrangler via
the `workerd` export condition). It needs **no `nodejs_compat` flag** — the
bundle contains no `node:*` builtins, no native addons, no ioredis, and no
prom-client. Key derivation (HKDF-SHA256), the key fingerprint and the
ByteStorage wire envelope (LZ4 + xxHash3-64) run on a wasm32 build of the
same audited Rust core the Node SDK uses (`@cachekit-io/cachekit-core-wasm`,
~70 KB gzipped). AES-256-GCM runs through the runtime's WebCrypto, which is
native code, with the core's counter-nonce scheme. Ciphertexts and envelopes
are byte-compatible across Node, Workers, Python, and Rust.

```typescript
import { createCache, type WorkersCache } from '@cachekit-io/cachekit/workers';

// One cache per isolate — see the note below.
let cache: WorkersCache | null = null;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    cache ??= createCache.io({
      apiKey: env.CACHEKIT_API_KEY, // explicit config — no process.env needed
      encryption: { masterKey: env.CACHEKIT_MASTER_KEY }, // optional zero-knowledge mode
      ttl: 300,
    });

    // Bind THIS request's context: SWR refreshes, lock releases and
    // writeBehind writes then ride ctx.waitUntil and survive past the response. A cheap request-scoped
    // view over the singleton — same encryptor, same L1.
    const requestCache = cache.withExecutionContext(ctx);

    const getAnswer = requestCache.wrap(async () => computeExpensiveThing(), {
      namespace: 'api:answer',
      ttl: 300,
    });

    return Response.json(await getAnswer());
  },
};
```

> **Create the cache once per isolate, not per request.** Reusing one cache
> keeps a single encryptor whose monotonic counter guarantees nonce
> uniqueness; per-request caches each start a fresh encryptor whose
> uniqueness rests on a random 64-bit instance id (a weaker, birthday-bounded
> guarantee at very high request volumes) and leave wasm allocations behind
> on hot isolates. If you do create short-lived caches, call `cache.close()`
> — it releases key material and frees the wasm codec deterministically.

### Native edge storage: Workers KV and the Cache API

Beyond CacheKit Cloud, two Cloudflare-native backends keep cache state in the
edge itself — no round-trip to api.cachekit.io. Both store the same opaque
ByteStorage payloads as every other backend, so encryption and the wire
envelope are unchanged (secure caches store only ciphertext), and both plug
into `createCache` or any intent via `backend:`:

```typescript
import { createCache, workersKV, workersCacheAPI } from '@cachekit-io/cachekit/workers';

// Inside your fetch handler (env bindings arrive per-request; create the
// cache lazily once per isolate, as above):

// Workers KV: globally replicated, eventually consistent.
cache ??= createCache.production({
  backend: workersKV({ kv: env.CACHE_KV }), // your KVNamespace binding
  ttl: 600,
});

// Cache API: per-data-center read-through tier (caches.default or named).
popCache ??= createCache.minimal({
  backend: workersCacheAPI(), // or workersCacheAPI({ cacheName: 'my-cache' })
  ttl: 60,
});
```

TTL and consistency semantics differ from Redis and CacheKit Cloud — pick by workload:

|                          | Workers KV (`workersKV`)                                                            | Cache API (`workersCacheAPI`)                                     |
| ------------------------ | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Scope                    | Global (all locations, eventually consistent — writes take up to ~60s to propagate) | Single data center only                                           |
| TTL                      | Native `expirationTtl`; **60s minimum** — shorter TTLs are clamped up, never down   | `Cache-Control: max-age`, honored to the second, no floor         |
| `ttl <= 0` ("no expiry") | Stored without expiration                                                           | Capped at 1-year max-age (the Cache API has no unbounded storage) |
| Eviction                 | Durable until expiry                                                                | Best-effort — entries may be dropped under cache pressure         |
| Compression default      | On (ByteStorage envelope)                                                           | On (ByteStorage envelope)                                         |
| L1 freshness on read     | Bounded by `defaultTtl` (KV reads don't surface remaining TTL)                      | Capped at the entry's **remaining TTL** (from `max-age` − `Age`)  |
| Best for                 | Shared config, sessions, rarely-written hot reads                                   | Request-local acceleration in front of a shared source            |

The Cache API backend writes uncompressed `application/octet-stream` bodies,
so the envelope is the only compression the SDK applies. `compression: false`
saves the isolate CPU the wasm envelope spends on each write and backend
read, at the cost of larger entries and, on plaintext caches, the xxHash3-64
integrity check. Choose it before the cache holds data: a secure cache binds
the setting into its AAD, so flipping it later makes every existing entry
fail to decrypt.

The Cache API is request-keyed under the hood; the backend maps each cache
key to a synthetic never-fetched URL, so it behaves like a plain KV store
from the SDK's perspective. Treat it as an accelerator tier, not
authoritative storage. `delete()` on KV always issues the delete; its
boolean comes from a read before the delete (KV's own delete is void), so it
is advisory: a write from another location or a cached negative lookup can
hide an entry from that read. A read that fails returns `false` and is
reported through the library logger by key digest.

> **Cache API caveats.** `caches.default` requires a Worker on a **route or
> custom domain** — it is a silent no-op on `*.workers.dev` and in the
> dashboard/Playground preview (writes are dropped, reads always miss, no
> error). It is also **zone-shared**: a co-located Worker can read entries you
> store unencrypted, so keep non-secure workloads on a **named cache**
> (`workersCacheAPI({ cacheName })`) or use `createCache.secure(...)`
> (ciphertext at rest). And because the Cache API re-encodes keys onto
> synthetic URLs (a key transform, not a prefix), it does **not** support
> cross-SDK **interop** mode — use Workers KV or CacheKit Cloud for interop caches.

**Workers surface (deltas vs Node):**

- **Backends**: CacheKit Cloud (`createCache.io` / `backend: { apiKey }`),
  Workers KV (`workersKV`), the Cache API (`workersCacheAPI`), or a custom
  `Backend` instance. The Redis-URL intents (`minimal`, `production`,
  `secure` with `url`) throw `ConfigurationError` — ioredis is TCP and
  Node-only.
- **No cross-instance invalidation** (Redis Pub/Sub is Node-only); L1
  invalidation within an isolate works as usual.
- **SWR needs the request context** — workerd cancels fire-and-forget work
  when the response returns, so background refreshes only schedule through
  a view bound with `cache.withExecutionContext(ctx)` (they're registered
  via `ctx.waitUntil` and run to completion). Wrap functions through the
  bound view inside the fetch handler, as above; functions wrapped on the
  base cache still work but fall back to plain (no-SWR) L1 reads — entries
  expire and recompute in the request path instead. The bound view also
  registers the `stampede.distributedLock` release; from the base cache that
  release can be cancelled, leaving the lease held for `lockTimeoutMs` while
  other callers wait out `lockWaitMs`. It also registers `writeBehind` writes;
  from the base cache they stay on the caller's path.
- **No Prometheus metrics.**
- **Key material semantics**: keys are derived in wasm linear memory, a
  host-readable `ArrayBuffer`, then imported once as non-extractable
  WebCrypto `CryptoKey`s (decrypt-only for previous keys). The wasm key
  handle and every JS copy of derived key bytes are wiped before the first
  operation runs; HKDF's working buffers can stay on the wasm stack until
  later calls overwrite them. A `CryptoKey` cannot be zeroized:
  `dispose()`/`close()` drops it for the garbage collector. As on Node, the
  master key itself stays in JS memory as its configured hex string.
- **Startup**: wasm instantiation is a small one-time cost per isolate
  (~193 KB module, no I/O). A cache with compression off and no encryption
  never needs the module, so its keys are hashed in JS; once any cache has
  instantiated it, keys are hashed in wasm, with the same result.

## Performance

What one call costs in the client, on an in-memory backend, so no figure includes network time. Each cell is the median of five processes, measured on a GitHub-hosted `ubuntu-latest` runner (AMD EPYC 7763, 4 vCPUs) with Node.js 24.22.1. The cached value is an object of rows (`{ id, name, score, tags, ok }`) sized to about 100 B or 10 KB.

| Operation                        |  100 B |  10 KB |
| :------------------------------- | -----: | -----: |
| `wrap()` call, L1 hit            | 320 ns | 200 ns |
| `wrap()` call, L1 hit, encrypted | 9.6 µs | 122 µs |
| `get`, L2 hit                    | 6.5 µs | 168 µs |
| `get`, L2 hit, encrypted         | 9.2 µs | 173 µs |
| `set`                            | 6.3 µs | 140 µs |
| Key generation (`generateKey`)   | 1.0 µs |      — |

- **`wrap()` L1 hit**: the hit returns the stored object as it is, so the value's size barely matters. A wrapped function remembers the key of each call whose arguments are all strings, numbers, booleans, `null` or `undefined`, and the L1 entry that call was last served from. A repeat call is served from that entry on one check, with no key generation and no lookup by key, while L1 still holds the entry and it is short of its stale-while-revalidate point (the top of that point's ±10% jitter band); once L1 evicts or expires it, or it reaches that band, the call looks its key up in L1 again. `delete()`, `invalidate()` and an invalidation event empty the memo too, so the next call generates its key first, and after `close()` every call is rejected. It remembers a call only if it has at most 8 arguments, no `NaN`, and strings whose `length` adds up to 256 or less. Every other call generates its key, which adds about the cost of the key generation row: an object, array, `Date`, `Map`, `Set` or binary argument, a call past those limits, a call with `skipL1` or under `ttl: 0`, every `interop` call, and every call on a cache that encrypts or has L1 off, or on Cloudflare Workers.
- **Key memo**: a wrapped function remembers at most 1,024 keys and starts again when full: about 160 KiB when each call passes one number, and at most about 1 MiB. It holds copies of the arguments, so a cache that encrypts keeps no memo, and `delete()`, `invalidate()`, `close()` and, with `invalidation` configured, an invalidation event from another instance empty every memo of the cache. A timer also empties a memo one second after its first key, or one `ttl` after it if that is sooner, even if the function is not called again, so it is set to drop an argument no later than L1 stops serving a value stored with that `ttl`. The timer can run late, for example when the event loop is busy or the process is suspended, and the memo keeps its arguments until it runs. A call that comes one `ttl` or more after the first key, before the timer has run, empties the memo first. The call that stores the first key sets that timer, which keeps the call's async context, `AsyncLocalStorage` stores included, until it runs: one second or less after it was set, unless it runs late. So a function called again and again with the same arguments generates their key about once a second, or once per `ttl` if that is shorter. Wrap a function once, at module scope: a function wrapped inside each request keeps that request's async context and its memo until the memo's timer runs, one second later or one `ttl` later if that is sooner. With a `ttl` of a second or more, at 1,000 requests a second with a 16 KiB store, that is about 16 MB. A wrap under `ttl: 0`, which never expires, keeps no memo, and nor does a Worker, where a timer can be cancelled when its request ends.
- **Encrypted L1 hit**: L1 holds the same ciphertext as L2, so every hit also generates the key, decrypts, verifies the AAD and decodes the value. That cost grows with the value. A read from L2 also walks the document to check its nesting depth, before the decode and again after it. So does the first hit on an entry, which then keeps its own copy of the ciphertext in L1; later hits on that copy skip the walks (an `interop` entry keeps the check after the decode). On Node.js the decrypt and the encrypt are synchronous calls into the native core, so once the cache has derived its keys, at its first encrypt or decrypt, a hit through `get()`, `exists()` or `wrap()` awaits no promise, and a `set()` awaits none around its encrypt. On Cloudflare Workers, WebCrypto decrypts and encrypts asynchronously, so the hit and the set wait for it.
- **L2 hit and `set`**: L1 is off, so each call reads or writes the backend and decodes or encodes the value. A real backend adds its round trip, which for Redis or CacheKit Cloud is a network call.

To print this table for your own machine, run `pnpm install` and `pnpm build`, then `node packages/cachekit/bench/readme.mjs`, from a clone of the repository, or run the **Bench** workflow from its Actions tab. Across 11 runs on this CPU model, the 100 B hit took 290-360 ns, 320 ns at the median, and every other cell agreed within 10%. The encrypted L1 hit row is the median of four later runs on this CPU model, which read 9.0-9.7 µs and 119-125 µs. Hosted runners also come with other CPU models, on which the 100 B hit took from 160 ns (an EPYC 9V45) to 330 ns (an Intel Xeon Platinum 8370C or 8573C) in the same batch of runs, and other machines give other figures.

## Documentation

> [!NOTE]
> docs.cachekit.io is not live yet, so the site links below do not resolve. Until it is, this README is the reference.

- [Quickstart](https://docs.cachekit.io/typescript/quickstart/)
- [Cloudflare Workers quickstart](https://docs.cachekit.io/typescript/workers-quickstart/)
- [Backends reference](https://docs.cachekit.io/typescript/reference/backends/)
- [Cache reference](https://docs.cachekit.io/typescript/reference/cache/)
- [Configuration reference](https://docs.cachekit.io/typescript/reference/configuration/)
- [Protocol specification](https://github.com/cachekit-io/protocol)

### In this repository

- [Changelog](https://github.com/cachekit-io/cachekit-ts/blob/main/packages/cachekit/CHANGELOG.md)

## Contributing

See [CONTRIBUTING.md](https://github.com/cachekit-io/cachekit-ts/blob/main/CONTRIBUTING.md) for building from source, running the tests and benchmarks, and sending a change.

## License

MIT
