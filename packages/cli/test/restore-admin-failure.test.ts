import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { runRestoreTest } from '../src/commands/restore.js';

interface AdminClient extends EventEmitter {
  broken: boolean;
  connect: ReturnType<typeof vi.fn<() => Promise<void>>>;
  end: ReturnType<typeof vi.fn<() => Promise<void>>>;
  query: ReturnType<typeof vi.fn<(sql: string) => Promise<{ rows: never[] }>>>;
}

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  clients: [] as AdminClient[],
  failedReconnects: 0,
  delay: vi.fn(async () => {}),
}));
vi.mock('node:timers/promises', async (original) => ({
  ...(await original<typeof import('node:timers/promises')>()),
  setTimeout: mocks.delay,
}));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('pg', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    default: {
      Client: class extends EventEmitter {
        broken = false;
        connect = vi.fn(async () => {
          const attempt = mocks.clients.indexOf(this);
          if (attempt > 0 && attempt <= mocks.failedReconnects) {
            throw new Error('server remains unavailable');
          }
        });
        end = vi.fn(async () => {});
        query = vi.fn(async (_sql: string): Promise<{ rows: never[] }> => {
          if (this.broken) throw new Error('Connection terminated');
          return { rows: [] };
        });
        constructor() {
          super();
          mocks.clients.push(this);
        }
      },
    },
  };
});
vi.mock('../src/doctor/checks.js', () => ({ vaultCheck: vi.fn() }));
vi.mock('../src/context.js', () => ({ databaseUrl: vi.fn() }));
vi.mock('../src/commands/shared.js', () => ({ withOutput: vi.fn() }));
vi.mock('../src/commands/backup.js', () => ({
  describeDatabase: vi.fn(),
  majorVersion: vi.fn(),
  toolVersion: async () => 'pg_restore (PostgreSQL) 17.0',
  pgDumpConnection: () => ({ args: [], env: {} }),
}));
vi.mock('../src/commands/backup-s3.js', () => ({ s3TargetFromEnv: () => null }));

let directory: string | undefined;
afterEach(async () => {
  vi.clearAllMocks();
  mocks.clients.length = 0;
  mocks.failedReconnects = 0;
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function restoring(keepScratch = false) {
  directory = await mkdtemp(join(tmpdir(), 'ocmgr-restore-admin-'));
  const path = join(directory, 'backup.dump');
  await writeFile(path, 'archive');
  const child = Object.assign(new EventEmitter(), {
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  let started!: () => void;
  const spawned = new Promise<void>((resolve) => {
    started = resolve;
  });
  mocks.spawn.mockImplementation(() => {
    started();
    return child;
  });
  const outcome = runRestoreTest(
    'postgres://localhost/test',
    { spec: path, keepScratch },
    {},
  ).catch((error: unknown) => error);
  await spawned;
  const admin = mocks.clients[0];
  if (!admin) throw new Error('restore never opened its admin connection');
  return { child, outcome, admin };
}

it('handles a lost admin connection during pg_restore and drops scratch through a fresh connection', async () => {
  const { child, outcome, admin } = await restoring();
  admin.broken = true;
  // pg emits this while the admin is idle and the restore uses its own socket.
  let uncaught: unknown;
  try {
    admin.emit('error', new Error('terminating connection due to administrator command'));
  } catch (error) {
    uncaught = error;
  }
  child.emit('close', 1);
  const error = await outcome;
  expect(uncaught).toBeUndefined();
  expect(error).toMatchObject({ message: 'pg_restore exited 1' });
  const replacement = mocks.clients[1];
  expect(replacement).toBeDefined();
  const created = admin.query.mock.calls[0]?.[0] ?? '';
  const scratch = /create database "([^"]+)"/.exec(created)?.[1];
  expect(scratch).toMatch(/^ocmgr_restore_test_/);
  expect(replacement?.query).toHaveBeenCalledWith(
    `drop database if exists "${scratch}" with (force)`,
  );
  expect(admin.end).toHaveBeenCalledOnce();
  expect(replacement?.end).toHaveBeenCalledOnce();
});

it('drops scratch after restore failure using the existing healthy admin', async () => {
  const { child, outcome, admin } = await restoring();
  child.emit('close', 1);
  expect(await outcome).toMatchObject({ message: 'pg_restore exited 1' });
  expect(mocks.clients).toHaveLength(1);
  expect(admin.query.mock.calls.at(-1)?.[0]).toMatch(/^drop database if exists/);
  expect(admin.end).toHaveBeenCalledOnce();
});

it('waits out a brief outage and retries only the drop on a fresh connection', async () => {
  const { child, outcome, admin } = await restoring();
  admin.broken = true;
  mocks.failedReconnects = 1;
  child.emit('close', 1);
  expect(await outcome).toMatchObject({ message: 'pg_restore exited 1' });
  const scratch = /create database "([^"]+)"/.exec(admin.query.mock.calls[0]?.[0] ?? '')?.[1];
  expect(mocks.delay).toHaveBeenCalledWith(2_000);
  expect(mocks.spawn).toHaveBeenCalledOnce();
  expect(mocks.clients).toHaveLength(3);
  expect(mocks.clients[1]?.query).not.toHaveBeenCalled();
  expect(mocks.clients[2]?.query.mock.calls).toEqual([
    [`drop database if exists "${scratch}" with (force)`],
  ]);
  for (const client of mocks.clients) expect(client.end).toHaveBeenCalledOnce();
});

it('names the retained scratch database when reconnecting for cleanup also fails', async () => {
  const { child, outcome, admin } = await restoring();
  admin.broken = true;
  mocks.failedReconnects = Infinity;
  child.emit('close', 1);
  const created = admin.query.mock.calls[0]?.[0] ?? '';
  const scratch = /create database "([^"]+)"/.exec(created)?.[1];
  expect(await outcome).toMatchObject({
    code: 'DATABASE',
    message: `restore-test could not drop scratch database "${scratch}"`,
  });
  expect(admin.end).toHaveBeenCalledOnce();
  expect(mocks.clients).toHaveLength(3);
  expect(mocks.clients[1]?.end).toHaveBeenCalledOnce();
  expect(mocks.clients[2]?.end).toHaveBeenCalledOnce();
});

it('preserves explicitly retained scratch databases even if the admin connection was lost', async () => {
  const { child, outcome, admin } = await restoring(true);
  admin.broken = true;
  child.emit('close', 1);
  expect(await outcome).toMatchObject({ message: 'pg_restore exited 1' });
  expect(mocks.clients).toHaveLength(1);
  expect(admin.query.mock.calls.some(([sql]) => sql.startsWith('drop database'))).toBe(false);
  expect(admin.end).toHaveBeenCalledOnce();
});
