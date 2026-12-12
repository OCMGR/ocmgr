/**
 * No screen declares a binding over a browser global.
 *
 * `const window = …` inside a component is legal and type-checks, but it
 * shadows the browser's `window` throughout the body. A later
 * `window.matchMedia`, `window.location` or `window.open` would reach the
 * local value, causing a runtime failure far from its declaration.
 *
 * The list is deliberately short: globals a local would not sensibly be
 * named after. `name`, `status`, `top`, `event` and `length` are ordinary
 * names for ordinary values.
 *
 * `location` and `history` are also TanStack Router's own names. Browser
 * uses qualify them with `window`, `globalThis` or an explicitly opened
 * window, so local bindings cannot shadow those accesses. The listed
 * globals are reached bare instead.
 *
 * The second test asserts that distinction: a bare `location.assign(…)`
 * would make a local `location` in the same scope a trap the first test
 * cannot detect.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(web, 'src');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const GLOBALS = ['window', 'document', 'navigator', 'localStorage', 'sessionStorage', 'fetch'];

it('never declares a local over a browser global', () => {
  const declaration = new RegExp(`\\b(?:const|let|var|function)\\s+(?:${GLOBALS.join('|')})\\b`);
  const shadowing = sources(src).filter((file) => {
    // Comments may name the trap; code may not.
    const code = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    return declaration.test(code);
  });
  expect(shadowing.map((file) => relative(src, file))).toEqual([]);
});

/** Router-friendly names whose browser uses must have an explicit receiver. */
const REACHED_THROUGH_WINDOW = new Set(['location', 'history']);

it('reaches the browser’s location and history only through an explicit receiver', () => {
  const config = ts.readConfigFile(join(web, 'tsconfig.json'), ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, web);
  const program = ts.createProgram(sources(src), { ...options, noEmit: true });
  const checker = program.getTypeChecker();
  const throughReceiver = (node: ts.Identifier): boolean => {
    const parent = node.parent;
    if (!ts.isPropertyAccessExpression(parent) || parent.name !== node) return false;
    // The symbol check below already proves this is a browser property.
    // An opened Window (SSO's popup) has the same location property; its
    // explicit receiver is just as immune to a local `location` binding.
    return true;
  };
  const bare: string[] = [];
  let seen = 0;
  for (const file of program.getSourceFiles()) {
    if (!file.fileName.startsWith(src)) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && REACHED_THROUGH_WINDOW.has(node.text)) {
        // Only the browser's own: a local, a router value or a schema field of
        // the same name is declared somewhere that is not the default library.
        const declarations = checker.getSymbolAtLocation(node)?.declarations ?? [];
        const browser = declarations.some((d) =>
          program.isSourceFileDefaultLibrary(d.getSourceFile()),
        );
        if (browser) {
          seen += 1;
          if (!throughReceiver(node)) {
            const { line } = file.getLineAndCharacterOfPosition(node.getStart());
            bare.push(`${relative(src, file.fileName)}:${line + 1} ${node.text}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  // The scan found the browser's own at least once, so it is looking.
  expect(seen).toBeGreaterThan(0);
  expect(bare).toEqual([]);
}, 60_000);
