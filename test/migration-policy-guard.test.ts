/** Exercise the policy assertion without importing the database harness. */
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { read } from './workspace.js';

const source = read('packages/db/test/migrations.test.ts');
const ast = ts.createSourceFile('migrations.test.ts', source, ts.ScriptTarget.Latest, true);
let declaration = '';
let assertion = '';
let gated = false;
function visit(node: ts.Node) {
  if (
    ts.isVariableStatement(node) &&
    node.declarationList.declarations.some((d) => d.name.getText(ast) === 'WIDE_POLICIES')
  ) {
    declaration = node.getText(ast);
  }
  if (
    ts.isCallExpression(node) &&
    node.expression.getText(ast) === 'it' &&
    node.arguments[0]?.getText(ast).includes('widens the tenant boundary')
  ) {
    assertion = node.getText(ast);
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (ts.isCallExpression(parent) && parent.expression.getText(ast).includes('skipIf'))
        gated = true;
    }
  }
  ts.forEachChild(node, visit);
}
visit(ast);

function check(mutation = '') {
  expect(declaration).not.toBe('');
  expect(assertion).not.toBe('');
  runInNewContext(
    ts.transpile(`${declaration}\n${mutation}\n${assertion}`, { target: ts.ScriptTarget.ES2022 }),
    {
      expect,
      it: (_name: string, run: () => void) => run(),
    },
  );
}

it('registers the database-free policy assertion outside the database skip gate', () => {
  expect(assertion).not.toBe('');
  expect(gated).toBe(false);
  check();
});
it('accepts identical policies inserted in reverse order', () => {
  check(
    'const entries = [...WIDE_POLICIES].reverse(); WIDE_POLICIES.clear(); for (const [k,v] of entries) WIDE_POLICIES.set(k,v);',
  );
});
it.each([
  "WIDE_POLICIES.delete('api_keys.api_key_resolution');",
  "WIDE_POLICIES.set('unexpected.policy', '{ocmgr_sweeper}');",
  "WIDE_POLICIES.set('api_keys.api_key_resolution', '{ocmgr_app}');",
])('rejects policy membership or role drift: %s', (mutation) => {
  expect(() => check(mutation)).toThrow();
});
