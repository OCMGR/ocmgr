import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { expect, test } from 'vitest';
import { bindTool } from '../src/v1/bindings/shared.js';

const member = TOOL_DEFINITIONS.get_member;

test('a binding carries the concrete definition used by its handler', () => {
  const binding = bindTool(member, {
    method: 'GET',
    path: '/members/:id',
    provides: ['id'],
    input: (context) => ({ id: context.req.param('id') }),
  });
  expect(binding.definition).toBe(member);
});

// Compiled with the API tests. These examples must keep failing typecheck;
// they never run, because the request parser owns invalid caller input.
export function bindingTypeChecks(): void {
  bindTool(member, {
    method: 'GET',
    path: '/members/:id',
    // @ts-expect-error A path cannot provide a field absent from this tool.
    provides: ['member_typo'],
    input: () => ({}),
  });
  bindTool(member, {
    method: 'POST',
    path: '/members',
    // @ts-expect-error A body wrapper must name an actual input field.
    bodyKey: 'member_typo',
    input: () => ({}),
  });
  bindTool(member, {
    method: 'GET',
    path: '/members/:id',
    // @ts-expect-error Constructing a misspelled input is caught before registration.
    input: () => ({ member_typo: 'id' }),
  });
}
