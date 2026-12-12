import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { type DumpSource, pgRestore } from '../src/commands/restore.js';

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn }));
vi.mock('../src/doctor/checks.js', () => ({ vaultCheck: vi.fn() }));
vi.mock('../src/context.js', () => ({ databaseUrl: vi.fn() }));
vi.mock('../src/commands/shared.js', () => ({ withOutput: vi.fn() }));
vi.mock('../src/commands/backup.js', () => ({
  describeDatabase: vi.fn(),
  pgDumpConnection: () => ({ args: [], env: {} }),
  majorVersion: vi.fn(),
}));
vi.mock('../src/commands/backup-s3.js', () => ({}));
vi.mock('@ocmgr/engine', () => ({}));
vi.mock('@ocmgr/mcp', () => ({}));

function child() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
}
const source: DumpSource = {
  path: '/tmp/backup.dump.age',
  origin: '/tmp/backup.dump.age',
  encrypted: true,
  manifest: null,
  cleanup: async () => {},
};

afterEach(() => vi.clearAllMocks());

it('reads the archive without connecting to the target for a restore dry run', async () => {
  const restore = child();
  spawn.mockReturnValueOnce(restore);
  const work = pgRestore(null, source, null);
  expect(spawn).toHaveBeenCalledWith(
    'pg_restore',
    ['--no-owner', '--file=-', source.path],
    expect.objectContaining({ stdio: ['ignore', 'ignore', 'pipe'] }),
  );
  restore.emit('close', 1);
  await expect(work).rejects.toThrow('pg_restore exited 1');
});

it('reports an early pg_restore exit even when age finishes afterwards', async () => {
  const restore = child();
  const age = child();
  spawn.mockReturnValueOnce(restore).mockReturnValueOnce(age);
  const work = pgRestore('postgres://localhost/scratch', source, 'private-key');
  restore.emit('close', 1);
  age.emit('close', 0);
  await expect(work).rejects.toThrow('pg_restore exited 1');
  expect(age.kill).toHaveBeenCalled();
}, 1000);

it('handles a closed restore input without an uncaught stream error', async () => {
  const restore = child();
  const age = child();
  spawn.mockReturnValueOnce(restore).mockReturnValueOnce(age);
  const work = pgRestore('postgres://localhost/scratch', source, 'private-key');
  expect(() =>
    restore.stdin.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' })),
  ).not.toThrow();
  restore.emit('close', 1);
  age.emit('close', 0);
  await expect(work).rejects.toThrow('pg_restore exited 1');
}, 1000);

it('reports decryption failure and terminates the restore', async () => {
  const restore = child();
  const age = child();
  spawn.mockReturnValueOnce(restore).mockReturnValueOnce(age);
  const work = pgRestore('postgres://localhost/scratch', source, 'private-key');
  age.emit('close', 1);
  await expect(work).rejects.toThrow('age could not decrypt');
  expect(restore.kill).toHaveBeenCalledWith('SIGTERM');
});

it('waits for both successful subprocesses before reporting success', async () => {
  const restore = child();
  const age = child();
  spawn.mockReturnValueOnce(restore).mockReturnValueOnce(age);
  const work = pgRestore('postgres://localhost/scratch', source, 'private-key');
  let finished = false;
  void work.then(() => {
    finished = true;
  });
  age.emit('close', 0);
  await Promise.resolve();
  expect(finished).toBe(false);
  restore.emit('close', 0);
  await expect(work).resolves.toEqual({ warnings: [] });
  expect(age.kill).not.toHaveBeenCalled();
});
