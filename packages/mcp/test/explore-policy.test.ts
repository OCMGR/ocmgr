import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { agentPrivacyMode } from '@ocmgr/engine';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../src/context.js';
import { EXPLORE_ALLOWLIST, EXPLORE_EXCLUSIONS } from '../src/explore/allowlist.js';
import { ExploreEnvironment } from '../src/explore/config.js';
import { compactSchema, HELP_BYTES, toolHelp } from '../src/explore/discovery.js';
import { EXPLORE_LIMITS } from '../src/explore/protocol.js';
import { runSandbox } from '../src/explore/runner.js';
import { createMcpServer } from '../src/server.js';
import { explore, exploreDispatch } from '../src/tools/explore.js';
import { TOOLS } from '../src/tools.js';

const ctx: ToolContext = {
  workspaceId: 'test',
  actor: { type: 'api', id: 'test' },
  adminEnabled: true,
  writeEnabled: true,
  run: async (fn) => {
    if (fn === agentPrivacyMode) return 'standard' as never;
    throw new Error('No database access permitted');
  },
};
afterEach(() => vi.unstubAllEnvs());
describe('explore explicit policy', () => {
  const allowed = new Set<string>(EXPLORE_ALLOWLIST);
  it('names the refused request field without repeating its value', async () => {
    const result = await runSandbox(
      `return [
        await ocmgr.gatewayHelp("", "lookup"),
        await ocmgr.gatewayHelp({secret: true}, "lookup"),
        await ocmgr.help({secret: true}),
        await ocmgr.call("test", {}, {pick: "secret"}),
        await ocmgr.call("test", {}, {pick: [""]}),
        await ocmgr.call("test", {}, {pick: ["ok", "x".repeat(257)]})
      ]`,
      async () => null,
      { bindings: 'act' },
    );
    expect(result.value).toEqual(
      ['server', 'server', 'string name', 'pick must be an array', 'pick[0]', 'pick[1]'].map(
        (field) => ({
          error: { code: 'USAGE', message: expect.stringContaining(field) },
        }),
      ),
    );
    expect(JSON.stringify(result.value)).not.toMatch(/secret|xxx/);
  });

  it('classifies every read and permits only non-admin reads', () => {
    expect(allowed.size).toBe(EXPLORE_ALLOWLIST.length);
    for (const name of [
      'list_member_timeline',
      'list_community_actions',
      'list_outcomes',
      'get_outcome_report',
    ])
      expect(allowed.has(name), name).toBe(true);
    for (const name of ['list_automations', 'get_community_action'])
      expect(allowed.has(name), name).toBe(false);
    for (const name of allowed) {
      const tool = TOOLS.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.write, name).toBe(false);
      expect(tool?.annotations.readOnlyHint, name).toBe(true);
      expect(tool?.adminOnly, name).not.toBe(true);
      expect(EXPLORE_EXCLUSIONS[name], name).toBeUndefined();
    }
    for (const tool of TOOLS.filter((t) => !t.write))
      expect(allowed.has(tool.name) || !!EXPLORE_EXCLUSIONS[tool.name], tool.name).toBe(true);
    for (const name of Object.keys(EXPLORE_EXCLUSIONS))
      expect(
        TOOLS.some((t) => t.name === name),
        name,
      ).toBe(true);
  });
  it('keeps inbound payload inspection outside explore even for admins', async () => {
    expect(
      await exploreDispatch(ctx, {
        id: 1,
        op: 'call',
        name: 'get_inbound_event',
        args: { id: '00000000-0000-4000-8000-000000000001' },
      }),
    ).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });

  it('refuses every write and admin-only tool even for an admin', async () => {
    for (const tool of TOOLS.filter((t) => t.write || t.adminOnly))
      expect(
        await exploreDispatch(ctx, { id: 1, op: 'call', name: tool.name, args: {} }),
        tool.name,
      ).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });
  it('documents export file effects and materialised segment counts', () => {
    expect(EXPLORE_EXCLUSIONS.export_members).toContain('files');
    expect(EXPLORE_EXCLUSIONS.export_organisations).not.toContain('records');
    expect(EXPLORE_EXCLUSIONS.export_activity).not.toContain('records');
    expect(TOOLS.find((t) => t.name === 'segment_status')?.description).toContain('materialised');
  });
  it('search indexes every read and help describes every tool without executing it', async () => {
    const found = (await exploreDispatch(ctx, { id: 1, op: 'search', name: '' })) as {
      name: string;
    }[];
    expect(found.map((t) => t.name)).toEqual(
      TOOLS.filter((t) => !t.write)
        .map((t) => t.name)
        .sort(),
    );
    expect(Buffer.byteLength(JSON.stringify(found))).toBeLessThanOrEqual(
      EXPLORE_LIMITS.returnBytes,
    );
    for (const { name, annotations } of TOOLS) {
      const help = await exploreDispatch(ctx, { id: 1, op: 'help', name });
      const match = found.find((result) => result.name === name);
      if (match) {
        const callableInExplore = allowed.has(name);
        expect(match, name).toMatchObject({ callableInExplore });
        expect(help, name).toMatchObject({ callableInExplore });
      }
      expect(help, name).toHaveProperty('annotations', annotations);
      expect(help, name).not.toHaveProperty('error');
      expect(help, name).toHaveProperty('outputSchema');
      expect(Buffer.byteLength(JSON.stringify(help)), name).toBeLessThanOrEqual(HELP_BYTES);
    }
    expect(await exploreDispatch(ctx, { id: 1, op: 'help', name: 'get_member' })).toMatchObject({
      name: 'get_member',
      inputSchema: { type: 'object' },
      description: expect.any(String),
    });
    expect(await exploreDispatch(ctx, { id: 1, op: 'help', name: 'evaluate_tone' })).toMatchObject({
      callableInExplore: false,
    });
  });
  it('keeps the conditional edit fields in ocmgr.help for writes', async () => {
    const result = await runSandbox('return await ocmgr.help("update_tag")', (request) =>
      exploreDispatch(ctx, request),
    );
    expect(result.value).toMatchObject({
      name: 'update_tag',
      callableInExplore: false,
      inputSchema: {
        properties: {
          expected: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] },
              description: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            },
          },
        },
      },
    });
  });
  it.each([
    ['digest', 'get_digest'],
    ['report', 'run_report'],
  ])('finds direct reads for %s', async (query, name) => {
    expect(await exploreDispatch(ctx, { id: 1, op: 'search', name: query })).toEqual(
      expect.arrayContaining([expect.objectContaining({ name })]),
    );
  });
  it('ranks an exact read name first even when longer tool names match every token', async () => {
    for (const tool of TOOLS.filter((t) => !t.write)) {
      const result = (await exploreDispatch(ctx, { id: 1, op: 'search', name: tool.name })) as {
        name: string;
      }[];
      expect.soft(result[0], tool.name).toMatchObject({
        name: tool.name,
        callableInExplore: allowed.has(tool.name),
      });
    }
  });

  it('keeps compact help schemas valid at the depth boundary', () => {
    const ajv = new Ajv2020({ strict: false });
    function checkRequired(schema: unknown, path: string) {
      if (!schema || typeof schema !== 'object') return;
      const node = schema as Record<string, unknown>;
      if (node.additionalProperties === false && Array.isArray(node.required)) {
        expect
          .soft(Object.keys(node.properties ?? {}), path)
          .toEqual(expect.arrayContaining(node.required));
      }
      for (const [key, value] of Object.entries(node)) checkRequired(value, `${path}.${key}`);
    }
    for (const tool of TOOLS) {
      const help = toolHelp(tool);
      for (const schema of [help.inputSchema, help.outputSchema]) {
        expect(ajv.validateSchema(schema as object), `${tool.name}: ${ajv.errorsText()}`).toBe(
          true,
        );
        checkRequired(schema, tool.name);
      }
    }
    expect(compactSchema({ type: 'string', enum: ['small', 'large'] }, 1)).toEqual({
      type: 'string',
      enum: ['small', 'large'],
    });
  });

  it('keeps schema keywords usable as data fields and does not force an impossible choice', () => {
    const ajv = new Ajv2020({ strict: false });
    const object = {
      type: 'object',
      properties: { properties: { type: 'string' }, $schema: { type: 'string' } },
      required: ['properties'],
      additionalProperties: false,
    };
    const value = { properties: 'details', $schema: 'custom' };
    for (const depth of [1, 2, 3]) {
      const validate = ajv.compile(compactSchema(object, depth) as object);
      expect(validate(value)).toBe(true);
      expect(validate({})).toBe(false);
      expect(validate({ ...value, extra: 1 })).toBe(false);
    }
    const choice = { oneOf: [object, { type: 'string' }] };
    const validate = ajv.compile(compactSchema(choice, 2) as object);
    expect(validate(value)).toBe(true);
    expect(validate('details')).toBe(true);
    const tagged = {
      oneOf: ['channel', 'person'].map((kind) => ({
        type: 'object',
        properties: { kind: { type: 'string', const: kind } },
        required: ['kind'],
        additionalProperties: false,
      })),
    };
    for (let depth = 1; depth <= 10; depth++)
      expect(
        ajv.compile(compactSchema(tagged, depth) as object)({ kind: 'person' }),
        `depth ${depth}`,
      ).toBe(true);
  });

  it('uses formats and removes generic integer bounds while preserving meaningful limits', () => {
    for (const format of ['uuid', 'date', 'date-time'])
      expect(
        compactSchema({ type: 'string', format, pattern: 'long-regex', maxLength: 100 }),
      ).toEqual({ type: 'string', format, maxLength: 100 });
    expect(
      compactSchema({ type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    ).toEqual({ type: 'integer' });
    expect(compactSchema({ type: 'integer', minimum: 1, maximum: 200 })).toEqual({
      type: 'integer',
      minimum: 1,
      maximum: 200,
    });
    expect(compactSchema({ type: 'string', pattern: 'custom' })).toHaveProperty(
      'pattern',
      'custom',
    );
    expect(
      compactSchema(
        { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        1,
      ),
    ).toHaveProperty('required', ['id']);
  });

  it('describes actual member and activity output shapes', async () => {
    const help = async (name: string) => await exploreDispatch(ctx, { id: 1, op: 'help', name });
    expect(await help('search_members')).toMatchObject({
      outputSchema: { properties: { members: { type: 'array' }, nextCursor: { type: 'string' } } },
    });
    expect(await help('list_activity')).toMatchObject({
      outputSchema: {
        properties: {
          events: { type: 'array' },
          nextCursor: { type: 'string' },
          total: { type: 'integer' },
        },
      },
    });
    expect(await help('get_member')).toMatchObject({
      outputSchema: {
        properties: {
          memberId: { type: 'string' },
          sources: { type: 'array', items: { type: 'string' } },
          identities: { type: 'array' },
          activityCount: { type: 'integer' },
          contributionCount: { type: 'integer' },
        },
      },
      continuation: expect.stringContaining('partial:true,cursor'),
    });
    expect(
      compactSchema(
        {
          description: 'x'.repeat(400),
          properties: { deep: { properties: { more: { type: 'string' } } } },
        },
        2,
      ),
    ).toEqual({ description: 'x'.repeat(240), properties: { deep: {} } });
  });
  it.each([
    { query: 'members activity', names: ['search_members', 'list_activity'] },
    { query: 'member', names: ['search_members', 'get_member'] },
    { query: 'activ', names: ['list_activity', 'get_activity_summary'] },
    { query: 'organisation sets', names: ['list_organisation_sets', 'get_organisation_set'] },
    { query: 'outbox deliveries', names: ['list_outbox_deliveries'] },
    { query: 'routing deliveries', names: ['list_routing_deliveries', 'list_routing_rules'] },
  ])('ranks useful reads for $query', async ({ query, names }) => {
    const found = (await exploreDispatch(ctx, { id: 1, op: 'search', name: query })) as {
      name: string;
      description: string;
    }[];
    const ranked = found.map((t) => t.name);
    for (const name of names) {
      expect(ranked.slice(0, 5)).toContain(name);
      if (ranked.includes('get_workspace_settings'))
        expect(ranked.indexOf(name)).toBeLessThan(ranked.indexOf('get_workspace_settings'));
    }
    expect(found.length).toBeLessThanOrEqual(12);
    for (const tool of found) expect(tool.description.length).toBeLessThanOrEqual(240);
  });

  it('validates input with the direct tool schema and returns errors as data', async () => {
    expect(
      await exploreDispatch(ctx, { id: 1, op: 'call', name: 'get_member', args: { id: 1 } }),
    ).toHaveProperty('error');
    const result = await explore.handler(ctx, {
      code: 'return await ocmgr.call("describe_connector", {kind:"nonexistent"})',
    });
    expect(result.error).toBeUndefined();
    expect(result.value).toMatchObject({ error: { code: 'USAGE' } });
  });
  it('rechecks live access for every nested operation', async () => {
    const access = vi.fn(async () => {
      throw new Error('revoked');
    });
    for (const op of ['search', 'help', 'call'] as const)
      expect(
        await exploreDispatch(
          { ...ctx, exploreAccess: access },
          { id: 1, op, name: 'list_connectors' },
        ),
      ).toHaveProperty('error');
    expect(access).toHaveBeenCalledTimes(3);
  });
  it.each(['off', '0', 'false', 'no', 'OFF', ' False ', ' No ', 'invalid'])(
    'refuses disabled or invalid operator switch %s',
    async (setting) => {
      vi.stubEnv('OCMGR_EXPLORE', setting);
      await expect(explore.handler(ctx, { code: 'return 1' })).rejects.toThrow('OCMGR_EXPLORE=off');
      expect(await exploreDispatch(ctx, { id: 1, op: 'search', name: '' })).toMatchObject({
        error: { code: 'FORBIDDEN', message: expect.stringContaining('OCMGR_EXPLORE=off') },
      });
    },
  );
  it('validates all fair-use settings with the schema used by doctor', () => {
    expect(ExploreEnvironment.parse({})).toMatchObject({
      OCMGR_EXPLORE_PROCESSES: 2,
      OCMGR_EXPLORE_WORKSPACE_PROCESSES: 1,
      OCMGR_EXPLORE_IN_FLIGHT: 2,
      OCMGR_EXPLORE_STATEMENT_TIMEOUT_MS: 2000,
    });
    for (const key of [
      'OCMGR_EXPLORE_PROCESSES',
      'OCMGR_EXPLORE_WORKSPACE_PROCESSES',
      'OCMGR_EXPLORE_IN_FLIGHT',
      'OCMGR_EXPLORE_STATEMENT_TIMEOUT_MS',
    ]) {
      expect(ExploreEnvironment.safeParse({ [key]: '0' }).success).toBe(false);
      expect(ExploreEnvironment.safeParse({ [key]: 'no' }).success).toBe(false);
    }
  });
  it('keeps MCP text compact and under the REST output budget for adversarial nesting', async () => {
    vi.stubEnv('OCMGR_AUTH_SECRET', 'test-only-explore-policy-key');
    const server = createMcpServer(ctx);
    const client = new Client({ name: 'explore-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      for (const code of [
        'const out=[]; for(let b=0;b<7;b++){let v=0; for(let i=0;i<4000;i++) v=[v]; out.push(v)} return out',
        'let v=0; for(let i=0;i<60;i++) v=[v]; return v',
        'return "x".repeat(100000)',
      ]) {
        const result = await client.callTool({ name: 'explore', arguments: { code } });
        const blocks = result.content as { type: string; text: string }[];
        expect(blocks[0]?.text).toBe(JSON.stringify(result.structuredContent));
        expect(Buffer.byteLength(blocks[0]?.text ?? '')).toBeLessThanOrEqual(65536 + 8192 + 1024);
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(2 * (65536 + 8192 + 2048));
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('applies the unmask gate before graph reads, including live write demotion', async () => {
    const tool = TOOLS.find((t) => t.name === 'get_review_queue');
    if (!tool) throw new Error('Missing review tool');
    await expect(
      tool.handler({ ...ctx, writeEnabled: false }, { unmask: 'emails' }),
    ).rejects.toThrow('write scope');
    expect(
      await exploreDispatch(
        { ...ctx, exploreAccess: async () => ({ writeEnabled: false, adminEnabled: false }) },
        { id: 1, op: 'call', name: 'get_review_queue', args: { unmask: 'emails' } },
      ),
    ).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });
});

it('allows saved rows/spec and refuses report rendering before invoking its binding', async () => {
  const formats: string[] = [];
  const local = {
    ...ctx,
    reportRun: async (input: { format: string }) => {
      formats.push(input.format);
      return { rows: [] };
    },
  } as unknown as ToolContext;
  for (const format of ['json', 'vega', 'csv', 'svg', 'png']) {
    const result = await exploreDispatch(local, {
      id: 1,
      op: 'call',
      name: 'run_report',
      args: { id: '00000000-0000-4000-8000-000000000001', format },
    });
    if (['json', 'vega'].includes(format)) expect(result).toEqual({ rows: [] });
    else expect(result).toMatchObject({ error: { code: 'FORBIDDEN' } });
  }
  expect(formats).toEqual(['json', 'vega']);
});
