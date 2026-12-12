import type { OAuthExtensionGrantHandler } from '@better-auth/oauth-provider';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACCESS_TOKEN_TYPE,
  enterpriseOAuth,
  ID_JAG_PROFILE,
  JWT_BEARER_GRANT,
  TOKEN_EXCHANGE_GRANT,
} from '../src/enterprise-oauth.js';
import { IdpAssertionRefusal, type ValidatedIdpAssertion } from '../src/idp-assertion.js';
import type { AuthDb } from '../src/schema.js';

const seams = vi.hoisted(() => ({
  validate: vi.fn(),
  commit: vi.fn(),
  provider: vi.fn(),
  repository: vi.fn(),
}));
vi.mock('../src/idp-assertion.js', async (original) => ({
  ...(await original<typeof import('../src/idp-assertion.js')>()),
  createIdpAssertionValidator: () => seams.validate,
}));
vi.mock('../src/idp-assertion-repository.js', () => ({ idpAssertionRepository: seams.repository }));
vi.mock('../src/enterprise-grants.js', () => ({ commitEnterpriseGrant: seams.commit }));
vi.mock('@better-auth/oauth-provider', () => ({ getOAuthProviderApi: seams.provider }));
const identity: ValidatedIdpAssertion = {
  workspaceId: '11111111-1111-4111-8111-111111111111',
  issuerId: 'trust',
  userId: 'person',
  role: 'member',
  scopes: ['read', 'write'],
  subject: 'person-at-idp',
  claims: { iss: 'https://idp.test', act: { sub: 'client', client: true } },
};
function fixture({
  cimd = true,
  method = 'private_key_jwt',
  exchange = true,
  ttl = 7200,
  scopes = ['read', 'write', 'admin'],
} = {}) {
  const limit = vi.fn().mockResolvedValue([{ id: 'person' }]);
  const query = { where: () => ({ limit }), innerJoin: () => ({ where: () => ({ limit }) }) };
  const db = { select: () => ({ from: () => query }) } as unknown as AuthDb;
  const ensureResource = vi.fn();
  const log = vi.fn();
  const extension = enterpriseOAuth({ db, publicUrl: 'https://datum.test', ensureResource, log });
  const issue = vi.fn().mockResolvedValue({ access_token: 'signed', token_type: 'Bearer' });
  seams.provider.mockReturnValue({ issueTokens: issue });
  const client = { scopes, clientId: 'client', clientDiscoveryId: cimd ? 'cimd' : undefined };
  const authenticateClient = vi.fn().mockResolvedValue({ client, clientId: 'client', method });
  const customAccessTokenClaims = vi.fn();
  const opts = { accessTokenExpiresIn: ttl, customAccessTokenClaims };
  const body = exchange
    ? {
        subject_token: 'jwt',
        subject_token_type: ACCESS_TOKEN_TYPE,
        resource: 'https://datum.test/mcp/11111111-1111-4111-8111-111111111111',
      }
    : { assertion: 'jwt' };
  const grantType = exchange ? TOKEN_EXCHANGE_GRANT : JWT_BEARER_GRANT;
  const handler = extension.grants?.[grantType] as OAuthExtensionGrantHandler;
  const call = (extra = {}) =>
    handler({
      ctx: { body: { ...body, ...extra } },
      opts,
      grantType,
      provider: { authenticateClient },
    } as unknown as Parameters<OAuthExtensionGrantHandler>[0]);
  return {
    limit,
    call,
    issue,
    opts,
    authenticateClient,
    customAccessTokenClaims,
    ensureResource,
    extension,
    log,
  };
}
describe('enterprise OAuth public extension contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seams.validate.mockImplementation(async (_input, commit) => {
      await commit(identity, []);
      return identity;
    });
    seams.commit.mockImplementation(async (_db, _client, _identity, _receipts, issue) =>
      issue({ id: 'grant', generation: 7 }),
    );
  });
  it.each([true, false])(
    'uses shared client authentication and token issuance (exchange=%s)',
    async (exchange) => {
      const f = fixture({ exchange });
      expect(await f.call({ scope: 'read write admin offline_access' })).toMatchObject({
        access_token: 'signed',
      });
      expect(f.authenticateClient).toHaveBeenCalledWith({
        requireCredentials: exchange,
      });
      expect(f.issue).toHaveBeenCalledWith(
        expect.objectContaining({
          scopes: ['read', 'write'],
          resources: ['https://datum.test/mcp/11111111-1111-4111-8111-111111111111'],
          referenceId: 'grant',
          ...(exchange ? { tokenResponse: { issued_token_type: ACCESS_TOKEN_TYPE } } : {}),
        }),
      );
      const local = seams.provider.mock.calls[0]?.[1];
      expect(local.accessTokenExpiresIn).toBe(3600);
      expect(await local.customAccessTokenClaims()).toEqual({
        ocmgr_grant: 'grant',
        ocmgr_enterprise: true,
        ocmgr_grant_generation: 7,
        act: identity.claims.act,
      });
      expect(f.opts.accessTokenExpiresIn).toBe(7200);
      expect(f.opts.customAccessTokenClaims).toBe(f.customAccessTokenClaims);
      expect(f.customAccessTokenClaims).not.toHaveBeenCalled();
    },
  );
  it('resolves a resource-less registered client before validating the issuer', async () => {
    const f = fixture({ exchange: false, cimd: false, method: 'client_secret_post' });
    f.authenticateClient.mockResolvedValue({
      client: { clientId: 'dcl_one', clientDiscoveryId: 'enterprise' },
      clientId: 'dcl_one',
      method: 'client_secret_post',
    });
    f.limit.mockResolvedValueOnce([{ workspaceId: identity.workspaceId }]);
    await f.call();
    expect(seams.validate).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: 'dcl_one',
        resource: `https://datum.test/mcp/${identity.workspaceId}`,
      }),
      expect.any(Function),
    );
  });

  it.each([{ rows: [] }, { rows: [{ workspaceId: 'one' }, { workspaceId: 'two' }] }])(
    'refuses resource-less registered clients without one enabled registration: %j',
    async ({ rows }) => {
      const f = fixture({ exchange: false, cimd: false, method: 'client_secret_post' });
      f.authenticateClient.mockResolvedValue({
        client: { clientId: 'dcl_one' },
        clientId: 'dcl_one',
        method: 'client_secret_post',
      });
      f.limit.mockResolvedValueOnce(rows);
      await expect(f.call()).rejects.toMatchObject({ body: { error: 'invalid_grant' } });
      expect(seams.validate).not.toHaveBeenCalled();
    },
  );

  it('preserves a shorter normal lifetime', async () => {
    const f = fixture({ ttl: 900 });
    await f.call();
    expect(seams.provider.mock.calls[0]?.[1].accessTokenExpiresIn).toBe(900);
  });
  it('refuses a DCR client before validating or consuming an assertion', async () => {
    const f = fixture({ cimd: false, method: 'none', exchange: false });
    await expect(f.call()).rejects.toMatchObject({ body: { error: 'unauthorized_client' } });
    expect(seams.validate).not.toHaveBeenCalled();
  });
  it.each(['client_secret_basic', 'client_secret_post', 'private_key_jwt'])(
    'passes authenticated %s to the locked registration check for both grants',
    async (method) => {
      for (const exchange of [false, true]) {
        const f = fixture({ cimd: false, method, exchange });
        await expect(f.call()).resolves.toMatchObject({ access_token: 'signed' });
        expect(seams.commit).toHaveBeenLastCalledWith(
          expect.anything(),
          'client',
          identity,
          [],
          expect.any(Function),
          { method, clientSecret: null, jwksUri: null },
        );
      }
    },
  );
  it('returns unauthorized_client when the locked workspace registration check refuses', async () => {
    seams.commit.mockRejectedValue(
      new IdpAssertionRefusal('client_registration', 'grant_issuance'),
    );
    seams.validate.mockImplementation(async (_input, commit) => {
      try {
        await commit(identity, []);
        return identity;
      } catch (error) {
        return error;
      }
    });
    const f = fixture({ cimd: false, method: 'client_secret_post' });
    await expect(f.call()).rejects.toMatchObject({ body: { error: 'unauthorized_client' } });
    expect(f.log).toHaveBeenCalledWith('enterprise assertion refused', {
      step: 'grant_issuance',
      reason: 'client_registration',
    });
    expect(f.issue).not.toHaveBeenCalled();
  });
  it.each(['none', 'client_secret_post'])(
    'refuses CIMD exchange authenticated with %s',
    async (method) => {
      await expect(fixture({ method }).call()).rejects.toMatchObject({
        body: { error: 'unauthorized_client' },
      });
      expect(seams.validate).not.toHaveBeenCalled();
    },
  );
  it.each(['none', 'private_key_jwt'])(
    'accepts CIMD ID-JAG with %s and no enterprise flag',
    async (method) => {
      const f = fixture({ exchange: false, method });
      await expect(f.call({ client_id: 'client' })).resolves.toMatchObject({
        access_token: 'signed',
      });
      expect(f.authenticateClient).toHaveBeenCalledExactlyOnceWith({ requireCredentials: false });
      expect(seams.validate.mock.calls[0]?.[0]).not.toHaveProperty('requestedScopes');
    },
  );
  it('preserves explicit request scope presence for the validator', async () => {
    await fixture({ exchange: false }).call({ scope: 'openid profile' });
    expect(seams.validate.mock.calls[0]?.[0].requestedScopes).toEqual(['openid', 'profile']);
  });
  it('authenticates a registered ID-JAG client with client_secret_post', async () => {
    await expect(
      fixture({
        cimd: false,
        method: 'client_secret_post',
        exchange: false,
      }).call(),
    ).resolves.toMatchObject({ access_token: 'signed' });
  });
  it('enforces the client scope ceiling before grant or receipt writes', async () => {
    await expect(fixture({ scopes: ['read'] }).call()).rejects.toMatchObject({
      body: { error: 'invalid_scope' },
    });
    expect(seams.commit).not.toHaveBeenCalled();
  });
  it('returns invalid_target for a target refusal without issuing a token', async () => {
    seams.validate.mockResolvedValue(new IdpAssertionRefusal('resource'));
    const f = fixture();
    await expect(f.call()).rejects.toMatchObject({ body: { error: 'invalid_target' } });
    expect(f.issue).not.toHaveBeenCalled();
  });
  it('refuses actor parameters on ID-JAG before consumption', async () => {
    const f = fixture({ exchange: false });
    await expect(
      f.call({ actor_token: 'private-actor', assertion: 'private-assertion' }),
    ).rejects.toMatchObject({
      body: { error: 'invalid_grant' },
    });
    expect(f.log).toHaveBeenCalledExactlyOnceWith('enterprise assertion refused', {
      step: 'grant_request',
      reason: 'actor_not_allowed',
    });
    expect(seams.validate).not.toHaveBeenCalled();
  });
  it.each(['issuer', 'replay', 'grant_policy'] as const)(
    'keeps %s out of the OAuth response',
    async (reason) => {
      seams.validate.mockResolvedValue(new IdpAssertionRefusal(reason));
      const f = fixture();
      await expect(f.call()).rejects.toMatchObject({
        body: {
          error: 'invalid_grant',
          error_description: 'The identity assertion could not be accepted.',
        },
      });
      expect(f.log).toHaveBeenCalledExactlyOnceWith('enterprise assertion refused', {
        step: 'assertion_validation',
        reason,
      });
      expect(f.issue).not.toHaveBeenCalled();
    },
  );
  it.each(['member_lookup', 'grant_issuance'] as const)(
    'logs only the step and reason for a membership refusal at %s',
    async (step) => {
      seams.validate.mockResolvedValue(new IdpAssertionRefusal('not_member', step));
      const f = fixture({ exchange: false });
      await expect(
        f.call({
          assertion: 'private-test-assertion',
          client_assertion: 'private-test-client-proof',
        }),
      ).rejects.toMatchObject({
        body: {
          error: 'invalid_grant',
          error_description: 'The identity assertion could not be accepted.',
        },
      });
      expect(f.log.mock.calls).toEqual([
        ['enterprise assertion refused', { step, reason: 'not_member' }],
      ]);
    },
  );
  it('exports both handlers and the normative ID-JAG grant profile', async () => {
    const f = fixture();
    expect(Object.keys(f.extension.grants ?? {})).toEqual([JWT_BEARER_GRANT, TOKEN_EXCHANGE_GRANT]);
    const metadata = f.extension.metadata;
    expect(typeof metadata).toBe('function');
    if (typeof metadata !== 'function') throw new Error('Expected metadata hook');
    expect(await metadata({} as Parameters<typeof metadata>[0])).toEqual({
      authorization_grant_profiles_supported: [ID_JAG_PROFILE],
    });
  });
});
