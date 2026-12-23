/**
 * Pointing at something never changes its size (DESIGN.md, "Buttons").
 * Bolder or larger words are wider, so a button that goes bold under the
 * pointer moves everything beside it. Hover changes colour, background or
 * shadow. Bold marks what is selected.
 *
 * This reads stylesheets and Tailwind classes. It does not see inline styles,
 * hover handled in code, or class names put together at run time.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const src = join(dirname(fileURLToPath(import.meta.url)), '../src');
const read = (extension: RegExp) =>
  readdirSync(src, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && extension.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => ({ path: relative(src, path), text: readFileSync(path, 'utf8') }));

const SIZE =
  /^(?:font(?!-variant|-feature)|letter-spacing|line-height|text-transform|padding|margin|gap|width|height|min-|max-|border(?:-(?:top|right|bottom|left))?(?:-width)?$)/;

/** Selectors that need `:hover`, leaving out any listed without it as well. */
function hovered(prelude: string): string[] {
  const selectors = prelude.split(',').map((s) => s.trim());
  return selectors.filter(
    (s) => s.includes(':hover') && !selectors.includes(s.replaceAll(':hover', '')),
  );
}

/** Rules for `:hover`, and rules nested in one, that change size. */
function growing(css: string): string[] {
  const found: string[] = [];
  const open: { prelude: string; lines: string[] }[] = [];
  let text = '';
  for (const char of css.replace(/\/\*[\s\S]*?\*\//g, '')) {
    if (char === '{') open.push({ prelude: text.trim(), lines: [] });
    else if (char === ';' || char === '}') open.at(-1)?.lines.push(text.trim());
    else {
      text += char;
      continue;
    }
    text = '';
    if (char !== '}') continue;
    const path = open.map(({ prelude }) => prelude).filter((prelude) => !prelude.startsWith('@'));
    const sized = open.pop()?.lines.filter((line) => SIZE.test(line.split(':')[0]?.trim() ?? ''));
    if (sized?.length && path.some((prelude) => hovered(prelude).length))
      found.push(`${path.join(' ')} {${sized.join('; ')}}`);
  }
  return found;
}

it('finds a hover rule that changes size', () => {
  expect(growing('.a:hover { color: red; font-weight: 600 }')).toHaveLength(1);
  expect(growing('@media (x) { .a:hover { padding: 2px } }')).toHaveLength(1);
  expect(growing('.a:hover { color: red; border-color: red }')).toEqual([]);
  expect(growing('.a:hover { & span { font-weight: 600 } }')).toHaveLength(1);
  expect(growing('.a { &:hover { font-weight: 600; & b { color: red } } }')).toHaveLength(1);
  expect(growing('.a { font-weight: 600; &:hover { color: red } }')).toEqual([]);
  // What is selected is bold with or without the pointer on it.
  expect(growing('.on, .on:hover { font-weight: 600 }')).toEqual([]);
});

it('changes no size on hover in a stylesheet', () => {
  expect(
    read(/\.css$/).flatMap(({ path, text }) => growing(text).map((r) => `${path}: ${r}`)),
  ).toEqual([]);
});

it('changes no size on hover in a class name', () => {
  const sizes = read(/\.css$/).flatMap(({ text }) =>
    Array.from(text.matchAll(/--text-([a-z][a-z-]*[a-z])\s*:/g), ([, name]) => name),
  );
  expect(sizes).toContain('base');
  const grows = new RegExp(
    `\\bhover(?:/[\\w-]+)?:(?:\\[(?:font|padding|margin|width|height|letter-spacing)|font-|tracking-|leading-|text-(?:${sizes.join('|')})\\b|[pmhw][xytrbl]?-|min-|max-|gap-|size-|border(?:-[xytrbl])?(?:-\\d|[\\s"'\`]))[^\\s"'\`]*`,
    'g',
  );
  for (const name of ['group-hover:font-semibold', 'hover:text-base', 'hover:[font-weight:600]'])
    expect(name.match(grows)).toHaveLength(1);
  expect('hover:text-ink hover:border-rule hover:[color:red]').not.toMatch(grows);
  expect(
    read(/\.tsx?$/).flatMap(({ path, text }) =>
      Array.from(text.matchAll(grows), ([found]) => `${path}: ${found}`),
    ),
  ).toEqual([]);
});
