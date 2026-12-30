import { createHash } from 'node:crypto';
import { runWithEndpointContext, runWithTransaction } from '@better-auth/core/context';
import { getAuthTables } from '@better-auth/core/db';
import { oauthProvider } from '@better-auth/oauth-provider';
import type { DBAdapter } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { createInternalAdapter } from 'better-auth/db';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { describe, expect, it, vi } from 'vitest';
import { authSchema } from '../src/schema.js';
import {
  createScimRuntime,
  refuseLastScimOwner,
  refuseScimEmailChange,
  resolveScimIdentity,
  SCIM_LAST_OWNER,
  scimAddress,
  scimCredentialSecret,
  scimName,
} from '../src/scim.js';
import { ssoSecretAdapter } from '../src/sso-secrets.js';

const secret = 'scim-spike-test-secret-for-native-adapter-only';
function fixture() {
  const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
  const db = drizzle({ query } as never, { schema: authSchema });
  const runtime = createScimRuntime(db, { secret, publicUrl: 'https://datum.test' }, (role) =>
    String(role),
  );
  const adapter = runtime.wrapAdapter(
    ssoSecretAdapter(
      drizzleAdapter(db, { provider: 'pg', schema: authSchema, transaction: true })({
        plugins: [runtime.plugin],
      }),
      secret,
    ),
  );
  return { db, runtime, adapter, query };
}
describe('SCIM plugin prerequisites', () => {
  it('passes the actual plugin native-transaction assertion through the auth wrappers', async () => {
    const { runtime, adapter } = fixture();
    // The plugin asserts this in each endpoint, before it reads anything.
    const reconcile = (database: unknown) =>
      runtime.plugin.endpoints.reconcileSCIMProjection({
        body: { provisioningDomainId: 'domain' },
        context: { adapter: database },
      } as never);
    const fallback = { ...adapter, options: { adapterConfig: { transaction: false } } };
    await expect(reconcile(fallback)).rejects.toMatchObject({
      body: { code: 'SCIM_REQUIRES_NATIVE_TRANSACTIONS' },
    });
    await expect(reconcile(adapter)).resolves.toEqual({
      provisioningDomainId: 'domain',
      reconciledUsers: 0,
      batches: 0,
    });
  });
  it('maps all ten plugin models, including managed connections, to auth_scim tables', async () => {
    const { runtime, adapter, query } = fixture();
    expect(Object.keys(runtime.plugin.schema)).toHaveLength(10);
    const schema = getAuthTables({ plugins: [runtime.plugin] });
    for (const model of Object.keys(runtime.plugin.schema)) {
      const table = authSchema[model as keyof typeof authSchema];
      expect(getTableName(table)).toMatch(/^auth_scim_/);
      const fields = getTableColumns(table);
      const definition = schema[model];
      expect.assert(definition);
      for (const name of Object.keys(definition.fields)) expect(fields).toHaveProperty(name);
      await adapter.findMany({ model, limit: 1 });
      expect(String((query.mock.calls.at(-1) as unknown as [{ text: string }])[0].text)).toContain(
        `from "${getTableName(table)}"`,
      );
    }
  });
});
it('accepts only the exact verified domain and normalizes the address', () => {
  expect(scimAddress('ADA@ACME.TEST', 'acme.test')).toBe('ada@acme.test');
  for (const email of [
    'ada@elsewhere.test',
    'ada@sub.acme.test',
    'ada',
    'ada@@acme.test',
    'a b@acme.test',
  ])
    expect(() => scimAddress(email, 'acme.test')).toThrow();
});
it('uses stable domain-separated HKDF with a different result after secret rotation', () => {
  expect(scimCredentialSecret(secret)).toBe(scimCredentialSecret(secret));
  expect(Buffer.from(scimCredentialSecret(secret), 'base64url')).toHaveLength(32);
  expect(scimCredentialSecret(secret)).not.toBe(scimCredentialSecret(`${secret}-rotated`));
  expect(scimCredentialSecret(secret)).not.toBe(
    createHash('sha256').update(secret).digest('base64url'),
  );
});
it('refuses an email change but accepts normalized replays', () => {
  expect(() => refuseScimEmailChange('ada@acme.test', 'bob@acme.test')).toThrow();
  expect(() => refuseScimEmailChange('ada@acme.test', 'ADA@ACME.TEST')).not.toThrow();
});
it('selects managed name precedence and never supplies a preserved profile update', () => {
  expect(scimName({ displayName: 'Directory name' }, false)).toBeUndefined();
  expect(
    scimName({
      displayName: 'Display',
      name: { formatted: 'Formatted', givenName: 'Given', familyName: 'Family' },
    }),
  ).toBe('Display');
  expect(scimName({ name: { formatted: 'Formatted' } })).toBe('Formatted');
  expect(scimName({ name: { givenName: 'Given', familyName: 'Family' } })).toBe('Given Family');
});
it('explains the last-owner refusal', () => {
  expect(() => refuseLastScimOwner('owner', 1)).toThrow(
    expect.objectContaining({
      statusCode: 409,
      body: expect.objectContaining({ detail: SCIM_LAST_OWNER, scimType: 'mutability' }),
    }),
  );
  expect(() => refuseLastScimOwner('owner', 2)).not.toThrow();
  expect(() => refuseLastScimOwner('member', 1)).not.toThrow();
});

it('links only an exact verified-domain email, preserving an existing profile', async () => {
  const find = vi.fn(async (email: string) =>
    email === 'ada@acme.test' ? { id: 'existing' } : null,
  );
  expect(
    await resolveScimIdentity(
      { userName: 'ADA@ACME.TEST', primaryEmail: 'ADA@ACME.TEST' },
      'acme.test',
      find,
    ),
  ).toEqual({ action: 'link', userId: 'existing', profile: 'preserve' });
  expect(find).toHaveBeenCalledWith('ada@acme.test');
  expect(
    await resolveScimIdentity(
      { userName: 'new@acme.test', primaryEmail: 'new@acme.test' },
      'acme.test',
      find,
    ),
  ).toEqual({ action: 'create' });
  find.mockClear();
  await expect(
    resolveScimIdentity(
      { userName: 'ada@other.test', primaryEmail: 'ada@acme.test' },
      'acme.test',
      find,
    ),
  ).rejects.toThrow();
  expect(find).not.toHaveBeenCalled();
});
it('scopes the plugin session deletion to this workspace and leaves ordinary deletions unchanged', async () => {
  const { runtime } = fixture();
  const deleteMany = vi.fn(
    async (_args: { model: string; where: { field: string; value: string }[] }) => 1,
  );
  const adapter = runtime.wrapAdapter({ deleteMany } as never) as { deleteMany: typeof deleteMany };
  const args = { model: 'session', where: [{ field: 'userId', value: 'user-1' }] };
  await runtime.withConnection({ workspaceId: 'workspace-1', connectionId: 'connection-1' }, () =>
    adapter.deleteMany(args),
  );
  expect(deleteMany).toHaveBeenLastCalledWith({
    ...args,
    where: [...args.where, { field: 'activeOrganizationId', value: 'workspace-1' }],
  });
  await adapter.deleteMany(args);
  expect(deleteMany).toHaveBeenLastCalledWith(args);
});

it('refuses bulk membership deletion before it can bypass key revocation', async () => {
  const { runtime } = fixture();
  const deleteMany = vi.fn();
  const adapter = runtime.wrapAdapter({ deleteMany } as unknown as DBAdapter);
  await expect(
    adapter.deleteMany({
      model: 'member',
      where: [{ field: 'userId', value: 'user-1' }],
    }),
  ).rejects.toMatchObject({ statusCode: 400 });
  expect(deleteMany).not.toHaveBeenCalled();
});

it('does not run OAuth logout hooks for surviving sessions in another workspace', async () => {
  const { runtime } = fixture();
  // The membership projection's trigger has already removed workspace-1's session.
  const survivor = { id: 'session-2', userId: 'user-1', activeOrganizationId: 'workspace-2' };
  let sessions = [survivor];
  let inFlight = 0;
  let maxInFlight = 0;
  const query = vi.fn(async (args: Parameters<DBAdapter['findMany']>[0], remove = false) => {
    maxInFlight = Math.max(maxInFlight, ++inFlight);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      if (args.model !== 'session') return [];
      const matches = sessions.filter((session) =>
        args.where?.every((where) => session[where.field as keyof typeof session] === where.value),
      );
      if (remove) sessions = sessions.filter((session) => !matches.includes(session));
      return matches;
    } finally {
      inFlight--;
    }
  });
  const tx = {
    findMany: (args: Parameters<DBAdapter['findMany']>[0]) => query(args),
    deleteMany: async (args: Parameters<DBAdapter['deleteMany']>[0]) =>
      (await query(args, true)).length,
  };
  const adapter = runtime.wrapAdapter({
    ...tx,
    transaction: async (fn: (adapter: typeof tx) => Promise<unknown>) => fn(tx),
  } as unknown as DBAdapter);
  const logger = { error: vi.fn(), warn: vi.fn() };
  const context = { adapter, options: {}, logger };
  const provider = oauthProvider({
    loginPage: '/login',
    consentPage: '/consent',
    disableJwtPlugin: true,
  });
  const initialized = await provider.init(context as never);
  const internal = createInternalAdapter(adapter, {
    options: {},
    logger: logger as never,
    generateId: () => 'unused',
    hooks: [{ source: 'oauth-provider', hooks: initialized.options.databaseHooks }],
  });
  await runtime.withConnection({ workspaceId: 'workspace-1', connectionId: 'connection-1' }, () =>
    runWithEndpointContext({ context: context as never }, () =>
      runWithTransaction(adapter, () => internal.deleteUserSessions('user-1')),
    ),
  );
  expect(maxInFlight).toBe(1);
  expect(sessions).toEqual([survivor]);
  expect(query.mock.calls.map(([args]) => args.model)).toEqual(['session', 'session']);
  expect(logger.error).not.toHaveBeenCalled();
  // Ordinary session reads retain their original scope.
  expect(
    await adapter.findMany({ model: 'session', where: [{ field: 'userId', value: 'user-1' }] }),
  ).toEqual([survivor]);
});

it('revokes session tokens sequentially before the membership trigger ends the sessions', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const statements: { text: string; params: unknown[] }[] = [];
  const row = (table: Parameters<typeof getTableColumns>[0], values: Record<string, unknown>) =>
    Object.keys(getTableColumns(table)).map((key) => values[key] ?? null);
  const query = async (query: string | { text: string }, params: unknown[] = []) => {
    const text = typeof query === 'string' ? query : query.text;
    statements.push({ text, params });
    maxInFlight = Math.max(maxInFlight, ++inFlight);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      let rows: unknown[][] = [];
      if (text.startsWith('select')) {
        if (text.includes('from "auth_sso_provider"'))
          rows = [row(authSchema.ssoProvider, { id: 'provider-1' })];
        else if (text.includes('from "auth_user"'))
          rows = [row(authSchema.user, { id: 'user-1', email: 'person@acme.test' })];
        else if (text.includes('from "auth_member"'))
          rows = [row(authSchema.member, { id: 'member-1', role: 'member' })];
        else if (text.includes('from "auth_session"')) rows = [[1]];
      } else if (text.startsWith('delete from "auth_member"')) rows = [['member']];
      return { rows, rowCount: rows.length };
    } finally {
      inFlight--;
    }
  };
  const db = drizzle({ query } as never, { schema: authSchema });
  const runtime = createScimRuntime(db, { secret, publicUrl: 'https://datum.test' }, String);
  const projection = runtime.plugin.options.projection;
  expect.assert(projection);
  await runtime.withConnection(
    { workspaceId: 'workspace-1', connectionId: 'connection-1', admin: { operator: true } },
    () =>
      db.transaction(async () =>
        projection.reconcileUser(
          {
            provisioningDomainId: 'workspace-1',
            userId: 'user-1',
            active: false,
            sources: [],
            grants: [],
          },
          { database: {} as never },
        ),
      ),
  );
  expect(maxInFlight).toBe(1);
  const memberDelete = statements.findIndex(({ text }) =>
    text.startsWith('delete from "auth_member"'),
  );
  expect(memberDelete).toBeGreaterThan(0);
  const revocations = statements
    .slice(0, memberDelete)
    .filter(({ text }) => text.startsWith('update'));
  expect(revocations).toHaveLength(2);
  for (const { text, params } of revocations) {
    expect(text).toContain('"session_id" in (select "id" from "auth_session"');
    expect(text).toContain('"auth_session"."user_id" =');
    expect(text).toContain('"auth_session"."active_organization_id" =');
    expect(text).toContain('"revoked" is null');
    expect(params.slice(-2)).toEqual(['user-1', 'workspace-1']);
  }
  expect(revocations[0]?.text).toContain('update "auth_oauth_access_token"');
  expect(revocations[1]?.text).toContain(
    'not ("auth_oauth_refresh_token"."scopes" @> \'["offline_access"]\'::jsonb)',
  );
  const enterprise = statements.filter(({ text }) =>
    text.startsWith('update "auth_enterprise_grant"'),
  );
  expect(enterprise).toHaveLength(1);
  expect(enterprise[0]?.text).toContain('"generation" = "auth_enterprise_grant"."generation" + 1');
  expect(enterprise[0]?.text).toContain(
    'where ("auth_enterprise_grant"."organization_id" = $2 and "auth_enterprise_grant"."user_id" = $3 and "auth_enterprise_grant"."revoked_at" is null)',
  );
  expect(enterprise[0]?.params).toEqual([expect.any(String), 'workspace-1', 'user-1']);
});
