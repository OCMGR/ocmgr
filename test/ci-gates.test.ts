/**
 * Where CI runs, and what it runs (ADR 0055).
 *
 * There is no CI on GitHub Actions: a workflow file would spend the
 * Actions budget. Pull requests merge on `pnpm ci:local` (targeted: the
 * packages a change touches and their dependents),
 * and maintainers run full CI on main before release.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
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
import { EXTRA_TARGETS, searchSeeds, TARGETS } from '../scripts/ci-local.mjs';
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
    expect(scripts['release:train']).toBeUndefined();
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
    for (const target of [
      'all',
      'check',
      'zapier',
      'targeted',
      'performance',
      'search',
      'evidence',
    ])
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

  it('selects live independently of full project selection', () => {
    const plugin = 'plugins/hermes/__init__.py';
    expect(run([plugin])).toMatchObject({ full: false, live: true, liveBecause: plugin });
    expect(run(['pnpm-lock.yaml'])).toMatchObject({ full: true, live: false, liveBecause: null });
    expect(run(['pnpm-lock.yaml', plugin])).toMatchObject({
      full: true,
      live: true,
      liveBecause: plugin,
    });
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
    expect(here(['apps/web/src/lib/filter-url.ts']).projects).toContain(
      '@ocmgr/repo (integration)',
    );
    // The matcher's core runs nearly everything, because nearly everything uses it.
    expect(here(['packages/core/src/index.ts']).projects.length).toBeGreaterThan(
      projects.length / 2,
    );
    // The CLI's tests read the setup guide.
    expect(here(['packages/mcp/resources/setup.md']).packages).toContain('@ocmgr/cli');
  });
});

/**
 * The seeded random tests run a few fixed seeds on every change. This target
 * gives them new seeds every day and more time, so every one that reads the
 * seeds has to be listed in it.
 */
describe('pnpm ci:local search', () => {
  const search = JSON.parse(read('scripts/ci-search.json')) as {
    filters: string[];
    orders: number;
    communities: number;
  };

  it('runs every test that takes its seeds from the environment', () => {
    const seeded = execFileSync(
      'git',
      ['grep', '-lE', 'process.env.(CONCURRENCY|NUMBERS)_SEEDS', '--', '*.test.ts'],
      { cwd: ROOT, encoding: 'utf8' },
    )
      .trim()
      .split('\n');
    expect([...search.filters].sort()).toEqual(seeded.sort());
  });

  it('never searches the same seeds on two days', () => {
    const today = searchSeeds(new Date('2027-01-01T23:59:59Z'));
    const tomorrow = searchSeeds(new Date('2027-01-02T00:00:00Z'));
    expect(tomorrow - today).toBeGreaterThan(Math.max(search.orders, search.communities));
    // Seeds are 32-bit numbers in the generator.
    expect(searchSeeds(new Date('2100-01-01T00:00:00Z'))).toBeLessThan(2 ** 31);
  });

  it('is documented in Working here', () => {
    const working = read('AGENTS.md').split('## Working here')[1]?.split('\n## ')[0] ?? '';
    expect(working).toContain('pnpm ci:local search');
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
    expect(EXTRA_TARGETS).toEqual(['targeted', 'performance', 'search', 'evidence', 'live']);
    expect(TARGETS).toEqual(['check', 'zapier', ...Object.keys(shards)]);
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

  it('keeps raw service logs out of the CI log, in files only the maintainer reads', () => {
    for (const { name, source } of scripts)
      for (const line of source.split('\n').filter((l) => /\blogs\b/.test(l) && !/^\s*#/.test(l)))
        expect(line.trim(), name).toMatch(/^keep_output /);
    expect(read('scripts/evidence/lib.sh')).toContain('umask 077');
  });

  it('reports failed self-host checks without printing diagnostic values', () => {
    const report = (input: string) =>
      spawnSync(process.execPath, [join(ROOT, 'scripts/evidence/doctor-report.mjs')], {
        input,
        encoding: 'utf8',
      });
    const required = ['postgres', 'db_password', 'extensions', 'migrations', 'app_role', 'rls'].map(
      (name) => ({ name, status: 'ok', detail: 'private-marker' }),
    );
    const healthy = report(JSON.stringify({ checks: required }));
    expect(healthy.status).toBe(0);
    expect(healthy.stderr).not.toContain('private-marker');
    const failed = report(
      JSON.stringify({
        checks: [...required, { name: 'public_url', status: 'failed', detail: 'private-marker' }],
      }),
    );
    expect(failed.status).toBe(1);
    expect(failed.stderr).toMatch(/failed\s+public_url/);
    expect(failed.stderr).not.toContain('private-marker');
    const incomplete = report(JSON.stringify({ checks: required.slice(0, -1) }));
    expect(incomplete.status).toBe(1);
    expect(incomplete.stderr).toContain('rls');
    const malformed = report('private-marker');
    expect(malformed.status).toBe(1);
    expect(malformed.stderr).not.toContain('private-marker');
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
