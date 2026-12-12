import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { addNote } from '@ocmgr/engine';
import { recordEvent } from '@ocmgr/events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { directContext } from '../src/context.js';
import { createMcpServer } from '../src/server.js';

describe.skipIf(databaseUrl() === null)('MCP note author and scope', () => {
  let t: TestDatabase, ws: string, note: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    note = await t.db.tenant(ws, async (tx) => {
      const person = await seedIdentity(tx, await seedConnection(tx));
      return (
        await addNote(
          tx,
          {
            targetType: 'member',
            targetId: person.memberId,
            body: 'Original',
            requestId: 'mcp-note',
          },
          { type: 'user', id: 'connected-user' },
        )
      ).id;
    });
  });
  afterAll(async () => {
    await t?.close();
  });
  it('returns a keyed note receipt over MCP without a second note', async () => {
    const member = await t.db.tenant(
      ws,
      async (tx) => (await seedIdentity(tx, await seedConnection(tx))).memberId,
    );
    const server = createMcpServer(
      directContext({
        db: t.db,
        workspaceId: ws,
        actor: { type: 'user', id: 'workflow' },
        writeEnabled: true,
      }),
    );
    const client = new Client({ name: 'retry-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const event = await t.db.tenant(ws, (tx) =>
        recordEvent(tx, { topic: 'member.created', data: { member_id: member, sources: [] } }),
      );
      const args = {
        event_id: event.id,
        targetType: 'member',
        targetId: member,
        body: 'Workflow note',
        idempotency_key: 'event:mcp',
      };
      const first = await client.callTool({ name: 'add_note', arguments: args });
      const replay = await client.callTool({ name: 'add_note', arguments: args });
      expect(first.isError).not.toBe(true);
      expect(replay.structuredContent).toMatchObject({ replayed: true });
      expect(replay.structuredContent).not.toHaveProperty('input_differed');
      expect(JSON.stringify(replay)).toContain('"idempotency_replayed":true');
      const conflict = await client.callTool({
        name: 'add_note',
        arguments: { ...args, body: 'Changed' },
      });
      expect(conflict.isError).not.toBe(true);
      expect(conflict.structuredContent).toMatchObject({
        ...(first.structuredContent as object),
        replayed: true,
        idempotency_replayed: true,
        input_differed: true,
      });
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('permits the connected user; denies another person, a key and a read-only connection', async () => {
    for (const [actor, writeEnabled, allowed] of [
      [{ type: 'api' as const, id: 'connected-user' }, true, false],
      [{ type: 'user' as const, id: 'other' }, true, false],
      [{ type: 'user' as const, id: 'connected-user' }, false, false],
      [{ type: 'user' as const, id: 'connected-user' }, true, true],
    ] as const) {
      const server = createMcpServer(
        directContext({ db: t.db, workspaceId: ws, actor, writeEnabled }),
      );
      const client = new Client({ name: 'notes', version: '1' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(a);
      await client.connect(b);
      try {
        for (const name of ['update_note', 'delete_note']) {
          const result = await client.callTool({
            name,
            arguments: { note_id: note, ...(name === 'update_note' ? { body: 'Edited' } : {}) },
          });
          if (allowed) expect(result.isError).not.toBe(true);
          else {
            expect(result.isError).toBe(true);
            expect(JSON.stringify(result.content)).toContain('FORBIDDEN');
          }
        }
      } finally {
        await client.close();
        await server.close();
      }
    }
  });
});
