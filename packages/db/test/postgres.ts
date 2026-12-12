/**
 * Starting and reaching the Postgres a database-backed suite needs.
 *
 * Database-backed projects share one `postgres:17` container to avoid a
 * separate initdb, port allocation and set of shared buffers for each suite.
 *
 * The sharing is refcounted through a file rather than a module variable, and
 * it has to be. Vitest runs each project's `globalSetup` in the main process,
 * one after another, but through per-project module graphs — a module-level
 * singleton is not necessarily one object — and the *root* global setup runs
 * after all of them, so it cannot hand anything down either. A file keyed on
 * the process id is the one thing every project setup in a run agrees on. The
 * last release stops the container; a run that is killed outright leaves it
 * behind, which is why a state file whose container is not running is ignored
 * rather than trusted.
 *
 * A package running on its own is the first and last acquirer, so it starts
 * a container and stops it.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import pg from 'pg';

const IMAGE = process.env.OCMGR_TEST_PG_IMAGE ?? 'postgres:17';
const PASSWORD = 'postgres';
const ROOT = join(import.meta.dirname, '..', '..', '..');
const CACHE = join(ROOT, 'node_modules', '.cache', 'ocmgr');
const STATE = join(CACHE, `pg-${process.pid}.json`);

/**
 * This process's own start, to the millisecond.
 *
 * Both files in this directory are named after the process id, and a process
 * id is recycled — so the name alone cannot say whose file it is. The stamp
 * can: a run that was killed cannot hand its clock origin on, and the run that
 * inherits its pid tomorrow will not match it.
 */
const RUN_ORIGIN = Math.round(performance.timeOrigin);

// The file holds settled claims across module graphs; the process object also
// shares the in-flight start while no file exists yet. Key by STATE so separate
// checkouts loaded in one process do not share claims. Names are monotonic across
// those checkouts, even if a replacement starts within the same millisecond.
const LIFECYCLE = Symbol.for('ocmgr.test.postgres.lifecycle');
const holder = process as typeof process & {
  [LIFECYCLE]?: {
    pending: Map<string, Promise<{ name: string; url: string }>>;
    lastStart: number;
  };
};
holder[LIFECYCLE] ??= { pending: new Map(), lastStart: 0 };
const lifecycle = holder[LIFECYCLE];

/**
 * The tally file, and the stamp that says whose run it is.
 *
 * The name is the process id, which is the only thing every project's global
 * setup agrees on — and process ids are recycled, so the name alone is not
 * enough. `performance.timeOrigin` is this process's own start, to the
 * millisecond: a run that was killed cannot hand it on, and the run that
 * inherits its pid tomorrow will not match it. A tally stamped with anybody
 * else's origin is read as empty and overwritten, so a killed run cannot
 * lend its `ran` entries — or its PARTIAL RUN warning — to the next one.
 */
export const DB_SUITE_TALLY = join(CACHE, `db-suites-${process.pid}.json`);
const TALLY_FILE = /^db-suites-(\d+)\.json$/;

interface SharedState {
  name: string;
  url: string;
  refs: number;
  /** Whose run wrote it: `RUN_ORIGIN`. See {@link claimState}. */
  origin: number;
}

export function dockerAvailable(): boolean {
  return spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
}

/**
 * A Postgres URL supplied from outside, or `undefined`.
 *
 * `DATABASE_URL` is the documented developer override.
 * `OCMGR_TEST_DATABASE_URL` is the same thing under a private name, for a
 * harness that wants to point the suites at a cluster without also handing a
 * `DATABASE_URL` to every subprocess a test spawns —
 * `packages/cli/test/smoke.test.ts` unsets that one deliberately, and a
 * variable that leaks into every child is how a test starts passing against
 * the wrong database.
 */
export function presetDatabaseUrl(): string | undefined {
  for (const key of ['DATABASE_URL', 'OCMGR_TEST_DATABASE_URL']) {
    const value = process.env[key];
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

/** How to get a Postgres, said the same way in the skip and in the failure. */
export const START_DOCKER_HINT =
  'Start Docker Desktop (macOS: `open -a Docker`, then wait for `docker info` to succeed), ' +
  'or set DATABASE_URL to a Postgres 17 superuser connection.';

export const NO_DOCKER_MESSAGE =
  'Docker is not available and DATABASE_URL is unset: skipping the Postgres tests.\n' +
  `  ${START_DOCKER_HINT}`;

/** What a run that required Docker and did not find it says before it stops. */
export const REQUIRE_DOCKER_MESSAGE =
  'Docker is not available and DATABASE_URL is unset, so the database-backed suites cannot run.\n' +
  `  ${START_DOCKER_HINT}\n` +
  '  To run the rest of the suite anyway, knowing the result is partial:\n' +
  '    OCMGR_ALLOW_NO_DOCKER=1 pnpm test';

/**
 * The line a run prints when a database-backed suite skipped.
 *
 * It is loud on purpose: a passing summary with skipped suites can look like
 * success even when every suite that touches Postgres has skipped.
 */
export const PARTIAL_RUN_LINE =
  '!! PARTIAL RUN: the database-backed suites did not run. A green result here does not mean the suite passes.';

/**
 * Whether a missing Postgres is a failure rather than a skip.
 *
 * Three answers, in order. `OCMGR_REQUIRE_DOCKER=1` is what CI sets, and
 * it cannot be opted out of: the job whose comment says it must never skip a
 * database suite would otherwise be one environment variable away from doing
 * so. The root `pnpm test` script sets the *different* value `default` (only
 * when nothing explicit is in the environment — `${VAR:-default}`), which
 * `OCMGR_ALLOW_NO_DOCKER=1` may override: that is the opt-out for a
 * laptop with no Docker on it, typed by somebody who has been told the run
 * will be partial. Both are read here so that every project's setup answers
 * the question the same way.
 */
export function requireDocker(): boolean {
  const required = process.env.OCMGR_REQUIRE_DOCKER;
  if (required === '1') return true;
  if (process.env.OCMGR_ALLOW_NO_DOCKER === '1') return false;
  return required === 'default';
}

export interface DbSuiteTally {
  ran: string[];
  skipped: string[];
}

/** What is actually on disk: a tally, plus whose run wrote it. */
interface StampedTally extends DbSuiteTally {
  origin: number;
}

/** Whether a process id still belongs to something running. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM is somebody else's process: alive, and not ours to touch.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Delete the tallies of runs that are over.
 *
 * `pnpm --filter @ocmgr/db test` writes one and never clears it, because
 * the root project — whose teardown prints the banner and removes the file —
 * is not in that run. Left alone they accumulate one per run for ever. A file
 * whose pid is not running is nobody's tally, so this run tidies it up on its
 * way past; a file whose pid is running belongs to a concurrent run and is
 * left exactly where it is.
 */
function sweepStaleTallies(): void {
  let entries: string[];
  try {
    entries = readdirSync(CACHE);
  } catch {
    return;
  }
  for (const name of entries) {
    const pid = Number(TALLY_FILE.exec(name)?.[1]);
    if (Number.isNaN(pid) || pid === process.pid || alive(pid)) continue;
    rmSync(join(CACHE, name), { force: true });
  }
}

/**
 * Which database-backed projects found a Postgres this run, and which did not.
 *
 * Kept in a file for the same reason the container's refcount is: each
 * project's `globalSetup` runs in the main process but through its own module
 * graph, so a module-level counter is not one counter. The root global setup's
 * teardown reads it back at the end of the run and prints the banner.
 */
export function recordDbSuite(name: string, outcome: 'ran' | 'skipped'): void {
  const tally = readDbSuiteTally();
  const list = tally[outcome];
  if (!list.includes(name)) list.push(name);
  mkdirSync(CACHE, { recursive: true });
  const stamped: StampedTally = { origin: RUN_ORIGIN, ...tally };
  writeFileSync(DB_SUITE_TALLY, JSON.stringify(stamped));
  sweepStaleTallies();
}

export function readDbSuiteTally(): DbSuiteTally {
  try {
    const parsed = JSON.parse(readFileSync(DB_SUITE_TALLY, 'utf8')) as Partial<StampedTally>;
    // Somebody else's run, on a pid this one inherited. Their suites are not
    // ours to report, and the next write replaces the file outright.
    if (parsed.origin !== RUN_ORIGIN) return { ran: [], skipped: [] };
    return { ran: parsed.ran ?? [], skipped: parsed.skipped ?? [] };
  } catch {
    return { ran: [], skipped: [] };
  }
}

export function clearDbSuiteTally(): void {
  rmSync(DB_SUITE_TALLY, { force: true });
}

/** `db suites: N ran, M skipped`, plus the loud line when any skipped. */
export function dbSuiteBanner(tally: DbSuiteTally = readDbSuiteTally()): string | null {
  if (tally.ran.length === 0 && tally.skipped.length === 0) return null;
  const head = `db suites: ${tally.ran.length} ran, ${tally.skipped.length} skipped`;
  if (tally.skipped.length === 0) return head;
  const why =
    process.env.OCMGR_ALLOW_NO_DOCKER === '1'
      ? '   OCMGR_ALLOW_NO_DOCKER=1 turned the missing Postgres into a skip.'
      : `   ${START_DOCKER_HINT}`;
  return [
    `${head} (${tally.skipped.sort().join(', ')})`,
    PARTIAL_RUN_LINE,
    why,
    '   OCMGR_REQUIRE_DOCKER=1 makes this a failure instead; `pnpm test` sets it.',
  ].join('\n');
}

async function waitForPostgres(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    const client = new pg.Client({ connectionString: url });
    try {
      await client.connect();
      await client.query('select 1');
      await client.end();
      return;
    } catch (err) {
      lastError = err;
      await client.end().catch(() => undefined);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(`Postgres did not become ready: ${String(lastError)}`);
}

function running(name: string): boolean {
  const r = spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', name], {
    encoding: 'utf8',
  });
  return r.status === 0 && r.stdout.trim() === 'true';
}

/**
 * What to make of a `pg-<pid>.json` found on disk: join it, or take it down.
 *
 * The file is named after the pid, which can be recycled. A killed run can
 * leave both its file and a live Postgres behind: `--rm` removes the container
 * only when it stops. Checking only `running(state.name)` would let a later
 * run inherit the dead run's claims, leaving the container running and sharing
 * its databases across runs. The pid sweep skips `process.pid`, so the run's
 * origin must distinguish these files.
 *
 * The stamp settles it only after the container name proves it belongs to
 * this pid. A misdirected file can name another concurrent run: neither its
 * stamp nor its URL grants permission to join or remove that container. Only
 * a harness-named container owned by this pid can be reclaimed after pid reuse.
 * Pure, and exported, so the rule can be tested with no Docker.
 */
export function claimState(
  raw: string,
  origin: number = RUN_ORIGIN,
): { state: SharedState } | { discard: string | null } {
  let parsed: Partial<SharedState> | null;
  try {
    parsed = JSON.parse(raw) as Partial<SharedState> | null;
  } catch {
    return { discard: null };
  }
  if (typeof parsed?.name !== 'string' || typeof parsed.url !== 'string') return { discard: null };
  const owner = Number(CONTAINER_NAME.exec(parsed.name)?.[1]);
  if (owner !== process.pid) return { discard: null };
  if (parsed.origin !== origin) return { discard: parsed.name };
  const refs = parsed.refs ?? 1;
  if (!Number.isSafeInteger(refs) || refs < 1) return { discard: parsed.name };
  return { state: { name: parsed.name, url: parsed.url, origin, refs } };
}

function readState(): SharedState | null {
  let raw: string;
  try {
    raw = readFileSync(STATE, 'utf8');
  } catch {
    return null;
  }
  const claim = claimState(raw);
  if ('discard' in claim) {
    if (claim.discard !== null)
      spawnSync('docker', ['rm', '-f', '-v', claim.discard], { stdio: 'ignore' });
    rmSync(STATE, { force: true });
    return null;
  }
  // Ours, but `--rm` may still have taken the container: it is the authority
  // on whether there is anything to join.
  if (running(claim.state.name)) return claim.state;
  // A stopped/removed container cannot carry these claims any more. In
  // particular release() must not leave the file behind when it returns.
  rmSync(STATE, { force: true });
  return null;
}

function writeState(state: Omit<SharedState, 'origin'>): void {
  mkdirSync(dirname(STATE), { recursive: true });
  writeFileSync(STATE, JSON.stringify({ ...state, origin: RUN_ORIGIN }));
}

/** The name every test container gets: the pid that started it, and when. */
const CONTAINER_NAME = /^(?:ocmgr|commonfolk)-test-(\d+)-(\d+)$/;
const STATE_FILE = /^pg-(\d+)\.json$/;

/**
 * After this long, a run is over whatever the kernel says about its pid.
 *
 * A pid can be recycled: after a SIGKILL, the OS may hand the test run's pid
 * to a browser tab or language server while its Postgres keeps running.
 * Checking only `alive(pid)` would preserve that container for as long as the
 * unrelated process lives, with no call to `claimState` to reclaim it.
 *
 * Twelve hours cannot be a live run: the suite's own timeouts are 120s and
 * 180s, and CI kills a job long before this. So a container or a tally older
 * than that is nobody's, and the pid it names belongs to somebody else now.
 */
export const STALE_RUN_MS = 12 * 60 * 60 * 1000;

/**
 * The containers of runs that are over.
 *
 * `--rm` removes a container when it *stops*, and nothing stops it when the
 * process that started it is killed outright — a harness timeout, a stall
 * watchdog, a Ctrl-C that lands on the wrong process — because the teardown
 * that would have run `docker rm -f` never runs. Each one is a whole Postgres
 * holding 300 connections' worth of shared buffers. The pid in the name is the
 * process that owes the stop; a dead pid leaves its container unclaimed.
 *
 * …and a pid that *is* running may still owe nothing, because pids are
 * recycled: see {@link STALE_RUN_MS}. The second number in the name is when
 * the container was started, so the age is in the name and needs no second
 * call to Docker.
 *
 * Pure, so the rule can be tested without Docker: `names` is what `docker ps`
 * listed, `isAlive` is what the kernel says, `now` is the clock.
 */
export function orphanedTestContainers(
  names: readonly string[],
  isAlive: (pid: number) => boolean = alive,
  now: number = Date.now(),
): string[] {
  const orphans: string[] = [];
  for (const name of names) {
    const match = CONTAINER_NAME.exec(name.trim());
    const pid = Number(match?.[1]);
    const startedAt = Number(match?.[2]);
    if (Number.isNaN(pid) || pid === process.pid) continue;
    const stale = !Number.isNaN(startedAt) && now - startedAt > STALE_RUN_MS;
    if (isAlive(pid) && !stale) continue;
    orphans.push(name.trim());
  }
  return orphans;
}

/** Remove dead runs’ containers (including anonymous volumes) and state files. */
export function sweepOrphanContainers(): string[] {
  const listed = spawnSync(
    'docker',
    ['ps', '-a', '--filter', 'name=-test-', '--format', '{{.Names}}'],
    {
      encoding: 'utf8',
    },
  );
  const names = listed.status === 0 ? listed.stdout.split('\n').filter((n) => n !== '') : [];
  const orphans = orphanedTestContainers(names);
  for (const name of orphans) spawnSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' });
  let entries: string[] = [];
  try {
    entries = readdirSync(CACHE);
  } catch {
    // No cache directory: nothing to sweep.
  }
  for (const entry of entries) {
    const pid = Number(STATE_FILE.exec(entry)?.[1]);
    if (Number.isNaN(pid) || pid === process.pid) continue;
    const file = join(CACHE, entry);
    let named: Partial<SharedState> | null = null;
    try {
      named = JSON.parse(readFileSync(file, 'utf8')) as Partial<SharedState>;
    } catch {
      // Unreadable: nothing to learn from it, and it is going anyway.
    }
    // `origin` is when the run that wrote this started, so a live pid can
    // still be somebody else's — see {@link STALE_RUN_MS}.
    const stale = typeof named?.origin === 'number' && Date.now() - named.origin > STALE_RUN_MS;
    if (alive(pid) && !stale) continue;
    // A stale file is not permission to remove an arbitrary container, or a
    // different run's container. Apply the same naming/liveness rule as above,
    // even when Docker's listing failed or the container has already stopped.
    if (
      typeof named?.name === 'string' &&
      Number(CONTAINER_NAME.exec(named.name)?.[1]) === pid &&
      orphanedTestContainers([named.name]).length === 1 &&
      !orphans.includes(named.name)
    ) {
      const removed = spawnSync('docker', ['rm', '-f', '-v', named.name], { stdio: 'ignore' });
      if (removed.status === 0) orphans.push(named.name);
    }
    rmSync(file, { force: true });
  }
  return orphans;
}

/**
 * Stop our own container on a signal, since `--rm` will not.
 *
 * A SIGKILL runs nothing and is what the sweep above is for; SIGINT, SIGTERM
 * and SIGHUP are the ones a person or a harness sends first, and a handler
 * that removes the container synchronously and then lets the signal proceed
 * turns most abandoned runs into clean ones.
 */
function stopOnSignal(name: string): void {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(signal, () => {
      spawnSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' });
      rmSync(STATE, { force: true });
      process.kill(process.pid, signal);
    });
  }
}

/** Start a throwaway Postgres 17 on a port the kernel picks, and wait for it. */
async function start(): Promise<{ name: string; url: string }> {
  sweepOrphanContainers();
  lifecycle.lastStart = Math.max(Date.now(), lifecycle.lastStart + 1);
  const name = `ocmgr-test-${process.pid}-${lifecycle.lastStart}`;
  execFileSync('docker', [
    'run',
    '-d',
    '--rm',
    '--name',
    name,
    '-e',
    `POSTGRES_PASSWORD=${PASSWORD}`,
    '-p',
    '127.0.0.1::5432',
    // Cover the image's VOLUME itself: changing PGDATA alone still allocates
    // an anonymous volume. This is a ceiling, not a reservation; leave room
    // for large benchmark fixtures and concurrent test databases.
    '--tmpfs',
    '/var/lib/postgresql/data:rw,size=4g',
    IMAGE,
    '-c',
    'fsync=off',
    '-c',
    'synchronous_commit=off',
    '-c',
    'full_page_writes=off',
    // One cluster serves every project's suites at once, and every test file
    // makes its own database on it.
    '-c',
    'max_connections=300',
  ]);
  try {
    const mapping = execFileSync('docker', ['port', name, '5432/tcp'], { encoding: 'utf8' });
    const port = mapping.trim().split('\n')[0]?.split(':').pop();
    if (port === undefined) throw new Error(`could not read mapped port from ${mapping}`);
    const url = `postgres://postgres:${PASSWORD}@127.0.0.1:${port}/postgres`;
    await waitForPostgres(url, 90_000);
    stopOnSignal(name);
    return { name, url };
  } catch (err) {
    spawnSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' });
    throw err;
  }
}

export interface SharedPostgres {
  url: string;
  /**
   * Drop this project's claim. The last one out waits up to `drainMs`
   * (default {@link CLUSTER_DRAIN_MS}) for the cluster's client sessions to
   * leave, then stops the container. The claim itself is dropped before the
   * returned promise's first await, so the count is never stale.
   */
  release: (options?: { drainMs?: number }) => Promise<void>;
}

/** How long the last release waits for client sessions before stopping the cluster. */
export const CLUSTER_DRAIN_MS = 5_000;

/** The run's Postgres, started if this is the first project to ask for it. */
export async function acquireSharedPostgres(): Promise<SharedPostgres> {
  const existing = readState();
  if (existing !== null) {
    writeState({ ...existing, refs: existing.refs + 1 });
    return handle(existing);
  }
  const pending = lifecycle.pending.get(STATE) ?? start();
  lifecycle.pending.set(STATE, pending);
  try {
    const { name, url } = await pending;
    // Other waiters can have recorded their claims since this caller awaited
    // readiness. This read/increment/write is synchronous in the owning process.
    const current = readState();
    writeState({ name, url, refs: current?.name === name ? current.refs + 1 : 1 });
    return handle({ name, url });
  } finally {
    if (lifecycle.pending.get(STATE) === pending) lifecycle.pending.delete(STATE);
  }
}

function handle({ name, url }: { name: string; url: string }): SharedPostgres {
  let released = false;
  return {
    url,
    release: async (options) => {
      if (released) return;
      released = true;
      await release(name, options?.drainMs ?? CLUSTER_DRAIN_MS);
    },
  };
}

async function release(name: string, drainMs: number): Promise<void> {
  const state = readState();
  if (state === null || state.name !== name) return;
  if (state.refs > 1) {
    writeState({ ...state, refs: state.refs - 1 });
    return;
  }
  rmSync(STATE, { force: true });
  await drainCluster(state.url, drainMs);
  spawnSync('docker', ['rm', '-f', '-v', state.name], { stdio: 'ignore' });
}

/**
 * Wait, at most `ms`, until no other client session is connected anywhere on
 * the cluster. Each `freshDatabase().close()` drains its own database before
 * dropping it. This also covers suites that create databases another way or
 * hold pools on `postgres`, so stragglers can finish before `docker rm -f`.
 * Bounded, and never a failure: a cluster that cannot be reached is about to
 * be removed anyway, and a session still there afterwards is stopped with it.
 */
async function drainCluster(url: string, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: ms });
  try {
    await client.connect();
    for (;;) {
      const result = await client.query<{ n: number }>(
        `select count(*)::int as n from pg_stat_activity
          where backend_type = 'client backend' and pid <> pg_backend_pid()`,
      );
      if ((result?.rows?.[0]?.n ?? 0) === 0 || Date.now() >= deadline) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } catch {
    // Unreachable or gone: nothing left to wait for.
  } finally {
    await client.end().catch(() => undefined);
  }
}
