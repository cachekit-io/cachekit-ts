// Names the README's examples use without declaring, because an earlier
// example or the reader's own app supplies them. The docs example check
// (readme-examples.test.ts) compiles every fence with these in scope, and
// gives a `run` fence the runtime values in its `inScope`: a name a `run`
// fence uses needs a value there too. Add a name here only when the prose
// around the fence sets it up; an example that needs anything else declares it.
import type { Cache } from '@cachekit-io/cachekit';

declare global {
  /** `createCache` from the package root, imported by the page's first example. */
  const createCache: typeof import('@cachekit-io/cachekit').createCache;
  /** `workersCacheAPI` from `@cachekit-io/cachekit/workers`. */
  const workersCacheAPI: typeof import('@cachekit-io/cachekit/workers').workersCacheAPI;
  /** The cache an earlier example created. */
  const cache: Cache;
  /** Any value the reader caches. */
  const value: unknown;
  /** An embedding the reader caches. */
  const vec: Float32Array;

  // Stand-ins for the reader's own data access.
  const db: { users: { findUnique(query: { where: { id: number } }): Promise<User | null> } };
  function fetchUser(id: number): Promise<User>;
  function fetchData(id: number): Promise<unknown>;
  function buildReport(id: string): Promise<unknown>;
  function computeExpensiveThing(): Promise<unknown>;
  const myLogger: { warn(fields: object, message: string): void };

  interface User {
    id: number;
    name: string;
  }

  // A Worker's bindings and request context. The package does not depend on
  // @cloudflare/workers-types, so these are its own structural types.
  interface Env {
    CACHEKIT_API_KEY: string;
    CACHEKIT_MASTER_KEY: string;
    CACHE_KV: import('@cachekit-io/cachekit/workers').KVNamespaceLike;
  }
  type ExecutionContext = import('@cachekit-io/cachekit/workers').ExecutionContextLike;
  /** A Worker's bindings, inside a fetch handler. */
  const env: Env;
}
