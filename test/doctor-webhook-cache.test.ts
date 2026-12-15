import { expect, it } from 'vitest';
import { checkEnv, ENV_KEYS } from '../packages/cli/src/doctor/env.js';
import { read } from './workspace.js';

it('inventories and documents the bounded webhook connection cache', () => {
  const key = 'OCMGR_WEBHOOK_CONNECTION_CACHE_MS';
  expect(ENV_KEYS).toContain(key);
  expect(read('deploy/.env.example')).toContain(`${key}=30000`);
  expect(read('deploy/render.yaml')).toContain(key);
});
it.each([
  ['0', true],
  ['30000', true],
  ['-1', false],
  ['1.5', false],
  ['Infinity', false],
  ['bad', false],
])('doctor validates cache TTL %s', (value, ok) => {
  expect(
    checkEnv({
      DATABASE_URL: 'postgres://u:p@localhost/db',
      OCMGR_WEBHOOK_CONNECTION_CACHE_MS: value,
    }).ok,
  ).toBe(ok);
});
