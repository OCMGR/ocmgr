import { describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../src/context.js';
import { ScimCreateInput, ScimTokenOutput } from '../src/scim-schemas.js';
import { listedForScopes } from '../src/tool-list.js';
import {
  create_scim_connection,
  get_scim_connection,
  remove_scim_connection,
  revoke_scim_token,
  rotate_scim_token,
} from '../src/tools/scim.js';

const tools = [
  get_scim_connection,
  create_scim_connection,
  rotate_scim_token,
  revoke_scim_token,
  remove_scim_connection,
];
describe('SCIM management contract', () => {
  it.each(tools)('requires admin scope for $name', async (tool) => {
    await expect(
      tool.handler({ adminEnabled: false } as ToolContext, {} as never),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(tool.cli).toMatch(/^ocmgr sso scim /);
    expect(tool.route).toContain('/v1/sso/scim');
  });
  it.each([create_scim_connection, rotate_scim_token])(
    'withholds and refuses hosted $name',
    async (tool) => {
      const create = vi.fn();
      expect(listedForScopes(tool, ['read', 'write', 'admin'])).toBe(false);
      await expect(
        tool.handler(
          {
            hosted: true,
            adminEnabled: true,
            scimAccess: { create, rotate: create },
          } as unknown as ToolContext,
          {} as never,
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(create).not.toHaveBeenCalled();
      expect(tool.privacy.refuse).toEqual([{ kind: 'credential' }]);
    },
  );
  it('propagates the owner-only refusal for an admin-scoped non-owner', async () => {
    const error = Object.assign(new Error('Owner required'), { code: 'FORBIDDEN' });
    await expect(
      get_scim_connection.handler(
        {
          adminEnabled: true,
          scimAccess: {
            status: async () => {
              throw error;
            },
          },
        } as unknown as ToolContext,
        {},
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  it('validates credential lifetime through the shared schema', () => {
    expect(ScimCreateInput.parse({}).days).toBe(365);
    for (const days of [29, 731, 30.5])
      expect(ScimCreateInput.safeParse({ days }).success).toBe(false);
    for (const days of [30, 730]) expect(ScimCreateInput.safeParse({ days }).success).toBe(true);
    expect(Object.keys(ScimTokenOutput.shape).sort()).toEqual([
      'baseUrl',
      'credentialId',
      'expiresAt',
      'token',
    ]);
  });
});
