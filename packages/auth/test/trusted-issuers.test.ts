import { generateKeyPairSync } from 'node:crypto';
import { schema, type TenantDb } from '@ocmgr/db';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it, vi } from 'vitest';
import type { OcmgrAuth } from '../src/config.js';
import {
  AddTrustedIssuerInput,
  discoverTrustedIssuer,
  trustedIssuerAccess,
} from '../src/trusted-issuers.js';

const issuer = 'https://idp.example.com/oauth2/default';
const jwksUri = 'https://keys.example.com/jwks';
const publicKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({
  format: 'jwk',
});
const workspaceId = '00000000-0000-4000-8000-000000000001';
const config = { issuer, allowedGrants: ['jwt_bearer'] as ['jwt_bearer'] };
function discovery(
  doc: unknown = { issuer, jwks_uri: jwksUri },
  keys: unknown = { keys: [publicKey] },
) {
  return vi.fn<typeof fetch>(async (url) =>
    Response.json(String(url).endsWith('/.well-known/openid-configuration') ? doc : keys),
  );
}

/** Script database replies, retaining the real service's predicates and audit insert. */
function fixture(role: string | undefined = 'owner') {
  const row = {
    id: 'trust-1',
    organizationId: workspaceId,
    issuer,
    jwksUri,
    acceptedAudiences: ['https://datum.example.com'],
    allowedGrants: ['jwt_bearer'],
    enabled: false,
    createdBy: 'owner-1',
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const state = {
    role: role as string | undefined,
    row,
    provider: { id: 'sso-1', issuer, oidc: true } as
      | { id: string; issuer: string; oidc: boolean }
      | undefined,
  };
  const predicates: SQL[] = [];
  function select() {
    let table: unknown;
    const chain = {
      from(value: unknown) {
        table = value;
        return chain;
      },
      where(value: SQL) {
        predicates.push(value);
        return chain;
      },
      limit() {
        return chain;
      },
      orderBy() {
        return chain;
      },
      for() {
        return chain;
      },
      // biome-ignore lint/suspicious/noThenProperty: Drizzle query builders are intentionally thenable.
      then(resolve: (rows: unknown[]) => unknown) {
        return Promise.resolve(
          table === schema.authMember
            ? state.role
              ? [{ role: state.role }]
              : []
            : table === schema.authSsoProvider
              ? state.provider
                ? [state.provider]
                : []
              : [state.row],
        ).then(resolve);
      },
    };
    return chain;
  }
  const values = vi.fn((value: Record<string, unknown>) => {
    Object.assign(row, value);
    const result = { onConflictDoNothing: () => result, returning: async () => [row] };
    return result;
  });
  const authDb = {
    select: vi.fn(select),
    execute: vi.fn(),
    insert: vi.fn(() => ({ values })),
    update: vi.fn(() => ({
      set: (value: Record<string, unknown>) => ({
        where: (predicate: SQL) => {
          predicates.push(predicate);
          Object.assign(row, value);
          return { returning: async () => [row] };
        },
      }),
    })),
    delete: vi.fn(() => ({
      where: (predicate: SQL) => {
        predicates.push(predicate);
        return { returning: async () => [row] };
      },
    })),
    transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(authDb)),
  };
  const auditValues = vi.fn();
  const auditInsert = vi.fn(() => ({ values: auditValues }));
  const tenant = vi.fn(async (_ws: string, fn: (tx: unknown) => unknown) =>
    fn({ insert: auditInsert }),
  );
  const fetcher = discovery();
  const service = (input = {}) =>
    trustedIssuerAccess(
      { db: authDb as unknown as OcmgrAuth['db'], publicUrl: 'https://datum.example.com/' },
      { tenant } as unknown as Pick<TenantDb, 'tenant'>,
      { workspaceId, userId: 'owner-1', ...input },
      { fetch: fetcher },
    );
  return { state, authDb, auditValues, auditInsert, tenant, fetcher, service, predicates, values };
}

it('discovers exact issuer metadata and pins the discovered public JWKS URI', async () => {
  const fetcher = discovery();
  expect(await discoverTrustedIssuer(issuer, fetcher)).toEqual({ issuer, jwksUri });
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    `${issuer}/.well-known/openid-configuration`,
    jwksUri,
  ]);
});

it.each([
  [{ issuer: `${issuer}/`, jwks_uri: jwksUri }, { keys: [publicKey] }],
  [{ issuer, jwks_uri: 'https://127.0.0.1/jwks' }, { keys: [publicKey] }],
  [{ issuer, jwks_uri: 'http://keys.example.com/jwks' }, { keys: [publicKey] }],
  [{ issuer, jwks_uri: jwksUri }, { keys: [] }],
  [{ issuer, jwks_uri: jwksUri }, { keys: [{ kty: 'oct', k: 'secret' }] }],
  [{ issuer, jwks_uri: jwksUri }, { keys: [{ kty: 'RSA', n: 'bad' }] }],
  [{ issuer, jwks_uri: jwksUri }, { keys: [{ ...publicKey, d: 'private' }] }],
  [{ issuer, jwks_uri: jwksUri }, { keys: [{ ...publicKey, use: 'enc' }] }],
])('refuses invalid discovery or signing keys (%#)', async (doc, keys) => {
  await expect(discoverTrustedIssuer(issuer, discovery(doc, keys))).rejects.toMatchObject({
    code: 'CONFIG',
  });
});

it('refuses non-public issuer URLs before fetching, including when private egress is allowed', async () => {
  const fetcher = discovery();
  for (const value of [
    'http://idp.example.com',
    'https://localhost',
    'https://10.0.0.1',
    'https://user:secret@idp.example.com',
    `${issuer}#fragment`,
    `${issuer}?token=secret`,
  ])
    await expect(discoverTrustedIssuer(value, fetcher)).rejects.toMatchObject({ code: 'USAGE' });
  expect(fetcher).not.toHaveBeenCalled();
  // Production transport rejects loopback independently of a caller's stub.
  await expect(discoverTrustedIssuer('https://127.0.0.1')).rejects.toMatchObject({ code: 'USAGE' });
});

it('reports failed metadata/JWKS reads without echoing the response or transport error', async () => {
  for (const [code, fetcher] of [
    [
      'CONNECTOR',
      vi.fn<typeof fetch>(async () => new Response('secret-upstream-body', { status: 500 })),
    ],
    [
      'CONNECTOR',
      vi.fn<typeof fetch>(async () => {
        throw new Error('secret-upstream-error');
      }),
    ],
    ['CONFIG', vi.fn<typeof fetch>(async () => new Response('not json'))],
  ] as const) {
    await expect(discoverTrustedIssuer(issuer, fetcher)).rejects.toMatchObject({ code });
    await expect(discoverTrustedIssuer(issuer, fetcher)).rejects.not.toThrow('secret');
  }
});

it.each(['member', 'viewer', 'admin', undefined])(
  'refuses every operation for a non-owner (%s)',
  async (role) => {
    const f = fixture();
    f.state.role = role;
    const service = f.service();
    for (const operation of [
      () => service.list(),
      () => service.add(config),
      () => service.enable('trust-1'),
      () => service.disable('trust-1'),
      () => service.remove('trust-1'),
      () => service.copyFromSsoProvider({ allowedGrants: ['jwt_bearer'] }),
    ])
      await expect(operation()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.fetcher).not.toHaveBeenCalled();
    expect(f.authDb.insert).not.toHaveBeenCalled();
    expect(f.authDb.update).not.toHaveBeenCalled();
    expect(f.authDb.delete).not.toHaveBeenCalled();
    expect(f.tenant).not.toHaveBeenCalled();
  },
);

it('adds disabled trust with the configured Datum issuer audience and writes a tenant audit row', async () => {
  const f = fixture();
  const saved = await f.service().add(config);
  expect(saved).toMatchObject({
    workspaceId,
    issuer,
    jwksUri,
    acceptedAudiences: ['https://datum.example.com'],
    enabled: false,
    createdBy: 'owner-1',
  });
  expect(f.tenant.mock.calls[0]?.[0]).toBe(workspaceId);
  expect(f.auditInsert).toHaveBeenCalledWith(schema.auditEvents);
  expect(f.auditValues).toHaveBeenCalledWith({
    actorType: 'user',
    actorId: 'owner-1',
    action: 'idp.add_trusted_issuer',
    subjects: { workspaceId, trustedIssuerId: saved.id },
    after: { enabled: false },
  });
  expect(JSON.stringify(f.auditValues.mock.calls)).not.toContain(issuer);
});

it('rechecks owner authority after discovery before writing', async () => {
  const f = fixture();
  f.fetcher.mockImplementation(async (url) => {
    f.state.role = 'member';
    return Response.json(
      String(url) === jwksUri ? { keys: [publicKey] } : { issuer, jwks_uri: jwksUri },
    );
  });
  await expect(f.service().add(config)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(f.authDb.insert).not.toHaveBeenCalled();
  expect(f.tenant).not.toHaveBeenCalled();
});

it('lists only this workspace and audits enable, disable and removal with scoped predicates', async () => {
  const f = fixture();
  const service = f.service();
  expect(await service.list()).toHaveLength(1);
  expect((await service.enable('trust-1')).enabled).toBe(true);
  expect((await service.disable('trust-1')).enabled).toBe(false);
  await service.remove('trust-1');
  expect(f.auditValues.mock.calls.map(([row]) => row.action)).toEqual([
    'idp.enable_trusted_issuer',
    'idp.disable_trusted_issuer',
    'idp.remove_trusted_issuer',
  ]);
  for (const predicate of f.predicates)
    expect(new PgDialect().sqlToQuery(predicate).params).toContain(workspaceId);
});

it('copies only the workspace OIDC issuer, rediscovers JWKS and does not read client credentials', async () => {
  const f = fixture();
  const saved = await f
    .service()
    .copyFromSsoProvider({ allowedGrants: ['token_exchange'], acceptedAudiences: ['gateway-aud'] });
  expect(saved).toMatchObject({
    issuer,
    jwksUri,
    allowedGrants: ['token_exchange'],
    acceptedAudiences: ['gateway-aud'],
    enabled: false,
  });
  expect(f.auditValues.mock.calls[0]?.[0].action).toBe('idp.copy_trusted_issuer_from_sso');
  expect(f.fetcher).toHaveBeenCalledTimes(2);
});

it('refuses missing, SAML and concurrently replaced SSO providers', async () => {
  const f = fixture();
  f.state.provider = undefined;
  await expect(
    f.service().copyFromSsoProvider({ allowedGrants: ['jwt_bearer'] }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  f.state.provider = { id: 'saml', issuer, oidc: false };
  await expect(
    f.service().copyFromSsoProvider({ allowedGrants: ['jwt_bearer'] }),
  ).rejects.toMatchObject({ code: 'CONFIG' });
  f.state.provider = { id: 'original', issuer, oidc: true };
  f.fetcher.mockImplementation(async (url) => {
    f.state.provider = { id: 'replacement', issuer, oidc: true };
    return Response.json(
      String(url) === jwksUri ? { keys: [publicKey] } : { issuer, jwks_uri: jwksUri },
    );
  });
  await expect(
    f.service().copyFromSsoProvider({ allowedGrants: ['jwt_bearer'] }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(f.authDb.insert).not.toHaveBeenCalled();
});

it('validates grant and audience policy before discovery', () => {
  for (const extra of [
    { allowedGrants: [] },
    { allowedGrants: ['password'] },
    { acceptedAudiences: [] },
    { acceptedAudiences: [''] },
    { jwksUri },
  ])
    expect(AddTrustedIssuerInput.safeParse({ ...config, ...extra }).success).toBe(false);
});

it('allows a public JWKS query URI while requiring an exact issuer identifier', async () => {
  const uri = `${jwksUri}?version=1`;
  expect(await discoverTrustedIssuer(issuer, discovery({ issuer, jwks_uri: uri }))).toEqual({
    issuer,
    jwksUri: uri,
  });
});

it('propagates audit write failures instead of reporting an unaudited mutation as successful', async () => {
  const f = fixture();
  f.auditValues.mockRejectedValueOnce(new Error('audit unavailable'));
  await expect(f.service().add(config)).rejects.toThrow('audit unavailable');
  expect(f.authDb.insert).toHaveBeenCalled();
});

it.each(['idp.example.com', '', 'http://idp.example.com', 'https://idp.example.com?a=1'])(
  'refuses the issuer %j as input to correct',
  async (value) => {
    await expect(discoverTrustedIssuer(value, discovery())).rejects.toMatchObject({
      code: 'USAGE',
    });
  },
);
