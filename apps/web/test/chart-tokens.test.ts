/**
 * The generated charts (Vega in the browser, the server's SVG and PNG, the
 * style the MCP hands a client) draw with `@ocmgr/chart-theme`'s copy of the
 * app's tokens. This is what keeps that copy honest: change a colour, a font
 * stack, a radius or a text size in theme.css and not in
 * `packages/chart-theme/src/tokens.ts`, and the charts would quietly stop
 * matching the screens. Here they fail instead.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appColours, appFonts, appRadii, appText } from '@ocmgr/chart-theme';
import { expect, it } from 'vitest';

const src = join(dirname(fileURLToPath(import.meta.url)), '../src');
const theme = readFileSync(join(src, 'theme.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const light = theme.match(/@theme\s*\{([^}]+)\}/)?.[1] ?? '';
const dark =
  theme.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([^}]+)\}/)?.[1] ?? '';
const declared = (css: string) =>
  new Map(
    [...css.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1] ?? '', m[2]?.trim() ?? '']),
  );
const kebab = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

it('draws charts in the colours theme.css declares, in both schemes', () => {
  const base = declared(light);
  const schemes = { light: base, dark: new Map([...base, ...declared(dark)]) };
  for (const [scheme, tokens] of Object.entries(schemes))
    for (const [name, hex] of Object.entries(appColours[scheme as 'light' | 'dark']))
      expect(tokens.get(`color-${kebab(name)}`)?.toUpperCase(), `${scheme} ${name}`).toBe(hex);
});

it('names the same font stacks', () => {
  const tokens = declared(light);
  expect(tokens.get('font-sans')).toBe(appFonts.sans);
  expect(tokens.get('font-mono')).toBe(appFonts.mono);
});

it('uses the same radii and type sizes', () => {
  const tokens = declared(light);
  for (const [name, px] of Object.entries(appRadii))
    if (name !== 'xs') expect(tokens.get(`radius-${name}`), name).toBe(`${px}px`);
  for (const [name, px] of Object.entries(appText))
    expect(tokens.get(`text-${name}`), name).toBe(`${px}px`);
});
