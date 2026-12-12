import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { policy, table } from '../packages/core/scripts/role-addresses.js';
import { ROLE_ADDRESSES } from '../packages/core/src/normalise/role-addresses.generated.js';

it('core startup data and the generated docs table match the role catalogue', () => {
  expect(ROLE_ADDRESSES).toEqual(policy);
  expect(
    readFileSync(new URL('../packages/mcp/resources/connectors.md', import.meta.url), 'utf8'),
  ).toContain(table);
});
