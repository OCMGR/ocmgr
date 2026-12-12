/** The public contract must explain why an event and a CRM show different counts. */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('documents the staff-inclusive materialised/event count beside community counts', () => {
  const api = readFileSync(new URL('../packages/mcp/resources/api.md', import.meta.url), 'utf8');
  const contract = api.split('**Organisation event counts.**')[1]?.split('\n\n')[0];
  expect(contract, 'API consumers need the event-payload exception').toBeDefined();
  expect(contract).toContain('`organisation.updated.members`');
  expect(contract).toContain('materialised');
  expect(contract).toContain('include staff');
  expect(contract).toContain('organisation sink');
  expect(contract).toContain('`organisation.member_count`');
  expect(contract).toContain('community list');
  expect(contract).toContain('exclude staff');
  expect(contract).toContain('derivation');
});
