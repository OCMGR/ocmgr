/** Deterministic lifecycle tests: no real filesystem, Docker, signals or Postgres. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  files: new Map<string, string>(),
  entries: [] as string[],
  listed: [] as string[],
  containers: new Set<string>(),
  removed: [] as string[],
  failPort: false,
  missingStatus: 0,
  starts: 0,
  /** Client sessions the drain query reports, one entry per query; then 0. */
  sessions: [] as number[],
  log: [] as string[],
}));

vi.mock('node:fs', () => ({
  mkdirSync: vi.fn(),
  readdirSync: () => fake.entries,
  readFileSync: (path: string) => {
    const raw = fake.files.get(path);
    if (raw === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return raw;
  },
  writeFileSync: (path: string, raw: string) => fake.files.set(path, raw),
  rmSync: (path: string) => fake.files.delete(path),
}));
vi.mock('node:child_process', () => ({
  execFileSync: (_command: string, args: string[]) => {
    if (args[0] === 'run') {
      const name = args[args.indexOf('--name') + 1];
      if (!name || fake.containers.has(name)) throw new Error('duplicate container');
      expect(args).toContain('--rm');
      expect(args[args.indexOf('--tmpfs') + 1]).toBe('/var/lib/postgresql/data:rw,size=4g');
      fake.starts++;
      fake.containers.add(name);
      return name;
    }
    if (args[0] === 'port') {
      if (fake.failPort) throw new Error('port lookup failed');
      return '127.0.0.1:54321\n';
    }
    throw new Error(`unexpected exec: ${args}`);
  },
  spawnSync: (_command: string, args: string[]) => {
    if (args[0] === 'ps') {
      expect(args).toContain('-a');
      return { status: 0, stdout: fake.listed.join('\n') };
    }
    const name = args.at(-1) ?? '';
    if (args[0] === 'inspect') {
      return {
        status: fake.containers.has(name) ? 0 : fake.missingStatus,
        stdout: String(fake.containers.has(name)),
      };
    }
    if (args[0] === 'rm') {
      expect(args).toContain('-v');
      fake.log.push(`rm ${name}`);
      fake.removed.push(name);
      fake.containers.delete(name);
      return { status: 0, stdout: '' };
    }
    throw new Error(`unexpected spawn: ${args}`);
  },
}));
vi.mock('../packages/db/node_modules/pg/esm/index.mjs', () => ({
  default: {
    Client: class {
      async connect() {}
      async query(text: string) {
        if (!text.includes('pg_stat_activity')) return { rows: [] };
        const n = fake.sessions.shift() ?? 0;
        fake.log.push(`drain ${n}`);
        return { rows: [{ n }] };
      }
      async end() {}
    },
  },
}));

let postgres: typeof import('../packages/db/test/postgres.js');
let stateFile: string;

beforeEach(async () => {
  vi.resetModules();
  fake.files.clear();
  fake.entries.length = 0;
  fake.listed.length = 0;
  fake.containers.clear();
  fake.removed.length = 0;
  fake.failPort = false;
  fake.missingStatus = 0;
  fake.starts = 0;
  fake.sessions.length = 0;
  fake.log.length = 0;
  // Capture no real handlers: test cleanup must never signal the runner.
  vi.spyOn(process, 'once').mockReturnValue(process);
  postgres = await import('../packages/db/test/postgres.js');
  stateFile = postgres.DB_SUITE_TALLY.replace('db-suites-', 'pg-');
});
afterEach(() => vi.restoreAllMocks());

function state() {
  return JSON.parse(fake.files.get(stateFile) ?? 'null') as {
    name: string;
    url: string;
    refs: number;
    origin: number;
  };
}

describe('shared Postgres release', () => {
  it.each([0, 1])('clears stopped/absent owned state (inspect status %s)', async (status) => {
    fake.missingStatus = status;
    const first = await postgres.acquireSharedPostgres();
    await postgres.acquireSharedPostgres();
    expect(state().refs).toBe(2);
    fake.containers.clear();
    await first.release();
    expect(fake.files.has(stateFile)).toBe(false);
    expect(fake.removed).toEqual([]);
    await first.release();
    expect(fake.files.has(stateFile)).toBe(false);
  });

  it('decrements live claims and removes only the last claim’s container', async () => {
    const first = await postgres.acquireSharedPostgres();
    const second = await postgres.acquireSharedPostgres();
    const name = state().name;
    expect(first.url).toBe(second.url);
    expect(state().refs).toBe(2);
    await first.release();
    expect(state().refs).toBe(1);
    expect(fake.removed).toEqual([]);
    await second.release();
    expect(fake.files.has(stateFile)).toBe(false);
    expect(fake.removed).toEqual([name]);
    await second.release();
    expect(fake.removed).toEqual([name]);
  });
});

// The last release waits for the cluster's client sessions to leave before
// the container goes, and waits a bounded time, not forever.
describe('shared Postgres drain', () => {
  it('drains client sessions before the last release stops the container', async () => {
    const first = await postgres.acquireSharedPostgres();
    const second = await postgres.acquireSharedPostgres();
    const name = state().name;
    fake.sessions.push(2, 1);
    await first.release();
    expect(fake.log).toEqual([]);
    await second.release();
    expect(fake.log).toEqual(['drain 2', 'drain 1', 'drain 0', `rm ${name}`]);
  });

  it('stops the container anyway once the drain deadline passes', async () => {
    const only = await postgres.acquireSharedPostgres();
    const name = state().name;
    fake.sessions.push(...Array.from({ length: 1000 }, () => 1));
    const started = Date.now();
    await only.release({ drainMs: 120 });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(fake.log.filter((l) => l === 'drain 1').length).toBeGreaterThan(1);
    expect(fake.log.at(-1)).toBe(`rm ${name}`);
    expect(fake.files.has(stateFile)).toBe(false);
  });
});

describe('shared Postgres ownership', () => {
  it.each([1, Math.round(performance.timeOrigin)])(
    'never joins or removes another pid’s container (origin %s)',
    async (origin) => {
      const foreign = `ocmgr-test-${process.pid + 1}-123`;
      fake.containers.add(foreign);
      const foreignFile = stateFile.replace(`pg-${process.pid}.json`, `pg-${process.pid + 1}.json`);
      const raw = JSON.stringify({ name: foreign, url: 'postgres://foreign', refs: 3, origin });
      fake.files.set(foreignFile, raw);
      fake.files.set(stateFile, raw);
      const ours = await postgres.acquireSharedPostgres();
      expect(ours.url).not.toBe('postgres://foreign');
      expect(state().name).not.toBe(foreign);
      await ours.release();
      expect(fake.containers.has(foreign)).toBe(true);
      expect(fake.removed).not.toContain(foreign);
      expect(fake.files.get(foreignFile)).toBe(raw);
    },
  );

  it('still removes an owned container left by a recycled pid', async () => {
    const old = `ocmgr-test-${process.pid}-123`;
    fake.containers.add(old);
    fake.files.set(
      stateFile,
      JSON.stringify({ name: old, url: 'postgres://old', refs: 3, origin: 1 }),
    );
    const ours = await postgres.acquireSharedPostgres();
    expect(fake.removed).toEqual([old]);
    expect(state().refs).toBe(1);
    await ours.release();
  });

  it('shares one startup across concurrent acquisitions in separate module graphs', async () => {
    // Global setups can load the same helper through different module graphs.
    vi.resetModules();
    const other = await import('../packages/db/test/postgres.js');
    const handles = await Promise.all([
      postgres.acquireSharedPostgres(),
      other.acquireSharedPostgres(),
    ]);
    expect(fake.containers.size).toBe(1);
    expect(state().refs).toBe(2);
    await handles[0].release();
    expect(state().refs).toBe(1);
    await handles[0].release();
    expect(state().refs).toBe(1);
    await handles[1].release();
    expect(fake.containers.size).toBe(0);
  });

  it('does not let an old handle release replacement state', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1000);
    const old = await postgres.acquireSharedPostgres();
    fake.containers.clear();
    // Even a replacement within the same millisecond gets a distinct name.
    const current = await postgres.acquireSharedPostgres();
    const name = state().name;
    await old.release();
    expect(state()?.name).toBe(name);
    expect(state()?.refs).toBe(1);
    expect(fake.containers.has(name)).toBe(true);
    await current.release();
    expect(fake.containers.size).toBe(0);
  });

  it('clears failed single-flight startup so the next acquisition can retry', async () => {
    fake.failPort = true;
    const results = await Promise.allSettled([
      postgres.acquireSharedPostgres(),
      postgres.acquireSharedPostgres(),
    ]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(fake.starts).toBe(1);
    expect(fake.containers.size).toBe(0);
    expect(fake.removed).toHaveLength(1);
    expect(fake.files.has(stateFile)).toBe(false);
    fake.failPort = false;
    const retry = await postgres.acquireSharedPostgres();
    expect(fake.starts).toBe(2);
    expect(state().refs).toBe(1);
    await retry.release();
    expect(fake.containers.size).toBe(0);
  });

  it.each(['production', `ocmgr-test-${process.pid}-oops`, '-f'])(
    'does not claim arbitrary container names: %s',
    (name) => {
      const raw = JSON.stringify({ name, url: 'postgres://x', refs: 1, origin: 1 });
      expect(postgres.claimState(raw)).toEqual({ discard: null });
    },
  );

  it.each([0, -1, 1.5, '2'])('does not join invalid reference counts: %s', (refs) => {
    const name = `ocmgr-test-${process.pid}-123`;
    const raw = JSON.stringify({ name, url: 'postgres://x', refs, origin: 7 });
    expect(postgres.claimState(raw, 7)).toEqual({ discard: name });
  });

  it.each(['null', '[]', '7', '"state"', '{'])('ignores malformed state %s', (raw) => {
    expect(postgres.claimState(raw)).toEqual({ discard: null });
  });
});

describe('orphan sweep ownership and volumes', () => {
  it('matches only complete harness names, never other projects or owner databases', () => {
    const accepted = ['ocmgr-test-424242-123', 'commonfolk-test-424243-123'];
    const protectedNames = [
      'ocmgr-local-pg',
      'other-test-424242-123',
      'ocmgr-test-424242-123-backup',
      'prefix-ocmgr-test-424242-123',
      'ocmgr-test-424242',
      'ocmgr-test-no-pid-123',
      'ocmgr-test-424242-no-time',
      '-v',
      `ocmgr-test-${process.pid}-123`,
    ];
    expect(postgres.orphanedTestContainers([...accepted, ...protectedNames], () => false)).toEqual(
      accepted,
    );
  });

  it('removes listed dead containers with their volumes, leaving a live run alone', () => {
    const dead = 'ocmgr-test-424242-123';
    const live = `ocmgr-test-424243-${Date.now()}`;
    vi.spyOn(process, 'kill').mockImplementation((pid) => {
      if (pid === 424242) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      return true;
    });
    fake.listed.push(dead, live, 'ocmgr-local-pg');
    expect(postgres.sweepOrphanContainers()).toEqual([dead]);
    expect(fake.removed).toEqual([dead]);
  });

  it.each(['ocmgr-local-pg', 'other-test-424242-123', 'ocmgr-test-424243-123'])(
    'never lets a dead state file authorize removal of %s',
    (name) => {
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      });
      fake.entries.push('pg-424242.json');
      const file = stateFile.replace(`pg-${process.pid}.json`, 'pg-424242.json');
      fake.files.set(file, JSON.stringify({ name, origin: 1 }));
      expect(postgres.sweepOrphanContainers()).toEqual([]);
      expect(fake.removed).toEqual([]);
      expect(fake.files.has(file)).toBe(false);
    },
  );

  it('removes a matching dead state-file container with its volume if listing misses it', () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    });
    const name = 'ocmgr-test-424242-123';
    fake.entries.push('pg-424242.json');
    fake.files.set(
      stateFile.replace(`pg-${process.pid}.json`, 'pg-424242.json'),
      JSON.stringify({ name, origin: 1 }),
    );
    expect(postgres.sweepOrphanContainers()).toEqual([name]);
    expect(fake.removed).toEqual([name]);
  });
});
