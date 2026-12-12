/**
 * Nothing in `src/api` is exported for nobody.
 *
 * A query hook has no compile-time consumer requirement, so an unused one
 * can type-check, lint and ship. This reads the source rather than the
 * bundle to find exports without consumers. A hook belongs in the commit
 * that adds its screen.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = join(dirname(fileURLToPath(import.meta.url)), '../src');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe('src/api/queries', () => {
  it('exports no hook that nothing renders', () => {
    const queries = sources(join(src, 'api/queries'));
    const definitions = queries.map((file) => readFileSync(file, 'utf8')).join('\n');
    const exported = [...definitions.matchAll(/^export function (use\w+)/gm)].map(
      (m) => m[1] as string,
    );
    expect(exported.length).toBeGreaterThan(20);
    const elsewhere = sources(src)
      .filter((file) => !queries.includes(file))
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n');
    const dead = exported.filter((name) => !new RegExp(`\\b${name}\\b`).test(elsewhere));
    expect(dead).toEqual([]);
  });
});
