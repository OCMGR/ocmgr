/** Unknown Tailwind colours silently emit no CSS. */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const src = join(dirname(fileURLToPath(import.meta.url)), '../src');
const theme = readFileSync(join(src, 'theme.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const light = theme.match(/@theme\s*\{([^}]+)\}/)?.[1] ?? '';
const dark =
  theme.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([^}]+)\}/)?.[1] ?? '';

function colours(css: string): Map<string, string> {
  return new Map(
    [...css.matchAll(/--color-([\w-]+)\s*:\s*([^;]+);/g)].map((m) => [
      m[1] ?? '',
      m[2]?.trim() ?? '',
    ]),
  );
}

// Only the built-in palette colour actually used by the app. Keywords do not
// need --color-* declarations; dark mode inherits any unoverridden base token.
const BUILTIN_COLOURS = new Set(['white']);
const KEYWORDS = new Set(['transparent', 'current', 'inherit']);
const NON_COLOUR: Record<string, RegExp> = {
  bg: /^(?:none|auto|cover|contain|fixed|local|scroll|clip-.+|origin-.+|repeat(?:-.+)?|no-repeat|(?:top|bottom|left|right|center)(?:-.+)?|(?:linear|radial|conic)(?:-.+)?)$/,
  text: /^(?:xs|sm|base|lg|xl|[2-9]xl|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip)$/,
  border: /^(?:[xytrblse]|collapse|separate|solid|dashed|dotted|double|hidden|none)$/,
  ring: /^inset$/,
  outline: /^(?:none|hidden|solid|dashed|dotted|double|offset-\d+)$/,
  decoration: /^(?:solid|double|dotted|dashed|wavy|auto|from-font)$/,
  divide: /^(?:[xy](?:-reverse)?|solid|dashed|dotted|double|none)$/,
  fill: /^none$/,
  stroke: /^none$/,
  shadow: /^(?:none|xs|sm|md|lg|xl|2xl|inner)$/,
};
const textSizes = new Set([...light.matchAll(/--text-([\w-]+)\s*:/g)].map((m) => m[1]));
const shadows = new Set([...theme.matchAll(/--shadow-([\w-]+)\s*:/g)].map((m) => m[1]));

function colourUtilities(text: string): { utility: string; token: string }[] {
  // Variants and opacity modifiers leave the underlying colour unchanged.
  // Arbitrary values ([...], (...)) are not named theme utilities and are skipped.
  const pattern =
    /(?:^|[\s:!])((bg|text|border(?:-[xytrblse])?|ring(?:-offset)?|outline|decoration|divide(?:-[xy])?|accent|caret|fill|stroke|shadow|from|via|to)-([\w-]+))(?=[/!\s]|$)/g;
  return [...text.matchAll(pattern)].flatMap((match) => {
    const utility = match[1] ?? '';
    const prefix = match[2] ?? '';
    const token = match[3] ?? '';
    const family = prefix.split('-')[0] ?? prefix;
    if (
      /^\d+(?:\.\d+)?$/.test(token) ||
      NON_COLOUR[family]?.test(token) ||
      (prefix === 'text' && textSizes.has(token)) ||
      (prefix === 'shadow' && shadows.has(token)) ||
      KEYWORDS.has(token) ||
      BUILTIN_COLOURS.has(token)
    )
      return [];
    return [{ utility, token }];
  });
}

function missing(text: string, base = colours(light), overrides = colours(dark)): string[] {
  const schemes = { light: base, dark: new Map([...base, ...overrides]) };
  return colourUtilities(text).flatMap(({ utility, token }) =>
    Object.entries(schemes).flatMap(([scheme, tokens]) => {
      const value = tokens.get(token);
      return value && !/^(?:initial|unset)$/.test(value)
        ? []
        : [`${utility}: --color-${token} is undefined in ${scheme} mode`];
    }),
  );
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sources(path) : /\.(tsx?|css)$/.test(entry.name) ? [path] : [];
  });
}

describe('theme colour utilities', () => {
  it('resolves every named utility in both schemes', () => {
    expect(colours(light).size).toBeGreaterThan(0);
    expect(colours(dark).size).toBeGreaterThan(0);
    const errors: string[] = [];
    for (const file of sources(src)) {
      const content = readFileSync(file, 'utf8');
      const check = (text: string) => {
        errors.push(...missing(text).map((error) => `${relative(src, file)}: ${error}`));
      };
      if (file.endsWith('.css')) {
        for (const match of content
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .matchAll(/@apply\s+([^;]+);/g)) {
          check(match[1] ?? '');
        }
      } else {
        // Parse literals rather than comments, CSS property names or prose in JSX.
        // Includes class constants, conditionals, cx() arguments and template parts.
        const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
        const visit = (node: ts.Node) => {
          if (
            ts.isStringLiteralLike(node) ||
            ts.isTemplateHead(node) ||
            ts.isTemplateMiddleOrTemplateTail(node)
          ) {
            check(node.text);
          }
          ts.forEachChild(node, visit);
        };
        visit(source);
      }
    }
    expect([...new Set(errors)]).toEqual([]);
  });

  it('catches missing tokens behind variants, directional prefixes and opacity', () => {
    for (const utility of [
      'bg-paper',
      'hover:text-paper/60',
      'dark:border-l-paper',
      'focus:ring-offset-paper/20',
      '[&:hover]:fill-paper',
      'caret-paper',
      'from-paper',
      'shadow-paper',
    ]) {
      expect(missing(utility)).toHaveLength(2);
    }
    expect(missing('bg-paper', new Map(), colours('--color-paper: black;'))).toEqual([
      'bg-paper: --color-paper is undefined in light mode',
    ]);
    expect(
      missing('bg-ground', colours('--color-ground: white;'), colours('--color-ground: initial;')),
    ).toEqual(['bg-ground: --color-ground is undefined in dark mode']);
  });

  it('accepts inherited colours, non-colour utilities, opacity and arbitrary values', () => {
    expect(
      missing(
        'bg-ground/80 text-on-accent border-rule/[.5] bg-white bg-transparent text-current border-inherit text-cell text-sm text-center border-b-2 ring-offset-2 outline-offset-2 shadow-sm bg-[var(--surface)] text-[13px] ring-(--ring) hover:bg-[#fff]',
      ),
    ).toEqual([]);
    expect(missing('bg-ground', colours('--color-ground: white;'), new Map())).toEqual([]);
  });
});
