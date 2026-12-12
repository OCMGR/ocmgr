import type { TenantTx } from '@ocmgr/db';

/** Run real database checks and return their result after rolling every write back. */
export async function previewTransaction<T>(
  run: <R>(fn: (tx: TenantTx) => Promise<R>) => Promise<R>,
  fn: (tx: TenantTx) => Promise<T>,
): Promise<T> {
  const marker = Symbol('preview');
  let result: { value: T } | undefined;
  try {
    await run(async (tx) => {
      result = { value: await fn(tx) };
      throw marker;
    });
  } catch (error) {
    if (error !== marker || result === undefined) throw error;
    return result.value;
  }
  throw new Error('Preview transaction did not roll back');
}
