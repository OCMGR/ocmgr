/**
 * A BYO enrichment headcount reaches an organisation sink on its own.
 *
 * `recordOrganisationEnrichment` publishes `organisation.updated` when the
 * stored `employees` value changes, so the next sweep turns it into one upsert
 * that carries the new number — and a provider re-reporting the same number
 * makes no delivery at all, because each delivery is a write into somebody's
 * CRM.
 */
import { randomBytes } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspaceWithPersonalData,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { rebuildOrganisations, recordOrganisationEnrichment } from '../src/organisations.js';
import {
  createSink,
  deliverSink,
  type SinkRuntime,
  sweepSinkEvents,
  updateSink,
} from '../src/sinks.js';

type PieceOutcome = { ok: true; result: unknown; store: Record<string, unknown> };

function fakePiece() {
  const bodies: unknown[] = [];
  const invoke = async (
    _mapping: unknown,
    invocation: { propsValue?: Record<string, unknown> },
  ): Promise<PieceOutcome> => {
    bodies.push((invocation.propsValue?.body as { data?: unknown } | undefined)?.data);
    return { ok: true, result: { status: 200, body: { results: [{ id: '9001' }] } }, store: {} };
  };
  return { bodies, invoke: invoke as unknown as NonNullable<SinkRuntime['invoke']> };
}

const propertiesOf = (body: unknown) =>
  (body as { inputs?: { properties: Record<string, unknown> }[] } | undefined)?.inputs?.[0]
    ?.properties;

async function seedAt(tx: TenantTx, connectionId: string, runId: string, address: string) {
  const identity = await seedIdentity(tx, connectionId);
  await tx.insert(schema.observations).values({
    identityId: identity.id,
    ingestRunId: runId,
    field: 'email',
    value: address,
    valueNorm: address,
    verified: true,
    observedAt: new Date(),
  });
  return identity;
}

describe.skipIf(databaseUrl() === null)('a headcount reaches an organisation sink', () => {
  let t: TestDatabase;
  const hubspot = pieceMapping('hubspot');
  const connectorFor = () => createPieceConnector(hubspot, {}) as unknown as Connector;
  const runtime = (invoke: SinkRuntime['invoke']): SinkRuntime =>
    ({ connectorFor, invoke }) as SinkRuntime;

  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `headcount:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  it('delivers the new headcount once, and nothing for the same number again', async () => {
    const ws = await seedWorkspaceWithPersonalData(t.system);
    const memberId = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const runId = await seedIngestRun(tx, connection);
      const ada = await seedAt(tx, connection, runId, 'ada@acme.io');
      await rebuildOrganisations(tx);
      return ada.memberId;
    });
    const hub = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:hubspot',
          config: { connector: 'piece:hubspot' },
          credentials: { access_token: 'ht-test' },
        },
        connectorFor(),
      ),
    );
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(tx, { name: 'Companies', mapping: 'hubspot-companies', connectionId: hub.id }),
    );
    await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.sinks)
        .set({ verifiedAt: new Date() })
        .where(eq(schema.sinks.id, sink.id));
      await updateSink(tx, sink.id, { enabled: true });
    });
    // The rebuild's organisation.created predates the sink's cursor or not;
    // either way, drain it before the headcount arrives.
    const piece = fakePiece();
    const drain = async () => {
      const swept = await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
      for (const row of swept)
        expect((await deliverSink(t.db, ws, row.deliveryId, runtime(piece.invoke))).status).toBe(
          'sent',
        );
      return swept;
    };
    await drain();
    piece.bodies.length = 0;

    const enrich = (employees: number) =>
      t.db.tenant(ws, (tx) =>
        recordOrganisationEnrichment(tx, { domain: 'acme.io', memberId, employees }),
      );
    await enrich(1200);
    const first = await drain();
    expect(first.map((row) => row.action)).toEqual(['upsert']);
    expect(propertiesOf(piece.bodies.at(-1))).toMatchObject({
      ocmgr_employees: 1200,
      ocmgr_members: 1,
    });

    await enrich(1200);
    expect(await drain(), 'the same number is not a change').toEqual([]);

    await enrich(1300);
    const third = await drain();
    expect(third.map((row) => row.action)).toEqual(['upsert']);
    expect(propertiesOf(piece.bodies.at(-1))).toMatchObject({ ocmgr_employees: 1300 });
  });
});
