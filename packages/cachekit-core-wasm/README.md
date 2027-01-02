# @cachekit-io/cachekit-core-wasm

wasm32 build of [cachekit-core](https://github.com/cachekit-io/cachekit-core)
for Cloudflare Workers — LZ4 compression + xxHash3-64 integrity (the
ByteStorage wire envelope), AES-256-GCM + HKDF-SHA256 zero-knowledge
encryption with counter nonces, and the BLAKE2b cache-key hashes,
byte-compatible with every other CacheKit SDK.

This is the Workers sibling of
[`@cachekit-io/cachekit-core-ts`](../cachekit-core-ts) (the NAPI binding for
Node): same pinned Rust crate, same API surface (`deriveTenantKeys`,
`encryptWithTenantKeys`, `decryptWithTenantKeys`, `ByteStorage`,
`blake2b256Hex`, `blake2b128Hex`), one deterministic `wasm32-unknown-unknown` target instead
of a per-platform native matrix. The artifact is ~193 KB raw / ~70 KB gzipped
plus ~27 KB of wasm-bindgen glue.

It is built for speed, not size: `opt-level = 3` with wasm `simd128`
(`.cargo/config.toml`) and `wasm-opt -O3`, for ~7 KB more gzip than a
size-optimised build. In steady state, once V8 has tiered the module up to
optimised code, LZ4 pack/unpack runs 2-4x and AES-256-GCM ~1.5x faster; the
gain before tier-up is unmeasured. The runtime must support wasm SIMD, which
workerd does.

Most users never install this directly — it is a dependency of
[`@cachekit-io/cachekit`](../cachekit)'s `/workers` entrypoint.

## Usage

Workers-only. The `.wasm` import resolves through wrangler's `CompiledWasm`
module rule; plain Node cannot load this package (use the NAPI sibling).

```js
import {
  ensureInitialized,
  deriveTenantKeys,
  encryptWithTenantKeys,
  decryptWithTenantKeys,
  ByteStorage,
} from '@cachekit-io/cachekit-core-wasm';

ensureInitialized(); // synchronous, idempotent, one-time per isolate

const tenantKeys = deriveTenantKeys(masterKeyBytes, 'tenant-123');
const ciphertext = encryptWithTenantKeys(plaintext, aad, tenantKeys);
const plaintext2 = decryptWithTenantKeys(ciphertext, aad, tenantKeys);
tenantKeys.free(); // zeroizes key material deterministically

// Key-rotation grace window: up to 3 decrypt-only previous keys. Decrypt
// attempts keys sequentially (current first, identical AAD); encrypt always
// uses the current key.
const rotating = deriveTenantKeys(newKeyBytes, 'tenant-123', [oldKeyBytes]);
const old = decryptWithTenantKeys(oldCiphertext, aad, rotating);
rotating.free(); // zeroize the whole keyring when the grace window ends
```

## Security notes

- Keys derived by `deriveTenantKeys` stay inside wasm linear memory and are
  zeroized on `free()` (or by the FinalizationRegistry as a backstop).
  Linear memory is a host-readable `ArrayBuffer`, so this is weaker isolation
  than the NAPI binding's Rust heap — on Workers the host is your own
  isolate, making it roughly JS-heap-equivalent in threat model.
- `deriveKey` reads the master key from the JS `Uint8Array` and returns the
  derived key as a new JS `Uint8Array`: neither is staged in a linear-memory
  buffer that is freed unwiped, and the build checks the generated glue for
  that. The returned key is the caller's to wipe. HKDF's working buffers stay
  on the stack in linear memory until later calls overwrite them.
- `blake2b256Hex` and `blake2b128Hex` copy their input (a cache key's encoded
  arguments, or a cache key) into linear memory and wipe that copy before
  freeing it. The hasher's last block
  of input, up to 128 bytes and so all of a short key, stays on the stack in
  linear memory until later calls overwrite it. The inputs to `pack` and
  `encryptWithTenantKeys` stay in linear memory too, as heap copies freed
  unwiped. Linear memory never shrinks, so the SDK hashes inputs over 64 KiB in
  JS instead.
- Each `TenantKeys` handle owns one encryptor with a counter nonce (unique
  instance id + monotonic counter, exhaustion at 2^32) — the same
  nonce-reuse guarantees as the native core. Reuse one handle per key; do
  not derive multiple handles for the same key material and interleave
  encryptions.

## Building

```bash
# prerequisites: rustup target wasm32-unknown-unknown,
# wasm-bindgen CLI at the version pinned in Cargo.lock, binaryen (wasm-opt)
pnpm build:wasm
```

The build script asserts the wasm-bindgen CLI matches the crate's pinned
version, enforces the < 100 KB gzipped size budget, and checks the committed
`index.d.ts` against the generated API surface.
