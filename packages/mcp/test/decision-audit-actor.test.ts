/**
 * A configuration decision is attributed to whoever made it.
 *
 * Update, delete and revoke paths must pass an actor so a person's change
 * does not appear as `{type: 'system'}` in `list_audit`. A hosted token's writes
 * belong to the person who connected the agent (ADR 0009), and `ctx.actor` is
 * where that person arrives. Each tool is driven with a user actor and its
 * trail read back through `list_audit`, the surface for "who changed this?".
 */
import { createApiKey, schema } from '@ocmgr/db';
import { createConnection, createRoutingRule } from '@ocmgr/engine';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { directContext } from '../src/context.js';
import { TOOLS } from '../src/tools.js';

const tool = (name: string) => {
  const found = TOOLS.find((t) => t.name === name);
  if (found === undefined) throw new Error(`no tool ${name}`);
  return found;
};

describe.skipIf(databaseUrl() === null)('decision audit rows name the person', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('records the authenticated tool actor on the resulting outbound event', async () => {
    const ws = await seedWorkspace(t.system);
    const ctx = directContext({
      db: t.db,
      workspaceId: ws,
      writeEnabled: true,
      actor: { type: 'user', id: 'actor-123' },
    });
    const [member] = await t.db.tenant(ws, (tx) =>
      tx.insert(schema.members).values({}).returning(),
    );
    const tag = (await tool('create_tag').handler(ctx, { name: 'Test tag' })) as { id: string };
    await tool('tag_member').handler(ctx, { member_id: member?.id, tag: tag.id });
    const events = await t.db.tenant(ws, (tx) => tx.select().from(schema.outboundEvents));
    expect(events.find((e) => e.topic === 'member.updated')).toMatchObject({
      actorType: 'user',
      actorId: 'actor-123',
    });
  });
  it('records the caller on every update, delete and revoke', async () => {
    const ws = await seedWorkspace(t.system);
    const ada = { type: 'user' as const, id: 'ada@acme.io' };
    const ctx = directContext({
      db: t.db,
      workspaceId: ws,
      writeEnabled: true,
      adminEnabled: true,
      actor: ada,
    });

    const segment = (await tool('create_segment').handler(ctx, { name: 'Champions' })) as {
      id: string;
    };
    await tool('update_segment').handler(ctx, { segment: segment.id, name: 'Core champions' });

    const rule = await t.db.tenant(ws, async (tx) =>
      createRoutingRule(tx, {
        name: 'New issues',
        source: 'github',
        eventTypes: [],
        destinationConnectionId: await seedConnection(tx, 'slack'),
        destinationChannelId: 'C123',
        enabled: false,
      }),
    );
    await tool('update_routing_rule').handler(ctx, { rule: rule.id, name: 'New issues!' });
    await tool('delete_routing_rule').handler(ctx, { rule: rule.id });

    const s3 = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        { kind: 'piece:s3', config: { connector: 'piece:s3', bucket: 'community-export' } },
        createPieceConnector(pieceMapping('piece:s3'), {}) as never,
      ),
    );
    const sink = (await tool('create_sink').handler(ctx, {
      name: 'Everybody → S3',
      mapping: 's3',
      connection_id: s3.id,
    })) as { id: string };
    await tool('update_sink').handler(ctx, { sink: sink.id, name: 'Everyone → S3' });
    await tool('delete_sink').handler(ctx, { sink: sink.id });

    const github = (await tool('create_connection').handler(ctx, {
      kind: 'github',
      config: { org: 'acme' },
    })) as { id: string };
    await tool('update_connection').handler(ctx, { id: github.id, config: { org: 'acme-labs' } });

    const key = await t.db.tenant(ws, (tx) =>
      createApiKey(tx, { name: 'laptop', scopes: ['read'], createdBy: ada }),
    );
    await tool('revoke_api_key').handler(ctx, { id: key.id });

    const trail = (await tool('list_audit').handler(ctx, { limit: 100 })) as {
      events: { action: string; actor: { type: string; id?: string } }[];
    };
    const actorOf = (action: string) => trail.events.find((e) => e.action === action)?.actor;
    for (const action of [
      'segment.updated',
      'routing_rule.updated',
      'routing_rule.deleted',
      'sink.updated',
      'sink.deleted',
      'connection.created',
      'connection.updated',
      'api_key.revoked',
    ]) {
      expect({ action, actor: actorOf(action) }).toEqual({ action, actor: ada });
    }
  });
});
