/**
 * The check that `pnpm test` cannot go green on a laptop with Docker closed.
 *
 * The default lives in the root `test` script, the opt-out
 * (`OCMGR_ALLOW_NO_DOCKER=1`) overrides that default, and both are read in one
 * place — `requireDocker()` — that every database-backed project's global setup
 * calls. This file checks the script, the single decision function, and that
 * nothing else decides whether to skip.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  claimState,
  clearDbSuiteTally,
  DB_SUITE_TALLY,
  dbSuiteBanner,
  dockerAvailable,
  orphanedTestContainers,
  PARTIAL_RUN_LINE,
  readDbSuiteTally,
  recordDbSuite,
  requireDocker,
  STALE_RUN_MS,
  sweepOrphanContainers,
} from '../packages/db/test/postgres.js';
import { ROOT, read } from './workspace.js';

const DB_GLOBAL_SETUP = join(ROOT, 'packages/db/test/global-setup.ts');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git', '.claude', '.fp']);

function configFiles(dir: string, out: string[] = [], depth = 0): string[] {
  if (depth > 4) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) configFiles(full, out, depth + 1);
    else if (entry.name === 'vitest.config.ts') out.push(full);
  }
  return out;
}

/** Every project whose `globalSetup` is the database one, by config path. */
function databaseBackedProjects(): string[] {
  const out: string[] = [];
  for (const file of configFiles(ROOT)) {
    const src = read(relative(ROOT, file));
    const block = src.match(/globalSetup:\s*\[([^\]]*)\]/)?.[1];
    if (block === undefined) continue;
    for (const m of block.matchAll(/'([^']+)'/g)) {
      const target = resolve(join(file, '..'), m[1] ?? '');
      if (target === DB_GLOBAL_SETUP) out.push(relative(ROOT, file));
    }
  }
  return out.sort();
}

describe('a run without Docker', () => {
  const before = {
    require: process.env.OCMGR_REQUIRE_DOCKER,
    allow: process.env.OCMGR_ALLOW_NO_DOCKER,
  };
  const set = (require_: string | undefined, allow: string | undefined): void => {
    if (require_ === undefined) delete process.env.OCMGR_REQUIRE_DOCKER;
    else process.env.OCMGR_REQUIRE_DOCKER = require_;
    if (allow === undefined) delete process.env.OCMGR_ALLOW_NO_DOCKER;
    else process.env.OCMGR_ALLOW_NO_DOCKER = allow;
  };
  afterEach(() => set(before.require, before.allow));

  it('is what the root test script asks for', () => {
    const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> })
      .scripts;
    // `${VAR:-default}`: the script's default is a value CI never sets, so an
    // explicit `1` from the job environment is not clobbered by the script.
    expect(scripts.test).toMatch(/OCMGR_REQUIRE_DOCKER=\$\{OCMGR_REQUIRE_DOCKER:-default\}/);
    expect(scripts.test).toMatch(/\bvitest run\b/);
  });

  it('fails by default and skips only when told to', () => {
    set('default', undefined);
    expect(requireDocker()).toBe(true);
    set('default', '1');
    expect(requireDocker()).toBe(false);
    set(undefined, '1');
    expect(requireDocker()).toBe(false);
    // CI's explicit `1` cannot be opted out of.
    set('1', undefined);
    expect(requireDocker()).toBe(true);
    set('1', '1');
    expect(requireDocker()).toBe(true);
    // A single package run on its own sets neither, and skips.
    set(undefined, undefined);
    expect(requireDocker()).toBe(false);
  });

  it('is decided in one place, for every database-backed project', () => {
    const projects = databaseBackedProjects();
    expect(projects.length).toBeGreaterThanOrEqual(9);
    expect(projects).toContain('packages/db/vitest.config.ts');
    expect(projects).toContain('apps/api/vitest.config.ts');
    const setup = read('packages/db/test/global-setup.ts');
    expect(setup).toContain('requireDocker()');
    expect(setup).toContain('REQUIRE_DOCKER_MESSAGE');
    // Nothing else may read either variable to decide the same question: a
    // second copy could disagree about the default.
    const readers = configFiles(ROOT)
      .map((f) => relative(ROOT, f))
      .filter((f) => /OCMGR_(REQUIRE_DOCKER|ALLOW_NO_DOCKER)/.test(read(f)));
    expect(readers).toEqual([]);
  });

  it('says how to start Docker, and what the opt-out costs', () => {
    const messages = read('packages/db/test/postgres.ts');
    expect(messages).toContain('open -a Docker');
    expect(messages).toContain('OCMGR_ALLOW_NO_DOCKER=1 pnpm test');
  });

  it('is documented in AGENTS.md', () => {
    const agents = read('AGENTS.md');
    expect(agents).toContain('OCMGR_REQUIRE_DOCKER');
    expect(agents).toContain('OCMGR_ALLOW_NO_DOCKER');
  });
});

describe('the closing banner', () => {
  it('counts what ran and what did not', () => {
    expect(dbSuiteBanner({ ran: ['@ocmgr/db'], skipped: [] })).toBe('db suites: 1 ran, 0 skipped');
  });

  it('shouts when a suite skipped', () => {
    const banner = dbSuiteBanner({ ran: [], skipped: ['@ocmgr/db', '@ocmgr/engine'] });
    expect(banner).toContain('db suites: 0 ran, 2 skipped');
    expect(banner).toContain(PARTIAL_RUN_LINE);
    expect(banner).toContain('@ocmgr/engine');
  });

  it('says nothing when no project had an opinion', () => {
    // `pnpm test:matcher` runs no database-backed project at all.
    expect(dbSuiteBanner({ ran: [], skipped: [] })).toBeNull();
  });
});

/**
 * The tally is a file keyed on the process id. A run that is killed leaves it;
 * a run that inherits its pid would append to it and close with a banner
 * counting suites that were never in it — phantom `ran` entries, or a PARTIAL
 * RUN warning for a run in which nothing skipped. Clearing it at the start is
 * not available, because the root global setup runs *after* every project's,
 * which is why the tally is a file at all. So it carries the run's own clock
 * origin, and a tally stamped with anybody else's is read as empty.
 */
describe('the tally file', () => {
  const dead = (): number => {
    // A pid that certainly belongs to nothing: a child that has already exited.
    const child = spawnSync(process.execPath, ['-e', '']);
    return child.pid as number;
  };
  const strays: string[] = [];
  const children: ChildProcess[] = [];
  /** A pid that is certainly running, and is certainly not this test run's. */
  const living = (): number => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], {
      stdio: 'ignore',
    });
    children.push(child);
    return child.pid as number;
  };
  afterEach(() => {
    clearDbSuiteTally();
    for (const file of strays.splice(0)) rmSync(file, { force: true });
    for (const child of children.splice(0)) child.kill('SIGKILL');
  });

  it('counts what this run recorded', () => {
    recordDbSuite('@ocmgr/db', 'ran');
    recordDbSuite('@ocmgr/db', 'ran');
    recordDbSuite('@ocmgr/engine', 'skipped');
    expect(readDbSuiteTally()).toEqual({
      ran: ['@ocmgr/db'],
      skipped: ['@ocmgr/engine'],
    });
  });

  it('reads a killed run’s leftovers as empty, whatever they claim', () => {
    mkdirSync(dirname(DB_SUITE_TALLY), { recursive: true });
    writeFileSync(
      DB_SUITE_TALLY,
      // A killed process can leave a tally for a run that inherits its pid.
      JSON.stringify({ origin: 1, ran: ['@ocmgr/api'], skipped: ['@ocmgr/auth'] }),
    );
    expect(readDbSuiteTally()).toEqual({ ran: [], skipped: [] });
    // …and the first thing this run records replaces it rather than joining it,
    // so the banner cannot inherit a PARTIAL RUN that was not this run's.
    recordDbSuite('@ocmgr/db', 'ran');
    expect(readDbSuiteTally()).toEqual({ ran: ['@ocmgr/db'], skipped: [] });
    expect(dbSuiteBanner()).toBe('db suites: 1 ran, 0 skipped');
  });

  it('names as orphans only the containers whose starting process is gone', () => {
    // The pid is in the name; a live pid is a concurrent run's container.
    const names = [
      'ocmgr-test-1-1789000000000',
      'ocmgr-test-424242-1789000000001',
      'commonfolk-test-424243-1789000000002',
      'ocmgr-test-not-a-pid',
      'some-other-container',
      `ocmgr-test-${process.pid}-1789000000003`,
    ];
    const alive = (pid: number) => pid === 1;
    // A minute after the newest of them, so nothing here is stale.
    const now = 1789000000003 + 60_000;
    expect(orphanedTestContainers(names, alive, now)).toEqual([
      'ocmgr-test-424242-1789000000001',
      'commonfolk-test-424243-1789000000002',
    ]);
  });

  /**
   * A live pid is not proof of a live run, because pids are recycled.
   * A `pnpm test` killed outright leaves its container running; an unrelated
   * process can inherit its pid and prevent cleanup based on pid alone.
   * Twelve hours cannot be a live run — the suite's own timeouts are 120s and
   * 180s — so the age in the name settles it.
   */
  it('names an old container an orphan even while its pid is in use', () => {
    const startedAt = 1789000000000;
    const names = [`ocmgr-test-424242-${startedAt}`, 'ocmgr-test-424243-1789000000001'];
    const alive = () => true;
    expect(orphanedTestContainers(names, alive, startedAt + STALE_RUN_MS + 1)).toEqual([
      `ocmgr-test-424242-${startedAt}`,
    ]);
    expect(orphanedTestContainers(names, alive, startedAt + STALE_RUN_MS - 1)).toEqual([]);
  });

  it.skipIf(!dockerAvailable())(
    'removes a stopped legacy container, its anonymous volume and its state file',
    () => {
      // A pid that is certainly over: a child that has already exited.
      const dead = spawnSync('sh', ['-c', 'echo $$'], { encoding: 'utf8' }).stdout.trim();
      const name = `ocmgr-test-${dead}-${Date.now()}`;
      const run = spawnSync(
        'docker',
        ['run', '-d', '--name', name, '--entrypoint', 'sleep', 'postgres:17', '300'],
        { encoding: 'utf8' },
      );
      expect(run.status, run.stderr).toBe(0);
      const cache = join(ROOT, 'node_modules', '.cache', 'ocmgr');
      const state = join(cache, `pg-${dead}.json`);
      try {
        const volume = spawnSync(
          'docker',
          [
            'inspect',
            '--format',
            '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}}{{end}}{{end}}',
            name,
          ],
          { encoding: 'utf8' },
        ).stdout.trim();
        expect(volume).not.toBe('');
        mkdirSync(cache, { recursive: true });
        writeFileSync(state, JSON.stringify({ name, url: 'postgres://x', refs: 1 }));
        expect(spawnSync('docker', ['stop', name]).status).toBe(0);
        expect(sweepOrphanContainers()).toContain(name);
        expect(spawnSync('docker', ['volume', 'inspect', volume]).status).not.toBe(0);
        const left = spawnSync('docker', ['ps', '-a', '--filter', `name=${name}`, '-q'], {
          encoding: 'utf8',
        });
        expect(left.stdout.trim()).toBe('');
        expect(existsSync(state)).toBe(false);
      } finally {
        spawnSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' });
        rmSync(state, { force: true });
      }
    },
    60_000,
  );

  /**
   * `pg-<pid>.json` carries the run's clock origin so a recycled pid cannot
   * join a killed run's surviving container. Checking only whether the
   * container is running would let the new run inherit databases and bump
   * `refs` past what its own `release` can count back down. The pid sweep
   * cannot help: it skips `process.pid`, which is the pid in the file's name.
   */
  describe('the shared-Postgres state file', () => {
    const state = (over: Record<string, unknown>) =>
      JSON.stringify({
        name: `ocmgr-test-${process.pid}-2`,
        url: 'postgres://x',
        refs: 4,
        ...over,
      });

    it('joins a container this run started', () => {
      const claim = claimState(state({ origin: 7 }), 7);
      expect(claim).toEqual({
        state: { name: `ocmgr-test-${process.pid}-2`, url: 'postgres://x', refs: 4, origin: 7 },
      });
    });

    it('discards a stamp from a run that had this pid before us, and names its container', () => {
      expect(claimState(state({ origin: 6 }), 7)).toEqual({
        discard: `ocmgr-test-${process.pid}-2`,
      });
      // A missing origin cannot establish ownership either.
      expect(claimState(state({}), 7)).toEqual({ discard: `ocmgr-test-${process.pid}-2` });
    });

    it('discards what it cannot read, with nothing to take down', () => {
      expect(claimState('{', 7)).toEqual({ discard: null });
      expect(claimState('{"origin":7}', 7)).toEqual({ discard: null });
    });
  });

  it.skipIf(!dockerAvailable())(
    'leaves a non-test container alone even when a dead state file names it',
    () => {
      // Named so `docker ps --filter name=-test-` does not list it: the state
      // file must not authorise removing a container outside the test pattern.
      const gone = dead();
      const name = `ocmgr-stray-${gone}-${Date.now()}`;
      const run = spawnSync(
        'docker',
        ['run', '-d', '--rm', '--name', name, '--entrypoint', 'sleep', 'postgres:17', '300'],
        { encoding: 'utf8' },
      );
      expect(run.status, run.stderr).toBe(0);
      const cache = join(ROOT, 'node_modules', '.cache', 'ocmgr');
      mkdirSync(cache, { recursive: true });
      const file = join(cache, `pg-${gone}.json`);
      writeFileSync(file, JSON.stringify({ name, url: 'postgres://x', refs: 3, origin: 1 }));
      try {
        expect(sweepOrphanContainers()).not.toContain(name);
        const left = spawnSync('docker', ['ps', '-a', '--filter', `name=${name}`, '-q'], {
          encoding: 'utf8',
        });
        expect(left.stdout.trim()).not.toBe('');
        expect(existsSync(file)).toBe(false);
      } finally {
        spawnSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' });
        rmSync(file, { force: true });
      }
    },
    60_000,
  );

  it('sweeps the tallies of runs that are over, and leaves live ones alone', () => {
    // `pnpm --filter @ocmgr/db test` writes a tally and never clears it:
    // the root project, whose teardown removes it, is not in that run.
    const stale = join(dirname(DB_SUITE_TALLY), `db-suites-${dead()}.json`);
    const live = join(dirname(DB_SUITE_TALLY), `db-suites-${living()}.json`);
    strays.push(stale, live);
    mkdirSync(dirname(DB_SUITE_TALLY), { recursive: true });
    for (const file of [stale, live]) {
      writeFileSync(file, JSON.stringify({ origin: 1, ran: [], skipped: [] }));
    }
    recordDbSuite('@ocmgr/db', 'ran');
    expect(existsSync(stale)).toBe(false);
    // A concurrent run's, which is not this run's to tidy up.
    expect(existsSync(live)).toBe(true);
  });
});
