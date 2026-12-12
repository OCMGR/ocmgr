import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  acquire,
  ahead,
  describeOwner,
  lockState,
  PRIORITY,
  queue,
  queuePath,
  readOwner,
  takeTicket,
  trainActive,
} from '../scripts/ci-lock.mjs';

let dir: string;
let lock: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ocmgr-ci-lock-'));
  lock = join(dir, 'ocmgr-ci-local.lock');
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** A pid that existed a moment ago and does not now. */
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid as number;

const take = (info: object = {}) => {
  const taken = acquire(info, lock);
  if (!taken.ok) throw new Error(`lock not taken: ${taken.state}`);
  return taken;
};

const leave = (owner: object | null) => {
  mkdirSync(lock);
  if (owner) writeFileSync(join(lock, 'owner.json'), JSON.stringify(owner));
};

it('takes a free lock, records its holder and refuses a second taker', () => {
  const first = take({ sha: 'abc', targets: ['unit'] });
  expect(readOwner(lock)).toMatchObject({ sha: 'abc', targets: ['unit'], pid: process.pid });
  const second = acquire({}, lock);
  expect(second).toMatchObject({ ok: false, state: 'held' });
  if (second.ok) throw new Error('taken twice');
  expect(describeOwner(second.owner)).toContain(`pid ${process.pid} on abc (unit)`);
  first.release();
  expect(existsSync(lock)).toBe(false);
});

it('treats a lock with no record as held: nothing about it can be proved', () => {
  leave(null);
  expect(lockState(lock).state).toBe('held');
  expect(acquire({}, lock).ok).toBe(false);
  expect(existsSync(lock)).toBe(true);
});

it('takes over a lock whose driver is gone and which records no step', () => {
  const owner = { pid: deadPid(), token: 'old', sha: 'def', step: null };
  leave(owner);
  expect(lockState(lock).state).toBe('stale');
  const taken = take({ sha: 'abc' });
  expect(taken.reclaimed).toMatchObject({ token: 'old', sha: 'def' });
  expect(readOwner(lock)).toMatchObject({ sha: 'abc', pid: process.pid });
  taken.release();
});

it('holds a lock whose driver is gone while its step group lives, and frees it after', async () => {
  const step = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: true,
    stdio: 'ignore',
  });
  try {
    leave({ pid: deadPid(), token: 'old', step: step.pid, priority: 'train' });
    expect(trainActive(lock)).toBe(true);
    expect(lockState(lock).state).toBe('held');
    expect(acquire({}, lock).ok).toBe(false);
  } finally {
    process.kill(-(step.pid as number), 'SIGKILL');
  }
  await new Promise((resolve) => step.once('close', resolve));
  expect(lockState(lock).state).toBe('stale');
  expect(trainActive(lock)).toBe(false);
  expect(acquire({}, lock).ok).toBe(true);
});

it('releases only a lock it still owns', () => {
  const taken = take();
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'other' }));
  taken.release();
  expect(existsSync(lock)).toBe(true);
  expect(readOwner(lock)?.token).toBe('other');
});

it('records each step and clears it again', () => {
  const taken = take();
  taken.update({ step: 4242 });
  expect(readOwner(lock)?.step).toBe(4242);
  taken.update({ step: null });
  expect(readOwner(lock)?.step).toBeNull();
  taken.release();
});

/** A ticket file as another process would leave it, for a given pid and time. */
const ticketFor = (pid: number, priority: number, at: number) => {
  mkdirSync(queuePath(lock), { recursive: true });
  const name = `${priority}-${String(at).padStart(15, '0')}-${pid}-${'0'.repeat(8)}-0000-0000-0000-${String(pid).padStart(12, '0')}.json`;
  writeFileSync(join(queuePath(lock), name), JSON.stringify({ pid, priority }));
  return name;
};

it('queues waiting runs first in, first out, beside the lock', async () => {
  const first = takeTicket({ sha: 'aaa' }, PRIORITY.run, lock);
  await new Promise((resolve) => setTimeout(resolve, 2));
  const second = takeTicket({ sha: 'bbb' }, PRIORITY.run, lock);
  expect(existsSync(lock)).toBe(false);
  expect(queue(lock).map((t) => t.sha)).toEqual(['aaa', 'bbb']);
  expect(ahead(first.name, PRIORITY.run, lock)).toEqual([]);
  expect(ahead(second.name, PRIORITY.run, lock).map((t) => t.name)).toEqual([first.name]);
  first.release();
  first.release();
  expect(ahead(second.name, PRIORITY.run, lock)).toEqual([]);
  second.release();
  expect(readdirSync(queuePath(lock))).toEqual([]);
});

it('puts a train ahead of every ordinary waiter, whenever it queued', async () => {
  const run = takeTicket({ sha: 'run' }, PRIORITY.run, lock);
  await new Promise((resolve) => setTimeout(resolve, 2));
  const train = takeTicket({ targets: ['release:train'] }, PRIORITY.train, lock);
  expect(queue(lock).map((t) => t.name)).toEqual([train.name, run.name]);
  expect(ahead(train.name, PRIORITY.train, lock)).toEqual([]);
  expect(ahead(run.name, PRIORITY.run, lock).map((t) => t.name)).toEqual([train.name]);
  // Without a ticket: an ordinary run defers to everybody queued, a train only to trains.
  expect(ahead(null, PRIORITY.run, lock)).toHaveLength(2);
  expect(ahead(null, PRIORITY.train, lock).map((t) => t.name)).toEqual([train.name]);
  train.release();
  expect(ahead(null, PRIORITY.train, lock)).toEqual([]);
  run.release();
});

it('drops a ticket whose process is gone, so a killed waiter cannot block the queue', () => {
  const dead = ticketFor(deadPid(), PRIORITY.run, 1);
  const live = takeTicket({}, PRIORITY.run, lock);
  expect(ahead(live.name, PRIORITY.run, lock)).toEqual([]);
  expect(existsSync(join(queuePath(lock), dead))).toBe(false);
  live.release();
});

it('does not queue behind a ticket released between listing it and reading it', () => {
  const ticket = takeTicket({}, PRIORITY.run, lock);
  const kill = process.kill.bind(process);
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid === process.pid && signal === 0) ticket.release();
    return kill(pid, signal);
  });
  expect(ahead(null, PRIORITY.run, lock)).toEqual([]);
});

it('keeps a lock and ticket when permission to probe the process is denied', () => {
  const ticket = takeTicket({}, PRIORITY.run, lock);
  leave({ pid: process.pid, token: 'denied' });
  vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('probe denied'), { code: 'EPERM' });
  });
  expect(lockState(lock).state).toBe('held');
  expect(acquire({}, lock).ok).toBe(false);
  expect(ahead(null, PRIORITY.run, lock).map((t) => t.name)).toEqual([ticket.name]);
  expect(existsSync(join(queuePath(lock), ticket.name))).toBe(true);
});

it('ignores files in the queue that are not tickets', () => {
  mkdirSync(queuePath(lock), { recursive: true });
  writeFileSync(join(queuePath(lock), 'notes.txt'), 'hello');
  writeFileSync(join(queuePath(lock), '.1-000000000000001-1-x.json.tmp'), '{}');
  expect(queue(lock)).toEqual([]);
  expect(() => takeTicket({}, 7, lock)).toThrow('unknown priority');
});

it('recognises an overrun by its driver, queued train or surviving CI step', () => {
  expect(trainActive(lock)).toBe(false);
  const driver = acquire({ targets: ['release:train'] }, `${lock}.train`);
  expect(driver.ok).toBe(true);
  expect(trainActive(lock)).toBe(true);
  const next = spawnSync(
    process.execPath,
    [join(import.meta.dirname, '../scripts/release-train.mjs')],
    {
      env: { ...process.env, TMPDIR: dir, PATH: '', OCMGR_CI_REMOTE: 'must-not-contact' },
      encoding: 'utf8',
    },
  );
  expect(next.status, next.stderr).toBe(0);
  expect(next.stdout).toContain('previous train is still running or queued here; skipping');
  expect(existsSync(`${lock}.train`)).toBe(true);

  if (driver.ok) driver.release();
  const ticket = takeTicket({}, PRIORITY.train, lock);
  expect(trainActive(lock)).toBe(true);
  ticket.release();
  const ordinary = takeTicket({}, PRIORITY.run, lock);
  expect(trainActive(lock)).toBe(false);
  ordinary.release();
  leave({ pid: process.pid, priority: 'train' });
  expect(trainActive(lock)).toBe(true);
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: deadPid(), priority: 'train' }));
  expect(trainActive(lock)).toBe(false);
});
