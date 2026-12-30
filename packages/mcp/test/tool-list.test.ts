import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it, vi } from 'vitest';
import * as privacy from '../src/agent-privacy.js';
import { toolHelp } from '../src/explore/discovery.js';
import { createMcpServer, SERVER_INSTRUCTIONS } from '../src/server.js';
import {
  compactDiscoveryInstructions,
  ESSENTIAL_READS,
  hostedToolScope,
  listedForScopes,
  listedInMode,
  parseToolListMode,
  toolList,
} from '../src/tool-list.js';
import { TOOLS } from '../src/tools.js';
import { compactExpected, compactInputFixture, toolListFixture } from './tool-list-fixture.js';

describe('scope-aware discovery', () => {
  it.each([
    { scopes: ['read'] },
    { scopes: ['read', 'write'] },
    { scopes: ['read', 'write', 'admin'] },
    { scopes: ['write'] },
  ])('lists only callable schemas for $scopes', async ({ scopes }) => {
    const full = await toolListFixture(true, true, { toolListMode: 'full' });
    const listed = await toolListFixture(scopes.includes('write'), scopes.includes('admin'), {
      hostedScopes: scopes,
    });
    expect(listed.result.tools).toHaveLength(
      TOOLS.filter((t) => listedForScopes(t, scopes) && listedInMode(t, 'compact')).length,
    );
    // The compact listing omits outputs and abbreviates conditional edit inputs.
    expect(listed.result.tools).toEqual(
      full.result.tools
        .filter((tool) => {
          const definition = TOOLS.find((t) => t.name === tool.name);
          return (
            definition && listedForScopes(definition, scopes) && listedInMode(definition, 'compact')
          );
        })
        .map(({ outputSchema: _output, inputSchema, ...tool }) => ({
          ...tool,
          inputSchema: compactInputFixture(inputSchema),
        })),
    );
    expect(listed.result.tools.map((t) => t.name)).not.toContain('create_api_key');
    expect(listed.result.tools.some((t) => t.name === 'create_workspace')).toBe(
      scopes.includes('admin'),
    );
    if (scopes.includes('read') || scopes.includes('write'))
      expect(listed.result.tools.map((t) => t.name)).toContain('list_event_subscriptions');
  });

  it('accounts for every withheld name without copying schemas into instructions', async () => {
    for (const scopes of [['read'], ['read', 'write'], ['read', 'write', 'admin']]) {
      const { instructions } = await toolListFixture(
        scopes.includes('write'),
        scopes.includes('admin'),
        { hostedScopes: scopes },
      );
      expect(instructions).toContain(`Your own granted scopes: ${scopes.join(', ')}.`);
      expect(instructions).toContain(
        `${TOOLS.filter((t) => !listedForScopes(t, scopes)).length} tool${TOOLS.filter((t) => !listedForScopes(t, scopes)).length === 1 ? '' : 's'} withheld`,
      );
      for (const scope of ['read', 'write', 'admin']) {
        const names = TOOLS.filter(
          (t) =>
            t.name !== 'create_api_key' &&
            t.name !== 'set_sso_provider' &&
            t.name !== 'create_scim_connection' &&
            t.name !== 'rotate_scim_token' &&
            t.name !== 'rotate_enterprise_client_secret' &&
            !listedForScopes(t, scopes) &&
            hostedToolScope(t) === scope,
        ).map((t) => t.name);
        expect(instructions).toContain(
          `${scope} scope unlocks ${names.length} withheld tool${names.length === 1 ? '' : 's'}: ${names.join(', ') || 'none'}.`,
        );
      }
      expect(instructions).toContain('unavailable to all hosted scopes: create_api_key');
      expect(instructions).not.toMatch(/inputSchema|outputSchema|"properties"/);
    }
  });

  it('lists only the subscription exception for admin-only OAuth scopes', async () => {
    const { result, instructions } = await toolListFixture(false, true, {
      hostedScopes: ['admin'],
    });
    expect.soft(result.tools.map((tool) => tool.name)).toEqual(['list_event_subscriptions']);
    expect(instructions).not.toContain('list_event_subscriptions');
  });

  it('distinguishes external calls and queued sends from local reads in SDK discovery', async () => {
    const { result } = await toolListFixture(true, true, { toolListMode: 'full' });
    const annotations = new Map(result.tools.map((tool) => [tool.name, tool.annotations]));
    for (const name of [
      'get_ops_status',
      'list_gateway_actions',
      'inspect_migration',
      'test_sso_provider',
      'list_event_subscriptions',
      'get_delivery_attempt',
      'list_destination_types',
    ]) {
      expect
        .soft(annotations.get(name), name)
        .toMatchObject({ openWorldHint: true, readOnlyHint: true });
    }
    for (const name of [
      'sync_presence',
      'create_signal_webhook',
      'manage_signal_webhook',
      'revoke_api_key',
      'resolve_review_item',
      'resolve_review_items',
      'merge_members',
      'unmerge_link',
      'bulk_unmerge',
      'undo_bulk_action',
      'split_identity',
      'redact_member',
      'send_member_card',
      'send_organisation_card',
      'send_routing_test',
      'send_sink_test',
      'send_to_sink',
      'verify_sink',
      'prepare_connection_webhook',
      'publish_events',
      'send_destination_test',
      'start_migration',
      'enrich_member',
      'add_note',
      'update_note',
      'create_routing_rule',
      'update_routing_rule',
      'add_trusted_issuer',
      'add_enterprise_client',
      'update_enterprise_client',
      'create_tracked_link',
      'resume_migration',
      'tag_activity',
    ]) {
      expect
        .soft(annotations.get(name), name)
        .toMatchObject({ openWorldHint: true, readOnlyHint: false });
    }
    for (const name of [
      'search_members',
      'list_activity',
      'list_sink_deliveries',
      'list_outbox_deliveries',
    ]) {
      expect(annotations.get(name), name).toMatchObject({
        openWorldHint: false,
        readOnlyHint: true,
      });
    }
  });

  it('excludes terminal diagnostics and grant changes from unlisted read guidance', () => {
    expect(compactDiscoveryInstructions()).not.toMatch(
      /(?:get|reset)_db_statements|reconnect_agent/,
    );
  });

  it('warns about irreversible operations during MCP initialization', async () => {
    const { instructions } = await toolListFixture(true, true);
    expect(instructions).not.toContain('Nothing deletes');
    expect(instructions).toMatch(/redact_member.*permanent/i);
    expect(instructions).toMatch(/preview.*owner approval.*scope_version/i);
    expect(instructions).toContain('destructiveHint');
  });

  it('defaults stdio to compact with writes still discrete, and opts out to full', async () => {
    const off = await toolListFixture(false, false);
    const on = await toolListFixture(true, false);
    expect(off.json).toBe(on.json);
    expect(off.result.tools.map((t) => t.name)).toEqual(
      TOOLS.filter((t) => listedInMode(t, 'compact')).map((t) => t.name),
    );
    const full = await toolListFixture(false, false, { toolListMode: 'full' });
    expect(full.result.tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
    expect(full.result.tools).toEqual(toolList(undefined, 'full').tools);
    expect(off.instructions).toBe(`${SERVER_INSTRUCTIONS}\n\n${compactDiscoveryInstructions()}`);
  });

  it('abbreviates only conditional expected objects on compact connections', async () => {
    const compact = await toolListFixture(true, true);
    const full = await toolListFixture(true, true, { toolListMode: 'full' });
    const inputs = new Map(compact.result.tools.map((t) => [t.name, t.inputSchema]));
    for (const { name, inputSchema } of full.result.tools) {
      const field = inputSchema.properties?.expected;
      if (!field) continue;
      const advertised = inputs.get(name)?.properties?.expected;
      if (name === 'submit_feedback') {
        expect(field).toMatchObject({ type: 'string' });
        expect(advertised).toEqual(field);
        continue;
      }
      expect(field, name).toMatchObject({
        type: 'object',
        additionalProperties: false,
        minProperties: 1,
        properties: expect.any(Object),
      });
      expect(
        Object.keys((field as { properties: object }).properties).length,
        name,
      ).toBeGreaterThan(0);
      expect(advertised, name).toEqual(compactExpected);
    }
  });

  it('validates the full expected input even after advertising a compact object', async () => {
    const run = vi.fn(async () => {
      throw new Error('Invalid input reached the database');
    });
    const server = createMcpServer(
      {
        workspaceId: 'test',
        actor: { type: 'api', id: 'test' },
        writeEnabled: true,
        adminEnabled: true,
        run,
      },
      { toolListMode: 'compact' },
    );
    const client = new Client({ name: 'conditional-edits', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const tag = (await client.listTools()).tools.find((t) => t.name === 'update_tag');
      expect(tag?.inputSchema.properties?.expected).toEqual(compactExpected);
      for (const expected of [{ unknown: 'guess' }, {}, 'wrong', { name: 42 }]) {
        const result = await client.callTool({
          name: 'update_tag',
          arguments: { tag: 'Mentors', description: 'New description', expected },
        });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain(
          'Supply a non-empty expected object with valid readable fields.',
        );
      }
      expect(run).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('lists the act profile with scope filtering and no output schemas', async () => {
    for (const scopes of [
      ['read'],
      ['read', 'write'],
      ['read', 'write', 'admin'],
      ['write'],
      ['admin'],
    ]) {
      const { result, instructions } = await toolListFixture(
        scopes.includes('write'),
        scopes.includes('admin'),
        {
          toolListMode: 'act',
          hostedScopes: scopes,
        },
      );
      expect(result.tools.map((t) => t.name)).toEqual(
        TOOLS.filter(
          (t) =>
            listedForScopes(t, scopes) &&
            ['explore', 'act', 'submit_feedback', ...ESSENTIAL_READS].includes(t.name),
        ).map((t) => t.name),
      );
      expect(result.tools.every((t) => !Object.hasOwn(t, 'outputSchema'))).toBe(true);
      for (const phrase of [
        'agent workflows',
        'dry_run',
        'plan_hash',
        'REST',
        'CLI',
        'ocmgr.help',
        '?tools=full',
      ])
        expect(instructions).toContain(phrase);
    }
    for (const enabled of [false, true]) {
      const { result } = await toolListFixture(enabled, false, { toolListMode: 'act' });
      expect(result.tools.map((t) => t.name).sort()).toEqual(
        ['explore', 'submit_feedback', ...ESSENTIAL_READS, ...(enabled ? ['act'] : [])].sort(),
      );
    }
  });

  it.each(['compact', 'act'] as const)(
    'retains SDK output validation behind a schema-less %s listing',
    async (mode) => {
      const server = createMcpServer(
        {
          workspaceId: 'test',
          actor: { type: 'system' },
          writeEnabled: false,
          adminEnabled: false,
          run: async () => {
            throw new Error('No database');
          },
        },
        { toolListMode: mode, hostedScopes: ['read'] },
      );
      const client = new Client({ name: 'validation-test', version: '1' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(a), client.connect(b)]);
      let mock: ReturnType<typeof vi.spyOn> | undefined;
      try {
        const listed = (await client.listTools()).tools.find((t) => t.name === 'list_connectors');
        expect(listed).toBeDefined();
        expect(listed).not.toHaveProperty('outputSchema');
        const result = CallToolResultSchema.parse(
          await client.callTool({ name: 'list_connectors', arguments: {} }),
        );
        expect(result.isError).not.toBe(true);
        const text = result.content.find((part) => part.type === 'text');
        expect(text?.type === 'text' && JSON.parse(text.text)).toEqual(result.structuredContent);
        // Bypass our handler to prove the SDK's registered output schema still guards the response.
        mock = vi.spyOn(privacy, 'invokeTool').mockResolvedValue({ invalid: true });
        const invalid = await client.callTool({ name: 'list_connectors', arguments: {} });
        expect(invalid.isError).toBe(true);
        expect(JSON.stringify(invalid)).toContain('Output validation error');
        const definition = TOOLS.find((t) => t.name === 'list_connectors');
        if (!definition) throw new Error('Missing fixture');
        expect(toolHelp(definition)).toHaveProperty('outputSchema');
      } finally {
        mock?.mockRestore();
        await client.close();
        await server.close();
      }
    },
  );
  it('keeps the measured read-scope response within its byte budget', async () => {
    const { json } = await toolListFixture(false, false, { hostedScopes: ['read'] });
    // Measured 25,054 bytes with mcp-tool-list-size.ts.
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(25_160);
  });

  // Signed continuation input and mandatory statistics grow the wire contract.
  // Measured 956 estimated tokens without output schemas; ceil(measured * 1.1).
  it('keeps explore alone under a 1,052 estimated-token wire budget', async () => {
    const { result } = await toolListFixture(false, false, { hostedScopes: ['read'] });
    const tool = result.tools.find((t) => t.name === 'explore');
    expect(tool).toBeDefined();
    expect(Math.ceil(JSON.stringify(tool).length / 4)).toBeLessThanOrEqual(1052);
  });

  it('lists thirteen essential reads plus explore and submit_feedback, and preserves event workflow writes', async () => {
    expect(ESSENTIAL_READS).toHaveLength(13);
    expect(ESSENTIAL_READS).toEqual(
      expect.arrayContaining(['list_member_timeline', 'list_outcomes']),
    );
    const { result } = await toolListFixture(false, false, { hostedScopes: ['read'] });
    expect(result.tools.map((t) => t.name).sort()).toEqual(
      ['explore', 'submit_feedback', ...ESSENTIAL_READS].sort(),
    );
    const admin = await toolListFixture(true, true, { hostedScopes: ['read', 'write', 'admin'] });
    for (const name of [
      'get_event_context',
      'list_event_subscriptions',
      'send_member_card',
      'add_note',
      'create_tag',
      'tag_member',
      'tag_members',
    ])
      expect(admin.result.tools.map((t) => t.name)).toContain(name);
    for (const tool of TOOLS.filter(
      (t) =>
        (t.write || t.adminOnly) &&
        listedInMode(t, 'compact') &&
        listedForScopes(t, ['read', 'write', 'admin']),
    ))
      expect(admin.result.tools.map((t) => t.name)).toContain(tool.name);
  });

  // A `$schema` below a tool schema's root declares a second dialect inside one
  // document (z.toJSONSchema stamps 2020-12 on whatever it converts). A strict
  // client may refuse the whole tools/list over one such node, so none may exist.
  it('keeps every tool schema in one dialect, with no nested $schema', async () => {
    const { json } = await toolListFixture(true, true, {
      toolListMode: 'full',
      hostedScopes: ['read', 'write', 'admin'],
    });
    const tools = (JSON.parse(json) as { result: { tools: Record<string, unknown>[] } }).result
      .tools;
    const nested: string[] = [];
    const dialects = new Set<unknown>();
    const walk = (node: unknown, path: string) => {
      if (Array.isArray(node)) {
        node.forEach((v, i) => {
          walk(v, `${path}[${i}]`);
        });
        return;
      }
      if (node === null || typeof node !== 'object') return;
      for (const [key, value] of Object.entries(node)) {
        if (key === '$schema') nested.push(path);
        walk(value, `${path}.${key}`);
      }
    };
    for (const tool of tools)
      for (const key of ['inputSchema', 'outputSchema'] as const) {
        const schema = tool[key] as Record<string, unknown> | undefined;
        if (schema === undefined) continue;
        if (schema.$schema !== undefined) dialects.add(schema.$schema);
        const { $schema: _root, ...rest } = schema;
        walk(rest, `${tool.name as string}.${key}`);
      }
    expect(nested).toEqual([]);
    expect([...dialects]).toEqual(['http://json-schema.org/draft-07/schema#']);
  });

  it('validates the full-list opt-out without accepting typos or empty values', () => {
    expect(parseToolListMode(undefined)).toBe('compact');
    expect(parseToolListMode('full')).toBe('full');
    expect(parseToolListMode('act')).toBe('act');
    for (const value of ['', 'compact', 'FULL', 'ACT', 'true', 'full ', 'act '])
      expect(() => parseToolListMode(value)).toThrow('full, act or omitted');
  });

  it.each(['compact', 'act'] as const)(
    'keeps unlisted reads directly callable in %s',
    async (mode) => {
      const { instructions, result } = await toolListFixture(false, false, {
        hostedScopes: ['read'],
      });
      for (const t of TOOLS.filter(
        (t) =>
          t.annotations.readOnlyHint && listedForScopes(t, ['read']) && !listedInMode(t, 'compact'),
      ))
        expect(instructions).toContain(t.name);
      expect(instructions).toContain('outside the sandbox allowlist');
      expect(result.tools.map((t) => t.name)).not.toContain('describe_connector');
      const server = createMcpServer(
        {
          workspaceId: 'test',
          actor: { type: 'api', id: 'test' },
          writeEnabled: false,
          adminEnabled: false,
          run: async () => {
            throw new Error('No database needed');
          },
        },
        { hostedScopes: ['read'], toolListMode: mode },
      );
      const client = new Client({ name: 'test', version: '1' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(a), client.connect(b)]);
      try {
        const listed = await client.listTools();
        expect(listed.tools.every((tool) => !Object.hasOwn(tool, 'outputSchema'))).toBe(true);
        const reply = CallToolResultSchema.parse(
          await client.callTool({
            name: 'describe_connector',
            arguments: { kind: 'github' },
          }),
        );
        expect(reply.isError).not.toBe(true);
        expect(reply.structuredContent).toHaveProperty('kind', 'github');
        const text = reply.content.find((part) => part.type === 'text');
        expect(text?.type === 'text' && JSON.parse(text.text)).toEqual(reply.structuredContent);
      } finally {
        await client.close();
        await server.close();
      }
    },
  );

  it('tells clients which release they are connected to', async () => {
    const server = createMcpServer(
      {
        workspaceId: 'test',
        actor: { type: 'api', id: 'test' },
        writeEnabled: false,
        adminEnabled: false,
        run: async () => {
          throw new Error('must not execute');
        },
      },
      { version: '9.8.7' },
    );
    const client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      expect(client.getServerVersion()).toMatchObject({ version: '9.8.7' });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('lists no string format that JSON Schema does not define', () => {
    const formats = new Set(
      [...JSON.stringify(toolList(undefined, 'full')).matchAll(/"format":"([^"]+)"/g)].map(
        (match) => match[1],
      ),
    );
    expect(formats).not.toContain('starts_with');
    const discovery = TOOLS.find((tool) => tool.name === 'list_discovered_targets');
    if (!discovery) throw new Error('Missing discovery tool');
    expect(JSON.stringify(toolHelp(discovery))).not.toContain('"format":"starts_with"');
  });

  it('names only inputs that act has in its instructions', async () => {
    const { instructions } = await toolListFixture(true, true, { toolListMode: 'act' });
    expect(instructions).toContain('plan_hash');
    expect(instructions).not.toContain('bindings');
  });

  it('explains valid keys on invalid direct calls', async () => {
    const server = createMcpServer({
      workspaceId: 'test',
      actor: { type: 'api', id: 'test' },
      writeEnabled: false,
      adminEnabled: false,
      run: async () => {
        throw new Error('must not execute');
      },
    });
    const client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const result = await client.callTool({
        name: 'export_members',
        arguments: { member_ids: [] },
      });
      expect(JSON.stringify(result)).toContain('Valid keys:');
      expect(JSON.stringify(result)).toContain('filter');
      const nested = await client.callTool({
        name: 'export_members',
        arguments: { filter: { memberIds: [] } },
      });
      expect(JSON.stringify(nested)).toContain('Valid keys:');
      expect(JSON.stringify(nested)).toContain('member_ids');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.each(['compact', 'act'] as const)(
    'retains FORBIDDEN for a withheld tool in %s',
    async (mode) => {
      const server = createMcpServer(
        {
          workspaceId: '00000000-0000-4000-8000-000000000001',
          actor: { type: 'api', id: 'test' },
          writeEnabled: true,
          adminEnabled: false,
          run: async () => {
            throw new Error('must refuse before database access');
          },
        },
        { hostedScopes: ['read', 'write'], toolListMode: mode },
      );
      const client = new Client({ name: 'test', version: '1' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(a), client.connect(b)]);
      try {
        expect((await client.listTools()).tools.map((t) => t.name)).not.toContain('get_ops_status');
        const result = await client.callTool({ name: 'get_ops_status', arguments: {} });
        expect(result.isError).toBe(true);
        expect(result.content).toEqual([
          expect.objectContaining({ text: expect.stringMatching(/^FORBIDDEN: .*admin scope/) }),
        ]);
      } finally {
        await client.close();
        await server.close();
      }
    },
  );
});

describe('documented delivery scope and discovery counts', () => {
  it('documents start_event_delivery in the admin events group', () => {
    const agents = readFileSync(new URL('../../../AGENTS.md', import.meta.url), 'utf8');
    const group = agents.split('- **admin** (it decides where a community')[1]?.split('\n- **')[0];
    expect(group).toContain('`start_event_delivery`');
    expect(TOOLS.find((tool) => tool.name === 'start_event_delivery')?.adminOnly).toBe(true);
  });
  it('keeps smoke checklist counts in step with scope-filtered discovery', () => {
    const smoke = readFileSync(new URL('../../../docs/mcp-smoke.md', import.meta.url), 'utf8');
    const scopes = [['read'], ['read', 'write'], ['read', 'write', 'admin']];
    const compact = scopes.map((scope) => toolList(scope).tools.length);
    const full = scopes.map((scope) => toolList(scope, 'full').tools.length);
    expect(smoke).toContain(
      `read lists ${compact[0]} tools, read+write lists ${compact[1]}, and\nread+write+admin lists ${compact[2]}.`,
    );
    expect(smoke).toContain(`scope-allowed lists have ${full.join('/')} tools.`);
    expect(smoke).toContain(`For stdio the default has ${toolList().tools.length} tools;`);
    expect(smoke).toContain(`lists the full ${toolList(undefined, 'full').tools.length}.`);
  });
});
