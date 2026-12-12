/**
 * A prepared webhook state that no longer matches its secrets matters only to a
 * mapping that hands the URL to its vendor. HubSpot's documented secret rotation
 * must not stop its polling, and a mapping that does subscribe must say how to
 * repair it rather than blaming the credentials.
 */
import { randomBytes } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { type PieceJobRuntime, pieceJobs, pollPiece } from '../src/piece-jobs.js';

const secret = 'rotated-'.repeat(8);
/** Prepared for a secret the connection has since replaced. */
const staleState = JSON.stringify({
  url: `https://hkdk.events/old-source/${encodeURIComponent('previous-'.repeat(8))}`,
  connectionId: 'hookdeck-connection',
  sourceId: 'hookdeck-source',
  destinationId: 'hookdeck-destination',
});

describe.skipIf(databaseUrl() === null)('piece polls and stale webhook state', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `state:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  it('polls HubSpot after its secret rotated and passes no webhook URL to the piece', async () => {
    const ws = await seedWorkspace(t.system);
    const mapping = pieceMapping('hubspot');
    const connector = createPieceConnector(mapping) as unknown as Connector;
    const invoke = vi.fn<NonNullable<PieceJobRuntime['invoke']>>(async (_m, input) => ({
      ok: true,
      result: { status: 200, body: { results: [] } },
      store: input.store,
    }));
    const runtime: PieceJobRuntime = {
      connectorFor: () => connector,
      dispatch: async () => {},
      invoke,
      publicUrl: 'https://app.community.test',
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:hubspot',
          config: {},
          credentials: { access_token: 'test-token', secret, hookdeckState: staleState },
        },
        connector,
      ),
    );
    await expect(pollPiece(t.db, ws, connection.id, runtime)).resolves.not.toBeNull();
    expect(invoke).toHaveBeenCalled();
    for (const [, input] of invoke.mock.calls) expect(input).not.toHaveProperty('webhookUrl');
    const [state] = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.pieceStates)
        .where(eq(schema.pieceStates.connectionId, connection.id)),
    );
    expect(state?.lastError).toBeNull();
  });

  it('a subscribing mapping still refuses, and the poll job stores the repair guidance', async () => {
    const ws = await seedWorkspace(t.system);
    const mapping = pieceMapping('calendly');
    const connector = createPieceConnector(mapping) as unknown as Connector;
    const invoke = vi.fn<NonNullable<PieceJobRuntime['invoke']>>();
    const runtime: PieceJobRuntime = {
      connectorFor: () => connector,
      mappingFor: () => mapping,
      dispatch: vi.fn(),
      invoke,
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:calendly',
          config: {
            user: 'https://api.calendly.com/users/U-1',
            organization: 'https://api.calendly.com/organizations/O-1',
            scope: 'user',
          },
          credentials: { apiKey: 'test-key', secret, hookdeckState: staleState },
        },
        connector,
      ),
    );
    const context = { db: t.db, now: () => new Date(), log: () => {}, enqueue: vi.fn() };
    await expect(
      pieceJobs(runtime).poll.run(
        { workspaceId: ws, connectionId: connection.id },
        context as never,
      ),
    ).rejects.toThrow('Piece polling failed');
    expect(invoke).not.toHaveBeenCalled();
    const [state] = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.pieceStates)
        .where(eq(schema.pieceStates.connectionId, connection.id)),
    );
    expect(state?.lastError).toMatch(/Use Prepare webhook/);
  });

  it('any other failure keeps the generic reason, since it may carry provider text', async () => {
    const ws = await seedWorkspace(t.system);
    const mapping = pieceMapping('hubspot');
    const connector = createPieceConnector(mapping) as unknown as Connector;
    const runtime: PieceJobRuntime = {
      connectorFor: () => connector,
      dispatch: vi.fn(),
      invoke: async () => {
        throw new Error('provider said private-detail');
      },
    };
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        { kind: 'piece:hubspot', config: {}, credentials: { access_token: 'test-token' } },
        connector,
      ),
    );
    const context = { db: t.db, now: () => new Date(), log: () => {}, enqueue: vi.fn() };
    await expect(
      pieceJobs(runtime).poll.run(
        { workspaceId: ws, connectionId: connection.id },
        context as never,
      ),
    ).rejects.toThrow('Piece polling failed');
    const [state] = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.pieceStates)
        .where(eq(schema.pieceStates.connectionId, connection.id)),
    );
    expect(state?.lastError).toBe('Piece invocation failed; verify credentials and installed pin.');
  });
});
