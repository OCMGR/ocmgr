import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { dumpTo, prune, STALE_PARTIAL_MS } from '../src/commands/backup.js';
import { backupName, backupNameMatcher } from '../src/commands/backup-name.js';

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn }));
vi.mock('../src/context.js', () => ({ databaseUrl: vi.fn() }));
vi.mock('../src/commands/shared.js', () => ({ withOutput: vi.fn() }));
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
afterEach(() => vi.clearAllMocks());

it('catches early age input closure, stops both children, and removes the partial dump', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'backup-process-'));
  try {
    const dump = child();
    const age = child();
    spawn.mockReturnValueOnce(dump).mockReturnValueOnce(age);
    const work = dumpTo(join(dir, 'backup.dump.age'), 'postgres://localhost/db', 'age1recipient');
    expect(() =>
      age.stdin.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' })),
    ).not.toThrow();
    age.emit('close', 1);
    await expect(work).rejects.toThrow('age exited 1');
    expect(dump.kill).toHaveBeenCalledWith('SIGTERM');
    expect(age.kill).toHaveBeenCalledWith('SIGTERM');
    expect(await readdir(dir)).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('stops pg_dump and age when the output file cannot be opened', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'backup-output-'));
  try {
    const dump = child();
    const age = child();
    spawn.mockReturnValueOnce(dump).mockReturnValueOnce(age);
    await expect(
      dumpTo(join(dir, 'missing', 'backup.dump.age'), 'postgres://localhost/db', 'age1recipient'),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(dump.kill).toHaveBeenCalledWith('SIGTERM');
    expect(age.kill).toHaveBeenCalledWith('SIGTERM');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('writes under a partial name and takes the real one only when pg_dump has finished', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'backup-partial-'));
  try {
    const dump = child();
    spawn.mockReturnValueOnce(dump);
    const work = dumpTo(join(dir, 'ocmgr-20261004T030000Z.dump'), 'postgres://localhost/db', null);
    dump.stdout.write('PGDMP half a dump');
    await new Promise((resolve) => setTimeout(resolve, 20));
    // A process killed here leaves a file no restore picks and no --keep counts.
    expect(await readdir(dir)).toEqual(['ocmgr-20261004T030000Z.dump.partial']);
    dump.stdout.end(' and the rest');
    dump.emit('close', 0);
    await expect(work).resolves.toMatchObject({ bytes: 30 });
    expect(await readdir(dir)).toEqual(['ocmgr-20261004T030000Z.dump']);
    expect(await readFile(join(dir, 'ocmgr-20261004T030000Z.dump'), 'utf8')).toBe(
      'PGDMP half a dump and the rest',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('prunes an abandoned partial dump of its own kind, and leaves a live one alone', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'backup-prune-'));
  try {
    const now = Date.now();
    const files = {
      abandoned: 'ocmgr-20261001T030000Z.dump.age.partial',
      live: 'ocmgr-20261004T030000Z.dump.age.partial',
      otherKind: 'ocmgr-decisions-20261001T031700Z.dump.age.partial',
      dump: 'ocmgr-20261003T030000Z.dump.age',
    };
    for (const name of Object.values(files)) await writeFile(join(dir, name), 'x');
    const old = new Date(now - STALE_PARTIAL_MS - 60_000);
    await utimes(join(dir, files.abandoned), old, old);
    await utimes(join(dir, files.otherKind), old, old);
    expect(await prune(dir, 14, '', now)).toEqual([]);
    expect((await readdir(dir)).sort()).toEqual([files.dump, files.live, files.otherKind].sort());
    await prune(dir, 24, 'decisions', now);
    expect((await readdir(dir)).sort()).toEqual([files.dump, files.live].sort());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('gives runs at the same instant different local paths, sidecars, and object names', () => {
  const instant = '2026-11-20T03:00:00.000001Z';
  const first = backupName(instant, 'decisions', true);
  const second = backupName(instant, 'decisions', true);
  expect(backupNameMatcher('decisions')(first)).toBe(true);
  expect(backupNameMatcher('decisions')(second)).toBe(true);
  expect(first).not.toBe(second);
});

it('leaves a competing writer’s partial and completed dump intact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'backup-exclusive-'));
  const path = join(dir, 'backup.dump');
  try {
    await writeFile(`${path}.partial`, 'active writer');
    const blocked = child();
    spawn.mockReturnValueOnce(blocked);
    await expect(dumpTo(path, 'postgres://localhost/db', null)).rejects.toMatchObject({
      code: 'EEXIST',
    });
    expect(await readFile(`${path}.partial`, 'utf8')).toBe('active writer');

    await rm(`${path}.partial`);
    await writeFile(path, 'finished writer');
    const later = child();
    spawn.mockReturnValueOnce(later);
    const writing = dumpTo(path, 'postgres://localhost/db', null);
    later.stdout.end('other bytes');
    later.emit('close', 0);
    await expect(writing).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(path, 'utf8')).toBe('finished writer');
    expect(await readdir(dir)).toEqual(['backup.dump']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('retains an upload in progress while pruning legacy and current archive names', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'backup-prune-active-'));
  try {
    const legacy = 'ocmgr-20261003T030000Z.dump.age';
    const active = backupName('2026-10-03T03:00:00.91Z', '', true);
    const recent = backupName('2026-10-03T03:00:00.900002Z', '', false);
    const earlier = backupName('2026-10-03T03:00:00.9Z', '', false);
    for (const name of [legacy, active, recent, earlier]) {
      await writeFile(join(dir, name), 'archive');
      await writeFile(join(dir, `${name}.manifest.json`), 'manifest');
    }
    // A later failed publication must not consume the only recoverable slot.
    const failed = backupName('2026-10-03T03:00:00.99Z', '', true);
    await writeFile(join(dir, failed), 'archive');
    await writeFile(join(dir, `${active}.partial`), 'active');
    await utimes(join(dir, recent), 0, 0);
    await utimes(join(dir, active), 0, 0);
    expect(await prune(dir, 1)).toEqual([earlier, legacy]);
    expect((await readdir(dir)).sort()).toEqual(
      [
        failed,
        active,
        `${active}.partial`,
        `${active}.manifest.json`,
        recent,
        `${recent}.manifest.json`,
      ].sort(),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('never counts an impossible snapshot date against the retained dumps', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'backup-calendar-'));
  try {
    const valid = 'ocmgr-decisions-20240229T031700Z.dump.age';
    const invalid = 'ocmgr-decisions-20260229T031700Z.dump.age';
    for (const name of [valid, invalid]) await writeFile(join(dir, name), 'dump');
    expect(await prune(dir, 1, 'decisions')).toEqual([]);
    expect((await readdir(dir)).sort()).toEqual([valid, invalid]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
