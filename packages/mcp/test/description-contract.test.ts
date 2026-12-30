/**
 * A tool's description is what an agent acts on, so it is a contract: what it
 * says a call will refuse, return or change has to be what the handler does.
 *
 * `unmerge_link` and `split_identity` pass `allowPinned: ctx.adminEnabled`, so
 * their descriptions must allow for an admin undoing a pin. `list_connections`
 * must point to `get_connection`, a read, for inspecting settings.
 *
 * No database: the engine calls are replaced, so this runs as a unit test.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compactInputFixture } from './tool-list-fixture.js';

const calls: { fn: string; options: Record<string, unknown> }[] = [];

vi.mock('@ocmgr/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ocmgr/engine')>();
  return {
    ...actual,
    unmergeLink: vi.fn(async (_tx: unknown, _id: string, options: Record<string, unknown>) => {
      calls.push({ fn: 'unmergeLink', options });
      return { memberId: 'm', members: [] };
    }),
    splitMemberIdentity: vi.fn(
      async (_tx: unknown, _id: string, options: Record<string, unknown>) => {
        calls.push({ fn: 'splitMemberIdentity', options });
        return { members: [] };
      },
    ),
  };
});

const { TOOL_DEFINITIONS: TOOLS_BY_NAME } = await import('../src/tools.js');
type Ctx = Parameters<(typeof TOOLS_BY_NAME)['unmerge_link']['handler']>[0];

function context(adminEnabled: boolean): Ctx {
  return {
    workspaceId: '00000000-0000-4000-8000-000000000000',
    actor: { type: 'api', id: 'test' },
    writeEnabled: true,
    adminEnabled,
    run: (fn) => fn({} as never),
  } as Ctx;
}

afterEach(() => {
  calls.length = 0;
});

describe('pinned merges', () => {
  const cases = [
    {
      tool: 'unmerge_link',
      input: { link_id: '00000000-0000-4000-8000-000000000001', reason: 'wrong person' },
    },
    {
      tool: 'split_identity',
      input: {
        member_id: '00000000-0000-4000-8000-000000000002',
        identity_id: '00000000-0000-4000-8000-000000000003',
        reason: 'wrong person',
      },
    },
  ] as const;

  for (const { tool, input } of cases) {
    it(`${tool} says what the admin scope lets it do with a pin`, async () => {
      const definition = TOOLS_BY_NAME[tool];
      for (const admin of [false, true]) {
        await definition.handler(context(admin), input as never);
        expect(calls.at(-1)?.options.allowPinned, `${tool} admin=${admin}`).toBe(admin);
      }
      // The handler removes a pin for an admin caller, so the description may
      // not tell an agent that it never will.
      expect(definition.description).not.toMatch(/will not (undo|remove) one/);
      expect(definition.description).toMatch(/pinned[^.]*admin scope[^.]*`reason`/);
    });
  }

  it('merge_members and unmerge_link agree on how a pin is undone', () => {
    expect(TOOLS_BY_NAME.merge_members.description).toMatch(/unmerge_link, the admin scope/);
  });
});

describe('reading a connection', () => {
  it('list_connections points at the read, not at a write', () => {
    const text = TOOLS_BY_NAME.list_connections.description;
    expect(text).toMatch(/get_connection[^.]*read the settings/);
    expect(text).not.toMatch(/update_connection when you need to see/);
    expect(TOOLS_BY_NAME.get_connection.write).toBe(false);
    expect(TOOLS_BY_NAME.update_connection.write).toBe(true);
  });
});

it('event administration tools direct creation to client monitoring without polling', () => {
  for (const name of [
    'list_event_triggers',
    'list_event_subscriptions',
    'cancel_event_subscription',
  ] as const) {
    const tool = TOOLS_BY_NAME[name];
    expect(tool?.description).toContain(
      'client’s own monitoring feature (events/subscribe), not a tool',
    );
    expect(tool?.description).toContain('do not fall back to polling');
  }
});

it('preserves descriptions and annotations in compact and act discovery', async () => {
  const { toolList } = await import('../src/tool-list.js');
  const full = toolList(undefined, 'full').tools;
  for (const mode of ['compact', 'act'] as const)
    for (const tool of toolList(undefined, mode).tools) {
      const original = full.find((candidate) => candidate.name === tool.name);
      expect(tool.description).toBe(original?.description);
      expect(tool.annotations).toEqual(original?.annotations);
      if (!original) throw new Error(tool.name);
      expect(tool.inputSchema).toEqual(
        mode === 'compact' ? compactInputFixture(original.inputSchema) : original.inputSchema,
      );
      expect(tool).not.toHaveProperty('outputSchema');
    }
});
