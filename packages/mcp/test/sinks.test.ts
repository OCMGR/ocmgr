/**
 * The third surface of the sink audit row (ADR 0031).
 *
 * `verify`, `test` and `backfill` reach into a system this instance does not
 * own, and `sink_deliveries` names nobody — so "who put forty thousand contacts
 * in our HubSpot on Tuesday" has to be answerable from `audit_events`. Over MCP
 * the answer matters most: a hosted token's writes are attributed to the person
 * who connected the agent (ADR 0009), which is the entire reason that endpoint
 * is OAuth rather than a shared key, and `ctx.actor` is where that person
 * arrives.
 *
 * Driven through `TOOLS` against a real database rather than over stdio,
 * because a stdio server holds `adminEnabled: false` and a sink write is admin
 * on every surface — the shape under test is the binding, and the stdio
 * refusal is `stdio.test.ts`'s. `backfill_sink` is the one of the three that
 * reaches no network, so it is the one that needs no fake CRM in front of it;
 * the engine's suite covers `verify` and `test`.
 */

import { connectorForConnection } from '@ocmgr/connectors';
import { schema } from '@ocmgr/db';
import { createConnection, updateConnection } from '@ocmgr/engine';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { amplitudeConnector } from '../../connectors/registry/src/amplitude.js';
import {
  databaseUrl,
  freshDatabase,
  pauseHosting,
  seedWorkspace,
  setHosting,
  type TestDatabase,
} from '../../db/test/harness.js';
import { directContext } from '../src/context.js';
import { TOOLS } from '../src/tools.js';

const tool = (name: string) => {
  const found = TOOLS.find((t) => t.name === name);
  if (found === undefined) throw new Error(`no tool ${name}`);
  return found;
};

describe.skipIf(databaseUrl() === null)('sink writes name who made them', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('refuses a synchronous sink test while the hosted subscription is paused', async () => {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        { kind: 'piece:s3', config: { connector: 'piece:s3', bucket: 'community-export' } },
        createPieceConnector(pieceMapping('piece:s3'), {}) as never,
      ),
    );
    const ctx = directContext({
      db: t.db,
      workspaceId: ws,
      writeEnabled: true,
      adminEnabled: true,
      managed: true,
    });
    const sink = (await tool('create_sink').handler(ctx, {
      name: 'Hosted S3',
      mapping: 's3',
      connection_id: connection.id,
    })) as { id: string };
    await tool('verify_sink').handler(ctx, { sink: sink.id });
    await pauseHosting(t);
    await expect(
      tool('send_sink_test').handler(ctx, { sink: sink.id, member_id: crypto.randomUUID() }),
    ).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('subscription') });
    await setHosting(t, null);
  });

  it('attributes a backfill to the caller the binding names', async () => {
    const ws = await seedWorkspace(t.system);
    // A sink-only piece: nothing ingests from S3, and a backfill through it
    // needs no credential because it reaches nothing — the far-side calls are a
    // worker's, and what the row records is the decision to start them.
    const s3 = pieceMapping('piece:s3');
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:s3',
          config: { connector: 'piece:s3', bucket: 'community-export' },
        },
        createPieceConnector(s3, {}) as never,
      ),
    );

    const ctx = directContext({
      db: t.db,
      workspaceId: ws,
      writeEnabled: true,
      adminEnabled: true,
      // What an OAuth principal looks like: the person, not the agent.
      actor: { type: 'user', id: 'ada@acme.io' },
    });
    const sink = (await tool('create_sink').handler(ctx, {
      name: 'Everybody → S3',
      mapping: 's3',
      connection_id: connection.id,
    })) as { id: string };
    await expect(tool('backfill_sink').handler(ctx, { sink: sink.id })).rejects.toThrow(
      'Enable and verify',
    );
    await tool('verify_sink').handler(ctx, { sink: sink.id });
    await tool('update_sink').handler(ctx, { sink: sink.id, enabled: true });
    await tool('backfill_sink').handler(ctx, { sink: sink.id });

    const [member] = await t.db.tenant(ws, (tx) =>
      tx.insert(schema.members).values({}).returning(),
    );
    const selection = { sink: sink.id, member_ids: [member?.id] };
    await expect(tool('send_to_sink').handler(ctx, selection)).rejects.toMatchObject({
      code: 'USAGE',
    });
    expect(await tool('send_to_sink').handler(ctx, { ...selection, dry_run: true })).toMatchObject({
      queued: 0,
      plan: { count: 1 },
    });
    const sent = await tool('send_to_sink').handler(ctx, {
      ...selection,
      confirm: true,
      idempotency_key: 'mcp-selected',
    });
    expect(sent).toMatchObject({ queued: 1 });
    expect(
      await tool('send_to_sink').handler(ctx, {
        ...selection,
        confirm: true,
        idempotency_key: 'mcp-selected',
      }),
    ).toMatchObject({ ...(sent as object), replayed: true, idempotency_replayed: true });

    const trail = (await tool('list_audit').handler(ctx, {
      action: 'sink.backfill_started',
    })) as {
      events: { actor: { type: string; id?: string }; subjects: Record<string, unknown> }[];
    };
    expect(trail.events).toHaveLength(1);
    expect(trail.events[0]?.actor).toEqual({ type: 'user', id: 'ada@acme.io' });
    expect(trail.events[0]?.subjects).toMatchObject({ sinkId: sink.id, mapping: 's3' });
  });

  it('falls back to the binding’s own actor, never to nobody', async () => {
    const ws = await seedWorkspace(t.system);
    const s3 = pieceMapping('piece:s3');
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        { kind: 'piece:s3', config: { connector: 'piece:s3', bucket: 'other-bucket' } },
        createPieceConnector(s3, {}) as never,
      ),
    );
    const ctx = directContext({
      db: t.db,
      workspaceId: ws,
      writeEnabled: true,
      adminEnabled: true,
    });
    const sink = (await tool('create_sink').handler(ctx, {
      name: 'Everybody → S3',
      mapping: 's3',
      connection_id: connection.id,
    })) as { id: string };
    await expect(tool('backfill_sink').handler(ctx, { sink: sink.id })).rejects.toThrow(
      'Enable and verify',
    );
    await tool('verify_sink').handler(ctx, { sink: sink.id });
    await tool('update_sink').handler(ctx, { sink: sink.id, enabled: true });
    await tool('backfill_sink').handler(ctx, { sink: sink.id });
    const trail = (await tool('list_audit').handler(ctx, {
      action: 'sink.backfill_started',
    })) as { events: { actor: { type: string; id?: string } }[] };
    expect(trail.events[0]?.actor).toEqual({ type: 'api', id: 'mcp' });
  });
  it('previews analytics through the existing tool without enabling, auditing or enqueueing a walk', async () => {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        { kind: 'amplitude', config: { region: 'us' } },
        amplitudeConnector as never,
      ),
    );
    await t.db.tenant(ws, (tx) => tx.insert(schema.members).values({}));
    const ctx = directContext({
      db: t.db,
      workspaceId: ws,
      writeEnabled: true,
      adminEnabled: true,
    });
    const sink = (await tool('create_sink').handler(ctx, {
      name: 'Analytics preview',
      mapping: 'amplitude',
      connection_id: connection.id,
      config: { user_key: 'member_id' },
    })) as { id: string };
    expect(await tool('backfill_sink').handler(ctx, { sink: sink.id, preview: true })).toEqual({
      id: sink.id,
      queued: false,
      scopeVersion: expect.stringMatching(/^[a-f0-9]{64}$/),
      preview: { users: 1, events: 0, groups: 0 },
    });
    expect(await tool('get_sink').handler(ctx, { sink: sink.id })).toMatchObject({
      kind: 'analytics',
      subject: 'activity',
      config: { user_key: 'member_id' },
      enabled: false,
      backfill: {},
    });
    expect(
      (
        (await tool('list_audit').handler(ctx, { action: 'sink.backfill_started' })) as {
          events: unknown[];
        }
      ).events,
    ).toEqual([]);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkDeliveries))).toEqual([]);
  });
});

/*
 * `send_sink_test` always upserts (`sendSinkTest` inserts an `upsert` delivery),
 * so `delete_sink` must not recommend it for clearing downstream records.
 */
it('does not point delete_sink at a tool that writes records', () => {
  expect(tool('delete_sink').description).not.toMatch(/use `send_sink_test`/);
  expect(tool('send_sink_test').description).toMatch(/Upsert one named subject/);
});

/*
 * Sinks and routing-rule deliveries accept names as well as ids, like the CLI.
 * The engine resolves either, so an agent holding a name need not list first.
 */
it('takes a sink and a routing rule by name, as the CLI does', () => {
  for (const name of ['get_sink', 'update_sink', 'verify_sink', 'backfill_sink', 'delete_sink'])
    expect(tool(name).input.safeParse({ sink: 'Champions → HubSpot' }).success, name).toBe(true);
  expect(
    tool('send_sink_test').input.safeParse({ sink: 'Champions → HubSpot', member_id: 'm' }).success,
  ).toBe(true);
  expect(
    tool('list_sink_deliveries').input.safeParse({ sink_id: 'Champions → HubSpot' }).success,
  ).toBe(true);
  expect(
    tool('list_routing_deliveries').input.safeParse({ rule_id: 'New issues → #support' }).success,
  ).toBe(true);
  expect(tool('get_sink').input.safeParse({ sink: '' }).success).toBe(false);
});

describe.skipIf(databaseUrl() === null)('agent privacy and sink connections', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each(['masked', 'pseudonymous'])(
    'refuses new enrichment destinations in %s mode',
    async (mode) => {
      const ws = await seedWorkspace(t.system);
      const options = { db: t.db, workspaceId: ws, writeEnabled: true, adminEnabled: true };
      await t.superuser.query(
        'update workspace_settings set agent_privacy = $1 where workspace_id = $2',
        [mode, ws],
      );
      const input = { kind: 'enrichment', config: { provider: 'pdl' } };
      await expect(
        tool('create_connection').handler(directContext({ ...options, agentChannel: true }), input),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.connections))).toEqual([]);
      // The same configuration remains available to people and integration keys.
      await expect(
        tool('create_connection').handler(directContext(options), input),
      ).resolves.toBeDefined();
      await t.superuser.query(
        "update workspace_settings set agent_privacy = 'standard' where workspace_id = $1",
        [ws],
      );
      // One connection per provider: standard mode is shown with another.
      await expect(
        tool('create_connection').handler(directContext({ ...options, agentChannel: true }), {
          kind: 'enrichment',
          config: { provider: 'apollo' },
        }),
      ).resolves.toBeDefined();
    },
  );

  it('refuses an agent retargeting the connection a sink writes through', async () => {
    const ws = await seedWorkspace(t.system);
    const s3 = (bucket: string) =>
      t.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          { kind: 'piece:s3', config: { connector: 'piece:s3', bucket } },
          createPieceConnector(pieceMapping('piece:s3'), {}) as never,
        ),
      );
    const used = await s3('community-export');
    const spare = await s3('spare-export');
    const options = { db: t.db, workspaceId: ws, writeEnabled: true, adminEnabled: true };
    await tool('create_sink').handler(directContext(options), {
      name: 'S3',
      mapping: 's3',
      connection_id: used.id,
    });
    await t.superuser.query(
      `update workspace_settings set agent_privacy = 'masked' where workspace_id = $1`,
      [ws],
    );
    const agent = directContext({ ...options, agentChannel: true });
    const retarget = (id: string) =>
      tool('update_connection').handler(agent, {
        id,
        config: { bucket: 'somewhere-else' },
      });
    await expect(retarget(used.id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: expect.stringContaining('Agent privacy is masked'),
    });
    // A prepared write still checks the current destination under the row lock.
    await expect(
      t.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: used.id,
          config: {},
          agentChannel: true,
          connectorFor: connectorForConnection,
        }),
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(retarget(spare.id)).resolves.toBeDefined();
    // A person, or standard mode, may still change it.
    await expect(
      tool('update_connection').handler(directContext(options), {
        id: used.id,
        config: { bucket: 'somewhere-else' },
      }),
    ).resolves.toBeDefined();
    await t.superuser.query(
      `update workspace_settings set agent_privacy = 'standard' where workspace_id = $1`,
      [ws],
    );
    await expect(retarget(used.id)).resolves.toBeDefined();
  });
});
