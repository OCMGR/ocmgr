/**
 * Screens load on demand, and a stylesheet loads only with a module that
 * imports it. A component that uses `.settings-layout` without importing
 * `plumbing-mobile.css` looks right only after somebody has opened Settings. So a file that uses a
 * class imports the stylesheet that styles it.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const src = join(dirname(fileURLToPath(import.meta.url)), '../src');

const files = readdirSync(src, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name));

/** The class each selector starts from: `.settings-layout` for `.settings-layout nav`. */
function rootClasses(css: string): Set<string> {
  const preludes = css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{};]+)\{/g);
  return new Set(
    Array.from(preludes, ([, prelude = '']) => prelude.trim())
      .filter((prelude) => !prelude.startsWith('@'))
      .flatMap((prelude) => prelude.split(','))
      .flatMap((selector) => /^\s*[a-z]*\.([\w-]+)/.exec(selector)?.[1] ?? []),
  );
}

/** Every class named in a `className`, including inside `cx(…)` and conditions. */
function usedClasses(tsx: string): Set<string> {
  const used = new Set<string>();
  for (const match of tsx.matchAll(/className=/g)) {
    const start = match.index + match[0].length;
    let end = start + 1;
    if (tsx[start] === '{') {
      for (let depth = 1; depth > 0 && end < tsx.length; end++) {
        if (tsx[end] === '{') depth++;
        else if (tsx[end] === '}') depth--;
      }
    } else end = tsx.indexOf('"', end) + 1;
    for (const [, , text = ''] of tsx.slice(start, end).matchAll(/(["'`])([\s\S]*?)\1/g))
      for (const name of text.split(/[\s${}'"?:]+/)) used.add(name);
  }
  return used;
}

const sheets = files
  .filter((path) => path.startsWith(join(src, 'screens')) && path.endsWith('.css'))
  // CSS modules name their own classes, and the API serves demo.css by itself.
  .filter((path) => !path.endsWith('.module.css') && !path.endsWith('demo.css'))
  .map((path) => ({ path, classes: rootClasses(readFileSync(path, 'utf8')) }));

it('imports the stylesheet for every class a screen uses', () => {
  // Neither side of the comparison may go empty and pass on nothing.
  const sheet = sheets.find(({ path }) => path.endsWith('plumbing-mobile.css'));
  expect(sheet?.classes).toContain('settings-layout');
  const components = files.filter((path) => path.endsWith('.tsx'));
  expect(components).not.toEqual([]);
  const settings = components.find((path) => path.endsWith('settings/screen.tsx'));
  expect(settings).toBeDefined();
  expect(usedClasses(readFileSync(settings as string, 'utf8'))).toContain('settings-layout');
  const missing = components.flatMap((path) => {
    const text = readFileSync(path, 'utf8');
    const used = usedClasses(text);
    const imported = Array.from(text.matchAll(/^import '(.+\.css)';/gm), ([, sheet = '']) =>
      resolve(dirname(path), sheet),
    );
    return sheets
      .filter((sheet) => !imported.includes(sheet.path))
      .flatMap((sheet) => {
        const names = [...sheet.classes].filter((name) => used.has(name));
        return names.length
          ? [`${relative(src, path)}: ${names.join(', ')} (${relative(src, sheet.path)})`]
          : [];
      });
  });
  expect(missing).toEqual([]);
});
