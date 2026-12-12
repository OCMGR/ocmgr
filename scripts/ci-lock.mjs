/**
 * The machine-wide lock `pnpm ci:local` takes (ADR 0055), and who holds it.
 *
 * A directory, because `mkdir` is atomic. `owner.json` inside it names the
 * driver that holds it and the process group of the step it is running, so a
 * lock left behind by an interrupted run can be told apart from a live one
 * and taken over, instead of blocking every later run until somebody removes
 * it by hand. A lock is stale only when its record says both the driver and
 * its last step group are gone; a lock with no record is treated as held,
 * because nothing about it can be proved.
 *
 * Runs that wait for it queue in `<lock>.queue/`, one ticket file each, named
 * so that sorting the names is the order of turns: priority first (a release
 * train before everything else), then when the ticket was taken. Only the run
 * at the head of the queue tries the lock, so waiters go first in, first out
 * instead of whoever polls first. A ticket whose process is gone is removed by
 * whoever reads the queue next, so a killed waiter cannot block the queue.
 */
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const OWNER = 'owner.json';

/** Resolved per call, so a test that sets TMPDIR gets its own lock. */
export const lockPath = () => join(tmpdir(), 'ocmgr-ci-local.lock');

export function readOwner(lock = lockPath()) {
  try {
    return JSON.parse(readFileSync(join(lock, OWNER), 'utf8'));
  } catch {
    return null;
  }
}

/** Whether a pid (or, negative, a process group) still exists. EPERM means it does. */
function exists(id) {
  try {
    process.kill(id, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

export function lockState(lock = lockPath()) {
  if (!existsSync(lock)) return { state: 'free', owner: null };
  const owner = readOwner(lock);
  if (!owner || !Number.isInteger(owner.pid)) return { state: 'held', owner };
  if (exists(owner.pid)) return { state: 'held', owner };
  if (Number.isInteger(owner.step) && exists(-owner.step)) return { state: 'held', owner };
  return { state: 'stale', owner };
}

/** One line saying who holds a lock, for the messages that refuse or wait. */
export function describeOwner(owner) {
  if (!owner) return 'an unrecorded run (an older ci-local, or one starting this instant)';
  const what = [
    `pid ${owner.pid}`,
    owner.sha ? `on ${String(owner.sha).slice(0, 8)}` : null,
    owner.targets?.length ? `(${owner.targets.join(' ')})` : null,
    owner.started ? `since ${owner.started}` : null,
    owner.cwd ? `in ${owner.cwd}` : null,
  ];
  return what.filter(Boolean).join(' ');
}

function writeOwner(lock, record) {
  const temp = join(lock, `${OWNER}.${process.pid}.tmp`);
  writeFileSync(temp, `${JSON.stringify(record)}\n`);
  renameSync(temp, join(lock, OWNER));
}

/**
 * Take a stale lock out of the way. Renaming the directory is the atomic
 * claim: two runs reclaiming at once cannot both move it, and the record is
 * read again afterwards so a lock somebody took in between is put back.
 */
function reclaim(lock, owner) {
  const tomb = `${lock}.stale-${process.pid}-${Date.now()}`;
  try {
    renameSync(lock, tomb);
  } catch {
    return false;
  }
  if (readOwner(tomb)?.token !== owner.token) {
    try {
      renameSync(tomb, lock);
    } catch {}
    return false;
  }
  rmSync(tomb, { recursive: true, force: true });
  return true;
}

/**
 * Try once to take the lock, reclaiming it if stale. Returns
 * `{ok: true, reclaimed, update, release}` or `{ok: false, state, owner}`.
 *
 * `update(patch)` rewrites the record (the driver records each step's process
 * group); `release()` removes the lock only while this run still owns it.
 */
export function acquire(info = {}, lock = lockPath()) {
  const record = {
    ...info,
    pid: process.pid,
    token: randomUUID(),
    started: new Date().toISOString(),
  };
  let reclaimed = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      mkdirSync(lock);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const found = lockState(lock);
      if (found.state !== 'stale') return { ok: false, ...found };
      if (reclaim(lock, found.owner)) reclaimed = found.owner;
      continue;
    }
    writeOwner(lock, record);
    const owned = () => readOwner(lock)?.token === record.token;
    return {
      ok: true,
      reclaimed,
      record,
      update(patch) {
        Object.assign(record, patch);
        if (owned()) writeOwner(lock, record);
      },
      release() {
        if (owned()) rmSync(lock, { recursive: true, force: true });
      },
    };
  }
  return { ok: false, ...lockState(lock) };
}

/** Where waiting runs take their tickets: beside the lock, never inside it. */
export const queuePath = (lock = lockPath()) => `${lock}.queue`;

/** Turn order between kinds of run. A release train goes before any other waiter. */
export const PRIORITY = { train: 0, run: 1 };

const TICKET = /^(\d)-(\d{15})-(\d+)-[0-9a-f-]{36}\.json$/;

/**
 * Join the queue. The ticket's process is this one; `release()` leaves the
 * queue, and is safe to call more than once. A process that dies without
 * calling it is dropped from the queue by the next reader.
 */
export function takeTicket(info = {}, priority = PRIORITY.run, lock = lockPath()) {
  if (!Object.values(PRIORITY).includes(priority)) throw new Error(`unknown priority ${priority}`);
  const dir = queuePath(lock);
  mkdirSync(dir, { recursive: true });
  const name = `${priority}-${String(Date.now()).padStart(15, '0')}-${process.pid}-${randomUUID()}.json`;
  const record = { ...info, pid: process.pid, priority, queued: new Date().toISOString() };
  const temp = join(dir, `.${name}.tmp`);
  writeFileSync(temp, `${JSON.stringify(record)}\n`);
  renameSync(temp, join(dir, name));
  return {
    name,
    priority,
    release() {
      rmSync(join(dir, name), { force: true });
    },
  };
}

/** The live tickets, in turn order. Tickets whose process is gone are removed. */
export function queue(lock = lockPath()) {
  const dir = queuePath(lock);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const live = [];
  for (const name of names.filter((n) => TICKET.test(n)).sort()) {
    const [, priority, , pid] = TICKET.exec(name);
    if (!exists(Number(pid))) {
      rmSync(join(dir, name), { force: true });
      continue;
    }
    let record = {};
    try {
      record = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    } catch (error) {
      // A live waiter may release its ticket after readdir/probing its pid.
      // Do not make a run without --wait refuse on a ticket already gone.
      if (error.code === 'ENOENT') continue;
    }
    live.push({ ...record, name, pid: Number(pid), priority: Number(priority) });
  }
  return live;
}

/**
 * The live tickets whose turn comes before a run's. With a ticket, that is
 * every ticket sorting before it. Without one (a run that does not wait), it
 * is every ticket of the same or a higher priority: a run that is not queued
 * does not jump the queue, except a train over ordinary runs.
 */
export function ahead(ticket, priority = PRIORITY.run, lock = lockPath()) {
  return queue(lock).filter((t) => (ticket ? t.name < ticket : t.priority <= priority));
}

/** A live train driver, CI step or priority ticket prevents another train. */
export function trainActive(lock = lockPath()) {
  const held = lockState(lock);
  return (
    lockState(`${lock}.train`).state === 'held' ||
    (held.state === 'held' && held.owner?.priority === 'train') ||
    queue(lock).some((ticket) => ticket.priority === PRIORITY.train)
  );
}
