import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { MEMOISABLE_KEYS, PINNED_NAMESPACE } from '../fixtures/auto-mode-keys.js';
import fileBackend from '../protocol/fixtures/file-backend.json' with { type: 'json' };

/**
 * What hashes in a real Node process, for both BUILT entries (`pnpm build`
 * first). With a working native binding, nothing may load @noble/hashes: it
 * costs every cold start, and a lazy load of it races the app's own. With a
 * binding that is older, wrong or broken, @noble/hashes hashes instead, with
 * the same bytes. Only a fresh process shows either: Node's loader reads a
 * CommonJS module's export names from its source, and @noble/hashes loads
 * through require(esm); vitest does both differently.
 */

const run = promisify(execFile);
const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const probe = join(pkgDir, 'test', 'node-entry', 'hash-probe.mjs');
const { args, key } = MEMOISABLE_KEYS.find((k) => k.name === 'one')!;
const fileName = fileBackend.vectors.find((v) => v.key_utf8 === 'test-key')!.filename;
const real = createRequire(join(pkgDir, 'dist', 'index.js')).resolve(
  '@cachekit-io/cachekit-core-ts'
);
const names = Object.keys(createRequire(import.meta.url)(real) as object);

/** Stands in for core-ts, each export assigned by name for Node's CommonJS lexer. */
const coreWithout = (...missing: string[]) =>
  `const real = require(${JSON.stringify(real)});\n` +
  names
    .filter((n) => !missing.includes(n))
    .map((n) => `module.exports.${n} = real.${n};\n`)
    .join('');
const coreWith = (hash: (name: string) => string) =>
  coreWithout() +
  ['blake2b256Hex', 'blake2b128Hex'].map((n) => `module.exports.${n} = ${hash(n)};\n`).join('');

const CORES = {
  older: coreWithout('blake2b256Hex', 'blake2b128Hex'),
  'no-128': coreWithout('blake2b128Hex'),
  wrong: coreWith(() => `() => 'f00d'`),
  'throws-at-once': coreWith(() => `() => { throw new Error('broken'); }`),
  // The self-test is the first call.
  'throws-in-use': coreWith(
    (n) =>
      `((calls) => (data) => { if (calls++) throw new Error('broken'); return real.${n}(data); })(0)`
  ),
};

interface Report {
  nobleAfterImport: boolean;
  nobleAfterHash: boolean;
  bound: boolean;
  key: string | { threw: string };
  fileName: string | { threw: string };
  logs: string[];
}

let stubs: string;

beforeAll(async () => {
  for (const dir of ['dist', join('dist', 'cjs')]) {
    const entry = join(pkgDir, dir, 'index.js');
    if (!existsSync(entry)) throw new Error(`${entry} is missing: run \`pnpm build\` first`);
  }
  stubs = await mkdtemp(join(tmpdir(), 'cachekit-cores-'));
  for (const [name, source] of Object.entries(CORES)) {
    await writeFile(join(stubs, `${name}.cjs`), source);
  }
});

afterAll(async () => {
  if (stubs) await rm(stubs, { recursive: true, force: true });
});

describe.each(['esm', 'cjs'] as const)('built %s entry', (format) => {
  const hashes = async (
    options: {
      entry?: string;
      core?: keyof typeof CORES;
      noNoble?: boolean;
      importing?: boolean;
    } = {}
  ) => {
    const { stdout } = await run(
      process.execPath,
      [
        probe,
        JSON.stringify({
          entry: 'index.js',
          ...options,
          format,
          dir: join(pkgDir, 'dist', ...(format === 'cjs' ? ['cjs'] : [])),
          core: options.core && join(stubs, `${options.core}.cjs`),
          namespace: PINNED_NAMESPACE,
          args,
        }),
      ],
      { timeout: 20_000 }
    );
    return JSON.parse(stdout) as Report;
  };

  it.each(['index.js', 'backends/file.js'])(
    '%s never loads @noble/hashes when the native binding works',
    async (entry) => {
      expect(await hashes({ entry })).toEqual({
        nobleAfterImport: false,
        nobleAfterHash: false,
        bound: true,
        key,
        fileName,
        logs: [],
      });
    }
  );

  // What every lazy load of @noble/hashes fails: the app's own import() of it
  // is in flight when something hashes.
  it('hashes while the app is importing @noble/hashes', async () => {
    expect(await hashes({ importing: true })).toMatchObject({ bound: true, key, fileName });
  });

  // The positive control: the probe does see @noble/hashes load.
  it('hashes in JS when core-ts has neither hash', async () => {
    expect(await hashes({ core: 'older' })).toEqual({
      nobleAfterImport: true,
      nobleAfterHash: true,
      bound: false,
      key,
      fileName,
      logs: [],
    });
  });

  it('keeps keys on the binding when core-ts lacks only blake2b128Hex', async () => {
    expect(await hashes({ core: 'no-128' })).toEqual({
      nobleAfterImport: true,
      nobleAfterHash: true,
      bound: true,
      key,
      fileName,
      logs: [],
    });
  });

  it.each([
    ['wrong', 'wrong self-test digest'],
    ['throws-at-once', 'failed its self-test'],
  ] as const)('reports a binding that is %s, and hashes in JS', async (core, message) => {
    const report = await hashes({ core });
    expect(report).toMatchObject({ nobleAfterImport: true, bound: false, key, fileName });
    expect(report.logs).toEqual([
      expect.stringMatching(new RegExp(`BLAKE2b-256.*${message}`)),
      expect.stringMatching(new RegExp(`BLAKE2b-128.*${message}`)),
    ]);
  });

  it('loads @noble/hashes only once a binding throws in use', async () => {
    const report = await hashes({ core: 'throws-in-use' });
    expect(report).toMatchObject({
      nobleAfterImport: false,
      nobleAfterHash: true,
      bound: false,
      key,
      fileName,
    });
    expect(report.logs).toEqual([
      expect.stringMatching(/BLAKE2b-256 failed; .* from now on/),
      expect.stringMatching(/BLAKE2b-128 failed; .* from now on/),
    ]);
  });

  it('throws at the hash, not the import, when neither can hash', async () => {
    const neither = { threw: expect.stringContaining('@noble/hashes') as string };
    expect(await hashes({ core: 'older', noNoble: true })).toMatchObject({
      key: neither,
      fileName: neither,
      logs: [expect.stringContaining('nothing can hash yet')],
    });
    // The binding stays set, so a later call can still succeed.
    const both = { threw: expect.stringContaining('failed, and so did hashing in JS') as string };
    expect(await hashes({ core: 'throws-in-use', noNoble: true })).toMatchObject({
      bound: true,
      key: both,
      fileName: both,
    });
  });
});
