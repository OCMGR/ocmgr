/**
 * list_my_workspaces: a connection reads one workspace, so the agent answers
 * "what about my other workspace?" with that workspace's own MCP address.
 * No database: the workspace identity read is replaced.
 */
import { describe, expect, it, vi } from 'vitest';

const CURRENT = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';

vi.mock('@ocmgr/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ocmgr/engine')>();
  return {
    ...actual,
    getWorkspaceIdentity: vi.fn(async () => ({
      workspaceId: CURRENT,
      workspaceName: 'Lumen community',
      mcpUrl: null,
    })),
  };
});

const { TOOL_DEFINITIONS } = await import('../src/tools/index.js');
type Ctx = Parameters<(typeof TOOL_DEFINITIONS)['list_my_workspaces']['handler']>[0];

function context(
  memberships?: Awaited<
    ReturnType<NonNullable<NonNullable<Ctx['workspaceAccess']>['memberships']>>
  >,
): Ctx {
  return {
    workspaceId: CURRENT,
    actor: { type: 'user', id: 'u1' },
    writeEnabled: false,
    adminEnabled: false,
    publicUrl: 'https://acme.ocmgr.com',
    run: (fn) => fn({} as never),
    ...(memberships === undefined
      ? {}
      : { workspaceAccess: { memberships: async () => memberships } as never }),
  } as Ctx;
}

describe('list_my_workspaces', () => {
  it("lists the person's workspaces with each one's own MCP address", async () => {
    const out = await TOOL_DEFINITIONS.list_my_workspaces.handler(
      context([
        { workspaceId: CURRENT, name: 'Lumen community', role: 'owner' },
        { workspaceId: OTHER, name: 'Lumen (Test)', role: 'owner' },
      ]),
      {},
    );
    expect(out).toEqual({
      person: true,
      workspaces: [
        {
          id: CURRENT,
          name: 'Lumen community',
          role: 'owner',
          current: true,
          mcpUrl: `https://acme.ocmgr.com/mcp/${CURRENT}`,
        },
        {
          id: OTHER,
          name: 'Lumen (Test)',
          role: 'owner',
          current: false,
          mcpUrl: `https://acme.ocmgr.com/mcp/${OTHER}`,
        },
      ],
    });
  });

  it('lists only this workspace without a person (API key or terminal)', async () => {
    for (const ctx of [context(), context(null)]) {
      const out = await TOOL_DEFINITIONS.list_my_workspaces.handler(ctx, {});
      expect(out).toEqual({
        person: false,
        workspaces: [
          {
            id: CURRENT,
            name: 'Lumen community',
            role: null,
            current: true,
            mcpUrl: `https://acme.ocmgr.com/mcp/${CURRENT}`,
          },
        ],
      });
    }
  });
});
