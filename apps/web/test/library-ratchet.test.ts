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
  { pattern: /<select\b/g, use: 'Select (ui/Field.tsx)', ceiling: 47 },
  { pattern: /<table\b/g, use: 'Table (ui/Table.tsx)', ceiling: 10 },
  { pattern: /<details\b/g, use: 'Disclosure (ui/Disclosure.tsx)', ceiling: 22 },
  { pattern: /type=\{?["']checkbox["']\}?/g, use: 'Checkbox (ui/Checkbox.tsx)', ceiling: 30 },
  { pattern: /type=\{?["']radio["']\}?/g, use: 'RadioCard (ui/RadioCard.tsx)', ceiling: 9 },
  { pattern: /<textarea\b/g, use: 'Textarea (ui/Field.tsx)', ceiling: 10 },
  {
    // A box to type in: every <input> whose tag doesn't name another kind.
    pattern: /<input\b(?!(?:[^>]|=>)*?type=\{?["'](?:checkbox|radio|file|hidden|range)["'])/g,
    use: 'TextInput or SearchInput (ui/Field.tsx)',
    ceiling: 94,
  },
  { pattern: /border-b-2/g, use: 'TabBar, Tab or tabClass (ui/Tabs.tsx)', ceiling: 2 },
  { pattern: /role="alert"/g, use: 'ErrorLine (ui/FormMessage.tsx) or LoadError', ceiling: 154 },
  { pattern: /role="switch"|SWITCH_TRACK\(/g, use: 'Switch (ui/Switch.tsx)', ceiling: 2 },
  { pattern: /navigator\.clipboard/g, use: 'CopyButton or useCopy (ui/Copy.tsx)', ceiling: 3 },
  { pattern: /\banimate-pulse\b/g, use: 'Skeleton (ui/Skeleton.tsx)', ceiling: 0 },
  { pattern: /\busePopover\(/g, use: 'Menu, MoreMenu or ActionMenu', ceiling: 2 },
  {
    pattern: /\bsize-(?:1\.5|2|\[7px\])[^"'`]*\brounded-full\b/g,
    use: 'StatusDot or ResultDot (ui/StatusDot.tsx)',
    ceiling: 5,
  },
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

  /*
   * `className` on these lands on a wrapper or beside the field's own classes,
   * so a border or a height there draws a second box around the first.
   */
  it('gives a library field a place and a width, never a look', () => {
    const look =
      /\b(?:rounded|border|bg|p|px|py|h|text)-(?!auto\b)[^\s"'`]+|inputClass|\{input\}|\(input\b/;
    const styled = files.flatMap(({ path, text }) =>
      Array.from(text.matchAll(/<(Select|TextInput|Textarea)\b[\s\S]*?(?<!=)>/g), ([tag]) => {
        const className = /className=(?:"([^"]*)"|\{([^}]*)\})/.exec(tag);
        const found = look.exec(className?.[1] ?? className?.[0] ?? '');
        return found && `${path}: ${found[0]}`;
      }).filter(Boolean),
    );
    expect(styled).toEqual([]);
  });
});
