import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it, vi } from 'vitest';
import type { TenantTx } from '../src/tenant.js';
import {
  FenceUpgradeError,
  lockMembers,
  lockWorkspace,
  MembersBusyError,
  requireGraphFence,
  tryLockWorkspace,
} from '../src/workspace-lock.js';

it('coalesces concurrent graph calls, retaining the acquired mode for upgrade rejection', async () => {
  const workspaceId = '00000000-0000-4000-8000-000000000001';
  const execute = vi.fn().mockResolvedValue({ rows: [{ held: `shared:${workspaceId}` }] });
  const tx = { workspaceId, execute } as unknown as TenantTx;
  expect(
    await Promise.all([
      lockWorkspace(tx, 'shared'),
      requireGraphFence(tx),
      lockWorkspace(tx, 'shared'),
    ]),
  ).toEqual([undefined, 'shared', undefined]);
  expect(execute).toHaveBeenCalledTimes(1);
  await expect(Promise.all([lockWorkspace(tx, 'shared'), lockWorkspace(tx)])).rejects.toThrow(
    FenceUpgradeError,
  );
  expect(execute).toHaveBeenCalledTimes(2);
});

it('returns each acquired mode without a second query or caching across a savepoint rollback', async () => {
  const workspaceId = '00000000-0000-4000-8000-000000000001';
  const execute = vi
    .fn()
    .mockResolvedValueOnce({ rows: [{ held: `shared:${workspaceId}` }] })
    // A savepoint rollback can release shared ownership on this same handle.
    .mockResolvedValueOnce({ rows: [{ held: `exclusive:${workspaceId}` }] });
  const tx = { workspaceId, execute } as unknown as TenantTx;
  await expect(requireGraphFence(tx)).resolves.toBe('shared');
  expect(execute).toHaveBeenCalledTimes(1);
  await expect(requireGraphFence(tx)).resolves.toBe('exclusive');
  expect(execute).toHaveBeenCalledTimes(2);
});

it('clears failed acquisitions so retries can acquire, and never caches a settled handle', async () => {
  const execute = vi
    .fn()
    .mockRejectedValueOnce(new Error('cancelled'))
    .mockResolvedValue({ rows: [{ held: 'exclusive:ws' }] });
  const tx = { workspaceId: 'ws', execute } as unknown as TenantTx;
  await expect(lockWorkspace(tx)).rejects.toThrow('cancelled');
  await Promise.all([lockWorkspace(tx), lockWorkspace(tx, 'shared')]);
  expect(execute).toHaveBeenCalledTimes(2);
  // A raw savepoint can have rolled back on this same handle in between.
  await requireGraphFence(tx);
  expect(execute).toHaveBeenCalledTimes(3);
});

it('a failed try does not become cached ownership or reject a subsequent shared acquisition', async () => {
  const execute = vi
    .fn()
    .mockResolvedValueOnce({ rows: [{ held: null }] })
    .mockResolvedValueOnce({ rows: [{ held: 'shared:ws' }] });
  const tx = { workspaceId: 'ws', execute } as unknown as TenantTx;
  const [acquired] = await Promise.all([tryLockWorkspace(tx), lockWorkspace(tx, 'shared')]);
  expect(acquired).toBe(false);
  expect(execute).toHaveBeenCalledTimes(2);
});

it('a try retains upgrade rejection and coalesces successful exclusive ownership', async () => {
  const execute = vi
    .fn()
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValue({ rows: [{ held: 'exclusive:ws' }] });
  const tx = { workspaceId: 'ws', execute } as unknown as TenantTx;
  await expect(tryLockWorkspace(tx)).rejects.toThrow(FenceUpgradeError);
  expect((await Promise.all([tryLockWorkspace(tx), lockWorkspace(tx, 'shared')]))[0]).toBe(true);
  expect(execute).toHaveBeenCalledTimes(2);
});

it('names every potentially exclusive package fence caller, including aliases and held fallbacks', () => {
  const root = fileURLToPath(new URL('../../../packages', import.meta.url));
  const missing: string[] = [];
  const sources = readdirSync(root)
    .map((name) => join(root, name, 'src'))
    .filter((path) => existsSync(path));
  const files = sources.flatMap((dir) =>
    readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .map((file) => join(dir, file)),
  );
  for (const path of files) {
    const source = readFileSync(path, 'utf8');
    const heldAliases = new Set(['requireGraphFence']);
    for (const alias of source.matchAll(/requireGraphFence\s+as\s+(\w+)/g))
      heldAliases.add(alias[1] as string);
    const names = new Set(['lockWorkspace', 'requireGraphFence']);
    for (const alias of source.matchAll(/(?:lockWorkspace|requireGraphFence)\s+as\s+(\w+)/g))
      names.add(alias[1] as string);
    for (const name of names) {
      for (const call of source.matchAll(new RegExp(`\\b${name}\\s*\\(([^)]*)\\)`, 'g'))) {
        if (/function\s+$/.test(source.slice(0, call.index))) continue;
        const args = (call[1] ?? '')
          .split(',')
          .map((arg) => arg.trim())
          .filter(Boolean);
        const named = heldAliases.has(name) ? args.length >= 2 : args.length >= 3;
        if (!named && args[1] !== "'shared'") missing.push(`${relative(root, path)}: ${call[0]}`);
      }
    }
  }
  expect(missing).toEqual([]);
});

it('bounds member lock acquisition, restores lock_timeout, and orders the one lock statement', async () => {
  const query = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    for: vi.fn().mockResolvedValue([]),
  };
  const execute = vi.fn().mockResolvedValue({ rows: [{ timeout: '2s' }] });
  const tx = { select: vi.fn(() => query), execute } as unknown as TenantTx;
  await lockMembers(tx, ['00000000-0000-4000-8000-000000000001'], 'no key update', {
    timeoutMs: 50,
  });
  expect(query.orderBy).toHaveBeenCalledTimes(1);
  expect(query.for).toHaveBeenCalledExactlyOnceWith('no key update');
  expect(execute).toHaveBeenCalledTimes(3);
  const dialect = new PgDialect();
  expect(dialect.sqlToQuery(execute.mock.calls[1]?.[0]).params).toEqual(['50ms']);
  expect(dialect.sqlToQuery(execute.mock.calls[2]?.[0]).params).toEqual(['2s']);
  // A timeout aborts the transaction; no restore query may hide 55P03 under 25P02.
  execute.mockClear();
  query.for.mockRejectedValue(new Error('wrapped', { cause: { code: '55P03' } }));
  await expect(
    lockMembers(tx, ['00000000-0000-4000-8000-000000000001'], 'no key update', { timeoutMs: 50 }),
  ).rejects.toBeInstanceOf(MembersBusyError);
  expect(execute).toHaveBeenCalledTimes(2);
  execute.mockClear();
  await expect(
    lockMembers(tx, ['00000000-0000-4000-8000-000000000001'], 'no key update', { noWait: true }),
  ).rejects.toBeInstanceOf(MembersBusyError);
  expect(execute).not.toHaveBeenCalled();
  expect(query.for).toHaveBeenLastCalledWith('no key update', { noWait: true });
});
