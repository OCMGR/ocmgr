/**
 * Pointing at something never changes its size (DESIGN.md, "Buttons").
 * Bolder or larger words are wider, so a button that goes bold under the
 * pointer moves everything beside it. Hover changes colour, background or
 * shadow. Bold marks what is selected.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const src = join(dirname(fileURLToPath(import.meta.url)), '../src');
const read = (extension: string) =>
  readdirSync(src, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(extension))
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => ({ path: relative(src, path), text: readFileSync(path, 'utf8') }));

const SIZE =
  /^(?:font(?!-variant|-feature)|letter-spacing|line-height|text-transform|padding|margin|gap|width|height|min-|max-|border(?:-(?:top|right|bottom|left))?(?:-width)?$)/;

/** Rules for `:hover` that change size, unless the same rule applies without it. */
function growing(css: string): string[] {
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{};]+)\{([^{}]*)\}/g);
  return Array.from(rules).flatMap(([, prelude = '', body = '']) => {
    const selectors = prelude.split(',').map((s) => s.trim());
    const hovered = selectors.filter(
      (s) => s.includes(':hover') && !selectors.includes(s.replaceAll(':hover', '')),
    );
    const sized = body.split(';').filter((line) => SIZE.test(line.split(':')[0]?.trim() ?? ''));
    return sized.length ? hovered.map((s) => `${s} {${sized.join(';').trim()}}`) : [];
  });
}

it('finds a hover rule that changes size', () => {
  expect(growing('.a:hover { color: red; font-weight: 600 }')).toHaveLength(1);
  expect(growing('@media (x) { .a:hover { padding: 2px } }')).toHaveLength(1);
  expect(growing('.a:hover { color: red; border-color: red }')).toEqual([]);
  // What is selected is bold with or without the pointer on it.
  expect(growing('.on, .on:hover { font-weight: 600 }')).toEqual([]);
});

it('changes no size on hover in a stylesheet', () => {
  expect(
    read('.css').flatMap(({ path, text }) => growing(text).map((r) => `${path}: ${r}`)),
  ).toEqual([]);
});

it('changes no size on hover in a class name', () => {
  const sizes = read('.css').flatMap(({ text }) =>
    Array.from(text.matchAll(/--text-([a-z][a-z-]*[a-z])\s*:/g), ([, name]) => name),
  );
  expect(sizes).toContain('base');
  const grows = new RegExp(
    `\\bhover(?:/[\\w-]+)?:(?:font-|tracking-|leading-|text-(?:${sizes.join('|')})\\b|[pmhw][xytrbl]?-|min-|max-|gap-|size-|border(?:-[xytrbl])?(?:-\\d|[\\s"'\`]))[^\\s"'\`]*`,
    'g',
  );
  expect('group-hover:font-semibold hover:text-base').toMatch(grows);
  expect(
    read('.tsx').flatMap(({ path, text }) =>
      Array.from(text.matchAll(grows), ([found]) => `${path}: ${found}`),
    ),
  ).toEqual([]);
});
