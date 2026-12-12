import { describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../src/context.js';
import { TOOL_DEFINITIONS } from '../src/tools/index.js';
import { TrustedIssuerAdd, TrustedIssuerUpdate } from '../src/trusted-issuer-schemas.js';

const view = {
  id: 'trust',
  workspaceId: '00000000-0000-4000-8000-000000000001',
  issuer: 'https://idp.example.com',
  jwksUri: 'https://idp.example.com/jwks',
  acceptedAudiences: ['datum'],
  allowedGrants: ['jwt_bearer'],
  enabled: false,
  createdBy: 'owner',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};
function fixture(owner = true, admin = true) {
  const service = {
    assertOwner: vi.fn(async () => {
      if (!owner) throw Object.assign(new Error('Owner required'), { code: 'FORBIDDEN' });
    }),
    list: vi.fn(async () => [view]),
    add: vi.fn(async () => view),
    copyFromSsoProvider: vi.fn(async () => view),
    update: vi.fn(async () => view),
    remove: vi.fn(async () => view),
  };
  const factory = vi.fn(() => service);
  return {
    service,
    factory,
    ctx: { adminEnabled: admin, trustedIssuerAccess: factory } as unknown as ToolContext,
  };
}
const calls = [
  ['list_trusted_issuers', {}],
  [
    'add_trusted_issuer',
    { issuer: 'https://idp.example.com', allowedGrants: ['jwt_bearer'], enabled: false },
  ],
  ['update_trusted_issuer', { id: 'trust', enabled: true }],
  ['remove_trusted_issuer', { id: 'trust' }],
] as const;
describe('trusted issuer tool boundary', () => {
  for (const [name, input] of calls) {
    const tool = TOOL_DEFINITIONS[name];
    const call = (ctx: ToolContext) =>
      (tool.handler as (ctx: ToolContext, input: unknown) => Promise<unknown>)(ctx, input);
    it(`${name} refuses non-owners and missing admin scope`, async () => {
      for (const [owner, admin] of [
        [false, true],
        [true, false],
      ]) {
        const { ctx, service } = fixture(owner, admin);
        await expect(call(ctx)).rejects.toMatchObject({ code: 'FORBIDDEN' });
        for (const name of ['list', 'add', 'update', 'remove'] as const)
          expect(service[name]).not.toHaveBeenCalled();
      }
    });
    it(`${name} calls the owner service`, async () => {
      const { ctx, service } = fixture();
      await call(ctx);
      expect(service.assertOwner).toHaveBeenCalled();
    });
  }
  it('passes dry-run through the factory and copies SSO without discovery input credentials', async () => {
    const { ctx, factory, service } = fixture();
    const input = TrustedIssuerAdd.parse({
      fromSso: true,
      allowedGrants: ['token_exchange'],
      dry_run: true,
    });
    expect(await TOOL_DEFINITIONS.add_trusted_issuer.handler(ctx, input)).toMatchObject({
      issuer: view,
      dryRun: true,
    });
    expect(factory).toHaveBeenCalledWith(true);
    expect(service.copyFromSsoProvider).toHaveBeenCalledWith({
      allowedGrants: ['token_exchange'],
      enabled: false,
    });
    expect(service.add).not.toHaveBeenCalled();
  });
  it('requires an actual update and never defaults a policy update to disabled', () => {
    expect(TrustedIssuerUpdate.safeParse({ id: 'trust' }).success).toBe(false);
    expect(
      TrustedIssuerUpdate.parse({ id: 'trust', allowedGrants: ['jwt_bearer'] }),
    ).not.toHaveProperty('enabled');
  });
  it('passes update/remove previews to the rollback service', async () => {
    const { ctx, factory } = fixture();
    await TOOL_DEFINITIONS.update_trusted_issuer.handler(ctx, {
      id: 'trust',
      enabled: false,
      dry_run: true,
    });
    await TOOL_DEFINITIONS.remove_trusted_issuer.handler(ctx, { id: 'trust', dry_run: true });
    expect(factory.mock.calls).toEqual([[true], [true]]);
  });
});
it('reconnect needs no admin scope but keeps the person-only service refusal', async () => {
  const reconnect = vi.fn(async () => {
    throw Object.assign(new Error('Only the person can reconnect'), { code: 'FORBIDDEN' });
  });
  const ctx = { adminEnabled: false, workspaceAccess: { reconnect } } as unknown as ToolContext;
  const input = { client_id: 'client', grant_id: 'grant' };
  await expect(TOOL_DEFINITIONS.reconnect_agent.handler(ctx, input)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  // Without admin the call still reaches the service, which decides by person.
  expect(reconnect).toHaveBeenCalledTimes(1);
  expect(TOOL_DEFINITIONS.reconnect_agent.write).toBe(false);
  expect(TOOL_DEFINITIONS.reconnect_agent.adminOnly).toBeFalsy();
});
it('reconnect returns the service result and forwards previews', async () => {
  const reconnect = vi.fn(async () => ({ reconnected: 1, dryRun: true }));
  const ctx = { adminEnabled: true, workspaceAccess: { reconnect } } as unknown as ToolContext;
  expect(
    await TOOL_DEFINITIONS.reconnect_agent.handler(ctx, {
      client_id: 'client',
      grant_id: 'grant',
      dry_run: true,
    }),
  ).toEqual({ reconnected: 1, dryRun: true });
  expect(reconnect).toHaveBeenCalledWith('client', 'grant', true);
});
