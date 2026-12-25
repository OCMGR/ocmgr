/**
 * What a refused call tells an agent. The message is all it has to correct
 * itself with, so it names every wrong field once, says what each one accepts,
 * and points at something the agent can reach.
 */
import { SecretInConfigError } from '@ocmgr/engine';
import { describe, expect, it } from 'vitest';
import type { ToolContext } from '../src/context.js';
import { EXPLORE_LIMITS } from '../src/explore/protocol.js';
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
  it('reports one wrong field once', () => {
    expect(issues('list_activity', { since: 'yesterday' })).toHaveLength(1);
    expect(issues('list_activity', { memberId: 'x' })).toEqual([
      expect.objectContaining({ path: 'memberId' }),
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

  it('asks for the records a push left out', () => {
    expect(issues('push_source_data', { id: ID })).toEqual([
      { path: 'payload', message: 'Give the records to push as `payload`.' },
    ]);
  });
});

describe('refusals name something an agent can do', () => {
  it('sends a gateway registration to a person, and access to a proposal', async () => {
    const refused = await failure(
      'create_gateway_server',
      { slug: 'vendor', display_name: 'Vendor', url: 'https://vendor.example/mcp' },
      { agentChannel: true },
    );
    expect(refused).toMatchObject({ code: 'FORBIDDEN' });
    expect(refused.message).toContain('Settings');
    expect(refused.message).toContain('propose_gateway_policy');
  });

  it.each(['list_workspace_users', 'get_sso_provider', 'get_scim_connection'])(
    '%s on a local server says nobody is signed in',
    async (name) => {
      expect((await failure(name, {})).message).toContain('no signed-in person');
      expect((await failure(name, {}, { hosted: true })).message).not.toContain('local MCP');
    },
  );

  it('names the credential field for a secret found in config', () => {
    const { hint } = renderError(new SecretInConfigError([{ name: 'token', env: null }]));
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
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(
    EXPLORE_LIMITS.callResultBytes / 2,
  );
});
