/** Run the role-declaration floor against a renamed constant, without changing source files. */
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { read } from './workspace.js';

const source = read('test/db-roles.test.ts');
const ast = ts.createSourceFile('db-roles.test.ts', source, ts.ScriptTarget.Latest, true);
let floor = '';
function visit(node: ts.Node) {
  if (
    ts.isCallExpression(node) &&
    node.expression.getText(ast) === 'it' &&
    node.arguments[0]?.getText(ast).includes('are all declared')
  )
    floor = node.getText(ast);
  ts.forEachChild(node, visit);
}
visit(ast);

it('allows the declaration floor to follow a renamed backup role', () => {
  expect(floor).not.toBe('');
  const declarations = read('packages/db/src/tenant.ts') + read('packages/db/src/migrate.ts');
  const roles = new Map(
    [...declarations.matchAll(/^export const (\w+_ROLE) = '(ocmgr_\w+)';$/gm)].map((m) => [
      m[1],
      m[2],
    ]),
  );
  roles.set('BACKUP_ROLE', 'ocmgr_archive');
  runInNewContext(ts.transpile(floor, { target: ts.ScriptTarget.ES2022 }), {
    expect,
    roles,
    it: (_name: string, run: () => void) => run(),
  });
});
