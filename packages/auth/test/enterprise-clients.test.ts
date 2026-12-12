import { createHash, generateKeyPairSync } from 'node:crypto';
import { AddEnterpriseClientInput } from '@ocmgr/core';
import { schema, type TenantDb } from '@ocmgr/db';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it, vi } from 'vitest';
import type { OcmgrAuth } from '../src/config.js';
import { enterpriseClientAccess } from '../src/enterprise-clients.js';
import { enterpriseOAuth } from '../src/enterprise-oauth.js';
import { discoverPublicJwks } from '../src/trusted-issuers.js';

const workspaceId = '00000000-0000-4000-8000-000000000001';
const jwksUri = 'https://keys.example.com/gateway.json';
const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' });
const config = {
  name: 'Gateway',
  authMethod: 'client_secret_basic' as const,
  allowedGrants: ['jwt_bearer', 'token_exchange'] as ['jwt_bearer', 'token_exchange'],
  enabled: true,
};
function fixture() {
  let registration: Record<string, unknown> | undefined;
  let oauth: Record<string, unknown> | undefined;
  const state = { role: 'owner' as string | undefined };
  const predicates: SQL[] = [];
  const writes: Record<string, unknown>[] = [];
  const rollback = vi.fn();
  const query = (rows: () => unknown[]) => {
    const chain = {
      where(predicate: SQL) {
        predicates.push(predicate);
        return chain;
      },
      innerJoin() {
        return chain;
      },
      limit() {
        return chain;
      },
      for() {
        return chain;
      },
      orderBy() {
        return chain;
      },
      returning() {
        return chain;
      },
      // biome-ignore lint/suspicious/noThenProperty: Drizzle queries are thenable.
      then(resolve: (value: unknown[]) => unknown) {
        return Promise.resolve(rows()).then(resolve);
      },
    };
    return chain;
  };
  const authDb = {
    select: vi.fn(() => ({
      from: (table: unknown) =>
        query(() =>
          table === schema.authMember
            ? state.role
              ? [{ role: state.role }]
              : []
            : registration && oauth
              ? [{ registration, clientId: oauth.clientId }]
              : [],
        ),
    })),
    execute: vi.fn(),
    insert: vi.fn((table: unknown) => ({
      values: (value: Record<string, unknown>) => {
        writes.push(value);
        const row = {
          createdAt: new Date(),
          updatedAt: new Date(),
          secretRotatedAt: null,
          ...value,
        };
        if (table === schema.oauthClient) oauth = row;
        else registration = row;
        return query(() => [row]);
      },
    })),
    update: vi.fn((table: unknown) => ({
      set: (value: Record<string, unknown>) => {
        writes.push(value);
        const row = table === schema.oauthClient ? oauth : registration;
        if (row) Object.assign(row, value);
        return query(() => (row ? [row] : []));
      },
    })),
    delete: vi.fn(() =>
      query(() => {
        registration = undefined;
        return [];
      }),
    ),
    transaction: vi.fn(async (fn: (tx: unknown) => unknown) => {
      const before = structuredClone({ registration, oauth });
      try {
        return await fn(authDb);
      } catch (error) {
        registration = before.registration;
        oauth = before.oauth;
        rollback();
        throw error;
      }
    }),
  };
  const auditValues = vi.fn();
  const tenant = vi.fn(async (_workspace: string, fn: (tx: unknown) => unknown) =>
    fn({ insert: () => ({ values: auditValues }) }),
  );
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ keys: [key] }));
  const service = (input = {}) =>
    enterpriseClientAccess(
      { db: authDb as unknown as OcmgrAuth['db'] },
      { tenant } as unknown as Pick<TenantDb, 'tenant'>,
      { workspaceId, userId: 'owner-1', ...input },
      { fetch: fetcher },
    );
  return {
    service,
    authDb,
    auditValues,
    tenant,
    fetcher,
    predicates,
    writes,
    state,
    rollback,
    rows: () => ({ registration, oauth }),
  };
}

it.each(['client_secret_basic', 'client_secret_post'] as const)(
  'issues %s secrets once using the provider hash format',
  async (authMethod) => {
    const f = fixture();
    const created = await f.service().add({ ...config, authMethod });
    expect(created.clientSecret).toMatch(/^dcs_[\w-]{43}$/);
    const secret = created.clientSecret as string;
    const hash = createHash('sha256').update(secret).digest('base64url');
    expect(f.rows().oauth).toMatchObject({
      clientSecret: hash,
      tokenEndpointAuthMethod: authMethod,
      name: config.name,
      grantTypes: [
        'urn:ietf:params:oauth:grant-type:jwt-bearer',
        'urn:ietf:params:oauth:grant-type:token-exchange',
      ],
    });
    expect(created.client.clientId).toMatch(/^dcl_[\w-]{32}$/);
    const reads = [
      await f.service().get(created.client.id),
      await f.service().list(),
      await f.service().update(created.client.id, { name: 'Renamed' }),
    ];
    for (const value of [reads, f.auditValues.mock.calls]) {
      expect(JSON.stringify(value)).not.toContain(secret);
      expect(JSON.stringify(value)).not.toContain(hash);
    }
    const next = await f.service().rotateSecret(created.client.id);
    expect(next.clientSecret).not.toBe(secret);
    expect(next.clientSecret).toMatch(/^dcs_[\w-]{43}$/);
    expect(f.rows().oauth?.clientSecret).toBe(
      createHash('sha256')
        .update(next.clientSecret as string)
        .digest('base64url'),
    );
    expect(f.fetcher).not.toHaveBeenCalled();
  },
);

it('pins and re-pins private key endpoints without issuing secrets', async () => {
  const f = fixture();
  const created = await f
    .service({ hosted: true })
    .add({ ...config, authMethod: 'private_key_jwt', jwksUri });
  expect(created).not.toHaveProperty('clientSecret');
  expect(created.client.secretRotatedAt).toBeNull();
  expect(f.rows().oauth).toMatchObject({ jwksUri, clientSecret: null });
  expect(f.fetcher).toHaveBeenCalledWith(jwksUri);
  const uri = `${jwksUri}?v=2`;
  expect((await f.service().update(created.client.id, { jwksUri: uri })).jwksUri).toBe(uri);
  expect(f.rows().oauth?.jwksUri).toBe(uri);
  await expect(f.service().rotateSecret(created.client.id)).rejects.toMatchObject({
    code: 'USAGE',
  });
});

it('refuses secret issuance over hosted MCP, including previews', async () => {
  const f = fixture();
  await expect(f.service({ hosted: true }).add(config)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  const created = await f.service().add(config);
  for (const dryRun of [true, false])
    await expect(
      f.service({ hosted: true, dryRun }).rotateSecret(created.client.id),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

it.each(['member', 'viewer', 'admin', undefined])(
  'requires an owner for all operations (%s)',
  async (role) => {
    const f = fixture();
    f.state.role = role;
    const s = f.service();
    for (const call of [
      () => s.list(),
      () => s.get('id'),
      () => s.add(config),
      () => s.update('id', { name: 'x' }),
      () => s.enable('id'),
      () => s.disable('id'),
      () => s.rotateSecret('id'),
      () => s.remove('id'),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(f.writes).toEqual([]);
    expect(f.tenant).not.toHaveBeenCalled();
  },
);

it('permits terminal operators and rechecks ownership after key discovery', async () => {
  const f = fixture();
  f.state.role = undefined;
  await f.service({ operator: true }).add(config);
  expect(f.auditValues.mock.calls[0]?.[0]).toMatchObject({ actorType: 'system', actorId: null });
  f.state.role = 'owner';
  f.fetcher.mockImplementation(async () => {
    f.state.role = 'member';
    return Response.json({ keys: [key] });
  });
  await expect(
    f.service().add({ ...config, authMethod: 'private_key_jwt', jwksUri }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(f.auditValues).toHaveBeenCalledTimes(1);
});

it('rolls back every preview, never generating, returning or storing a real secret or audit', async () => {
  const f = fixture();
  const preview = f.service({ dryRun: true });
  expect(await preview.add(config)).not.toHaveProperty('clientSecret');
  expect(f.writes.find((w) => 'clientSecret' in w)?.clientSecret).toBeNull();
  expect(f.rows()).toEqual({ registration: undefined, oauth: undefined });
  const created = await f.service().add(config);
  f.auditValues.mockClear();
  const original = structuredClone(f.rows());
  for (const call of [
    () => preview.update(created.client.id, { name: 'new' }),
    () => preview.enable(created.client.id),
    () => preview.disable(created.client.id),
    () => preview.rotateSecret(created.client.id),
    () => preview.remove(created.client.id),
  ]) {
    expect(await call()).not.toHaveProperty('clientSecret');
    expect(f.rows()).toEqual(original);
  }
  expect(f.rollback).toHaveBeenCalledTimes(6);
  expect(f.auditValues).not.toHaveBeenCalled();
});

it('scopes all registration operations, audits mutations, and refuses missing rows', async () => {
  const f = fixture();
  await expect(f.service().get('missing')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  const created = await f.service().add(config);
  await f.service().list();
  expect((await f.service().disable(created.client.id)).disabledAt).not.toBeNull();
  expect((await f.service().enable(created.client.id)).disabledAt).toBeNull();
  await f.service().remove(created.client.id);
  expect(f.auditValues.mock.calls.map(([a]) => a.action)).toEqual([
    'idp.add_enterprise_client',
    'idp.disable_enterprise_client',
    'idp.enable_enterprise_client',
    'idp.remove_enterprise_client',
  ]);
  const queries = f.predicates.map((p) => new PgDialect().sqlToQuery(p));
  for (const q of queries.filter((q) => q.sql.includes('auth_enterprise_client')))
    expect(q.params).toContain(workspaceId);
});

it('rejects invalid policies and unsafe endpoints before fetching', async () => {
  const f = fixture();
  for (const extra of [
    { allowedGrants: [] },
    { allowedGrants: ['password'] },
    { name: '' },
    { jwksUri },
    { clientId: 'chosen' },
    { clientSecret: 'chosen' },
    { secretRotatedAt: '2026-12-02T10:30:00.000Z' },
  ])
    expect(AddEnterpriseClientInput.safeParse({ ...config, ...extra }).success).toBe(false);
  for (const uri of [
    'http://keys.example.com',
    'https://127.0.0.1/keys',
    'https://user:password@keys.example.com',
    `${jwksUri}#x`,
  ]) {
    await expect(discoverPublicJwks(uri, f.fetcher)).rejects.toMatchObject({ code: 'USAGE' });
  }
  expect(f.fetcher).not.toHaveBeenCalled();
  const created = await f.service().add(config);
  await expect(f.service().update(created.client.id, { jwksUri })).rejects.toMatchObject({
    code: 'USAGE',
  });
});

it('surfaces audit failure and never echoes a JWKS transport error', async () => {
  const f = fixture();
  f.auditValues.mockRejectedValueOnce(new Error('audit unavailable'));
  await expect(f.service().add(config)).rejects.toThrow('audit unavailable');
  f.fetcher.mockRejectedValueOnce(new Error('private-upstream-secret'));
  await expect(discoverPublicJwks(jwksUri, f.fetcher)).rejects.not.toThrow(
    'private-upstream-secret',
  );
});

it('uses public-only discovery keys transiently, leaves signature verification to the provider, and never discovers unknown clients', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ keys: [key] }));
  const extension = enterpriseOAuth({
    db: {} as OcmgrAuth['db'],
    publicUrl: 'https://datum.example.com',
    ensureResource: async () => {},
    fetch: fetcher,
  });
  const discovery = extension.clientDiscovery;
  if (!discovery || Array.isArray(discovery)) throw new Error('Expected one discovery');
  expect(discovery.matches('dcl_new')).toBe(true);
  expect(discovery.matches('ocmgr_old')).toBe(false);
  expect(await discovery.resolve({} as never, 'dcl_new', null)).toBeNull();
  const existing = {
    clientId: 'dcl_registered',
    clientDiscoveryId: 'ocmgr-enterprise',
    jwksUri,
    tokenEndpointAuthMethod: 'private_key_jwt',
  };
  fetcher.mockResolvedValueOnce(
    Response.json({
      keys: [
        key,
        { ...key, use: 'enc' },
        { ...key, key_ops: ['encrypt'] },
        { kty: 'oct', k: 'test-only' },
      ],
    }),
  );
  const result = await discovery.resolve({} as never, existing.clientId, existing as never);
  expect(result).toMatchObject({ jwksUri, jwks: JSON.stringify({ keys: [key] }) });
  expect(existing).not.toHaveProperty('jwks');
  expect(fetcher).toHaveBeenCalledWith(jwksUri);
  fetcher.mockRejectedValueOnce(new Error('network unavailable'));
  expect(await discovery.resolve({} as never, existing.clientId, existing as never)).toBeNull();
});

it('stores rotation time with the secret, preserves it on edits/previews, and rolls both back on failure', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2026-12-01T09:00:00Z'));
    const f = fixture();
    const service = f.service();
    const created = await service.add(config);
    const id = created.client.id;
    expect(created.client.secretRotatedAt).toBeNull();
    expect((await service.get(id)).secretRotatedAt).toBeNull();
    expect((await service.list())[0]?.secretRotatedAt).toBeNull();
    const preview = f.service({ dryRun: true });
    expect((await preview.rotateSecret(id)).client.secretRotatedAt).toBeNull();
    expect(f.rows().registration?.secretRotatedAt).toBeNull();

    vi.setSystemTime(new Date('2026-12-02T10:30:00Z'));
    const rotated = await service.rotateSecret(id);
    const time = '2026-12-02T10:30:00.000Z';
    expect(rotated.client.secretRotatedAt).toBe(time);
    expect(f.rows().registration?.secretRotatedAt).toEqual(new Date(time));
    expect((await service.get(id)).secretRotatedAt).toBe(time);
    expect((await service.list())[0]?.secretRotatedAt).toBe(time);
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
    expect((await service.update(id, { name: 'Renamed' })).secretRotatedAt).toBe(time);
    expect((await service.disable(id)).secretRotatedAt).toBe(time);
    expect((await service.enable(id)).secretRotatedAt).toBe(time);
    expect((await preview.rotateSecret(id)).client.secretRotatedAt).toBe(time);
    const before = structuredClone(f.rows());
    const update = f.authDb.update.getMockImplementation();
    expect.assert(update);
    f.authDb.update.mockImplementation((table) => {
      if (table === schema.authEnterpriseClient) throw new Error('Timestamp write failed');
      return update(table);
    });
    await expect(service.rotateSecret(id)).rejects.toThrow('Timestamp write failed');
    expect(f.rows()).toEqual(before);
    f.authDb.update.mockImplementation(update);
    const next = await service.rotateSecret(id);
    expect(next.client.secretRotatedAt).toBe('2026-12-03T12:00:00.000Z');
    expect(next.clientSecret).not.toBe(rotated.clientSecret);
    expect((await service.remove(id)).secretRotatedAt).toBe(next.client.secretRotatedAt);
  } finally {
    vi.useRealTimers();
  }
});
