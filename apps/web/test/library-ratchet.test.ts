/**
 * Screens draw from the library (DESIGN.md, "Everything from the library").
 *
 * Each pattern below has one component in `src/ui`. Screens still hold some
 * hand-built copies from before the component existed; this test counts
 * them and fails when the count rises. When a change moves a screen onto
 * the component, lower the ceiling in the same commit: the test also fails
 * when the count falls below it, so the ceiling never goes slack.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = join(dirname(fileURLToPath(import.meta.url)), '../src');

/** Pattern, the component that replaces it, and how many screens may still hold. */
const CEILINGS: { pattern: RegExp; use: string; ceiling: number }[] = [
  { pattern: /<select\b/g, use: 'Select (ui/Field.tsx)', ceiling: 103 },
  { pattern: /<table\b/g, use: 'Table (ui/Table.tsx)', ceiling: 11 },
  { pattern: /<details\b/g, use: 'Disclosure (ui/Disclosure.tsx)', ceiling: 28 },
  { pattern: /type=\{?["']checkbox["']\}?/g, use: 'Checkbox (ui/Checkbox.tsx)', ceiling: 49 },
  { pattern: /<textarea\b/g, use: 'Textarea (ui/Field.tsx)', ceiling: 15 },
  { pattern: /border-b-2/g, use: 'TabBar, Tab or tabClass (ui/Tabs.tsx)', ceiling: 2 },
];

function screens(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return relative(src, path) === 'ui' ? [] : screens(path);
    return entry.name.endsWith('.tsx') ? [path] : [];
  });
}

describe('everything from the library', () => {
  const files = screens(src).map((path) => ({
    path: relative(src, path),
    text: readFileSync(path, 'utf8'),
  }));

  for (const { pattern, use, ceiling } of CEILINGS) {
    it(`holds hand-built ${pattern.source} to ${ceiling} (use ${use})`, () => {
      const where = files.flatMap(({ path, text }) =>
        Array.from(text.matchAll(pattern), () => path),
      );
      expect(
        where.length,
        where.length > ceiling
          ? `New hand-built ${pattern.source}: use ${use}. Found in ${[...new Set(where)].join(', ')}`
          : `Fewer hand-built ${pattern.source} than the ceiling: lower it to ${where.length}`,
      ).toBe(ceiling);
    });
  }
});
