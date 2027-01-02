// Loads a built Node entry in this fresh process, makes one key and one File
// backend name, and reports them with whether @noble/hashes was loaded after
// the import and after the hashes, and what the package logged:
//
//   node hash-probe.mjs '<JSON options>'
//
//   format    'esm' | 'cjs'
//   dir       the build's directory (dist or dist/cjs)
//   entry     the entry to load, relative to dir
//   core      a file to load in place of @cachekit-io/cachekit-core-ts
//   noNoble   fail every load of @noble/hashes
//   importing start import('@noble/hashes/blake2.js') before hashing, and leave it in flight
//   namespace, args  the key to make
//
// module.registerHooks sees every import and every require, so a load of
// @noble/hashes cannot pass unnoticed in either format.
import { createRequire, registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const options = JSON.parse(process.argv[2]);
const require = createRequire(import.meta.url);
const load = (file) => {
  const path = join(options.dir, file);
  return options.format === 'cjs' ? require(path) : import(pathToFileURL(path).href);
};

let noble = false;
registerHooks({
  resolve(specifier, context, next) {
    if (options.core && specifier === '@cachekit-io/cachekit-core-ts') {
      return { url: pathToFileURL(options.core).href, format: 'commonjs', shortCircuit: true };
    }
    if (specifier.startsWith('@noble/hashes')) {
      if (options.noNoble) throw new Error('no @noble/hashes here');
      noble = true;
    }
    return next(specifier, context);
  },
});
const logs = [];
console.error = (message) => void logs.push(message);

await load(options.entry);
const nobleAfterImport = noble;
const { generateKey, blake2b16Hex } = await load('serialization/key-generator.js');
const { usingKeyHashBinding } = await load('serialization/blake2b.js');
const attempt = (hash) => {
  try {
    return hash();
  } catch (error) {
    return { threw: error.message };
  }
};
const inFlight = options.importing ? import('@noble/hashes/blake2.js') : undefined;
const key = attempt(() => generateKey(options.namespace, options.args));
const fileName = attempt(() => blake2b16Hex('test-key'));
await inFlight;
console.log(
  JSON.stringify({
    nobleAfterImport,
    nobleAfterHash: noble,
    bound: usingKeyHashBinding(),
    key,
    fileName,
    logs,
  })
);
