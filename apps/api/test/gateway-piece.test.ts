import { randomBytes } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { redactMember, setCredentials } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedConnection, seedIdentity, seedIngestRun } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

// Stub only the subprocess; keep the mapped action path, auth projection, policy, audit and redaction.
const runner = vi.hoisted(() => vi.fn());
vi.mock('../../../packages/pieces/host/src/invoke.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  invokePiece: runner,
}));
describe.skipIf(databaseUrl() === null)('piece gateway direct transport and act', () => {
  let h: ApiHarness;
  let server: string;
  let connectionId: string;
  let member: string;
  const old = { keys: process.env.OCMGR_MASTER_KEYS, auth: process.env.OCMGR_AUTH_SECRET };
  beforeAll(async () => {
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    process.env.OCMGR_AUTH_SECRET = 'piece-test-only-signing-secret';
    h = await apiHarness();
    runner.mockImplementation(async ({ invocation }) => ({
      ok: true,
      store: {},
      result: {
        status: 201,
        body: { echo: invocation.propsValue.body.data.properties, other: 'stranger@example.net' },
      },
    }));
    connectionId = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connection = await seedConnection(tx, 'generic');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'piece:hubspot', enabled: true }, status: 'active' })
        .where(eq(schema.connections.id, connection));
      await setCredentials(tx, connection, { access_token: 'test-only-access' });
      const person = await seedIdentity(tx, connection, { externalId: 'gateway-contact' });
      member = person.memberId;
      const run = await seedIngestRun(tx, connection);
      await tx.insert(schema.observations).values({
        identityId: person.id,
        ingestRunId: run,
        field: 'email',
        value: 'ada@example.test',
        observedAt: new Date(),
      });
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId: member, attrs: { name: 'Ada Lovelace' } });
      return connection;
    });
    const response = await h.request('/v1/gateway-servers', {
      ...post({
        kind: 'piece',
        connection_id: connectionId,
        mapping: 'hubspot-contacts',
        slug: 'crm',
        display_name: 'CRM',
        policy: {
          fields: ['email', 'first_name', 'last_name'],
          embed: true,
          tools: ['create_contact'],
        },
      }),
      token: h.adminToken,
    });
    expect(response.status, await response.clone().text()).toBe(201);
    const created = (await response.json()) as { id: string };
    server = created.id;
  });
  afterAll(async () => {
    await h?.close();
    if (old.keys === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = old.keys;
    if (old.auth === undefined) delete process.env.OCMGR_AUTH_SECRET;
    else process.env.OCMGR_AUTH_SECRET = old.auth;
  });
  const args = () => ({
    email: `{{datum:${member}.email}}`,
    first_name: `Hi{{datum:${member}.first_name}}`,
    last_name: `{{datum:${member}.last_name}}`,
  });
  async function rpc(method: string, params: object) {
    const response = await h.request(`/mcp/${h.workspaceId}/gateway/crm`, {
      ...post({ jsonrpc: '2.0', id: 1, method, params }),
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-protocol-version': '2025-03-26',
      },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const text = await response.text();
    const data = text.split('\n').find((l) => l.startsWith('data:'));
    return JSON.parse(data ? data.slice(5) : text);
  }
  it('lists mapped schemas, resolves embedded fields, audits and returns only references', async () => {
    expect(await h.json(`/v1/gateway-servers/${server}`, { token: h.adminToken })).toMatchObject({
      kind: 'piece',
      mapping: 'hubspot-contacts',
      url: null,
    });
    const init = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    expect(init.result.instructions).toContain('accepts references embedded in strings');
    expect(await rpc('tools/list', {})).toMatchObject({
      result: { tools: [{ name: 'create_contact' }] },
    });
    const result = await rpc('tools/call', { name: 'create_contact', arguments: args() });
    expect(result.result.isError).not.toBe(true);
    expect(runner.mock.lastCall?.[0]).toMatchObject({
      name: '@activepieces/piece-hubspot',
      version: '0.9.0',
      timeoutMs: 30000,
      invocation: {
        kind: 'action',
        name: 'custom_api_call',
        propsValue: {
          method: 'POST',
          body: {
            data: {
              properties: { email: 'ada@example.test', firstname: 'HiAda', lastname: 'Lovelace' },
            },
          },
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain('ada@example.test');
    expect(JSON.stringify(result)).not.toContain('stranger@example.net');
    expect(JSON.stringify(result)).toContain('{{datum:x_');
    expect(JSON.stringify(result)).toContain(`Hi{{datum:${member}.first_name}}`);
    const audits = await h.json('/v1/resolutions');
    expect(JSON.stringify(audits)).toContain('memberId');
    expect(JSON.stringify(audits)).not.toContain('ada@example.test');
  });
  it('refuses schema, prop and policy misses before invoking the runner', async () => {
    const count = runner.mock.calls.length;
    for (const input of [
      { ...args(), email: 42 },
      { ...args(), extra: 'value' },
      { ...args(), first_name: `{{datum:${member}.email}}` },
    ])
      expect(await rpc('tools/call', { name: 'create_contact', arguments: input })).toMatchObject({
        result: { isError: true },
      });
    expect(await rpc('tools/call', { name: 'invented', arguments: args() })).toMatchObject({
      result: { isError: true },
    });
    await h.request(`/v1/gateway-servers/${server}/policy`, {
      ...post({
        policy: {
          fields: ['first_name', 'last_name'],
          embed: true,
          tools: ['create_contact'],
        },
      }),
      method: 'PUT',
      token: h.adminToken,
    });
    expect(await rpc('tools/call', { name: 'create_contact', arguments: args() })).toMatchObject({
      result: { isError: true },
    });
    expect(runner).toHaveBeenCalledTimes(count);
    await h.request(`/v1/gateway-servers/${server}/policy`, {
      ...post({
        policy: {
          fields: ['email', 'first_name', 'last_name'],
          embed: true,
          tools: ['create_contact'],
        },
      }),
      method: 'PUT',
      token: h.adminToken,
    });
  });
  it('uses the same path in act, reports plan positions, reuses ephemerals and audits without member ids', async () => {
    const before = runner.mock.calls.length;
    const code = `const a=await ocmgr.gateway('crm','create_contact',${JSON.stringify(args())}); return a;`;
    const dry = await h.json('/v1/act', post({ code, dry_run: true }));
    expect(dry).toMatchObject({
      plan: [{ references: [{}, { path: '$/first_name', position: { start: 2 } }, {}] }],
    });
    expect(runner).toHaveBeenCalledTimes(before);
    const real = await h.json('/v1/act', post({ code }));
    expect(real).toMatchObject({ value: { ok: true } });
    const text = JSON.stringify(real);
    expect(text).not.toContain('ada@example.test');
    const ephemeral = text.match(/\{\{datum:x_[A-Za-z0-9_-]+\}\}/)?.[0];
    expect(ephemeral).toBeTruthy();
    const again = await h.json(
      '/v1/act',
      post({
        code: `return await ocmgr.gateway('crm','create_contact',${JSON.stringify({ ...args(), email: ephemeral })});`,
      }),
    );
    expect(again).toMatchObject({ value: { ok: true } });
    expect(runner.mock.lastCall?.[0].invocation.propsValue.body.data.properties.email).toBe(
      'stranger@example.net',
    );
    const audits = await h.json('/v1/resolutions');
    expect(JSON.stringify(audits)).toContain('"kind":"email"');
    expect(JSON.stringify(audits)).not.toContain('stranger@example.net');
  });
  it('withholds host failures and oversized results', async () => {
    runner.mockResolvedValueOnce({ ok: false, error: 'http', httpStatus: 500 });
    expect(await rpc('tools/call', { name: 'create_contact', arguments: args() })).toMatchObject({
      result: { isError: true },
    });
    runner.mockResolvedValueOnce({ ok: true, store: {}, result: 'x'.repeat(1024 * 1024 + 1) });
    expect(await rpc('tools/call', { name: 'create_contact', arguments: args() })).toMatchObject({
      result: { isError: true },
    });
  });
  it('withholds an in-flight reply after erasure, including an otherwise unknown email', async () => {
    runner.mockImplementationOnce(async () => {
      await redactMember(h.t.db, h.workspaceId, {
        memberId: member,
        reason: 'Phase 4 late response',
      });
      return { ok: true, store: {}, result: { status: 201, body: { email: 'late@example.net' } } };
    });
    const response = await rpc('tools/call', { name: 'create_contact', arguments: args() });
    expect(response).toMatchObject({ result: { isError: true } });
    expect(JSON.stringify(response)).not.toContain('late@example.net');
    const remaining = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.ephemeralRefs),
    );
    expect(remaining).toHaveLength(1); // only the prior stranger response
  });
  it('expires vendor tokens when the same piece connection is pointed at a new account', async () => {
    const before = await rpc('tools/call', {
      name: 'create_contact',
      arguments: { first_name: 'Test', last_name: 'Contact', email: 'before@example.test' },
    });
    expect(before.result, JSON.stringify(before.result)).not.toMatchObject({ isError: true });
    const ephemeral = JSON.stringify(before).match(/\{\{datum:x_[A-Za-z0-9_-]+\}\}/)?.[0];
    expect(ephemeral).toBeTruthy();
    await h.t.db.tenant(h.workspaceId, (tx) =>
      setCredentials(tx, connectionId, { access_token: 'replacement-test-account' }),
    );
    const calls = runner.mock.calls.length;
    const after = await rpc('tools/call', {
      name: 'create_contact',
      arguments: { first_name: 'Test', last_name: 'Contact', email: ephemeral },
    });
    expect(after.result.isError).toBe(true);
    expect(runner).toHaveBeenCalledTimes(calls);
  });
});
