import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../src/context.js';
import { createMcpServer } from '../src/server.js';
import { TOOL_DEFINITIONS } from '../src/tools/index.js';

const view = {
  id: 'registration',
  workspaceId: '00000000-0000-4000-8000-000000000001',
  clientId: 'dcl_example',
  name: 'Gateway',
  authMethod: 'client_secret_basic',
  jwksUri: null,
  allowedGrants: ['token_exchange'],
  enabled: true,
  createdBy: 'owner',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  disabledAt: null,
  secretRotatedAt: null,
};
const config = {
  name: 'Gateway',
  authMethod: 'client_secret_basic',
  allowedGrants: ['token_exchange'],
  enabled: true,
};
function fixture(owner = true, admin = true, hosted = false) {
  const service = {
    assertOwner: vi.fn(async () => {
      if (!owner) throw Object.assign(new Error('Owner required'), { code: 'FORBIDDEN' });
    }),
    list: vi.fn(async () => [view]),
    get: vi.fn(async () => view),
    update: vi.fn(async () => view),
    remove: vi.fn(async () => view),
    add: vi.fn(async () => ({ client: view, clientSecret: 'dcs_show_once' })),
    rotateSecret: vi.fn(async () => ({ client: view, clientSecret: 'dcs_rotated' })),
  };
  const factory = vi.fn((_dryRun: boolean) => service);
  return {
    service,
    factory,
    ctx: { adminEnabled: admin, hosted, enterpriseClientAccess: factory } as unknown as ToolContext,
  };
}
const calls = [
  ['list_enterprise_clients', {}],
  ['add_enterprise_client', config],
  ['update_enterprise_client', { id: view.id, enabled: false }],
  ['rotate_enterprise_client_secret', { id: view.id }],
  ['remove_enterprise_client', { id: view.id }],
] as const;
describe('gateway client tool boundary', () => {
  for (const [name, input] of calls) {
    const tool = TOOL_DEFINITIONS[name];
    const call = (ctx: ToolContext, value: unknown = input) =>
      (tool.handler as (ctx: ToolContext, input: unknown) => Promise<unknown>)(ctx, value);
    it(`${name} requires admin and owner`, async () => {
      for (const [owner, admin] of [
        [false, true],
        [true, false],
      ]) {
        const { ctx, service } = fixture(owner, admin);
        await expect(call(ctx)).rejects.toMatchObject({ code: 'FORBIDDEN' });
        for (const method of ['list', 'get', 'add', 'update', 'rotateSecret', 'remove'] as const)
          expect(service[method]).not.toHaveBeenCalled();
      }
    });
    it(`${name} validates output and passes previews to the service`, async () => {
      const { ctx, factory } = fixture();
      const result = await call(
        ctx,
        tool.input.parse({ ...input, ...(tool.write ? { dry_run: true } : {}) }),
      );
      expect(tool.output.safeParse(result).success).toBe(true);
      expect(factory).toHaveBeenCalledWith(tool.write);
    });
  }
  it('withholds hosted secret creation and every rotation before calling the service', async () => {
    const { ctx, factory } = fixture(true, true, true);
    for (const authMethod of ['client_secret_basic', 'client_secret_post'] as const) {
      await expect(
        TOOL_DEFINITIONS.add_enterprise_client.handler(ctx, {
          ...config,
          authMethod,
          allowedGrants: ['token_exchange'],
        }),
      ).rejects.toThrow('Settings → Security → Gateway clients');
    }
    await expect(
      TOOL_DEFINITIONS.rotate_enterprise_client_secret.handler(ctx, { id: view.id, dry_run: true }),
    ).rejects.toThrow('ocmgr idp client');
    expect(factory).not.toHaveBeenCalled();
  });
  it('allows hosted private-key registration without a secret', async () => {
    const { ctx, service } = fixture(true, true, true);
    service.add.mockResolvedValueOnce({
      client: { ...view, authMethod: 'private_key_jwt' },
      clientSecret: undefined,
    } as never);
    const input = TOOL_DEFINITIONS.add_enterprise_client.input.parse({
      ...config,
      authMethod: 'private_key_jwt',
      jwksUri: 'https://gateway.example/jwks',
    });
    const result = await TOOL_DEFINITIONS.add_enterprise_client.handler(ctx, input);
    expect(result.clientSecret).toBeUndefined();
    expect(service.add).toHaveBeenCalledWith(input);
  });
  it('reads one registration without returning a secret', async () => {
    const { ctx, service } = fixture();
    const result = await TOOL_DEFINITIONS.list_enterprise_clients.handler(ctx, { id: view.id });
    expect(service.get).toHaveBeenCalledWith(view.id);
    expect(JSON.stringify(result)).not.toMatch(/clientSecret|dcs_/);
  });
  it('keeps the MCP write gate ahead of mutations', async () => {
    const { ctx, factory } = fixture();
    const server = createMcpServer({ ...ctx, writeEnabled: false });
    const client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const result = await client.callTool({ name: 'add_enterprise_client', arguments: config });
      expect(result.isError).toBe(true);
      expect(factory).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });
});

it('derives hosted withholding from server options, not caller input', async () => {
  const { ctx, factory } = fixture();
  const server = createMcpServer(
    { ...ctx, writeEnabled: true },
    { hostedScopes: ['read', 'write', 'admin'] },
  );
  const client = new Client({ name: 'hosted-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    const listing = await client.listTools();
    expect(listing.tools.map((t) => t.name)).toContain('add_enterprise_client');
    expect(listing.tools.map((t) => t.name)).not.toContain('rotate_enterprise_client_secret');
    for (const [name, args] of [
      ['add_enterprise_client', config],
      ['rotate_enterprise_client_secret', { id: view.id }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain('Gateway clients');
    }
    expect(factory).not.toHaveBeenCalled();
  } finally {
    await client.close();
    await server.close();
  }
});

it('requires a real setting on updates even after extending the schema with id and dry_run', () => {
  expect(TOOL_DEFINITIONS.update_enterprise_client.input.safeParse({ id: view.id }).success).toBe(
    false,
  );
  expect(
    TOOL_DEFINITIONS.update_enterprise_client.input.safeParse({ id: view.id, dry_run: true })
      .success,
  ).toBe(false);
  expect(
    TOOL_DEFINITIONS.update_enterprise_client.input.parse({ id: view.id, enabled: false }),
  ).toEqual({ id: view.id, enabled: false });
});

it.each([null, '2026-12-02T10:30:00.000Z'])(
  'carries nullable rotation metadata through every tool output (%s)',
  async (secretRotatedAt) => {
    const client = { ...view, secretRotatedAt };
    const { ctx, service } = fixture();
    service.list.mockResolvedValue([client] as never);
    service.get.mockResolvedValue(client as never);
    service.update.mockResolvedValue(client as never);
    service.remove.mockResolvedValue(client as never);
    service.add.mockResolvedValue({ client, clientSecret: 'dcs_show_once' } as never);
    service.rotateSecret.mockResolvedValue({ client, clientSecret: 'dcs_rotated' } as never);
    for (const [name, input] of calls) {
      const tool = TOOL_DEFINITIONS[name];
      const result = await tool.handler(ctx, tool.input.parse(input) as never);
      const parsed = tool.output.parse(result);
      const clients = 'clients' in parsed ? parsed.clients : [parsed.client];
      expect(clients[0]?.secretRotatedAt).toBe(secretRotatedAt);
    }
    const result = await TOOL_DEFINITIONS.list_enterprise_clients.handler(ctx, { id: view.id });
    expect(result.clients[0]?.secretRotatedAt).toBe(secretRotatedAt);
  },
);
