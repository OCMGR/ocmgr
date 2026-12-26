/**
 * What a refused call tells an agent. The message is all it has to correct
 * itself with, so it names every wrong field once, says what each one accepts,
 * and points at something the agent can reach.
 */
import { ActivityReadValidation, classifyError, SecretInConfigError } from '@ocmgr/engine';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ToolContext } from '../src/context.js';
import { project } from '../src/explore/projection.js';
import { EXPLORE_LIMITS } from '../src/explore/protocol.js';
import { guidanceText } from '../src/guidance.js';
import { inputAliases } from '../src/input-aliases.js';
import { renderError } from '../src/server.js';
import { toolList } from '../src/tool-list.js';
import { TOOLS } from '../src/tools.js';

const tool = (name: string) => {
  const found = TOOLS.find((t) => t.name === name);
  if (found === undefined) throw new Error(`no tool ${name}`);
  return found;
};
const issues = (name: string, input: unknown) => {
  const parsed = tool(name).input.safeParse(input);
  if (parsed.success) throw new Error(`${name} accepted the input`);
  return parsed.error.issues.map(({ message, path }) => ({ message, path: path.join('.') }));
};
const ID = '00000000-0000-4000-8000-000000000002';
const context = (over: Partial<ToolContext>) =>
  ({
    workspaceId: '00000000-0000-4000-8000-000000000001',
    actor: { type: 'user', id: 'ada@acme.io' },
    writeEnabled: true,
    adminEnabled: true,
    surface: 'mcp',
    run: () => {
      throw new Error('the transaction should not have opened');
    },
    ...over,
  }) as unknown as ToolContext;
async function failure(name: string, input: unknown, over: Partial<ToolContext> = {}) {
  const parsed = tool(name).input.parse(input);
  try {
    await tool(name).handler(context(over), parsed);
  } catch (err) {
    return renderError(err);
  }
  throw new Error(`${name} did not refuse`);
}

describe('selectors with two spellings', () => {
  it('leaves raw field issues untouched for subsequent refinements', () => {
    const input = inputAliases('tag_member', z.object({ member_id: z.string() })).superRefine(
      (_, ctx) => {
        expect(ctx.issues[0]).not.toHaveProperty('schema');
      },
      { when: () => true },
    );
    expect(input.safeParse({ memberId: 42 }).success).toBe(false);
  });

  it('skips presence ordering when a calendar day is invalid', () => {
    expect(issues('list_presence', { from: 'z', to: '2025-05-04' })).toEqual([
      { path: 'from', message: expect.any(String) },
    ]);
  });

  it('checks activity order only for valid endpoints', () => {
    const since = '2026-01-01T00:00:00Z';
    for (const until of ['bad', '2025-01-01'])
      expect(issues('list_activity', { since, until })).toEqual([
        { path: 'until', message: expect.stringMatching(/datetime/) },
      ]);
    expect(issues('list_activity', { since, until: since })).toEqual([
      { path: 'until', message: 'until must be later than since' },
    ]);
    const first = '2026-01-01 00:00:00.000001+00';
    const second = '2026-01-01 00:00:00.000002+00';
    expect(ActivityReadValidation.safeParse({ since: first, until: second }).success).toBe(true);
    expect(ActivityReadValidation.safeParse({ since: second, until: first }).success).toBe(false);
  });

  it('prints identical union failures once and keeps the original issues', () => {
    const { error } = tool('set_segment_member_status').input.safeParse({
      segment: 'champions',
      memberId: ID,
      snooze_until: 42,
    });
    const result = classifyError(error);
    expect(result.message).toBe(
      'invalid input: snooze_until: Invalid input: expected string, received number',
    );
    expect(result.details).toBe(error?.issues);
    const distinct = z.union([z.string(), z.boolean()]).safeParse(42);
    expect(classifyError(distinct.error).message).toMatch(/expected string.*expected boolean/);
  });

  it('reports one wrong field once', () => {
    expect(issues('list_activity', { since: 'yesterday' })).toHaveLength(1);
    expect(issues('list_activity', { memberId: 'x' })).toEqual([
      expect.objectContaining({ path: 'memberId' }),
    ]);
  });

  it('keeps independent cross-field issues once beside field and alias errors', () => {
    const segment = 'champions';
    expect(issues('set_segment_member_status', { segment, status: ' ' })).toEqual([
      { path: 'status', message: expect.any(String) },
      { path: '', message: expect.stringContaining('give memberId') },
    ]);
    expect(issues('list_presence', { from: '2025-01-02', to: '2025-01-01', limit: 0 })).toEqual([
      { path: 'limit', message: expect.any(String) },
      { path: '', message: 'from must precede to' },
    ]);
    expect(
      issues('set_segment_member_status', {
        segment,
        memberId: ID,
        member_id: ID.replace(/2$/, '3'),
      }),
    ).toEqual([
      { path: 'member_id', message: expect.stringContaining('must agree') },
      { path: '', message: 'give status or snooze_until' },
    ]);
    expect(
      issues('set_segment_member_status', { segment, memberId: ID, snooze_until: 42 }),
    ).toEqual([
      { path: 'snooze_until', message: 'Invalid input: expected string, received number' },
    ]);
    expect(issues('list_activity', { unexpected: true })).toHaveLength(1);
    expect(issues('tag_member', [])).toEqual([{ path: '', message: expect.any(String) }]);
  });

  it('reports invalid conflicting workspace settings without throwing out of safeParse', () => {
    expect(issues('set_workspace_settings', { usageCapEvents: -1, usage_cap_events: 29 })).toEqual([
      { path: 'usageCapEvents', message: expect.any(String) },
      { path: 'usageCapEvents', message: expect.stringContaining('must agree') },
    ]);
  });

  it('names a missing selector beside the other problems', () => {
    expect(issues('tag_member', {}).map((issue) => issue.path)).toEqual(['tag', 'member_id']);
    expect(issues('inspect_migration', {}).map((issue) => issue.path)).toEqual([
      'transport',
      'connectionId',
    ]);
  });

  it('says in the listed schema that one of the two is required', () => {
    const listed = toolList(undefined, 'full').tools.find((t) => t.name === 'tag_member');
    const properties = listed?.inputSchema.properties as Record<string, { description?: string }>;
    expect(properties.member_id?.description).toContain('Required unless memberId is given.');
    expect(tool('tag_member').input.safeParse({ memberId: ID, tag: 'champion' }).success).toBe(
      true,
    );
  });

  it('takes member_id for one member’s segment status, as setting it does', () => {
    expect(
      tool('get_segment_member_status').input.parse({ segment: 'champions', member_id: ID }),
    ).toMatchObject({ memberId: ID });
  });
});

describe('fields that take one of several shapes', () => {
  it('says what each shape is instead of "Invalid input"', () => {
    expect(issues('list_outbox_deliveries', { status: 'nope' })[0]?.message).toMatch(
      /"saved".*"attention"/,
    );
    expect(issues('get_destination_volume', {})[0]?.message).toBe(
      'Invalid input: expected "*" or array, received undefined',
    );
  });

  it('keeps nested union paths ahead of long alternatives', () => {
    const destination = { type: 'webhook', topics: '*', config: {} };
    expect(
      issues('create_destination', { ...destination, config: { custom_headers: { 'X-Test': 7 } } }),
    ).toEqual([
      {
        path: 'config.custom_headers',
        message:
          'Invalid input: expected string, received object; or X-Test: Invalid input: expected string, received number',
      },
    ]);
    const message = issues('create_destination', {
      ...destination,
      topics: ['member.created', 'BAD'],
    })[0]?.message;
    expect(message).toContain('1: ');
    expect(message?.length).toBeLessThanOrEqual(600);
  });

  it('asks for the records a push left out', () => {
    const missing = issues('push_source_data', { id: ID });
    expect(tool('push_source_data').input.safeParse({ id: ID, payload: null }).success).toBe(true);
    expect(missing).toEqual([
      { path: 'payload', message: 'Give the records to push as `payload`.' },
    ]);
  });
});

describe('refusals name something an agent can do', () => {
  it.each([
    ['create_scim_connection', {}],
    ['rotate_scim_token', {}],
    [
      'add_enterprise_client',
      { name: 'Gateway', authMethod: 'client_secret_basic', allowedGrants: ['token_exchange'] },
    ],
    ['rotate_enterprise_client_secret', { id: ID }],
  ] as const)('gives local %s the same credential advice as hosted MCP', async (name, input) => {
    const hosted = await failure(name, input, { hosted: true });
    expect(hosted.message).toContain('Settings → Security');
    for (const adminEnabled of [true, false])
      expect(await failure(name, input, { adminEnabled })).toMatchObject({
        code: 'CONFIG',
        message: hosted.message,
      });
  });

  it.each([
    [
      'create_gateway_server',
      { slug: 'vendor', display_name: 'Vendor', url: 'https://vendor.example/mcp' },
    ],
    ['update_gateway_server', { id: ID, display_name: 'Vendor' }],
  ] as const)('explains the owner and proposal steps for %s', async (name, input) => {
    const refused = await failure(name, input, { agentChannel: true });
    expect(refused).toMatchObject({ code: 'FORBIDDEN' });
    expect(refused.message).toContain('Settings → Agents & privacy → Gateways');
    expect(refused.message).toMatch(/connects.*list_gateway_actions.*propose_gateway_policy/);
  });

  it.each([
    'list_workspace_users',
    'get_sso_provider',
    'get_scim_connection',
    'list_trusted_issuers',
    'list_enterprise_clients',
  ])('%s on a local server says nobody is signed in', async (name) => {
    expect((await failure(name, {}, { adminEnabled: false })).message).toContain(
      'no signed-in person',
    );
    const hosted = await failure(name, {}, { hosted: true, adminEnabled: false });
    expect(hosted.message).not.toContain('local MCP');
    if (name !== 'list_workspace_users') expect(hosted.message).toContain('admin scope');
  });

  it('points to the id in the event list', async () => {
    const refused = await failure(
      'get_event_context',
      { eventId: '.commonroom' },
      {
        run: ((fn: (tx: unknown) => unknown) => fn({})) as never,
      },
    );
    expect(refused.message).toContain('events[].id from list_events');
  });

  it('preserves destination paths alongside tool names on each surface', () => {
    const fields = 'config.list_events, credentials.list_events';
    for (const surface of ['rest', 'cli', 'mcp'] as const)
      expect(guidanceText(fields, surface)).toBe(fields);
  });

  it('names the credential field for a secret found in config', () => {
    const error = new SecretInConfigError([{ name: 'token', env: 'GITHUB_TOKEN' }]);
    const { hint } = renderError(error);
    expect(hint).not.toContain('GITHUB_TOKEN');
    expect(guidanceText(error.hint, 'rest')).not.toContain('GITHUB_TOKEN');
    expect(guidanceText(error.hint, 'cli')).toContain('GITHUB_TOKEN');
    expect(hint).toContain('credentials.token');
    expect(hint).not.toContain('--secret');
  });
});

it('returns a webhook hint without terminal commands', async () => {
  const webhook = async () => ({
    url: null,
    transport: 'direct' as const,
    status: 'unavailable' as const,
    hint: 'Set it up first (CLI: `ocmgr connection webhook prepare`).',
  });
  const prepare = (surface: 'mcp' | 'rest') =>
    tool('prepare_connection_webhook').handler(
      context({ surface, webhook } as Partial<ToolContext>),
      tool('prepare_connection_webhook').input.parse({ id: ID }),
    ) as Promise<{ hint: string }>;
  expect((await prepare('mcp')).hint).not.toContain('ocmgr ');
  expect((await prepare('rest')).hint).not.toContain('ocmgr ');
});

it('keeps the event catalogue small enough for one explore call', async () => {
  const result = await tool('list_event_triggers').handler(
    context({
      run: ((fn: (tx: unknown) => unknown) => fn({ execute: async () => ({ rows: [] }) })) as never,
    }),
    {},
  );
  expect(tool('list_event_triggers').description).toContain(
    '{pick:["events.name","events.label"]}',
  );
  const picked = project(result, ['events.name', 'events.label']);
  expect(picked).toMatchObject({
    events: expect.arrayContaining([{ name: expect.any(String), label: expect.any(String) }]),
  });
  expect(Buffer.byteLength(JSON.stringify(picked))).toBeLessThan(EXPLORE_LIMITS.returnBytes);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(
    EXPLORE_LIMITS.callResultBytes / 2,
  );
});
