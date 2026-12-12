import { spawnSync } from 'node:child_process';
/**
 * The tests that make sure the other tests run.
 *
 * `vitest.config.ts`'s `projects` list is a set of globs, and a glob that stops
 * matching does not fail — the project silently vanishes and its suites stop
 * being run in a green pipeline. A broad `packages/*` glob can match the bare
 * `packages/connectors` folder and run every connector's tests a second time
 * under a default project with no globalSetup; excluding `!packages/connectors`
 * can instead drop the whole subtree without a failure.
 *
 * So: every `vitest.config.ts` on disk must be matched by a glob in the list,
 * and every package that has tests must have a `vitest.config.ts`.
 */
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import config from '../vitest.config.js';
import { exists, ROOT, read, workspacePackages } from './workspace.js';

const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git', '.claude', '.fp']);

function walk(dir: string, out: string[], depth = 0): void {
  if (depth > 4) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out, depth + 1);
    else if (entry.name === 'vitest.config.ts') out.push(relative(ROOT, full));
  }
}

/** `a/*​/b.ts` → a regexp where `*` is "one path segment". */
function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*');
  return new RegExp(`^${escaped}$`);
}

const globs = (config.test?.projects ?? []) as string[];
const configFiles = (() => {
  const out: string[] = [];
  walk(ROOT, out);
  return out.sort();
})();

describe('vitest project resolution', () => {
  it('has a glob for every vitest.config.ts in the tree', () => {
    const unmatched = configFiles.filter(
      (file) => file !== 'vitest.config.ts' && !globs.some((g) => globToRegExp(g).test(file)),
    );
    expect(unmatched, 'add a glob to vitest.config.ts `projects` for these').toEqual([]);
  });

  it('resolves every config through Vitest itself, with each test in exactly one project', () => {
    // `list --filesOnly` resolves the actual project graph without global setup,
    // database checks, test imports or the CLI build.
    const listed = spawnSync(
      process.execPath,
      [join(ROOT, 'node_modules/vitest/vitest.mjs'), 'list', '--filesOnly', '--json'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
    );
    expect(listed.status, listed.stderr).toBe(0);
    const entries = JSON.parse(listed.stdout) as { file: string; projectName: string }[];
    expect(new Set(entries.map((entry) => entry.file)).size).toBe(entries.length);
    // Local CI shards must include each resolved project exactly once.
    // Unknown, duplicate and newly added projects all fail this comparison.
    const shards = JSON.parse(read('scripts/ci-shards.json')) as Record<string, string[]>;
    expect(Object.keys(shards).length).toBeGreaterThan(1);
    const selected = Object.values(shards).flat();
    expect(selected.sort()).toEqual([...new Set(entries.map((entry) => entry.projectName))].sort());

    for (const file of configFiles.filter((file) => file !== 'vitest.config.ts')) {
      const directory = file.slice(0, -'vitest.config.ts'.length);
      expect(
        entries.some((entry) => relative(ROOT, entry.file).startsWith(directory)),
        file,
      ).toBe(true);
    }
    for (const [suffix, name] of [
      ['packages/engine/test/routing-match.test.ts', '@ocmgr/engine (unit)'],
      ['packages/engine/test/avatar-image.test.ts', '@ocmgr/engine (unit)'],
      ['packages/db/test/enums.test.ts', '@ocmgr/db (unit)'],
    ] as const) {
      expect(entries.find((entry) => entry.file === join(ROOT, suffix))?.projectName).toBe(name);
    }
  }, 60_000);

  it('gives every package that has tests a vitest.config.ts', () => {
    const missing: string[] = [];
    for (const pkg of workspacePackages()) {
      let hasTests = false;
      try {
        hasTests = readdirSync(join(ROOT, pkg, 'test')).some((f) => f.includes('.test.'));
      } catch {
        continue;
      }
      if (!hasTests) continue;
      if (!exists(join(pkg, 'vitest.config.ts'))) missing.push(pkg);
    }
    expect(missing, 'these packages have tests that nothing runs').toEqual([]);
  });

  it('keeps passWithNoTests off', () => {
    // A project whose `include` stops matching is then a failure rather than a
    // green run of nothing.
    expect(config.test?.passWithNoTests).toBe(false);
  });
});
