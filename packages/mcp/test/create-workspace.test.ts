import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WORKSPACE_PERSON_HINT } from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import { invokeTool } from '../src/agent-privacy.js';
import type { ToolContext } from '../src/context.js';
import { createMcpServer } from '../src/server.js';
import { create_workspace } from '../src/tools/operations.js';

const id = '00000000-0000-4000-8000-000000000001';
const result = { id, name: 'Another community', slug: 'another-community', billingWorkspaceId: id };
const context = (): ToolContext => ({
  workspaceId: id,
  actor: { type: 'user', id: 'owner' },
  writeEnabled: true,
  adminEnabled: true,
  run: async () => {
    throw new Error('Unexpected tenant access');
  },
});

describe('create_workspace', () => {
  it('validates a strict trimmed input and declares non-idempotent, non-destructive admin creation', () => {
    expect(create_workspace.input.parse({ name: '  Community  ' })).toEqual({ name: 'Community' });
    for (const args of [
      { name: ' ' },
      { name: 'x'.repeat(81) },
      { name: 'ok', creatorUserId: 'other' },
    ])
      expect(create_workspace.input.safeParse(args).success).toBe(false);
    expect(create_workspace).toMatchObject({
      write: true,
      adminOnly: true,
      annotations: { destructiveHint: false, idempotentHint: false },
    });
  });
  it.each(['masked', 'pseudonymous'] as const)(
    'permits person-bound creation under %s privacy',
    async (mode) => {
      const createWorkspace = vi.fn(async () => result);
      const ctx = {
        ...context(),
        createWorkspace,
        agentChannel: true,
        agentPrivacy: { mode: Promise.resolve(mode) },
      };
      expect(await invokeTool(create_workspace, ctx, { name: result.name })).toEqual(result);
      expect(createWorkspace).toHaveBeenCalledExactlyOnceWith({ name: result.name });
    },
  );
  it('refuses a non-admin even when a person capability is present', async () => {
    const createWorkspace = vi.fn(async () => result);
    await expect(
      create_workspace.handler(
        { ...context(), adminEnabled: false, createWorkspace },
        { name: 'Child' },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(createWorkspace).not.toHaveBeenCalled();
  });
  it.each(['api', 'system'] as const)(
    'refuses %s without a person capability, even with admin access',
    async (type) => {
      await expect(
        create_workspace.handler({ ...context(), actor: { type } }, { name: 'Child' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', hint: WORKSPACE_PERSON_HINT });
    },
  );
  it.each([false, true])(
    'renders the person hint over stdio-equivalent SDK transport with write=%s',
    async (writeEnabled) => {
      const server = createMcpServer({
        ...context(),
        actor: { type: 'system' },
        writeEnabled,
        adminEnabled: false,
      });
      const client = new Client({ name: 'workspace-test', version: '1' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(a), client.connect(b)]);
      try {
        const reply = await client.callTool({
          name: 'create_workspace',
          arguments: { name: 'Child' },
        });
        expect(reply.isError).toBe(true);
        expect(JSON.stringify(reply)).toContain('FORBIDDEN');
        expect(JSON.stringify(reply)).toContain(WORKSPACE_PERSON_HINT);
      } finally {
        await client.close();
        await server.close();
      }
    },
  );
});
