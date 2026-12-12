/**
 * Guards the package's one rule: no I/O. Scans src/ for imports of Node
 * built-ins, network and filesystem globals, clocks, randomness and the host
 * locale. Tests may read files; the code under test may not.
 *
 * It walks the directory, so a file added later is covered without anyone
 * remembering to add it.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..', 'src');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

const BANNED: Array<[RegExp, string]> = [
  [/from\s+['"]node:/, 'node: built-in import'],
  [
    /from\s+['"](fs|path|os|http|https|net|child_process|crypto|worker_threads)['"]/,
    'Node built-in import',
  ],
  [/\bfetch\s*\(/, 'fetch()'],
  [/\bprocess\./, 'process.*'],
  [/\bDate\.now\s*\(/, 'Date.now()'],
  [/\bnew\s+Date\s*\(\s*\)/, 'new Date() (ambient clock)'],
  [/\bMath\.random\s*\(/, 'Math.random()'],
  [/\bconsole\./, 'console.*'],
  [/\brequire\s*\(/, 'require()'],
  // The locale surface. `compare.ts` exists because `localeCompare` reads the
  // host's ICU data, so two machines can order the same ids differently — the
  // same class of defect as a clock. The case-folding pair are the
  // locale-sensitive twins of `toLowerCase` /
  // `toUpperCase`, which are safe and are what the normalisers use.
  [/\.localeCompare\s*\(/, 'localeCompare() (host locale ordering)'],
  [/\.toLocale(?:Lower|Upper)Case\s*\(/, 'toLocale…Case() (host locale folding)'],
  [/\.toLocale(?:String|DateString|TimeString)\s*\(/, 'toLocale…String() (host locale format)'],
  [/\bIntl\./, 'Intl.*'],
];

describe('no-I/O invariant', () => {
  it('src/ imports nothing but zod and itself, and touches no clock, network, randomness or locale', () => {
    const files = walk(SRC);
    expect(files.length).toBeGreaterThan(5);
    const violations: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      const importRe = /^\s*(?:import|export)\b[^;]*?\bfrom\s+['"]([^'"]+)['"]/gm;
      for (const m of text.matchAll(importRe)) {
        const spec = m[1] as string;
        if (!spec.startsWith('.') && spec !== 'zod') violations.push(`${file}: import ${spec}`);
      }
      for (const [re, label] of BANNED) {
        if (re.test(text)) violations.push(`${file}: ${label}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
