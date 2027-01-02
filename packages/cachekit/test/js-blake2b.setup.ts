import { blake2b } from '@noble/hashes/blake2.js';
import { setJsBlake2b } from '../src/serialization/blake2b.js';

// Hashing in JS for the tests that import a source module without a runtime
// entry, which is what supplies it in the package.
setJsBlake2b(() => blake2b);
