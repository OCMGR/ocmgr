import { schema } from '@ocmgr/db';
import { describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../src/context.js';
import { SsoProviderInput } from '../src/sso-schemas.js';
import { listedForScopes } from '../src/tool-list.js';
import { add_sso_domain, set_sso_provider } from '../src/tools/sso.js';

describe('SSO tool boundary', () => {
  it('requires admin scope before reaching auth', async () => {
    const addDomain = vi.fn();
    const ctx = { adminEnabled: false, ssoAccess: { addDomain } } as unknown as ToolContext;
    await expect(add_sso_domain.handler(ctx, { domain: 'example.com' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(addDomain).not.toHaveBeenCalled();
  });
  it('withholds secret configuration and refuses agent-channel calls', async () => {
    expect(listedForScopes(set_sso_provider, ['read', 'write', 'admin'])).toBe(false);
    const setProvider = vi.fn();
    await expect(
      set_sso_provider.handler(
        {
          adminEnabled: true,
          agentChannel: true,
          ssoAccess: { setProvider },
        } as unknown as ToolContext,
        {
          protocol: 'oidc',
          issuer: 'https://idp.example.com',
          clientId: 'client',
          clientSecret: 'private-value',
        },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(setProvider).not.toHaveBeenCalled();
  });
  it.each([true, false])('audits enabled=%s separately', async (enabled) => {
    const values = vi.fn(async () => undefined);
    const ctx = {
      workspaceId: 'workspace',
      actor: { type: 'user', id: 'owner' },
      adminEnabled: true,
      ssoAccess: { setProvider: vi.fn(async () => ({ provider: null })) },
      run: async (fn: (tx: unknown) => Promise<unknown>) => fn({ insert: () => ({ values }) }),
    } as unknown as ToolContext;
    await set_sso_provider.handler(ctx, {
      protocol: 'oidc',
      issuer: 'https://idp.example.com',
      clientId: 'client',
      enabled,
    });
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({
        action: enabled ? 'sso.enable_sso_provider' : 'sso.disable_sso_provider',
      }),
    );
  });
  it('audits successful mutations without input credentials', async () => {
    const values = vi.fn(async () => undefined);
    const insert = vi.fn(() => ({ values }));
    const ctx = {
      workspaceId: 'workspace',
      actor: { type: 'user', id: 'owner' },
      adminEnabled: true,
      ssoAccess: { setProvider: vi.fn(async () => ({ provider: null })) },
      run: async (fn: (tx: unknown) => Promise<unknown>) => fn({ insert }),
    } as unknown as ToolContext;
    await set_sso_provider.handler(ctx, {
      protocol: 'oidc',
      issuer: 'https://idp.example.com',
      clientId: 'client',
      clientSecret: 'private-value',
      preset: 'auth0',
      displayName: 'Acme Login',
      tokenAuth: 'post',
    });
    expect(ctx.ssoAccess?.setProvider).toHaveBeenCalledWith(
      expect.objectContaining({ preset: 'auth0', displayName: 'Acme Login', tokenAuth: 'post' }),
    );
    expect(insert).toHaveBeenCalledWith(schema.auditEvents);
    expect(values).toHaveBeenCalledWith(
      expect.objectContaining({ actorId: 'owner', action: 'sso.set_sso_provider' }),
    );
    expect(JSON.stringify(values.mock.calls)).not.toContain('private-value');
  });
});

it('defaults to OIDC and accepts one SAML metadata source or an update', () => {
  expect(
    SsoProviderInput.parse({ issuer: 'https://idp.example.com', clientId: 'client' }).protocol,
  ).toBe('oidc');
  for (const source of [
    { metadataUrl: 'https://idp.example.com/metadata' },
    { metadataXml: '<xml/>' },
    {
      manual: {
        entryPoint: 'https://idp.example.com/sso',
        idpEntityId: 'entity',
        certificate: 'PEM',
      },
    },
    { refreshMetadata: true },
    { enabled: true },
  ]) {
    expect(SsoProviderInput.safeParse({ protocol: 'saml', ...source }).success).toBe(true);
  }
  expect(
    SsoProviderInput.safeParse({
      protocol: 'saml',
      metadataUrl: 'https://idp.example.com/metadata',
      metadataXml: '<xml/>',
    }).success,
  ).toBe(false);
  expect(
    SsoProviderInput.safeParse({ protocol: 'saml', issuer: 'https://idp.example.com' }).success,
  ).toBe(false);
  expect(
    SsoProviderInput.safeParse({ protocol: 'saml', displayName: 'x'.repeat(41) }).success,
  ).toBe(false);
});
it('withholds SAML writes and refresh from hosted agents too', async () => {
  for (const input of [
    { protocol: 'saml' as const, metadataUrl: 'https://idp.example.com/metadata' },
    { protocol: 'saml' as const, refreshMetadata: true },
  ]) {
    const setProvider = vi.fn();
    await expect(
      set_sso_provider.handler(
        {
          adminEnabled: true,
          agentChannel: true,
          ssoAccess: { setProvider },
        } as unknown as ToolContext,
        input,
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(setProvider).not.toHaveBeenCalled();
  }
});

it('audits only the termination count and keeps conflict hints', async () => {
  const values = vi.fn(async () => undefined);
  const setProvider = vi.fn(async () => ({
    provider: null,
    sessionsEnded: 7,
    agentConnectionsEnded: 2,
  }));
  const ctx = {
    workspaceId: 'workspace',
    actor: { type: 'user', id: 'owner' },
    adminEnabled: true,
    ssoAccess: { setProvider },
    run: async (fn: (tx: unknown) => Promise<unknown>) => fn({ insert: () => ({ values }) }),
  } as unknown as ToolContext;
  const input = SsoProviderInput.parse({ protocol: 'saml', requireSso: true });
  expect(await set_sso_provider.handler(ctx, input)).toMatchObject({
    sessionsEnded: 7,
    agentConnectionsEnded: 2,
  });
  expect(values).toHaveBeenCalledExactlyOnceWith({
    actorType: 'user',
    actorId: 'owner',
    action: 'sso.require_sso',
    subjects: { workspaceId: 'workspace' },
    after: { sessionsEnded: 7, agentConnectionsEnded: 2 },
  });
  setProvider.mockRejectedValueOnce(
    Object.assign(new Error('Disabled'), { code: 'CONFLICT', hint: 'Enable first.' }),
  );
  await expect(set_sso_provider.handler(ctx, input)).rejects.toMatchObject({
    code: 'CONFLICT',
    hint: 'Enable first.',
  });
});
