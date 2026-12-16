/** Best-effort side effects after the database acknowledges COMMIT. Unlike
 * afterTenantCommit, these callbacks never open another transaction. */
type Work = () => unknown;
const pendingByTransaction = new WeakMap<object, Map<string | Work, Work>>();

/** Custom transaction adapters can expose this as `afterCommit`. Register on
 * the outer transaction; a rolled-back savepoint may leave a harmless wake.
 * Unmanaged transactions fail closed instead of waking before their commit. */
export function afterTransactionCommit(tx: object, work: Work, key?: string): void {
  const pending = pendingByTransaction.get(tx);
  if (!pending) throw new Error('Commit hook requires a managed database transaction');
  pending.set(key ?? work, work);
}

export function hasCommitHooks(tx: object): boolean {
  return Boolean(pendingByTransaction.get(tx)?.size);
}

export async function withCommitHooks<T, Tx extends object>(
  fn: (tx: Tx) => Promise<T>,
  run: (body: (tx: Tx) => Promise<T>) => Promise<T>,
): Promise<T> {
  const pending = new Map<string | Work, Work>();
  let transaction: Tx | undefined;
  let result: T;
  try {
    result = await run((tx) => {
      transaction = tx;
      pendingByTransaction.set(tx, pending);
      return fn(tx);
    });
  } finally {
    if (transaction) pendingByTransaction.delete(transaction);
  }
  // A failed BEGIN/body/COMMIT/deadline never reaches this point. The checkout
  // has already been released (except for a caller-owned lease).
  for (const work of pending.values()) {
    try {
      const result = work();
      if (result) void Promise.resolve(result).catch(reportFailure);
    } catch (error) {
      reportFailure(error);
    }
  }
  return result;
}

function reportFailure(error: unknown) {
  // Do not turn a committed write into a retry or disclose SQL/credentials.
  console.warn('database: post-commit callback failed', {
    error_class: error instanceof Error ? error.constructor.name : typeof error,
  });
}
