import { logError } from '../logger.js';
import { CACHE_KEY_HASH_LENGTH } from '../constants.js';

// This module imports no BLAKE2b itself: each runtime entry supplies one. The
// Node entry (node-blake2b.ts) hashes through the native binding and loads
// @noble/hashes only when the binding cannot; the Workers entry
// (workers/runtime.ts) imports @noble/hashes and binds wasm once it is there.
// An import of @noble/hashes here would put it back in every Node cold start.

/** A binding's unkeyed BLAKE2b of `data`, as lowercase hex. */
export type Blake2bHex = (data: Uint8Array) => string;

/** BLAKE2b in JS, with @noble/hashes' call shape: unkeyed, `dkLen` bytes long. */
export type JsBlake2b = (data: Uint8Array, opts: { dkLen: number }) => Uint8Array;

const HEX_DIGITS = new TextEncoder().encode('0123456789abcdef');
const hexBytes = new Uint8Array(CACHE_KEY_HASH_LENGTH);
const hexDecoder = new TextDecoder();
const nativeHex = typeof (Uint8Array.prototype as { toHex?: unknown }).toHex === 'function';

/**
 * Lowercase hex of `bytes`, as one string. Without a native
 * Uint8Array.prototype.toHex (Node.js 24 and earlier), appending two digits at
 * a time would leave V8 holding every intermediate string inside the result:
 * about 800 bytes more for each key that L1 or a key memo holds.
 */
export function bytesToHex(bytes: Uint8Array): string {
  if (nativeHex) return (bytes as Uint8Array & { toHex(): string }).toHex();
  const length = 2 * bytes.length;
  const out = length <= hexBytes.length ? hexBytes.subarray(0, length) : new Uint8Array(length);
  for (let i = 0; i < bytes.length; i++) {
    out[2 * i] = HEX_DIGITS[bytes[i] >> 4];
    out[2 * i + 1] = HEX_DIGITS[bytes[i] & 15];
  }
  return hexDecoder.decode(out);
}

/**
 * One BLAKE2b output length. BLAKE2b hashes the length in, so neither digest
 * is a prefix of the other. A binding must reproduce `selfTestDigest` before
 * anything is hashed with it.
 */
interface Digest {
  readonly name: string;
  readonly dkLen: number;
  readonly selfTestDigest: string;
  /** What the digest is for, as error reports name it. */
  readonly use: string;
  /** The binding to hash with, or undefined to hash in JS. */
  binding: Blake2bHex | undefined;
}

/**
 * The self-test input is two full BLAKE2b blocks and one byte, so the check
 * runs a compression of a full block as well as the final one.
 */
const SELF_TEST_INPUT_LENGTH = 257;

const keyDigest: Digest = {
  name: 'BLAKE2b-256',
  dkLen: 32,
  selfTestDigest: '45f7f084c30bac7cbae2e1963bc6e6b0d8cb227a12927e97fb941d288fb1f9a3', // pragma: allowlist secret
  use: 'cache keys',
  binding: undefined,
};
const shortDigest: Digest = {
  name: 'BLAKE2b-128',
  dkLen: 16,
  selfTestDigest: '5b9ad79f1309b3599ac3871688f3812c', // pragma: allowlist secret
  use: 'File backend names and logged key hashes',
  binding: undefined,
};

let loadJsBlake2b = (): JsBlake2b => {
  throw new Error('[cachekit] no BLAKE2b is set up: load the package through one of its entries');
};

/**
 * Where hashing in JS gets its BLAKE2b. `load` is called at each hash, so it
 * keeps what it loads; it may throw, and is then called again at the next one.
 */
export function setJsBlake2b(load: () => JsBlake2b): void {
  loadJsBlake2b = load;
}

/** Unkeyed BLAKE2b of `data` in JS, `dkLen` bytes long, as lowercase hex. */
export function jsBlake2bHex(data: Uint8Array, dkLen: number): string {
  return bytesToHex(loadJsBlake2b()(data, { dkLen }));
}

/**
 * Hash with a binding's BLAKE2b-256 (cache keys) and BLAKE2b-128 (File backend
 * names, logged key hashes) from now on, each in JS again where undefined.
 * Each runtime entry calls it once its binding is loaded: the Node entry as it
 * is imported, the Workers entry when the wasm module is first instantiated.
 * Either path gives every key the same bytes.
 *
 * A binding that gets a self-test digest wrong, or throws on it, is reported
 * and not used for that digest. A function an older binding lacks arrives as
 * undefined and leaves that digest in JS, which is not an error.
 */
export function setKeyHashBinding(hash256: Blake2bHex | undefined, hash128?: Blake2bHex): void {
  bind(keyDigest, hash256);
  bind(shortDigest, hash128);
}

function bind(digest: Digest, hash: Blake2bHex | undefined): void {
  digest.binding = undefined;
  if (typeof hash !== 'function') return;
  const input = Uint8Array.from({ length: SELF_TEST_INPUT_LENGTH }, (_, i) => i & 255);
  try {
    const hex = hash(input);
    if (hex === digest.selfTestDigest) {
      digest.binding = hash;
      return;
    }
    logError(
      `[cachekit] the binding's ${digest.name} gave the wrong self-test digest (${String(hex)}); ` +
        `${digest.use} are hashed in JS instead`
    );
  } catch (error) {
    logError(
      `[cachekit] the binding's ${digest.name} failed its self-test; ${digest.use} are hashed in JS instead`,
      error
    );
  }
}

/** Whether cache keys are hashed through a binding right now, rather than in JS. */
export function usingKeyHashBinding(): boolean {
  return keyDigest.binding !== undefined;
}

/** Whether either digest is hashed in JS right now. */
export function hashesInJs(): boolean {
  return keyDigest.binding === undefined || shortDigest.binding === undefined;
}

/**
 * A binding that throws once it is in use is dropped for good, after one
 * report, and the call that met the failure is answered in JS: a faster hash
 * must never be the reason a key cannot be made. The answer is computed before
 * the report: `data` can be a view of the shared key encoder's buffer, and a
 * logger that makes a key of its own would overwrite it. If JS cannot answer
 * either, the call throws both errors and the binding stays, to be tried again.
 */
function viaBinding(digest: Digest, hash: Blake2bHex, data: Uint8Array): string {
  try {
    return hash(data);
  } catch (error) {
    let hex: string;
    try {
      hex = jsBlake2bHex(data, digest.dkLen);
    } catch (jsError) {
      throw new AggregateError(
        [error, jsError],
        `[cachekit] the binding's ${digest.name} failed, and so did hashing in JS`,
        { cause: jsError }
      );
    }
    digest.binding = undefined;
    logError(
      `[cachekit] the binding's ${digest.name} failed; ${digest.use} are hashed in JS from now on`,
      error
    );
    return hex;
  }
}

/** Through the digest's binding when one is set, in JS otherwise. */
function digestHex(digest: Digest, data: Uint8Array): string {
  const { binding } = digest;
  return binding === undefined
    ? jsBlake2bHex(data, digest.dkLen)
    : viaBinding(digest, binding, data);
}

/** Unkeyed BLAKE2b-256 of `data`, as 64 lowercase hex characters. */
export function blake2b256Hex(data: Uint8Array): string {
  return digestHex(keyDigest, data);
}

/** Unkeyed BLAKE2b-128 of `data`, as 32 lowercase hex characters. */
export function blake2b128Hex(data: Uint8Array): string {
  return digestHex(shortDigest, data);
}

/** Unkeyed BLAKE2b-256 of `data`, the 32-byte digest, by the same path. */
export function blake2b256(data: Uint8Array): Uint8Array {
  const hex = blake2b256Hex(data);
  return Uint8Array.from({ length: hex.length / 2 }, (_, i) =>
    parseInt(hex.slice(2 * i, 2 * i + 2), 16)
  );
}
