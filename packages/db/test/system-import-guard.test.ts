/**
 * `@ocmgr/db/system` is import-restricted (AGENTS.md rule 3). Biome's
 * `noRestrictedImports` enforces it at lint time; this test guards the guard:
 * the rule must exist, and no source outside the allowlist may import the
 * system handle — including by relative path.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
/** Directories (relative to the repo root) that may import the system pool. */
const ALLOWLIST = ['packages/db/', 'packages/cli/src/system/'];
const SKIP = new Set(['node_modules', 'dist', 'coverage', '.git']);

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else if (/\.(ts|tsx|mts|cts|js|mjs)$/.test(entry)) yield full;
  }
}

const IMPORT_RE =
  /from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g;

function importsSystem(source: string): boolean {
  for (const m of source.matchAll(IMPORT_RE)) {
    const spec = m[1] ?? m[2] ?? m[3] ?? '';
    if (spec === '@ocmgr/db/system' || /(^|\/)db\/(src|dist)\/system(\.js)?$/.test(spec)) {
      return true;
    }
  }
  return false;
}

describe('system pool import guard', () => {
  it('biome restricts @ocmgr/db/system', () => {
    const biome = JSON.parse(readFileSync(join(ROOT, 'biome.json'), 'utf8')) as {
      linter: {
        rules: {
          style: { noRestrictedImports?: { options?: { paths?: Record<string, unknown> } } };
        };
      };
    };
    const rule = biome.linter.rules.style.noRestrictedImports;
    expect(rule?.options?.paths?.['@ocmgr/db/system']).toBeDefined();
  });

  it('nothing outside the allowlist imports the system handle', () => {
    const offenders: string[] = [];
    for (const top of ['packages', 'apps']) {
      let dir: string;
      try {
        dir = join(ROOT, top);
        statSync(dir);
      } catch {
        continue;
      }
      for (const file of walk(dir)) {
        const rel = relative(ROOT, file);
        if (ALLOWLIST.some((a) => rel.startsWith(a))) continue;
        if (importsSystem(readFileSync(file, 'utf8'))) offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });
});
