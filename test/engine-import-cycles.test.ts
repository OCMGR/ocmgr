import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, test } from 'vitest';

// This ceiling only goes down. A new feature must not make existing modules
// depend on one another in both directions just to share a helper or an error.
const ENGINE_SCC_RATCHET = 1;
const root = fileURLToPath(new URL('../packages/engine/src/', import.meta.url));

function runtimeImports(source: string): string[] {
  const file = ts.createSourceFile('module.ts', source, ts.ScriptTarget.Latest, true);
  const imports: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (clause?.isTypeOnly) return;
      const bindings = clause?.namedBindings;
      if (
        !clause?.name &&
        bindings &&
        ts.isNamedImports(bindings) &&
        bindings.elements.length > 0 &&
        bindings.elements.every((element) => element.isTypeOnly)
      )
        return;
      if (ts.isStringLiteral(node.moduleSpecifier)) imports.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node)) {
      if (node.isTypeOnly) return;
      if (
        node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.every((element) => element.isTypeOnly)
      )
        return;
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier))
        imports.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const argument = node.arguments[0];
      if (argument && ts.isStringLiteral(argument)) imports.push(argument.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return imports;
}

function components(graph: Map<string, string[]>): string[][] {
  let next = 0;
  const indices = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const active = new Set<string>();
  const result: string[][] = [];
  function visit(node: string): void {
    const index = next++;
    indices.set(node, index);
    low.set(node, index);
    stack.push(node);
    active.add(node);
    for (const edge of graph.get(node) ?? []) {
      if (!indices.has(edge)) {
        visit(edge);
        low.set(node, Math.min(low.get(node) ?? index, low.get(edge) ?? index));
      } else if (active.has(edge)) {
        low.set(node, Math.min(low.get(node) ?? index, indices.get(edge) ?? index));
      }
    }
    if (low.get(node) !== index) return;
    const component: string[] = [];
    let member: string | undefined;
    do {
      member = stack.pop();
      if (member === undefined) throw new Error('SCC stack exhausted');
      active.delete(member);
      component.push(member);
    } while (member !== node);
    result.push(component.sort());
  }
  for (const node of graph.keys()) if (!indices.has(node)) visit(node);
  return result;
}

test('runtime scan excludes type-only edges and includes re-exports and dynamic imports', () => {
  expect(
    runtimeImports(`
    import type { A } from './a.js';
    import { type B } from './b.js';
    export type { C } from './c.js';
    export { type D } from './d.js';
    import { type E, f } from './e.js';
    export * from './f.js';
    const g = import('./g.js');
    import './h.js';
  `),
  ).toEqual(['./e.js', './f.js', './g.js', './h.js']);
  expect(
    components(
      new Map([
        ['a', ['b']],
        ['b', ['a', 'c']],
        ['c', []],
      ]),
    ),
  ).toEqual([['c'], ['a', 'b']]);
});

test('engine runtime import components stay within the downward ratchet', () => {
  const files = readdirSync(root, { recursive: true })
    .filter((file): file is string => typeof file === 'string' && file.endsWith('.ts'))
    .map((file) => resolve(root, file));
  const known = new Set(files);
  const graph = new Map(
    files.map((file) => [
      file,
      runtimeImports(readFileSync(file, 'utf8'))
        .filter((specifier) => specifier.startsWith('.'))
        .map((specifier) => resolve(dirname(file), specifier.replace(/\.js$/, '.ts')))
        .filter((target) => known.has(target)),
    ]),
  );
  const oversized = components(graph)
    .filter((component) => component.length > ENGINE_SCC_RATCHET)
    .map((component) => component.map((file) => file.slice(root.length)));
  expect(oversized).toEqual([]);
});
