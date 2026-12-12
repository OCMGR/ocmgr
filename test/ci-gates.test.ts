/**
 * Where CI runs, and what it runs (ADR 0055).
 *
 * There is no CI on GitHub Actions: a workflow file would spend the
 * Actions budget. Pull requests merge on `pnpm ci:local` (targeted: the
 * packages a change touches and their dependents),
 * and `pnpm release:train` runs everything on main before releasing it.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FULL_FILES,
  namesRootPath,
  packageReferences,
  REPO_PACKAGE,
  select,
  workspacePackages,
} from '../scripts/ci-changed.mjs';
import {
  decide,
  EVIDENCE_EVERY_DAYS,
  evidenceDue,
  launchdPlist,
  parseArgs,
  pendingTargets,
  runTrainCi,
  TRAIN_WAIT_TIMEOUT,
  waitForTrain,
} from '../scripts/release-train.mjs';
import { ROOT, read } from './workspace.js';

/** Every TypeScript source under `roots`, outside dependencies and builds. */
function sourceFiles(roots: readonly string[]): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
      e.name === 'node_modules' || e.name === 'dist' || e.name.startsWith('.')
        ? []
        : e.isDirectory()
          ? walk(`${dir}/${e.name}`)
          : e.name.endsWith('.ts') || e.name.endsWith('.tsx')
            ? [`${dir}/${e.name}`]
            : [],
    );
  return roots.flatMap(walk);
}

const shards = JSON.parse(read('scripts/ci-shards.json')) as Record<string, string[]>;
const projects = Object.values(shards).flat();

describe('GitHub Actions', () => {
  it('runs nothing: there is no workflow file', () => {
    const dir = join(ROOT, '.github', 'workflows');
    const files = existsSync(dir) ? readdirSync(dir) : [];
    expect(files, 'CI is local (ADR 0055); a workflow here spends the Actions budget').toEqual([]);
  });
});

describe('pnpm ci:local', () => {
  it('is the scripted entry point, with the release commands beside it', () => {
    const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> })
      .scripts;
    expect(scripts['ci:local']).toBe('node scripts/ci-local.mjs');
    // Fly implementation is private; the old driver's path remains a forwarding shim.
    expect(read('scripts/release-local.mjs')).toContain('forwardRelease');
    expect(scripts['release:local']).toBeUndefined();
    expect(scripts['release:train']).toBe('node scripts/release-train.mjs');
    expect(scripts['ci:run']).toBeUndefined();
  });

  it('refuses unknown targets and options before doing anything', () => {
    for (const bad of [['nope'], ['--force'], ['--base']])
      expect(() =>
        execFileSync(process.execPath, [join(ROOT, 'scripts/ci-local.mjs'), ...bad], {
          stdio: 'ignore',
        }),
      ).toThrow();
    const source = read('scripts/ci-local.mjs');
    for (const target of ['all', 'check', 'zapier', 'targeted', 'performance', 'evidence'])
      expect(source).toContain(`'${target}'`);
    expect(source).toContain("const DEFAULT = ['targeted'];");
  });

  it('runs every shard it names, and the shard runner refuses one it does not', () => {
    expect(Object.keys(shards)).toEqual(['unit', 'engine', 'database']);
    expect(() =>
      execFileSync(process.execPath, [join(ROOT, 'scripts/ci-shards.mjs'), 'nope'], {
        stdio: 'ignore',
      }),
    ).toThrow();
  });
});

describe('targeted selection (scripts/ci-changed.mjs)', () => {
  const pkgs = [
    { name: '@x/core', dir: 'packages/core', deps: [] },
    { name: '@x/engine', dir: 'packages/engine', deps: ['@x/core'] },
    { name: '@x/cli', dir: 'packages/cli', deps: ['@x/engine'] },
    { name: '@x/web', dir: 'apps/web', deps: [] },
    { name: '@x/loose', dir: 'packages/loose', deps: [] },
  ];
  const all = [
    '@x/core',
    '@x/engine (unit)',
    '@x/engine (integration)',
    '@x/cli',
    '@x/web',
    '@x/loose',
    `${REPO_PACKAGE} (unit)`,
  ];
  const refs = (
    extra: Record<string, { packages?: string[]; repoFiles?: string[]; text?: string }>,
  ) =>
    new Map(
      [...pkgs.map((p) => p.name), REPO_PACKAGE].map((name) => [
        name,
        {
          packages: new Set(extra[name]?.packages ?? []),
          repoFiles: new Set(extra[name]?.repoFiles ?? []),
          text: extra[name]?.text ?? '',
        },
      ]),
    );
  const run = (changed: string[], extra = {}) =>
    select({ changed, packages: pkgs, projects: all, references: refs(extra) });

  it('selects a changed package, its dependents and the repository checks', () => {
    const s = run(['packages/engine/src/index.ts']);
    expect(s.full).toBe(false);
    expect(s.projects).toEqual([
      '@x/engine (unit)',
      '@x/engine (integration)',
      '@x/cli',
      `${REPO_PACKAGE} (unit)`,
    ]);
  });

  it('follows a relative import of another package’s test helper', () => {
    const s = run(['packages/core/test/harness.ts'], { '@x/web': { packages: ['@x/core'] } });
    expect(s.packages).toContain('@x/web');
    expect(s.packages).not.toContain('@x/loose');
  });

  it('runs only the repository checks for a change nothing else reads', () => {
    expect(run(['CONTRIBUTING.md']).projects).toEqual([`${REPO_PACKAGE} (unit)`]);
    expect(run([]).projects).toEqual([`${REPO_PACKAGE} (unit)`]);
  });

  it('selects the packages whose tests read a root file, and the importers of a root helper', () => {
    const s = run(['docs/api.md'], { '@x/web': { text: "join(ROOT, 'docs', 'api.md')" } });
    expect(s.packages).toEqual([REPO_PACKAGE, '@x/web'].sort());
    const helper = run(['test/binary-setup-helper.ts'], {
      '@x/loose': { repoFiles: ['test/binary-setup-helper'] },
    });
    expect(helper.packages).toEqual([REPO_PACKAGE, '@x/loose'].sort());
  });

  it('does not let the repository checks pull in everything they read', () => {
    // @x/web imports a root test helper; the repository checks read engine.
    // A change to engine reaches the checks, and stops there.
    const s = run(['packages/engine/src/x.ts'], {
      '@x/web': { repoFiles: ['test/workspace'] },
      [REPO_PACKAGE]: { packages: ['@x/engine'] },
    });
    expect(s.packages).not.toContain('@x/web');
  });

  it('runs everything when the toolchain changes', () => {
    for (const path of ['pnpm-lock.yaml', 'patches/x.patch', 'scripts/ci-changed.mjs'])
      expect(run([path]).full, path).toBe(true);
    expect(run(['pnpm-lock.yaml']).projects).toEqual(all);
    expect(FULL_FILES.has('scripts/ci-shards.json')).toBe(true);
  });

  it('adds the Zapier contract only when the Zapier app changed', () => {
    expect(run(['deploy/zapier/operations.js']).zapier).toBe(true);
    expect(run(['deploy/docker-compose.yml']).zapier).toBe(false);
  });

  it('recognises how tests name the root files they read, and not ordinary words', () => {
    expect(namesRootPath("'../../../docs/api.md'", 'docs/api.md')).toBe(true);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the source text being matched
    expect(namesRootPath('`${ROOT}/docs/api.md`', 'docs/api.md')).toBe(true);
    expect(namesRootPath("join(ROOT, 'docs', 'api.md')", 'docs/api.md')).toBe(true);
    expect(namesRootPath("readdirSync(join(ROOT, 'docs'))", 'docs/hosting.md')).toBe(true);
    expect(namesRootPath("'../../docs/decisions'", 'docs/decisions/0001-x.md')).toBe(true);
    expect(namesRootPath("read('AGENTS.md')", 'AGENTS.md')).toBe(true);
    expect(namesRootPath("'../../../docs/setup.md'", 'docs/api.md')).toBe(false);
    expect(namesRootPath("repo_names: ['acme/docs']", 'docs/api.md')).toBe(false);
    expect(namesRootPath("const values = ['github', 'docs']", 'docs/api.md')).toBe(false);
  });

  it('knows every package and project in this repository', () => {
    const packages = workspacePackages(ROOT);
    const names = new Set([...packages.map((p) => p.name), REPO_PACKAGE]);
    for (const project of projects)
      expect(names.has(project.replace(/ \([^)]*\)$/, '')), project).toBe(true);
    const references = packageReferences(packages, ROOT);
    const here = (changed: string[]) => select({ changed, packages, projects, references });
    // A repository check selects the repository's own projects.
    expect(here(['test/ci-gates.test.ts']).projects).toEqual(
      expect.arrayContaining(['@ocmgr/repo (integration)', '@ocmgr/repo (unit)']),
    );
    // The matcher's core runs nearly everything, because nearly everything uses it.
    expect(here(['packages/core/src/index.ts']).projects.length).toBeGreaterThan(
      projects.length / 2,
    );
    // The CLI's tests read the setup guide.
    expect(here(['packages/mcp/resources/setup.md']).packages).toContain('@ocmgr/cli');
  });
});

describe('the release train (scripts/release-train.mjs)', () => {
  const a = 'a'.repeat(40);
  const b = 'b'.repeat(40);
  const required: [string, string] = ['local / check', 'local / test (unit)'];
  const statuses = (entries: [string, string][]) => new Map(entries);

  it('does nothing when Fly already runs main', () => {
    expect(
      decide({ candidate: a, deployed: a, statuses: statuses([]), required, retry: false }).action,
    ).toBe('none');
  });

  it('releases without rerunning CI that already passed, and runs CI that has not', () => {
    const green = statuses(required.map((c) => [c, 'success']));
    expect(
      decide({ candidate: a, deployed: b, statuses: green, required, retry: false }).action,
    ).toBe('release');
    const partial = statuses([['local / check', 'success']]);
    expect(
      decide({ candidate: a, deployed: b, statuses: partial, required, retry: false }).action,
    ).toBe('ci');
    // An interrupted run is an error, not a failure: the next train runs it again.
    const interrupted = statuses([['local / check', 'error']]);
    expect(
      decide({ candidate: a, deployed: null, statuses: interrupted, required, retry: false })
        .action,
    ).toBe('ci');
  });

  it('does not rerun a failed main unless asked', () => {
    const failed = statuses([['local / test (unit)', 'failure']]);
    const stop = decide({ candidate: a, deployed: b, statuses: failed, required, retry: false });
    expect(stop.action).toBe('stop');
    expect(stop.why).toContain('fix forward');
    expect(
      decide({ candidate: a, deployed: b, statuses: failed, required, retry: true }).action,
    ).toBe('ci');
  });

  it('runs and retries only outstanding targets remotely, awaiting completion', async () => {
    const targets = ['check', 'unit', 'database'];
    const contexts = (target: string) => `local / ${target}`;
    const pending = pendingTargets(
      targets,
      contexts,
      statuses([
        ['local / check', 'success'],
        ['local / unit', 'failure'],
      ]),
    );
    expect(pending).toEqual(['unit', 'database']);
    let finish: ((code: number) => void) | undefined;
    let completed = false;
    const remote = async (
      input: Parameters<NonNullable<Parameters<typeof runTrainCi>[1]['remote']>>[0],
    ) => {
      expect(input).toMatchObject({
        host: 'ci-mac',
        sha: a,
        args: pending,
        base: a,
        detach: true,
        train: true,
        maxWait: 180,
      });
      return new Promise<number>((resolve) => {
        finish = resolve;
      });
    };
    const run = runTrainCi(
      {
        host: 'ci-mac',
        candidate: a,
        targets: pending,
        maxWait: 180,
        attempt: 'attempt',
        required,
      },
      {
        remote,
        wait: async () => 0,
        local: () => {
          throw new Error('unexpected local CI');
        },
        log: () => {},
      },
    ).then((code) => {
      completed = true;
      return code;
    });
    await Promise.resolve();
    expect(completed).toBe(false);
    finish?.(0);
    expect(await run).toBe(0);
  });

  it('falls back for unset/unavailable/slow-start remotes, not accepted failures or overlaps', async () => {
    for (const host of [undefined, 'unreachable', 'slow-start']) {
      const log: string[] = [];
      let local = 0;
      expect(
        await runTrainCi(
          { host, candidate: a, targets: ['all'], maxWait: 180, attempt: 'attempt', required },
          {
            remote: async () => null,
            local: () => {
              local++;
              return 0;
            },
            log: (message) => log.push(message),
          },
        ),
      ).toBe(0);
      expect(local).toBe(1);
      expect(log.join(' ')).toContain('falling back to this Mac');
    }
    for (const code of [1, 2, 75]) {
      expect(
        await runTrainCi(
          {
            host: 'ci-mac',
            candidate: a,
            targets: ['all'],
            maxWait: 180,
            attempt: 'attempt',
            required,
          },
          {
            remote: async () => code,
            local: () => {
              throw new Error('must not fall back');
            },
            log: () => {},
          },
        ),
      ).toBe(code);
    }
  });

  it('keeps waiting through SSH loss and status outages, then releases on reconnect', async () => {
    const delays: number[] = [];
    let polls = 0;
    let released = false;
    const code = await waitForTrain(
      { host: 'ci-mac', candidate: a, attempt: 'attempt', required },
      {
        statuses: () => {
          polls++;
          if (polls === 2) throw new Error('offline after sleep');
          return { states: statuses(required.map((c) => [c, polls >= 4 ? 'success' : 'pending'])) };
        },
        probe: () => null,
        sleep: async (ms) => {
          delays.push(ms);
          expect(released).toBe(false);
        },
        log: () => {},
      },
    );
    if (code === 0) released = true;
    expect(released).toBe(true);
    expect(delays).toEqual([30_000, 60_000, 60_000]);
    expect(polls).toBe(4);
  });

  it('caps polling at the queue budget plus six hours, including status outages', async () => {
    let now = 0;
    const notices: string[] = [];
    const code = await waitForTrain(
      { host: 'ci-mac', candidate: a, attempt: 'attempt', required, maxWait: 2 },
      {
        now: () => now,
        statuses: () => {
          throw new Error('offline');
        },
        probe: () => null,
        sleep: async (ms) => {
          now += ms;
        },
        notification: (message) => notices.push(message),
        log: () => {},
      },
    );
    expect(code).toBe(TRAIN_WAIT_TIMEOUT);
    expect(now).toBe((2 + 6 * 60) * 60_000);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('keeping candidate');
  });

  it('rechecks GitHub when the last status lands between polling and the completion receipt', async () => {
    let polls = 0;
    const code = await waitForTrain(
      { host: 'ci-mac', candidate: a, attempt: 'attempt', required },
      {
        statuses: () => ({
          states: statuses(required.map((c) => [c, polls ? 'success' : 'pending'])),
        }),
        probe: () => {
          polls++;
          return { active: false, receipt: { phase: 'finished', code: 0 } };
        },
        sleep: async () => {},
      },
    );
    expect(code).toBe(0);
    expect(polls).toBe(1);
  });

  it('a finished zero receipt with incomplete statuses fails instead of polling forever', async () => {
    expect(
      await waitForTrain(
        { host: 'ci-mac', candidate: a, attempt: 'attempt', required },
        {
          statuses: () => ({ states: statuses([[required[0], 'success']]) }),
          probe: () => ({ active: false, receipt: { phase: 'finished', code: 0 } }),
          sleep: async () => {
            throw new Error('must not keep waiting');
          },
        },
      ),
    ).toBe(1);
  });

  it('a failed status ends the wait without release even if SSH is unreachable', async () => {
    const code = await waitForTrain(
      { host: 'ci-mac', candidate: a, attempt: 'attempt', required },
      {
        statuses: () => ({
          states: statuses([
            [required[0], 'pending'],
            [required[1], 'failure'],
          ]),
        }),
        probe: () => {
          throw new Error('status failure must end the wait');
        },
        sleep: async () => {
          throw new Error('must not keep waiting');
        },
      },
    );
    expect(code).toBe(1);
  });

  it('retry ignores the previous failure while queued, but honours the new result', async () => {
    let polls = 0;
    expect(
      await waitForTrain(
        {
          host: 'ci-mac',
          candidate: a,
          attempt: 'retry',
          required,
          baseline: statuses([[required[0], 'failure']]),
        },
        {
          statuses: () => ({ states: statuses([[required[0], 'failure']]) }),
          probe: () =>
            ++polls === 1
              ? { active: true, receipt: { phase: 'queued' } }
              : { active: false, receipt: { phase: 'finished', code: 1 } },
          sleep: async () => {},
        },
      ),
    ).toBe(1);
    expect(polls).toBe(2);
  });

  it('a retry sees a new failed status even when it missed pending and SSH is offline', async () => {
    expect(
      await waitForTrain(
        {
          host: 'ci-mac',
          candidate: a,
          attempt: 'retry',
          required,
          baseline: statuses([[required[0], 'failure']]),
          baselineIds: new Map([[required[0], 1]]),
        },
        {
          statuses: () => ({
            states: statuses([[required[0], 'failure']]),
            ids: new Map([[required[0], 2]]),
          }),
          probe: () => {
            throw new Error('the new status must end the wait without SSH');
          },
        },
      ),
    ).toBe(1);
  });

  it('a detached queue timeout skips without release', async () => {
    expect(
      await waitForTrain(
        { host: 'ci-mac', candidate: a, attempt: 'attempt', required },
        {
          statuses: () => ({ states: statuses([]) }),
          probe: () => ({ active: false, receipt: { phase: 'finished', code: 75 } }),
        },
      ),
    ).toBe(75);
  });

  it('publishes a pending release once CI passes, deploying it only when Fly runs something older', () => {
    const green = statuses(required.map((c) => [c, 'success']));
    const pending = { version: '0.2.0', commit: a };
    // Fly already runs the release commit: tag and publish, deploy nothing.
    expect(
      decide({ candidate: a, deployed: a, pending, statuses: green, required, retry: false }),
    ).toMatchObject({ action: 'release', publish: true, deploy: false });
    // Fly runs a newer main: the same, rather than rolling it back.
    expect(
      decide({
        candidate: a,
        deployed: b,
        deployedIsNewer: true,
        pending,
        statuses: green,
        required,
        retry: false,
      }),
    ).toMatchObject({ action: 'release', publish: true, deploy: false });
    // Fly runs an older main: CI first, then publish and deploy.
    const ci = decide({
      candidate: a,
      deployed: b,
      pending,
      statuses: statuses([]),
      required,
      retry: false,
    });
    expect(ci).toMatchObject({ action: 'ci', publish: true, deploy: true });
    expect(ci.why).toContain('v0.2.0');
  });

  it('parses its options and refuses a bad schedule', () => {
    expect(parseArgs([]).at).toEqual(['09:00', '13:00', '17:00', '21:00']);
    expect(parseArgs(['--at', '08:30,20:00']).at).toEqual(['08:30', '20:00']);
    expect(parseArgs(['--no-release', '--retry', '--dry-run'])).toMatchObject({
      release: false,
      retry: true,
      dryRun: true,
    });
    expect(parseArgs([]).maxWait).toBe(180);
    expect(parseArgs(['--max-wait', '0']).maxWait).toBe(0);
    for (const bad of [['--at', '25:00'], ['--at', ''], ['--sometimes'], ['--max-wait', 'soon']])
      expect(() => parseArgs(bad)).toThrow();
    expect(parseArgs([]).evidence).toBe('due');
    expect(parseArgs(['--evidence']).evidence).toBe('now');
    expect(parseArgs(['--no-evidence']).evidence).toBe('never');
  });

  it('runs the evidence proofs every four weeks, by when they were last tried', () => {
    const now = new Date();
    const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000);
    expect(EVIDENCE_EVERY_DAYS).toBe(28);
    expect(evidenceDue({ mode: 'due', lastAttempt: null, now })).toBe(true);
    expect(evidenceDue({ mode: 'due', lastAttempt: new Date('garbage'), now })).toBe(true);
    expect(evidenceDue({ mode: 'due', lastAttempt: daysAgo(27), now })).toBe(false);
    expect(evidenceDue({ mode: 'due', lastAttempt: daysAgo(28), now })).toBe(true);
    expect(evidenceDue({ mode: 'now', lastAttempt: daysAgo(1), now })).toBe(true);
    expect(evidenceDue({ mode: 'never', lastAttempt: null, now })).toBe(false);
  });

  it('schedules launchd from the train worktree at each time, with the shell PATH', () => {
    const plist = launchdPlist({
      node: '/opt/homebrew/bin/node',
      script: '/Users/x/.ocmgr/release-train/scripts/release-train.mjs',
      workingDirectory: '/Users/x/.ocmgr/release-train',
      path: '/opt/homebrew/bin:/usr/bin',
      times: ['09:00', '21:30'],
      remote: 'ci-mac',
      internal: '/Users/x/custom & private/internal',
      log: '/Users/x/Library/Logs/ocmgr-release-train.log',
    });
    expect(plist).toContain('<string>com.ocmgr.release-train</string>');
    expect(plist).toContain(
      '<key>OCMGR_INTERNAL_DIR</key><string>/Users/x/custom &amp; private/internal</string>',
    );
    expect(read('scripts/release-train.mjs')).toContain('internal: internalDir(),');
    expect(plist).toContain('<key>OCMGR_CI_REMOTE</key><string>ci-mac</string>');
    expect(plist).toContain(
      '<key>Hour</key><integer>9</integer><key>Minute</key><integer>0</integer>',
    );
    expect(plist).toContain(
      '<key>Hour</key><integer>21</integer><key>Minute</key><integer>30</integer>',
    );
    expect(plist).toContain('<string>/opt/homebrew/bin:/usr/bin</string>');
    expect(plist).toContain(
      '<key>OCMGR_TRAIN_DIR</key><string>/Users/x/.ocmgr/release-train</string>',
    );
    // A job with no type has its disk I/O throttled, which can time out the
    // file-scanning repository checks.
    expect(plist).toContain('<key>ProcessType</key><string>Interactive</string>');
    expect(plist).toContain('<key>LowPriorityIO</key><false/>');
    expect(plist).toContain('<key>LowPriorityBackgroundIO</key><false/>');
    expect(plist).not.toContain('OCMGR_RELEASE_IMAGE');
  });

  it('carries the release image repository into the schedule when one is set', () => {
    const plist = launchdPlist({
      node: '/opt/homebrew/bin/node',
      script: '/Users/x/.ocmgr/release-train/scripts/release-train.mjs',
      workingDirectory: '/Users/x/.ocmgr/release-train',
      path: '/usr/bin',
      times: ['09:00'],
      log: '/Users/x/Library/Logs/ocmgr-release-train.log',
      image: 'ghcr.io/ocmgr/datum',
    });
    expect(plist).toContain('<key>OCMGR_RELEASE_IMAGE</key><string>ghcr.io/ocmgr/datum</string>');
  });
});

/**
 * The bounded-work assertions ADR 0039 keeps out of the default suite run
 * only under `pnpm ci:local performance`: serially, with the flag, and
 * outside `all`, so nothing that gates a merge or a release waits on
 * them. The selection is vitest's path filters, so every suite that reads the
 * flag has to be matched by one of them.
 */
describe('pnpm ci:local performance', () => {
  const performance = JSON.parse(read('scripts/ci-performance.json')) as {
    projects: string[];
    filters: string[];
  };

  it('is documented in Working here as the pre-merge step for performance-sensitive work', () => {
    const working = read('AGENTS.md').split('## Working here')[1]?.split('\n## ')[0] ?? '';
    expect(working).toContain('Plan, buffer and timing bounds run only with');
    expect(working).toContain('DATABASE_PERFORMANCE_BENCHMARK=1');
    expect(working).toContain('pnpm ci:local performance');
  });

  it('runs serially with the flag, and is not part of all', () => {
    const source = read('scripts/ci-local.mjs');
    expect(source).toContain("maxWorkers: '1'");
    expect(source).toContain("DATABASE_PERFORMANCE_BENCHMARK: '1'");
    expect(source).toContain(
      "export const EXTRA_TARGETS = ['targeted', 'performance', 'evidence'];",
    );
    expect(source).toContain("export const TARGETS = ['check', 'zapier', ...SHARDS];");
  });

  it('keeps the event backlog index assertions', () => {
    expect(performance.projects).toContain('@ocmgr/events');
    expect(performance.filters).toContain('packages/events/test/backlog.test.ts');
    expect(read('packages/events/test/backlog.test.ts')).toContain(
      "process.env.DATABASE_PERFORMANCE_BENCHMARK === '1'",
    );
  });

  it('selects every benchmark-gated suite', () => {
    const filters = performance.filters;
    expect(filters).toContain('plans.test');
    // Every reader in the repository, not only the packages it selects: a
    // gated suite anywhere else, or a helper that reads the flag on a suite's
    // behalf, would otherwise leave this list stale and still pass.
    const readers = sourceFiles(['packages', 'apps', 'test']).filter(
      (path) =>
        path !== 'test/ci-gates.test.ts' && read(path).includes('DATABASE_PERFORMANCE_BENCHMARK'),
    );
    const selected = performance.projects.map((p) => p.replace(/\*$/, ''));
    expect(selected).toContain('@ocmgr/auth');
    const gated = readers.filter((path) => path.endsWith('.test.ts'));
    expect(gated.length).toBeGreaterThan(10);
    expect(readers.filter((path) => !path.endsWith('.test.ts'))).toEqual([]);
    for (const path of gated) {
      const pkg = path.match(/^(?:packages|apps)\/([^/]+)\//)?.[1];
      expect(
        pkg !== undefined && selected.includes(`@ocmgr/${pkg}`),
        `${path} reads DATABASE_PERFORMANCE_BENCHMARK outside the projects the target runs`,
      ).toBe(true);
      expect(
        filters.some((f) => path.includes(f)),
        `${path} reads DATABASE_PERFORMANCE_BENCHMARK and no filter selects it`,
      ).toBe(true);
    }
    // Planner bounds must not disappear from the benchmark tier merely
    // because somebody removes their benchmark flag.
    for (const name of [
      'activity-tag-display.test.ts',
      'co-membered-review.test.ts',
      'delivery-history-index.test.ts',
      'erased-activity-displays.test.ts',
      'erasure-creation-member-plan.test.ts',
      'erasure-derived-activity.test.ts',
      'erasure-event-lookup.test.ts',
      'erasure-hidden-surfaces.test.ts',
      'impact.test.ts',
      'inbound-erasure-plan.test.ts',
      'judgment-lookup.test.ts',
      'key-version.test.ts',
      'match-employer-sites.test.ts',
      'member-activity-scope.test.ts',
      'organisation-cleanup-performance.test.ts',
      'organisation-orphan-sweep.test.ts',
      'organisation-relation-plans.test.ts',
      'organisation-sink-candidate-plans.test.ts',
      'presence-write-plans.test.ts',
      'read-pagination-performance.test.ts',
      'search-hydration-plans.test.ts',
      'segment-membership.test.ts',
      'segment-scalar-activity-plans.test.ts',
      'segment-scalar-identity-plans.test.ts',
      'sink-receipt-plans.test.ts',
      'sink-receipt-retention-plans.test.ts',
      'default-reports.test.ts',
    ]) {
      const path = `packages/engine/test/${name}`;
      expect(read(path), `${path} must retain its benchmark tier`).toContain(
        'DATABASE_PERFORMANCE_BENCHMARK',
      );
      expect(
        filters.some((filter) => path.includes(filter)),
        `${path} must run in the benchmark tier`,
      ).toBe(true);
    }
  });

  /*
   * The sink-fence benchmark writes a measurement for comparison with an
   * earlier month's. It is written inside the checkout, where a local run
   * keeps it, never into `$TMPDIR`.
   */
  it('writes the sink-fence measurement inside the checkout', () => {
    const source = read('packages/engine/test/sink-fence-performance.test.ts');
    expect(source).toContain("'../../../docs/spike/sink-fence-performance.json'");
    expect(source).not.toContain('tmpdir()');
  });
});

describe('the evidence proofs (scripts/evidence)', () => {
  const scripts = ['image', 'restore', 'selfhost'].map((name) => ({
    name,
    source: read(`scripts/evidence/${name}.sh`),
  }));

  it('ports the image, restore and self-host runs, and not the Render check', () => {
    const ci = read('scripts/ci-local.mjs');
    for (const { name } of scripts) expect(ci).toContain(`proof('${name}'`);
    expect(ci).toContain('...EVIDENCE_SCRIPTS');
    expect(() => read('scripts/evidence/deploy-check.sh')).toThrow();
  });

  it('reads nothing GitHub Actions used to provide', () => {
    for (const { name, source } of [
      ...scripts,
      { name: 'lib', source: read('scripts/evidence/lib.sh') },
    ])
      expect(source, name).not.toMatch(/GITHUB_|::add-mask::|::error::/);
    expect(read('scripts/restore-evidence.py')).not.toContain('GITHUB_');
  });

  it('never touches the checkout or a stack already running on the machine', () => {
    const selfhost = read('scripts/evidence/selfhost.sh');
    // A pristine export of HEAD, so deploy/.env is never the operator's own.
    expect(selfhost).toContain('git -C "$ROOT" archive --format=tar HEAD');
    expect(selfhost).toContain('docker compose -p "$PROJECT"');
    expect(selfhost).toContain('OCMGR_PORT=$PORT');
    expect(selfhost).not.toMatch(/\$ROOT\/deploy\/\.env/);
    for (const { name, source } of scripts.filter((s) => s.name !== 'selfhost'))
      for (const line of source
        .split('\n')
        .filter((l) => /^(NET|DB|S3|APP|AVATARS|BACKUPS)=/.test(l)))
        expect(line, name).toContain('$RUN_ID');
  });

  it('keeps the restore record allowlisted, whether or not the restore ran', () => {
    const restore = read('scripts/evidence/restore.sh');
    expect(restore).toMatch(
      /cleanup\(\) \{[\s\S]*restore-evidence\.py[\s\S]*\}\ntrap cleanup EXIT/,
    );
    expect(restore).toContain('VERIFY_OUTCOME=failure');
    expect(restore).toContain('VERIFY_OUTCOME=success');
  });
});

/** Execute the real driver with local command stand-ins; no network or release. */
describe('release train recovery after the Mac driver is gone', { timeout: 30_000 }, () => {
  const candidate = 'a'.repeat(40);
  const main = 'c'.repeat(40);
  const fixture = (
    mode:
      | 'pending-local'
      | 'overtaken'
      | 'green'
      | 'active'
      | 'offline'
      | 'failed'
      | 'reconnect'
      | 'incomplete'
      | 'deadline',
    options: {
      runs?: string[][];
      missingInternal?: boolean;
      failDeployOnce?: boolean;
      age?: number;
      unreachableTrains?: number;
      pending?: { version: string; commit: string };
      record?: Record<string, unknown>;
    } = {},
  ) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ocmgr-train-recover-')));
    const tree = join(dir, 'train');
    const events = join(dir, 'events');
    for (const path of ['scripts', 'bin', 'train/.git', 'train/scripts', 'internal/scripts', 'tmp'])
      mkdirSync(join(dir, path), { recursive: true });
    for (const script of ['release-train.mjs', 'ci-lock.mjs', 'release-internal.mjs'])
      copyFileSync(join(ROOT, 'scripts', script), join(dir, 'scripts', script));
    writeFileSync(
      join(dir, 'scripts/ci-local.mjs'),
      `export const TARGETS = ['check', 'unit']; export const contextFor = t => 'local / ' + t;`,
    );
    writeFileSync(
      join(dir, 'scripts/release-version.mjs'),
      `export const pendingRelease = () => (${JSON.stringify(options.pending ?? null)});`,
    );
    writeFileSync(
      join(dir, 'scripts/ci-remote.mjs'),
      `
import { writeFileSync } from 'node:fs';
export const remoteLoad = () => (${mode === 'offline' ? 'null' : JSON.stringify({ train: mode === 'active' })});
export const remoteTrainState = () => (${mode === 'offline' || mode === 'reconnect' || mode === 'deadline' ? 'null' : JSON.stringify({ active: mode === 'active', receipt: { phase: 'finished', code: mode === 'failed' ? 1 : 0 } })});
${
  mode === 'reconnect' || mode === 'deadline'
    ? `
const timer = globalThis.setTimeout;
let clock = Date.now();
if (${mode === 'deadline'}) Date.now = () => clock;
globalThis.setTimeout = (fn, ms, ...args) => { clock += ${mode === 'deadline'} ? 60 * 60_000 : ms; return timer(fn, 1, ...args); };
export const runRemote = () => 0; // launch accepted; SSH has closed
`
    : mode === 'incomplete'
      ? `export const runRemote = (input) => { writeFileSync(${JSON.stringify(join(dir, 'remote-run'))}, JSON.stringify(input)); return 0; };`
      : `export const runRemote = () => { throw new Error('must not rerun CI'); };`
}
`,
    );
    if (mode !== 'reconnect' && mode !== 'deadline' && mode !== 'pending-local')
      writeFileSync(
        `${tree}.candidate.json`,
        JSON.stringify(
          options.record ?? {
            candidate,
            host: 'ci-mac',
            attempt: 'accepted-before-restart',
            ...(options.age === undefined ? {} : { createdAt: Date.now() - options.age }),
            unreachableTrains: options.unreachableTrains ?? 0,
          },
        ),
      );
    const executable = (name: string, source: string) =>
      writeFileSync(join(dir, 'bin', name), `#!${process.execPath}\n${source}`, { mode: 0o755 });
    executable(
      'git',
      `
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(events)}, JSON.stringify(args) + '\\n');
if (process.cwd() === ${JSON.stringify(join(dir, 'internal'))}) {
  if (args[0] === 'fetch') process.exit(0);
  const r = (await import('node:child_process')).spawnSync(${JSON.stringify(execFileSync('which', ['git'], { encoding: 'utf8' }).trim())}, args, { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
if (args[0] === 'merge-base') process.exit(${mode === 'overtaken'} ? 0 : 1);
if (args[0] === 'rev-parse') console.log(args.includes('--git-common-dir') ? ${JSON.stringify(join(dir, '.git'))} : ${JSON.stringify(main)});
`,
    );
    executable(
      'gh',
      `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
if (process.argv[2] === 'repo') console.log('org/repo');
else {
  const file = ${JSON.stringify(join(dir, 'polls'))};
  const count = existsSync(file) ? Number(readFileSync(file, 'utf8')) + 1 : 1;
  writeFileSync(file, String(count));
  if (${mode === 'reconnect'} && count === 3) process.exit(1); // sleeping/offline
  const state = ${mode === 'reconnect'} ? (count >= 4 ? 'success' : 'pending') : ${JSON.stringify(mode === 'green' || mode === 'overtaken' ? 'success' : mode === 'failed' ? 'failure' : 'pending')};
  const completed = existsSync(${JSON.stringify(join(dir, 'remote-run'))}) || existsSync(${JSON.stringify(join(dir, 'local-run'))});
  console.log(JSON.stringify(completed ? ['check','unit'].map(t => ({ context: 'local / ' + t, state: 'success' })) : ${mode === 'incomplete'} ? [{ context: 'local / check', state: 'success' }] : ${mode === 'deadline'} || (${mode === 'reconnect'} && count === 1) ? [] : ['check','unit'].map(t => ({ context: 'local / ' + t, state }))));
}
`,
    );
    executable(
      'flyctl',
      `console.log(JSON.stringify([{ Labels: { 'org.opencontainers.image.revision': '${'b'.repeat(40)}' } }]));`,
    );
    executable('pnpm', 'process.exit(0);');
    executable('osascript', 'process.exit(0);');
    writeFileSync(
      join(dir, 'internal/scripts/release-local.mjs'),
      `import { existsSync, writeFileSync } from 'node:fs';
const first = !existsSync(${JSON.stringify(join(dir, 'released'))});
writeFileSync(${JSON.stringify(join(dir, 'released'))}, process.env.OCMGR_INTERNAL_SHA);
if (first && ${options.failDeployOnce ?? false}) process.exit(1);`,
    );
    const privateGit = (...args: string[]) =>
      execFileSync('git', args, { cwd: join(dir, 'internal'), encoding: 'utf8' }).trim();
    privateGit('init', '-q');
    privateGit('add', '.');
    privateGit(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'approved deployer',
    );
    const internalSha = privateGit('rev-parse', 'HEAD');
    privateGit('update-ref', 'refs/remotes/origin/main', internalSha);
    if (options.missingInternal) rmSync(join(dir, 'internal'), { recursive: true });
    writeFileSync(
      join(tree, 'scripts/release-version.mjs'),
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(join(dir, 'published'))}, process.argv.slice(2).join(' '));`,
    );
    writeFileSync(
      join(tree, 'scripts/ci-local.mjs'),
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(join(dir, 'local-run'))}, JSON.stringify(process.argv.slice(2)));`,
    );
    try {
      const results = (options.runs ?? [[]]).map((args, index) => {
        if (index && options.failDeployOnce) {
          writeFileSync(
            join(dir, 'internal/scripts/release-local.mjs'),
            "throw new Error('must not run later internal code');",
          );
          privateGit('add', '.');
          privateGit(
            '-c',
            'user.name=Test',
            '-c',
            'user.email=test@example.invalid',
            '-c',
            'commit.gpgsign=false',
            'commit',
            '-qm',
            'later internal',
          );
          privateGit('update-ref', 'refs/remotes/origin/main', 'HEAD');
        }
        const result = spawnSync(
          process.execPath,
          [join(dir, 'scripts/release-train.mjs'), '--no-evidence', ...args],
          {
            encoding: 'utf8',
            timeout: 20_000,
            env: {
              ...process.env,
              PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
              TMPDIR: join(dir, 'tmp'),
              OCMGR_TRAIN_DIR: tree,
              OCMGR_CI_REMOTE: mode === 'pending-local' ? '' : 'ci-mac',
            },
          },
        );
        return {
          ...result,
          internalSha,
          deployedInternal: existsSync(join(dir, 'released'))
            ? readFileSync(join(dir, 'released'), 'utf8')
            : null,
          released: existsSync(join(dir, 'released')),
          published: existsSync(join(dir, 'published'))
            ? readFileSync(join(dir, 'published'), 'utf8')
            : null,
          retained: existsSync(`${tree}.candidate.json`),
          saved: existsSync(`${tree}.candidate.json`)
            ? JSON.parse(readFileSync(`${tree}.candidate.json`, 'utf8'))
            : null,
          local: existsSync(join(dir, 'local-run'))
            ? JSON.parse(readFileSync(join(dir, 'local-run'), 'utf8'))
            : null,
          remote: existsSync(join(dir, 'remote-run'))
            ? JSON.parse(readFileSync(join(dir, 'remote-run'), 'utf8'))
            : null,
          events: existsSync(events) ? readFileSync(events, 'utf8') : '',
        };
      });
      return { ...results[results.length - 1], results };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('retains both SHAs after deployment failure and retries the approved internal revision', () => {
    const result = fixture('green', { failDeployOnce: true, runs: [[], ['--retry']] });
    expect(result.results[0]?.status).toBe(1);
    expect(result.results[0]?.saved).toMatchObject({ candidate, internalSha: result.internalSha });
    expect(result.status, result.stderr).toBe(0);
    expect(result.deployedInternal).toBe(result.internalSha);
  });

  it('retains the public candidate when the internal checkout is missing', () => {
    const result = fixture('green', { missingInternal: true });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('missing ocmgr-internal');
    expect(result.saved.candidate).toBe(candidate);
    expect(result.released).toBe(false);
  });

  it('driver releases after SSH drops mid-train and status reads reconnect', () => {
    const result = fixture('reconnect');
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('unreachable; detached CI may still be running; waiting');
    expect(result.stdout).toContain('cannot read statuses yet');
    expect(result.stdout).toContain('released main');
    expect(result.released).toBe(true);
    expect(result.retained).toBe(false);
  });

  it('next scheduled train releases the green accepted SHA without rerunning CI, even after main advances', () => {
    const result = fixture('green');
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.released).toBe(true);
    expect(result.retained).toBe(false);
    expect(result.events).toContain(JSON.stringify(['checkout', '-q', '--detach', candidate]));
    expect(result.events).not.toContain(JSON.stringify(['checkout', '-q', '--detach', main]));
  });

  it('publishes and deploys a green accepted SHA that is the pending release', () => {
    const result = fixture('green', { pending: { version: '0.1.0', commit: candidate } });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.published).toBe(`publish --commit ${candidate}`);
    expect(result.released).toBe(true);
    expect(result.stdout).toContain('released v0.1.0 to Fly test');
  });

  it('publishes without deploying when Fly already runs a descendant of the pending release', () => {
    const result = fixture('overtaken', { pending: { version: '0.1.0', commit: candidate } });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.published).toBe(`publish --commit ${candidate}`);
    expect(result.released).toBe(false);
    expect(result.retained).toBe(false);
  });

  it('moves on when a newer deploy overtakes a retained candidate that owes no publication', () => {
    const record = { candidate, release: null, image: '', publicationComplete: false };
    const result = fixture('overtaken', { record });
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Fly test already passed retained');
    expect(result.events).not.toContain(JSON.stringify(['checkout', '-q', '--detach', candidate]));
  });

  it('keeps a retained release that still owes publication when a newer deploy overtakes it', () => {
    const pending = { version: '0.1.0', commit: candidate };
    const record = { candidate, release: pending, image: '', publicationComplete: false };
    const result = fixture('overtaken', { record, pending });
    expect(result.stderr).toBe('');
    expect(result.stdout).not.toContain('Fly test already passed retained');
    expect(result.published).toContain('publish');
    expect(result.released).toBe(false);
  });

  it('can explicitly retry orphaned pending statuses on a local-only install', () => {
    const result = fixture('pending-local', { runs: [[], ['--retry']] });
    expect(result.results[0]?.local).toBeNull();
    expect(result.status).toBe(0);
    expect(result.local).toEqual(['all']);
    expect(result.released).toBe(true);
  });

  it('moves on to current main when Fly has already deployed a descendant of the retained SHA', () => {
    const result = fixture('overtaken');
    expect(result.status).toBe(0);
    expect(result.events).toContain(JSON.stringify(['checkout', '-q', '--detach', main]));
    expect(result.events).not.toContain(JSON.stringify(['checkout', '-q', '--detach', candidate]));
    expect(result.released).toBe(true);
    expect(result.retained).toBe(false);
  });

  it('skips overlap while a detached remote train is still active', () => {
    const result = fixture('active');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('previous train');
    expect(result.released).toBe(false);
    expect(result.retained).toBe(true);
    expect(result.events).not.toContain('checkout');
  });

  it('unreachable remote with pending statuses skips cleanly and retains the accepted SHA', () => {
    const result = fixture('offline');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('cannot be reached');
    expect(result.released).toBe(false);
    expect(result.retained).toBe(true);
  });

  it('finished zero with a missing status notifies failure and forgets the candidate', () => {
    const result = fixture('incomplete');
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('CI failed');
    expect(result.stdout).toContain('required statuses are not all green');
    expect(result.retained).toBe(false);
    expect(result.released).toBe(false);
  });

  it('--retry of finished zero reruns only missing targets on the accepted SHA', () => {
    const result = fixture('incomplete', { runs: [['--retry']] });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('CI failed');
    expect(result.remote).toMatchObject({ sha: candidate, args: ['unit'] });
    expect(result.retained).toBe(false);
    expect(result.released).toBe(true);
  });

  it('after forgetting incomplete CI, the next train decides on current main', () => {
    const result = fixture('incomplete', { runs: [[], []] });
    expect(result.results[0]?.status).toBe(1);
    expect(result.status).toBe(0);
    expect(result.remote).toMatchObject({ sha: main, args: ['unit'] });
    expect(result.released).toBe(true);
  });

  it('two consecutive unreachable trains persist the count then fall back locally on current main', () => {
    const result = fixture('offline', { runs: [[], []] });
    expect(result.results[0]?.saved).toMatchObject({ candidate, unreachableTrains: 1 });
    expect(result.results[0]?.saved.createdAt).toEqual(expect.any(Number));
    expect(result.results[0]?.local).toBeNull();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      'forgetting candidate and falling back to this Mac on current main',
    );
    expect(result.local).toEqual(['all']);
    expect(result.retained).toBe(false);
    expect(result.events).toContain(JSON.stringify(['checkout', '-q', '--detach', main]));
    expect(result.events).not.toContain(JSON.stringify(['checkout', '-q', '--detach', candidate]));
    expect(result.released).toBe(true);
  });

  it('a candidate older than six hours falls back on the first unreachable train', () => {
    const result = fixture('offline', { age: 6 * 60 * 60_000 });
    expect(result.status).toBe(0);
    expect(result.local).toEqual(['all']);
    expect(result.retained).toBe(false);
  });

  it('a reachable active train resets consecutive unreachable observations', () => {
    const result = fixture('active', { unreachableTrains: 1 });
    expect(result.saved.unreachableTrains).toBe(0);
    expect(result.local).toBeNull();
    expect(result.status).toBe(0);
  });

  it('dry runs do not persist unreachable observations or clear old candidates', () => {
    for (const age of [0, 7 * 60 * 60_000]) {
      const result = fixture('offline', { age, runs: [['--dry-run']] });
      expect(result.status).toBe(0);
      expect(result.saved.unreachableTrains).toBe(0);
      expect(result.local).toBeNull();
    }
  });

  it('polling deadline exits non-zero with notification and keeps the candidate', () => {
    const result = fixture('deadline');
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('CI wait deadline exceeded');
    expect(result.saved).toMatchObject({ candidate: main, host: 'ci-mac', unreachableTrains: 0 });
    expect(result.saved.createdAt).toEqual(expect.any(Number));
    expect(result.local).toBeNull();
    expect(result.released).toBe(false);
  });

  it('a failed detached result is reported without release', () => {
    const result = fixture('failed');
    expect(result.status).toBe(1);
    expect(result.released).toBe(false);
    expect(result.retained).toBe(false);
  });
});
