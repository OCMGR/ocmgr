/**
 * Test helpers that keep a transaction to one query at a time.
 * A transaction is one pg client: pg 8 queues a second query sent while one is
 * in flight and pg 9 refuses it, and the concurrency guard
 * (`packages/db/test/pg-concurrency-guard.ts`) fails the file that does it.
 */
import type { TenantTx } from '@ocmgr/db';
import { listMembers } from '../src/members-list.js';

/** The Members filter's count for each source, read one after another. */
export async function countBySource<S extends string>(
  tx: TenantTx,
  sources: readonly S[],
): Promise<Record<S, number>> {
  const out = {} as Record<S, number>;
  for (const source of sources)
    out[source] = (await listMembers(tx, { source, team: false } as never)).total;
  return out;
}

/**
 * A query builder that runs `before` on the same transaction when it is
 * awaited, and only then itself.
 *
 * Plan tests read session settings immediately before each write. Starting
 * that read when the builder is made would put two queries in flight on one
 * client: pg 8 queues this, pg 9 refuses it, and the concurrency guard fails
 * it. Deferring the read to `then` keeps one query in flight at a time.
 */
export function queryAfter<T extends object>(builder: T, before: () => Promise<unknown>): T {
  return new Proxy(builder, {
    get(target, key, receiver) {
      if (key === 'then')
        return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
          before().then(
            () => (target as unknown as PromiseLike<unknown>).then(resolve, reject),
            reject,
          );
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const out = (value as (...a: unknown[]) => unknown).apply(target, args);
        return out !== null && typeof out === 'object' && 'then' in out
          ? queryAfter(out as object, before)
          : out;
      };
    },
  });
}
