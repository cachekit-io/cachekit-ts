/**
 * The README's TypeScript examples, run as tests. Every `ts`/`typescript`
 * fence is type-checked against this commit's source; a fence tagged `run` is
 * also executed. CONTRIBUTING.md ("Documentation examples") says how to write
 * and opt out of one.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createCache } from '../../src/index.js';
import { file } from '../../src/backends/file.js';
import { checkFences, extractFences } from './fences.js';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, '../..');

// The package's public entry points, mapped to source so the check needs no
// build and reads the API at this commit.
const ENTRIES: Record<string, string> = {
  '@cachekit-io/cachekit': 'src/index.ts',
  '@cachekit-io/cachekit/workers': 'src/workers/index.ts',
  '@cachekit-io/cachekit/backends/file': 'src/backends/file.ts',
  '@cachekit-io/cachekit/backends/memcached': 'src/backends/memcached.ts',
};

const DOCS = ['README.md'];

const fences = DOCS.flatMap((doc) => extractFences(doc, readFileSync(resolve(pkg, doc), 'utf8')));

const diagnostics = checkFences(fences, {
  dir: here,
  ambient: resolve(here, 'ambient.ts'),
  typesFrom: '@cachekit-io/cachekit',
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
    lib: ['lib.es2022.d.ts', 'lib.es2024.string.d.ts'],
    types: ['node'],
    typeRoots: [resolve(pkg, 'node_modules/@types')],
    paths: Object.fromEntries(
      Object.entries(ENTRIES).map(([name, path]) => [name, [resolve(pkg, path)]])
    ),
  },
});

/** Points the fence's package imports at source, so a `run` fence executes this commit's code. */
function localise(code: string): string {
  return code.replace(
    /(['"])(@cachekit-io\/cachekit(?:\/[\w/-]+)?)\1/g,
    (match, quote: string, name: string) =>
      ENTRIES[name] ? `${quote}${pathToFileURL(resolve(pkg, ENTRIES[name])).href}${quote}` : match
  );
}

const scratch = mkdtempSync(join(tmpdir(), 'cachekit-docs-'));

// Runtime values for the ambient.ts names a `run` fence uses. The cache is
// file-backed, so the examples run without Redis or the network.
const inScope = {
  cache: createCache({ backend: file({ cacheDir: join(scratch, 'cache') }) }),
  value: { id: 1, name: 'Alice' },
  vec: new Float32Array([0.25, -1.5, 3]),
  fetchData: async (id: number) => ({ id }),
  myLogger: { warn: () => {} },
};

beforeAll(() => {
  Object.assign(globalThis, inScope);
  // A fixed test key (hex, 32 bytes) for the encryption examples.
  vi.stubEnv('CACHEKIT_MASTER_KEY', '00'.repeat(32));
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await inScope.cache.close();
  for (const name of Object.keys(inScope)) Reflect.deleteProperty(globalThis, name);
  rmSync(scratch, { recursive: true, force: true });
});

describe('README examples', () => {
  it('finds the fences', () => {
    expect(fences.length).toBeGreaterThan(0);
  });

  fences.forEach((fence, index) => {
    const name = `${fence.file}:${fence.line}`;
    if (fence.skip) {
      it.skip(`${name} (skip: ${fence.skip})`, () => {});
      return;
    }

    it(`${name} compiles`, () => {
      expect(diagnostics.get(index)).toEqual([]);
    });

    if (fence.run) {
      it(`${name} runs`, async () => {
        const file = join(scratch, `fence_${index}.ts`);
        writeFileSync(file, `${localise(fence.code)}\nexport {};\n`);
        await import(pathToFileURL(file).href);
      });
    }
  });
});
