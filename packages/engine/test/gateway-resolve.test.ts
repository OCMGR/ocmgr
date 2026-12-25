import { lockWorkspace, type TenantDb, type TenantTx } from '@ocmgr/db';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayCreateInput, GatewayUpdateInput, gatewayServerRow } from '../src/gateway.js';
import { ephemeralRow, ephemeralValue } from '../src/gateway-ephemeral.js';
import {
  checkPolicy,
  findReferences,
  GatewayPolicy,
  MAX_GATEWAY_REFERENCE_OCCURRENCES,
  MAX_GATEWAY_RESOLVED_BYTES,
  parseGatewayPolicy,
  previewReferences,
  resolveReferences,
} from '../src/gateway-resolve.js';
import { gatewayCallTool } from '../src/gateway-transport.js';

const id = '11111111-1111-4111-8111-111111111111';
const token = (field = 'email') => `{{datum:${id}.${field}}}`;
describe('gateway grammar and policy', () => {
  it('reports malformed URLs through schema validation', () => {
    expect(
      GatewayCreateInput.safeParse({ slug: 'test', display_name: 'Test', url: 'invalid' }).success,
    ).toBe(false);
  });
  it('does not apply create defaults to a partial update', () => {
    expect(GatewayUpdateInput.parse({ id, display_name: 'New' })).toEqual({
      id,
      display_name: 'New',
    });
  });
  it('defaults to approving no fields or tools and validates the closed vocabulary and bounds', () => {
    expect(GatewayPolicy.parse({})).toEqual({
      fields: [],
      embed: false,
      tools: [],
      max_members_per_call: 50,
      require_plan_over: 10,
      act_only: false,
    });
    for (const policy of [
      { fields: ['email.*'] },
      { fields: [], max_members_per_call: 1001 },
      { fields: [], require_plan_over: -1 },
    ])
      expect(() => parseGatewayPolicy(policy)).toThrow();
    expect(parseGatewayPolicy({ fields: ['phone'], embed: true }).embed).toBe(true);
    expect(
      parseGatewayPolicy({
        fields: [
          'email',
          'email_sha256',
          'email_md5',
          'name',
          'first_name',
          'last_name',
          'company',
          'title',
          'handle.github',
          'external_id.slack',
          'custom.Tier',
          'handle.*',
          'external_id.*',
          'custom.*',
        ],
      }).fields,
    ).toHaveLength(14);
  });
  it('walks objects and arrays and preserves unambiguous JSON Pointer paths', () => {
    expect(findReferences({ list: [null, { 'a/b~': token() }], no: 1 })).toEqual([
      { path: '$/list/1/a~1b~0', memberId: id, field: 'email' },
    ]);
    expect(findReferences(token('custom.Tier'))).toEqual([
      { path: '$', memberId: id, field: 'custom.Tier' },
    ]);
  });
  it.each([
    `private ${token()}`,
    `${token()} ${token()}`,
    `{{datum:${id}}}`,
    token('phone'),
    '{{datum:not-a-uuid.email}}',
    `${token()}junk`,
    `${token()}\n`,
    '{{datum:',
    token('email.base64'),
  ])('refuses malformed or non-whole references without exposing values (%#)', (value) => {
    try {
      findReferences({ nested: [value] });
      throw new Error('accepted');
    } catch (error) {
      expect(error).toMatchObject({ code: 'USAGE' });
      expect((error as Error).message).toContain('$/nested/0');
      expect((error as Error).message).not.toContain(value);
    }
  });
  it('refuses the complete call on field, tool or distinct member limits', () => {
    const refs = findReferences({ a: token(), b: token() });
    const allowed = parseGatewayPolicy({
      fields: ['email'],
      tools: ['send'],
      max_members_per_call: 1,
    });
    expect(() => checkPolicy(allowed, 'send', refs)).not.toThrow();
    expect(() => checkPolicy(allowed, 'other', refs)).toThrow('tools allowlist');
    expect(() => checkPolicy(parseGatewayPolicy({}), 'send', [])).toThrow('tools allowlist');
    expect(() => checkPolicy(parseGatewayPolicy({}), 'send', refs)).toThrow('tools allowlist');
    expect(() =>
      checkPolicy(allowed, 'send', [
        ...refs,
        { path: '$/c', memberId: '22222222-2222-4222-8222-222222222222', field: 'email' },
      ]),
    ).toThrow('max_members_per_call');
    expect(() =>
      checkPolicy(
        parseGatewayPolicy({ fields: ['handle.*'], tools: ['send'] }),
        'send',
        findReferences(token('handle.github')),
      ),
    ).not.toThrow();
  });
});

it('supports several embedded references with positions and refuses any malformed prefix', () => {
  const text = `Hi ${token('first_name')} ${token('last_name')}!`;
  const refs = findReferences({ text }, true);
  expect(refs).toHaveLength(2);
  expect(refs[0]).toMatchObject({
    path: '$/text',
    position: { start: 3, end: 3 + token('first_name').length },
  });
  expect(() =>
    checkPolicy(
      parseGatewayPolicy({ fields: ['first_name', 'last_name'], tools: ['send'] }),
      'send',
      refs,
    ),
  ).toThrow('embed');
  expect(() =>
    checkPolicy(
      parseGatewayPolicy({ fields: ['first_name', 'last_name'], embed: true, tools: ['send'] }),
      'send',
      refs,
    ),
  ).not.toThrow();
  for (const suffix of [
    ' {{datum:',
    ' {{datum:oops}}',
    ` {{datum:${id}}}`,
    ` {{datum:${id}.phone}}`,
  ])
    expect(() => findReferences({ text: text + suffix }, true)).toThrow('$/text');
});

vi.mock('../src/gateway.js', async (original) => ({
  ...(await original<typeof import('../src/gateway.js')>()),
  gatewayServerRow: vi.fn(),
}));
vi.mock('../src/gateway-auth.js', async (original) => ({
  ...(await original<typeof import('../src/gateway-auth.js')>()),
  gatewayUpstreamToken: vi.fn(async () => 'test-token'),
}));
vi.mock('@ocmgr/db', async (original) => ({
  ...(await original<typeof import('@ocmgr/db')>()),
  lockWorkspace: vi.fn(async () => {}),
}));
vi.mock('@ocmgr/vault', async (original) => ({
  ...(await original<typeof import('@ocmgr/vault')>()),
  lockWorkspace: vi.fn(async () => {}),
}));
vi.mock('../src/erasedGuard.js', async (original) => ({
  ...(await original<typeof import('../src/erasedGuard.js')>()),
  erasedGuard: vi.fn(async () => new Set()),
}));
vi.mock('../src/member-resolution.js', async (original) => ({
  ...(await original<typeof import('../src/member-resolution.js')>()),
  resolveMemberId: vi.fn(async (_tx, id: string) => id),
  resolveMemberIds: vi.fn(async (_tx, ids: string[]) => new Map(ids.map((id) => [id, id]))),
}));
vi.mock('../src/gateway-ephemeral.js', async (original) => ({
  ...(await original<typeof import('../src/gateway-ephemeral.js')>()),
  ephemeralRow: vi.fn(),
  ephemeralValue: vi.fn(),
}));

describe('bounded gateway resolution', () => {
  beforeEach(() => vi.clearAllMocks());
  function transaction(value = 'Resolved', bytes = 0, activeTokens = 1) {
    const dialect = new PgDialect();
    const execute = vi.fn(async (query) => {
      const statement = dialect.sqlToQuery(query).sql;
      if (statement.includes('as present')) return { rows: [{ present: false }] };
      if (statement.includes('as active from ephemeral_refs'))
        return { rows: [{ active: activeTokens }] };
      if (statement.includes('sum(bytes)')) return { rows: [{ bytes: String(bytes) }] };
      return { rows: [{ value }] };
    });
    return { tx: { execute } as unknown as TenantTx, execute, dialect };
  }
  it('resolves each member and field once for repeated whole and embedded occurrences', async () => {
    const args = {
      whole: Array.from({ length: 300 }, () => token('name')),
      text: Array.from({ length: 300 }, () => token('name') + token('title')).join(' '),
    };
    const refs = findReferences(args, true);
    const { tx, execute, dialect } = transaction();
    const result = await resolveReferences(tx, refs);
    expect(result.replacements.size).toBe(900);
    expect([...result.replacements.values()].every((value) => value === 'Resolved')).toBe(true);
    expect(
      execute.mock.calls.filter(([query]) => dialect.sqlToQuery(query).sql.endsWith(' as value')),
    ).toHaveLength(2);
    expect(lockWorkspace).toHaveBeenCalledTimes(1);
  });
  it('resolves a repeated ephemeral token once and charges every occurrence', async () => {
    vi.mocked(ephemeralRow).mockResolvedValue({
      kind: 'email',
      id,
    } as Awaited<ReturnType<typeof ephemeralRow>>);
    vi.mocked(ephemeralValue).mockResolvedValue('person@example.test');
    const refs = Array.from({ length: 100 }, (_, i) => ({
      path: `$/list/${i}`,
      token: 'opaque',
      field: 'ephemeral',
    }));
    const { tx } = transaction();
    const policy = parseGatewayPolicy({ fields: ['email'], tools: ['send'] });
    const result = await resolveReferences(tx, refs, id, policy, 'send');
    expect(result.replacements.size).toBe(100);
    expect(ephemeralRow).toHaveBeenCalledTimes(1);
    expect(ephemeralValue).toHaveBeenCalledTimes(1);
    expect(result.ephemeral).toEqual([{ token: 'opaque', kind: 'email' }]);
    const revoked = transaction('Resolved', 0, 0);
    await expect(
      resolveReferences(revoked.tx, refs, id, policy, 'send'),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    vi.mocked(lockWorkspace).mockClear();
    vi.mocked(ephemeralValue).mockResolvedValue('x'.repeat(11000));
    await expect(
      resolveReferences(tx, refs, id, policy, 'send'),
    ).rejects.toMatchObject({ code: 'USAGE' });
    expect(lockWorkspace).not.toHaveBeenCalled();
  });
  it('refuses over-cap resolution and preview before taking any lock or querying', async () => {
    const refs = Array.from({ length: MAX_GATEWAY_REFERENCE_OCCURRENCES + 1 }, (_, i) => ({
      path: `$/list/${i}`,
      memberId: id,
      field: 'email',
    }));
    const { tx, execute } = transaction();
    await expect(resolveReferences(tx, refs)).rejects.toMatchObject({ code: 'USAGE' });
    await expect(
      previewReferences(
        tx,
        parseGatewayPolicy({ fields: ['email'], tools: ['send'] }),
        'send',
        refs,
      ),
    ).rejects.toMatchObject({ code: 'USAGE' });
    expect(execute).not.toHaveBeenCalled();
    expect(lockWorkspace).not.toHaveBeenCalled();
    expect(lockVault).not.toHaveBeenCalled();
    expect(() => findReferences(Array.from({ length: refs.length }, () => token()))).toThrow(
      '1000 reference occurrences',
    );
  });
  it('refuses a stored size over budget before taking the workspace lock', async () => {
    const { tx, execute } = transaction('unused', MAX_GATEWAY_RESOLVED_BYTES + 1);
    await expect(
      resolveReferences(tx, findReferences({ name: token('name') })),
    ).rejects.toMatchObject({ code: 'USAGE' });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(lockWorkspace).not.toHaveBeenCalled();
  });
  it('rechecks cumulative escaped UTF-8 bytes after taking the fence', async () => {
    const value = 'é\n'.repeat(150000);
    const { tx } = transaction(value, 0);
    await expect(
      resolveReferences(tx, findReferences([token('name'), token('name')])),
    ).rejects.toMatchObject({ code: 'USAGE' });
    expect(lockWorkspace).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])(
    'refuses transport expansion over budget before the workspace lock (act: %s)',
    async (act) => {
      const { tx } = transaction('unused', 400000);
      const tenant = vi.fn(async (_workspace: string, run: (tx: TenantTx) => Promise<unknown>) =>
        run(tx),
      );
      const db = { tenant } as unknown as TenantDb;
      const server = {
        id,
        kind: 'mcp',
        status: 'connected',
        policy: parseGatewayPolicy({ fields: ['name'], tools: ['send'] }),
      } as unknown as Parameters<typeof gatewayCallTool>[2];
      vi.mocked(gatewayServerRow).mockResolvedValue(server);
      const args = { literal: 'x'.repeat(700000), name: token('name') };
      await expect(
        gatewayCallTool(
          db,
          id,
          server,
          'send',
          args,
          { type: 'system' },
          act ? { runKey: 'test-run', ordinal: 0 } : undefined,
        ),
      ).rejects.toMatchObject({ code: 'USAGE' });
      expect(lockWorkspace).not.toHaveBeenCalled();
    },
  );
  it('refuses over-cap transport calls before database or upstream work', async () => {
    const tenant = vi.fn();
    const db = { tenant } as unknown as TenantDb;
    const server = {
      policy: parseGatewayPolicy({ fields: ['email'], tools: ['send'] }),
    } as unknown as Parameters<typeof gatewayCallTool>[2];
    await expect(
      gatewayCallTool(
        db,
        id,
        server,
        'send',
        { values: Array.from({ length: MAX_GATEWAY_REFERENCE_OCCURRENCES + 1 }, () => token()) },
        { type: 'system' },
      ),
    ).rejects.toMatchObject({ code: 'USAGE' });
    expect(tenant).not.toHaveBeenCalled();
    expect(lockWorkspace).not.toHaveBeenCalled();
  });
});
