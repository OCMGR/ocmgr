import { VaultError, VaultWorkspaceNotFoundError } from '@ocmgr/vault';
import { expect, it } from 'vitest';
import { classifyError } from '../src/errors.js';

it('classifies a missing rotation workspace as NOT_FOUND, not vault misconfiguration', () => {
  const error = new VaultWorkspaceNotFoundError('00000000-0000-4000-8000-000000000001');
  expect(classifyError(error)).toEqual({
    code: 'NOT_FOUND',
    kind: 'workspace_not_found',
    message: error.message,
  });
});

it('retains CONFIG and the recovery hint for missing keys or authentication failures', () => {
  expect(classifyError(new VaultError())).toMatchObject({
    code: 'CONFIG',
    kind: 'vault_unavailable',
    hint: expect.stringContaining('ocmgr doctor'),
  });
});
