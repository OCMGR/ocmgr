import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { ROOT } from './workspace.js';

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (['node_modules', 'dist', '.git', 'test', 'migrations'].includes(entry.name)) return [];
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sources(path) : /\.tsx?$/.test(path) ? [path] : [];
  });
}

it('confines every SDK publish to the timestamp-stamping helper', () => {
  const calls: string[] = [];
  for (const path of [...sources(join(ROOT, 'packages')), ...sources(join(ROOT, 'apps'))]) {
    const text = readFileSync(path, 'utf8');
    if (!/\bsdk\s*(?:\.|\[)/.test(text)) continue;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        if (
          (ts.isPropertyAccessExpression(callee) &&
            callee.expression.getText(source) === 'sdk' &&
            callee.name.text === 'publish') ||
          (ts.isElementAccessExpression(callee) &&
            callee.expression.getText(source) === 'sdk' &&
            callee.argumentExpression.getText(source).replace(/['"]/g, '') === 'publish')
        )
          calls.push(relative(ROOT, path));
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect(calls).toEqual(['packages/events/src/publish-stamp.ts']);
});
