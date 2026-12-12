import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { lookupConnector } from '@ocmgr/connectors';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createConnection, readCredentials } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { directContext } from '../src/context.js';
import { TOOLS_BY_NAME } from '../src/index.js';
import { createMcpServer } from '../src/server.js';

describe.skipIf(databaseUrl() === null)('MCP gateway delivery token rotation', () => {
  let t: TestDatabase, ws: string, id: string;
  const actor = { type: 'api' as const, id: 'mcp-rotation-test' };
  const source = {
    id: 'src',
    url: 'https://hooks.example.test/mcp',
    type: 'SLACK',
    authenticated: true,
  };
  const route = { id: 'conn', source, destination: { id: 'dst' }, rules: [] };
  let config: Record<string, unknown> = {};
  const writes: string[] = [];
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${randomBytes(32).toString('base64')}`);
    vi.stubEnv('OCMGR_HOOKDECK_API_KEY', 'stubbed-gateway-key');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        const name = new URL(String(url)).pathname.split('/').at(-1) ?? '';
        if (!init?.body)
          return Response.json(
            name === 'conn'
              ? route
              : name === 'dst'
                ? { id: 'dst', type: 'HTTP', config }
                : { models: [] },
          );
        writes.push(name);
        const body = JSON.parse(String(init.body));
        if (name === 'sources') return Response.json(source);
        if (name === 'connections') return Response.json(route);
        config = body.config;
        const { auth: _auth, ...visible } = config;
        return Response.json({ id: 'dst', type: 'HTTP', config: visible });
      }),
    );
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    id = await t.db.tenant(ws, async (tx) => {
      const connection = await createConnection(
        tx,
        { kind: 'slack', config: { teamId: 'T123' }, credentials: { signingSecret: 'secret' } },
        lookupConnector('slack') as Connector,
      );
      return connection.id;
    });
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  it('tells clients that a repeat is not idempotent', () => {
    expect(TOOLS_BY_NAME.get('prepare_connection_webhook')?.annotations).toMatchObject({
      readOnlyHint: false,
      idempotentHint: false,
    });
  });
  it('rotates, writing only the destination and returning no key', async () => {
    const server = createMcpServer(
      directContext({
        db: t.db,
        workspaceId: ws,
        actor,
        adminEnabled: true,
        writeEnabled: true,
        publicUrl: 'https://app.example.test',
      }),
    );
    const client = new Client({ name: 'rotation-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const prepare = async (args: Record<string, unknown>) => {
        const result = await client.callTool({
          name: 'prepare_connection_webhook',
          arguments: { id, ...args },
        });
        expect(result.isError).toBeFalsy();
        return result;
      };
      await prepare({});
      const before = await t.db.tenant(ws, (tx) => readCredentials(tx, id));
      const preview = await prepare({ rotateDeliveryToken: true, dryRun: true });
      expect(preview.structuredContent).toMatchObject({ status: 'preview' });
      const from = writes.length;
      const rotated = await prepare({ rotateDeliveryToken: true });
      expect(rotated.structuredContent).toMatchObject({
        status: 'ready',
        transport: 'hookdeck',
        deliveryTokenRotation: 'complete',
      });
      expect(writes.slice(from)).toEqual(['dst']);
      expect((await prepare({ finishPendingRotationOnly: true })).structuredContent).toMatchObject({
        status: 'unavailable',
        hint: 'No gateway credential rotation is pending.',
      });
      expect(writes.slice(from)).toEqual(['dst']);
      const after = await t.db.tenant(ws, (tx) => readCredentials(tx, id));
      expect(after.hookdeckDeliveryToken).not.toBe(before.hookdeckDeliveryToken);
      for (const key of [before.hookdeckDeliveryToken, after.hookdeckDeliveryToken])
        expect(JSON.stringify(rotated)).not.toContain(key);
      const audit = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.actorId, actor.id)),
      );
      expect(audit.map((row) => row.action).sort()).toEqual([
        'connection.webhook_credential_rotated',
        'connection.webhook_credential_rotation_started',
      ]);
    } finally {
      await client.close();
    }
  });
});
