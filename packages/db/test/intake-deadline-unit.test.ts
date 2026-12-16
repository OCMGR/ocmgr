import { EventEmitter } from 'node:events';
import type { Pool, PoolClient } from 'pg';
import { afterEach, expect, it, vi } from 'vitest';
import {
  currentDatabaseDeadline,
  DatabaseDeadlineError,
  withDatabaseDeadline,
  withoutDatabaseDeadline,
} from '../src/deadline.js';
import { inTransaction } from '../src/pool-transaction.js';
import {
  afterTenantCommit,
  createDb,
  TenantPostCommitError,
  withStatementTimeout,
} from '../src/tenant.js';

const workspace = '0b0e5d6a-3c1f-4a52-9d0e-6f2b7c8d9e10';
afterEach(() => vi.useRealTimers());
function client(commitTag = 'COMMIT') {
  const query = vi.fn(async (...args: unknown[]) => {
    const q = args[0] as { text?: string };
    if (q.text === 'commit') connection.emit('commandComplete', { text: commitTag });
    return { rows: [], fields: [], rowCount: 0 };
  });
  const release = vi.fn();
  const destroy = vi.fn();
  const connection = Object.assign(new EventEmitter(), { stream: { destroy } });
  class TestClient {}
  const value = Object.assign(new TestClient(), {
    query,
    release,
    connection,
  }) as unknown as PoolClient;
  // createDb installs failover recovery, which reads pg.Pool's client lists.
  const pool = {
    connect: vi.fn(async () => value),
    on: vi.fn(),
    options: {},
    _clients: [],
    _idle: [],
  } as unknown as Pool;
  return { value, pool, query, release, destroy };
}
function deadline(ms: number) {
  const end = Date.now() + ms;
  return { remainingMs: () => end - Date.now() };
}
it('bounds pool checkout and discards a late client without starting BEGIN', async () => {
  vi.useFakeTimers();
  const c = client();
  let acquired!: (client: PoolClient) => void;
  vi.mocked(c.pool.connect).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        acquired = resolve;
      }),
  );
  const body = vi.fn();
  const result = withDatabaseDeadline(deadline(700), () => inTransaction(c.pool, undefined, body));
  const rejected = expect(result).rejects.toBeInstanceOf(DatabaseDeadlineError);
  await vi.advanceTimersByTimeAsync(700);
  await rejected;
  expect(body).not.toHaveBeenCalled();
  acquired(c.value);
  await vi.advanceTimersByTimeAsync(0);
  expect(c.query).not.toHaveBeenCalled();
  expect(c.release).toHaveBeenCalledExactlyOnceWith(true);
});
it.each(['begin', 'select', 'commit'])(
  'destroys the socket before rejecting a stalled %s',
  async (stalled) => {
    vi.useFakeTimers();
    const c = client();
    c.query.mockImplementation(async (...args: unknown[]) => {
      const first = args[0] as string | { text: string };
      const text = typeof first === 'string' ? first : first.text;
      if (text.startsWith(stalled)) return new Promise(() => {});
      return { rows: [], fields: [], rowCount: 0 };
    });
    const db = createDb(c.pool);
    const result = withDatabaseDeadline(deadline(500), () =>
      db.tenant(workspace, async () => 'receipt'),
    );
    const rejected = expect(result).rejects.toBeInstanceOf(DatabaseDeadlineError);
    await vi.advanceTimersByTimeAsync(500);
    await rejected;
    expect(c.destroy).toHaveBeenCalledOnce();
    expect(c.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(c.destroy.mock.invocationCallOrder[0]).toBeLessThan(
      c.release.mock.invocationCallOrder[0] ?? 0,
    );
  },
);
it('bounds a sequence of individually fast statements by the transaction deadline', async () => {
  vi.useFakeTimers();
  const c = client();
  c.query.mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
    return { rows: [], fields: [], rowCount: 0 };
  });
  const result = withDatabaseDeadline(deadline(500), () =>
    createDb(c.pool).tenant(workspace, async () => 'receipt'),
  );
  const rejected = expect(result).rejects.toBeInstanceOf(DatabaseDeadlineError);
  await vi.advanceTimersByTimeAsync(500);
  await rejected;
  expect(c.release).toHaveBeenCalledExactlyOnceWith(true);
  await vi.advanceTimersByTimeAsync(500);
  expect(c.release).toHaveBeenCalledOnce();
});
it('does not begin another transaction after the deadline or cancellation', async () => {
  const c = client();
  const controller = new AbortController();
  controller.abort();
  await expect(
    withDatabaseDeadline({ ...deadline(1000), signal: controller.signal }, () =>
      inTransaction(c.pool, undefined, vi.fn()),
    ),
  ).rejects.toBeInstanceOf(DatabaseDeadlineError);
  await expect(
    withDatabaseDeadline({ remainingMs: () => 0 }, () => inTransaction(c.pool, undefined, vi.fn())),
  ).rejects.toBeInstanceOf(DatabaseDeadlineError);
  expect(c.pool.connect).not.toHaveBeenCalled();
});
it('shortens sweeper and tenant statement timeouts to the time left after checkout', async () => {
  vi.useFakeTimers();
  const c = client();
  vi.mocked(c.pool.connect).mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return c.value;
  });
  const db = createDb(c.pool);
  for (const run of [
    () => db.tenant(workspace, async () => 'receipt'),
    () => db.sweeper(async () => 'target'),
  ]) {
    const result = withDatabaseDeadline(deadline(500), () => withStatementTimeout(1000, run));
    await vi.advanceTimersByTimeAsync(300);
    expect(await result).toBeTruthy();
  }
  const settings = c.query.mock.calls.filter((args) =>
    JSON.stringify(args).includes('statement_timeout'),
  );
  expect(settings).toHaveLength(2);
  expect(settings.every((args) => JSON.stringify(args).includes('200ms'))).toBe(true);
  expect(c.destroy).not.toHaveBeenCalled();
});
it('aborts in-flight DB work when the enclosing request expires', async () => {
  vi.useFakeTimers();
  const c = client();
  c.query.mockImplementation(() => new Promise(() => {}));
  const controller = new AbortController();
  const result = withDatabaseDeadline({ ...deadline(1000), signal: controller.signal }, () =>
    inTransaction(c.pool, undefined, vi.fn()),
  );
  const rejected = expect(result).rejects.toBeInstanceOf(DatabaseDeadlineError);
  await vi.advanceTimersByTimeAsync(10);
  controller.abort();
  await rejected;
  expect(c.destroy).toHaveBeenCalledOnce();
  expect(c.release).toHaveBeenCalledExactlyOnceWith(true);
});

it('lets detached work use its own lease after cancellation without clearing the request deadline', async () => {
  const c = client();
  const controller = new AbortController();
  let resume!: () => void;
  const ready = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await withDatabaseDeadline({ ...deadline(1000), signal: controller.signal }, async () => {
    const detached = withoutDatabaseDeadline(async () => {
      await ready;
      expect(currentDatabaseDeadline()).toBeUndefined();
      return inTransaction(c.pool, c.value, async () => 'tone');
    });
    // Intake itself must still refuse to destroy a leased session on timeout.
    await expect(inTransaction(c.pool, c.value, vi.fn())).rejects.toBeInstanceOf(
      DatabaseDeadlineError,
    );
    controller.abort();
    resume();
    expect(await detached).toBe('tone');
    expect(currentDatabaseDeadline()?.signal?.aborted).toBe(true);
    await expect(inTransaction(c.pool, undefined, vi.fn())).rejects.toBeInstanceOf(
      DatabaseDeadlineError,
    );
  });
  expect(c.pool.connect).not.toHaveBeenCalled();
  expect(c.destroy).not.toHaveBeenCalled();
  expect(c.release).not.toHaveBeenCalled();
});

it('runs post-commit work only after returning the ingest checkout, in the same tenant', async () => {
  const c = client();
  const result = await createDb(c.pool).tenant(workspace, async () => {
    afterTenantCommit(async (tx) => {
      expect(c.release).toHaveBeenCalledTimes(1);
      expect(tx.workspaceId).toBe(workspace);
      const statements = c.query.mock.calls.map(([query]) =>
        typeof query === 'string' ? query : (query as { text: string }).text,
      );
      expect(statements).toContain('commit');
    });
    return 'dispatch IDs';
  });
  expect(result).toBe('dispatch IDs');
  expect(c.release).toHaveBeenCalledTimes(2);
});
it('discards post-commit work on transaction rollback', async () => {
  const c = client();
  const work = vi.fn();
  await expect(
    createDb(c.pool).tenant(workspace, async () => {
      afterTenantCommit(work);
      throw new Error('rollback');
    }),
  ).rejects.toThrow('rollback');
  expect(work).not.toHaveBeenCalled();
  expect(c.release).toHaveBeenCalledTimes(1);
});
it('isolates advisory post-commit failures and preserves the committed result', async () => {
  const c = client();
  const failure = new Error('health unavailable');
  const onError = vi.fn();
  const later = vi.fn(async () => {});
  expect(
    await createDb(c.pool).tenant(workspace, async () => {
      afterTenantCommit(async () => {
        throw failure;
      }, onError);
      afterTenantCommit(later);
      return 'dispatch IDs';
    }),
  ).toBe('dispatch IDs');
  expect(onError).toHaveBeenCalledWith(failure);
  expect(later).toHaveBeenCalledOnce();
  expect(c.release).toHaveBeenCalledTimes(3);
});
it('keeps a failing post-commit error reporter outside transaction retry handling', async () => {
  const c = client();
  const reportingError = Object.assign(new Error('reporter failed'), { code: '40P01' });
  const result = createDb(c.pool).tenant(workspace, async () => {
    afterTenantCommit(
      async () => {
        throw new Error('health failed');
      },
      () => {
        throw reportingError;
      },
    );
  });
  await expect(result).rejects.toBeInstanceOf(TenantPostCommitError);
  await expect(result).rejects.toHaveProperty('cause', reportingError);
});

it('distinguishes an unhandled post-commit failure from a rolled-back body', async () => {
  const c = client();
  const body = vi.fn(async () => {
    afterTenantCommit(async () => {
      throw new Error('post-commit');
    });
  });
  await expect(createDb(c.pool).tenant(workspace, body)).rejects.toBeInstanceOf(
    TenantPostCommitError,
  );
  expect(body).toHaveBeenCalledOnce();
  expect(c.release).toHaveBeenCalledTimes(2);
});

it('runs nontransactional commit callbacks only after COMMIT and client release', async () => {
  const { afterTransactionCommit } = await import('../src/commit-hooks.js');
  const c = client();
  const committedQueries: string[] = [];
  const work = vi.fn(() => {
    const queries = c.query.mock.calls.map(([q]) =>
      typeof q === 'string' ? q : (q as { text: string }).text,
    );
    committedQueries.push(...queries);
  });
  await inTransaction(c.pool, undefined, async (tx) => {
    afterTransactionCommit(tx, work);
    expect(work).not.toHaveBeenCalled();
  });
  expect(work).toHaveBeenCalledOnce();
  expect(committedQueries.at(-1)).toBe('commit');
  expect(c.release.mock.invocationCallOrder[0]).toBeLessThan(work.mock.invocationCallOrder[0] ?? 0);
});

it.each(['body', 'commit'])('drops commit callbacks when %s fails', async (failure) => {
  const { afterTransactionCommit } = await import('../src/commit-hooks.js');
  const c = client();
  if (failure === 'commit')
    c.query.mockImplementation(async (...args) => {
      const q = args[0] as { text: string };
      if (q.text === 'commit') throw new Error('commit failed');
      return { rows: [], fields: [], rowCount: 0 };
    });
  const work = vi.fn();
  await expect(
    inTransaction(c.pool, undefined, async (tx) => {
      afterTransactionCommit(tx, work);
      if (failure === 'body') throw new Error('rollback');
    }),
  ).rejects.toThrow();
  expect(work).not.toHaveBeenCalled();
});

it('deduplicates a queue per tenant commit without opening another transaction', async () => {
  const { afterTransactionCommit } = await import('../src/commit-hooks.js');
  const c = client();
  const wake = vi.fn();
  await createDb(c.pool).tenant(workspace, async (tx) => {
    afterTransactionCommit(tx, wake, 'pgboss:schema:queue');
    afterTransactionCommit(tx, wake, 'pgboss:schema:queue');
    expect(wake).not.toHaveBeenCalled();
  });
  expect(wake).toHaveBeenCalledOnce();
  expect(c.pool.connect).toHaveBeenCalledOnce();
});

it('drops hooks if a caught SQL error left the transaction aborted', async () => {
  const { afterTransactionCommit } = await import('../src/commit-hooks.js');
  const c = client('ROLLBACK');
  const wake = vi.fn();
  await expect(
    inTransaction(c.pool, undefined, async (tx) => {
      afterTransactionCommit(tx, wake);
    }),
  ).rejects.toThrow('transaction aborted');
  expect(wake).not.toHaveBeenCalled();
});

it('isolates throwing and rejected hooks without exposing error details', async () => {
  const { afterTransactionCommit } = await import('../src/commit-hooks.js');
  const c = client();
  const later = vi.fn();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fail = () => {
    throw new Error('private detail');
  };
  try {
    const value = await inTransaction(c.pool, undefined, async (tx) => {
      afterTransactionCommit(tx, fail);
      afterTransactionCommit(tx, async () => fail());
      afterTransactionCommit(tx, later);
      return 'committed';
    });
    expect(value).toBe('committed');
    expect(later).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private detail');
  } finally {
    warn.mockRestore();
  }
});
