import type { Connector, ConnectorContext } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createGradualConnector,
  GradualConfig,
  STATE_KEY,
} from '../../connectors/gradual/src/index.js';
import {
  databaseUrl,
  freshDatabase,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection, updateConnection } from '../src/connections.js';
import { ConnectionScopeChangeError } from '../src/errors.js';
import { ingest } from '../src/ingest.js';
import { readPieceStore, writePieceStore } from '../src/piece-store.js';

const at = '2026-10-10T12:00:00.000Z';
const original = 'https://community.example.com';
const respelled = 'https://www.community.example.com';
const connector = createGradualConnector();
const req = {
  method: 'POST',
  url: 'https://ocmgr.example/webhooks/gradual/c1',
  headers: {},
  rawBody: JSON.stringify({
    type: 'userJoinedClub',
    userId: 'u1',
    dateOfClubMembershipChange: at,
    clubName: 'c',
  }),
};

describe.skipIf(databaseUrl() === null)('Gradual identity host pin during connection edits', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function setup() {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        { kind: 'gradual', config: { baseUrl: original } },
        connector as unknown as Connector,
      ),
    );
    const update = (baseUrl: string) =>
      t.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: connection.id,
          config: { baseUrl },
          connectorFor: () => connector as unknown as Connector,
        }),
      );
    const store = () => t.db.tenant(ws, (tx) => readPieceStore(tx, connection.id));
    const ingestRunId = await t.db.tenant(ws, (tx) => seedIngestRun(tx, connection.id, 'webhook'));
    const context = (
      baseUrl: string,
      pieceStore: Record<string, unknown>,
    ): ConnectorContext<GradualConfig> => ({
      connectionId: connection.id,
      ingestRunId,
      credentials: {},
      webhookVerified: true,
      config: GradualConfig.parse({ baseUrl }),
      pieceStore,
      now: () => at,
    });
    return { ws, connection, update, store, context, ingestRunId };
  }

  it('preserves legacy webhook-only IDs through an accepted URL edit with no saved pin', async () => {
    const { ws, connection, update, store, context, ingestRunId } = await setup();
    if (!connector.handleWebhook) throw new Error('Gradual webhook missing');
    // Earlier webhooks wrote identities but no piece-store state. Keep that
    // legacy absence even after asking the current connector for their IDs.
    const before = await connector.handleWebhook(context(original, {}), req);
    await t.db.tenant(ws, (tx) =>
      ingest(tx, {
        connectionId: connection.id,
        ingestRunId,
        fragments: before.fragments,
        activities: before.activities,
      }),
    );
    const changed = await update(respelled);
    expect(changed.config.baseUrl).toBe(respelled);
    const saved = await store();
    expect(saved.store[STATE_KEY]).toEqual({ community: original, feeds: {} });
    const after = await connector.handleWebhook(context(respelled, saved.store), req);
    expect(after.fragments.map((f) => f.externalId)).toEqual(
      before.fragments.map((f) => f.externalId),
    );
    expect(after.activities.map((a) => a.externalId)).toEqual(
      before.activities.map((a) => a.externalId),
    );
    const result = await t.db.tenant(ws, (tx) =>
      ingest(tx, {
        connectionId: connection.id,
        ingestRunId,
        fragments: after.fragments,
        activities: after.activities,
      }),
    );
    expect(result.identitiesCreated).toBe(0);
    const identities = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.identities).where(eq(schema.identities.connectionId, connection.id)),
    );
    expect(identities).toHaveLength(1);
    const activities = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.connectionId, connection.id)),
    );
    expect(activities).toHaveLength(1);
  });

  it('keeps existing feed checkpoints and does not seed a rejected repoint', async () => {
    const { ws, connection, update, store } = await setup();
    await expect(update('https://different.example.com')).rejects.toBeInstanceOf(
      ConnectionScopeChangeError,
    );
    expect((await store()).store).toEqual({});
    const saved = {
      [STATE_KEY]: {
        community: original,
        feeds: { users: { cursor: 'keep', serverTimestamp: at } },
      },
      'gradual:nextRequestAt': at,
    };
    await t.db.tenant(ws, (tx) => writePieceStore(tx, connection.id, 0, saved));
    await update(respelled);
    expect((await store()).store).toEqual(saved);
  });

  it('rolls the legacy pin back with a failed config transaction', async () => {
    const { ws, connection, store } = await setup();
    await expect(
      t.db.tenant(ws, async (tx) => {
        await updateConnection(tx, {
          connectionId: connection.id,
          config: { baseUrl: respelled },
          connectorFor: () => connector as unknown as Connector,
        });
        throw new Error('rollback after update');
      }),
    ).rejects.toThrow('rollback after update');
    expect((await store()).store).toEqual({});
    const [current] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, connection.id)),
    );
    expect(current?.config.baseUrl).toBe(original);
  });
});
