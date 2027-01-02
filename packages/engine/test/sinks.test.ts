/**
 * What a sink has to be true of before it may write into somebody's CRM
 * (ADR 0031).
 *
 * Everything here runs against the real HubSpot *mapping* and a fake piece: the
 * mapping is the thing under test — it is what decides what leaves — and the
 * subprocess is somebody else's problem, tested in `packages/pieces/host`.
 */

import { randomBytes } from 'node:crypto';
import { type Connector, PieceCredentialError } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { configureEgress } from '@ocmgr/egress';
import { recordEvent, setEventsIncludePersonalData } from '@ocmgr/events';
import type { JobContext } from '@ocmgr/jobs';
import {
  createPieceConnector,
  declaredSinkPropertyTypes,
  locatePiece,
  PieceNotInstalledError,
  pieceMapping,
  sinkMappingById,
  sinkWrittenProperties,
  warehouseSinkProps,
} from '@ocmgr/pieces-host';
import { installRegistry } from '@ocmgr/telemetry';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  expectDbError,
  freshDatabase,
  pauseHosting,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  setHosting,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection, setCredentials, updateConnection } from '../src/connections.js';
import { type ClassifiedError, classifyError } from '../src/errors.js';
import { createTag, tagMember, updateTag } from '../src/labels.js';
import { mergeMembers } from '../src/merge-members.js';
import * as oauth from '../src/oauth.js';
import { redactMember } from '../src/redact.js';
import { addToSegment, createSegment, updateSegment } from '../src/segments.js';
import { assertConnectionCarriesPiece } from '../src/sinks/configuration.js';
import * as hubspotConflicts from '../src/sinks/hubspot-conflict.js';
import { backfillEventId } from '../src/sinks/shared.js';
import {
  backfillSink,
  backfillSinkPage,
  createSink,
  deleteSink,
  deleteSinkReceipts,
  deliverSink,
  enqueueSinkDeliveries,
  getSink,
  listSinkDeliveries,
  listSinks,
  liveCheckSink,
  pruneSinkReceipts,
  publicSinkFields,
  recoverSinkDeliveries,
  SINK_RECEIPT_PRUNE_MAX_MS,
  SinkNotFoundError,
  type SinkRuntime,
  sendSinkTest,
  sinkCounts,
  sinkProperties,
  sinkRecordsForMember,
  sweepSinkEvents,
  updateSink,
  verifySink,
  workspacesWithSinks,
} from '../src/sinks.js';
import { SINK_RECEIPT_SWEEP_MINUTE, sinkJobs } from '../src/sinks-jobs.js';
import { renderSinkSubject } from '../src/sinks-render.js';
import { listAudit, splitMemberIdentity } from '../src/unmerge.js';
import { withProperties } from './hubspot-properties.js';

/**
 * What the sandbox hands back, structurally.
 *
 * Written out rather than imported from `@ocmgr/pieces-runner`, which is not a
 * dependency of this package: the engine reaches the runner through
 * `@ocmgr/pieces-host` and has no business knowing its name.
 */
type PieceOutcome = { ok: true; result: unknown; store: Record<string, unknown> };

/** One recorded call at the fake HubSpot, in the order the sink made it. */
interface Call {
  action: string;
  method: string;
  path: string;
  body: unknown;
}

function fakePiece(reply: (call: Call, n: number) => PieceOutcome) {
  const calls: Call[] = [];
  const invoke = async (
    _mapping: unknown,
    invocation: { name?: string; propsValue?: Record<string, unknown> },
  ): Promise<PieceOutcome> => {
    const props = invocation.propsValue ?? {};
    const call: Call = {
      action: invocation.name ?? '',
      method: String(props.method),
      path: String((props.url as { url?: string } | undefined)?.url),
      body: (props.body as { data?: unknown } | undefined)?.data,
    };
    calls.push(call);
    // A slow vendor is the whole point of the lease, so a call is never instant.
    await new Promise((r) => setTimeout(r, 5));
    return reply(call, calls.length);
  };
  return { calls, invoke: invoke as unknown as NonNullable<SinkRuntime['invoke']> };
}

const ok = (id = '4207'): PieceOutcome => ({
  ok: true,
  result: { status: 200, body: { results: [{ id }] } },
  store: {},
});

/** The one `inputs[0]` a HubSpot batch call carries, from the most recent call. */
function lastInput<T>(calls: { body: unknown }[]): T {
  const body = calls.at(-1)?.body as { inputs?: T[] } | undefined;
  const input = body?.inputs?.[0];
  if (input === undefined) throw new Error('the fake piece was not sent a batch input');
  return input;
}

const status = (code: number, body: unknown = {}, headers: unknown = {}): PieceOutcome => ({
  ok: true,
  result: { status: code, body, headers },
  store: {},
});

/**
 * HubSpot's `GET /crm/v3/properties/{object}` for an account holding every
 * property a mapping writes, as its `key_property_create` would make them,
 * less `omit`.
 */
function propertyList(mappingId: string, omit: string[] = []): PieceOutcome {
  const mapping = sinkMappingById(mappingId);
  const types = declaredSinkPropertyTypes(mapping);
  return status(200, {
    results: sinkWrittenProperties(mapping)
      .filter((name) => !omit.includes(name))
      .map((name) => ({ name, type: types.get(name) ?? 'string' })),
  });
}
const isPropertyList = (call: Call) =>
  /^\/crm\/v3\/properties\/(contacts|companies)$/.test(call.path);

describe.skipIf(databaseUrl() === null)('sinks', () => {
  let t: TestDatabase;
  const hubspot = pieceMapping('hubspot');
  const connectorFor = () => createPieceConnector(hubspot, {}) as unknown as Connector;

  it('names the connector kind and next tools when a sink connection is absent', async () => {
    const ws = await seedWorkspace(t.system);
    const error = await t.db
      .tenant(ws, (tx) =>
        assertConnectionCarriesPiece(
          tx,
          '00000000-0000-4000-8000-000000000000',
          sinkMappingById('salesforce'),
        ),
      )
      .catch((error) => error);
    expect(classifyError(error)).toMatchObject({
      code: 'NOT_FOUND',
      hint: expect.stringContaining('piece:salesforce'),
    });
    expect(classifyError(error).hint).toContain('create_connection');
  });
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `sinks:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  /** A workspace with a HubSpot connection, one member and a verified sink. */
  async function fixture(options: { personalData?: boolean; verified?: boolean } = {}) {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, (tx) =>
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
    const member = await t.db.tenant(ws, async (tx) => {
      if (options.personalData) await setEventsIncludePersonalData(tx, true);
      const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
      const id = m?.id as string;
      await tx.insert(schema.memberProfiles).values({
        memberId: id,
        attrs: { name: 'Ada Lovelace', company: 'Acme', email: 'ada@acme.io' },
      });
      return id;
    });
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(tx, {
        name: 'Champions → HubSpot',
        mapping: 'hubspot',
        connectionId: connection.id,
      }),
    );
    if (options.verified !== false) {
      await t.db.tenant(ws, (tx) =>
        tx.update(schema.sinks).set({ verifiedAt: new Date() }).where(eq(schema.sinks.id, sink.id)),
      );
      await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
    }
    return { ws, connection, member, sink };
  }

  it('keeps archived sink configuration readable and listing opt-in; repeat archive preserves time', async () => {
    const { ws, sink } = await fixture();
    const archived = await t.db.tenant(ws, (tx) => deleteSink(tx, sink.id));
    expect(archived).toMatchObject({ id: sink.id, archived: true, archivedAt: expect.any(String) });
    expect(await t.db.tenant(ws, (tx) => deleteSink(tx, sink.id))).toEqual(archived);
    expect(await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).toMatchObject({
      name: sink.name,
      archivedAt: archived.archivedAt,
      enabled: false,
    });
    expect((await t.db.tenant(ws, (tx) => listSinks(tx))).sinks).toHaveLength(0);
    expect(
      (await t.db.tenant(ws, (tx) => listSinks(tx, { includeArchived: true }))).sinks,
    ).toHaveLength(1);
  });

  it('changing only hubspotProperties leaves sink verification alone; other config does not', async () => {
    const { ws, connection, sink } = await fixture();
    const verified = (await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt;
    expect(verified).toBeDefined();
    const update = (config: Record<string, unknown>) =>
      t.db.tenant(ws, (tx) =>
        updateConnection(tx, { connectionId: connection.id, config, connectorFor }),
      );
    await update({ hubspotProperties: { contact: { title: 'custom_job_title' } } });
    expect((await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt).toBe(verified);
    await update({ hubspotPortalId: '123' });
    expect((await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt).toBeNull();
  });

  const runtime = (invoke: SinkRuntime['invoke']): SinkRuntime =>
    ({ connectorFor, invoke }) as SinkRuntime;

  // -------------------------------------------------------------------------

  /*
   * A delivery names exactly one subject. The database refuses both a row
   * with no subject and one with two, so the invariant holds for every writer.
   */
  it('coalesces split and updated upserts even across sweep pages', async () => {
    const { ws, sink, member } = await fixture();
    await t.db.tenant(ws, async (tx) => {
      await updateSink(tx, sink.id, { topics: ['member.updated', 'member.split'] });
      await recordEvent(tx, {
        topic: 'member.updated',
        data: { member_id: member, changed: ['profile'] },
      });
      await recordEvent(tx, {
        topic: 'member.split',
        data: { member_id: member, new_member_ids: [], identity_ids: [], asserted_not_same: false },
      });
    });
    const sent = [];
    for (let i = 0; i < 4; i++)
      sent.push(...(await t.db.tenant(ws, (tx) => sweepSinkEvents(tx, { limit: 1 }))));
    expect(sent.filter((r) => r.memberId === member && r.action === 'upsert')).toHaveLength(1);
    // An update from a later transaction must still be delivered.
    await t.db.tenant(ws, (tx) =>
      recordEvent(tx, { topic: 'member.updated', data: { member_id: member, changed: ['tags'] } }),
    );
    expect(await t.db.tenant(ws, (tx) => sweepSinkEvents(tx))).toHaveLength(1);
  });

  it('filters recent sink attempts before limiting and pages by updated time', async () => {
    const { ws, sink, member } = await fixture();
    const since = '2026-10-15T00:00:00.000002Z';
    const rows = await t.db.tenant(ws, (tx) =>
      tx
        .insert(schema.sinkDeliveries)
        .values([
          ...Array.from({ length: 100 }, () => ({
            sinkId: sink.id,
            memberId: member,
            eventId: crypto.randomUUID(),
            action: 'upsert',
            status: 'failed' as const,
            createdAt: new Date('2026-10-01'),
            updatedAt: sql`'2026-10-15T00:00:00.000001Z'::timestamptz`,
          })),
          ...[since, '2026-10-22T00:00:00.000Z', '2026-10-22T00:00:00.000Z'].map((updatedAt) => ({
            sinkId: sink.id,
            memberId: member,
            eventId: crypto.randomUUID(),
            action: 'upsert',
            status: 'failed' as const,
            createdAt: new Date('2001-01-01'),
            updatedAt: sql`${updatedAt}::timestamptz`,
          })),
        ])
        .returning(),
    );
    const recent = rows
      .slice(100)
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || b.id.localeCompare(a.id));
    const read = (offset: number) =>
      t.db.tenant(ws, (tx) =>
        listSinkDeliveries(tx, { since, status: 'failed', limit: 2, offset }),
      );
    const first = await read(0);
    expect(first.total).toBe(3);
    expect(first.deliveries.map((d) => d.id)).toEqual(recent.slice(0, 2).map((d) => d.id));
    const second = await read(2);
    expect(second.total).toBe(3);
    expect(second.deliveries[0]?.updatedAt).toBe(since);
    expect(second.deliveries.map((d) => d.id)).toEqual(recent.slice(2).map((d) => d.id));
    const other = await seedWorkspace(t.system);
    expect(await t.db.tenant(other, (tx) => listSinkDeliveries(tx, { since }))).toEqual({
      deliveries: [],
      total: 0,
    });
  });

  it('refuses a delivery with no subject, or with two', async () => {
    const { ws, sink, member } = await fixture();
    const insert = (values: Record<string, unknown>) =>
      t.db.tenant(ws, (tx) =>
        tx
          .insert(schema.sinkDeliveries)
          .values({
            sinkId: sink.id,
            eventId: crypto.randomUUID(),
            action: 'redact',
            ...values,
          } as never)
          .returning(),
      );
    await expectDbError(insert({ memberId: null }), /sink_deliveries_subject_check/);
    await expectDbError(
      insert({ memberId: member, organisationId: member }),
      /sink_deliveries_subject_check/,
    );
    // And an organisation-kind row that names a member is the same mistake
    // spelt the other way round.
    await expectDbError(
      insert({ subjectKind: 'organisation', memberId: member }),
      /sink_deliveries_subject_check/,
    );
  });

  it('classifies an uninstalled reviewed piece as operator configuration', async () => {
    const err = await locatePiece(hubspot, []).catch((err: unknown) => err);
    expect(err).toBeInstanceOf(PieceNotInstalledError);
    expect(classifyError(err)).toMatchObject({
      code: 'CONFIG',
      kind: 'piece_not_installed',
      message: expect.stringContaining('ocmgr pieces install hubspot'),
    });
  });

  it('a sweep does not lock unrelated sink settings against edits', async () => {
    const { ws, sink } = await fixture();
    await t.db.tenant(ws, async (tx) => {
      await sweepSinkEvents(tx);
      await t.db.tenant(ws, async (other) => {
        await other.execute(sql`set local lock_timeout = '250ms'`);
        await updateSink(other, sink.id, { name: 'Edited while scan transaction is open' });
      });
    });
  });

  it('live-check plans do not resolve credentials or write audit, and live probes record the actor', async () => {
    const { ws, sink } = await fixture({ verified: false });
    const piece = fakePiece(() => status(200, { name: 'ocmgr_member_id', hasUniqueValue: true }));
    const plan = await liveCheckSink(
      t.db,
      ws,
      sink.name,
      {
        ...runtime(piece.invoke),
        connectorFor: () => {
          throw new Error('dry run resolved credentials');
        },
      },
      { dryRun: true },
    );
    expect(plan.ok).toBeNull();
    expect(plan.sinkId).toBe(sink.id);
    expect(piece.calls).toEqual([]);
    expect(
      (await t.db.tenant(ws, (tx) => listAudit(tx, { action: 'sink.live_checked' }))).events,
    ).toEqual([]);
    const live = await liveCheckSink(t.db, ws, sink.name, {
      ...runtime(piece.invoke),
      actor: { type: 'api' },
    });
    expect(live.ok).toBe(true);
    expect(live.sinkId).toBe(sink.id);
    const audit = await t.db.tenant(ws, (tx) => listAudit(tx, { action: 'sink.live_checked' }));
    expect(audit.events[0]?.actor.type).toBe('api');
    expect(audit.events[0]?.subjects.sinkId).toBe(sink.id);
    expect((await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).enabled).toBe(false);
  });

  it('names the connection in missing Snowflake database errors before probes or deliveries', async () => {
    const ws = await seedWorkspace(t.system);
    const snowflake = pieceMapping('snowflake');
    const connector = createPieceConnector(snowflake, {}) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:snowflake',
          config: { database: 'COMMUNITY', account: 'myorg-account1', warehouse: 'WH' },
        },
        connector,
      ),
    );
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(tx, {
        name: 'Snowflake check',
        mapping: 'snowflake',
        connectionId: connection.id,
      }),
    );
    // A stored legacy connection lacks the configuration required for projection.
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({
          config: { connector: 'piece:snowflake', account: 'myorg-account1', warehouse: 'WH' },
        })
        .where(eq(schema.connections.id, connection.id)),
    );
    const member = await t.db.tenant(ws, async (tx) => {
      const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
      return m?.id as string;
    });
    const [delivery] = await t.db.tenant(ws, (tx) =>
      tx
        .insert(schema.sinkDeliveries)
        .values({
          sinkId: sink.id,
          eventId: crypto.randomUUID(),
          // A real member is required: every delivery names exactly one subject.
          memberId: member,
          action: 'redact',
        })
        .returning(),
    );
    if (!delivery) throw new Error('Missing test delivery');
    const runtime: SinkRuntime = {
      connectorFor: () => {
        throw new Error('invalid config resolved credentials');
      },
      invoke: async () => {
        throw new Error('invalid config called the vendor');
      },
    };
    // A person at a terminal gets CONFIG and the repair, from every surface
    // that answers one. `sink test` is here because it builds a delivery: it
    // must refuse before the row and before the cooldown is spent.
    await t.db.tenant(ws, (tx) =>
      tx.update(schema.sinks).set({ verifiedAt: new Date() }).where(eq(schema.sinks.id, sink.id)),
    );
    for (const check of [
      () => liveCheckSink(t.db, ws, sink.name, runtime, { dryRun: true }),
      () => liveCheckSink(t.db, ws, sink.name, runtime),
      () => verifySink(t.db, ws, sink.name, runtime),
      () => sendSinkTest(t.db, ws, sink.name, member, runtime),
    ]) {
      const error = await check().catch((error: unknown) => error);
      expect(error).toBeInstanceOf(PieceCredentialError);
      expect(classifyError(error)).toMatchObject({
        code: 'USAGE',
        kind: 'sink_connection',
        message: expect.stringContaining(`ocmgr connection update ${connection.id} --config`),
      });
      expect((error as Error).message).not.toContain('<connectionId>');
      expect((error as Error).message).toContain('replacing YOUR_DATABASE');
    }
    // The refused test wrote neither a delivery row nor the cooldown stamp.
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkDeliveries))).toEqual([
      delivery,
    ]);
    const [afterTest] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.sinks).where(eq(schema.sinks.id, sink.id)),
    );
    expect(afterTest?.lastTestAt).toBeNull();
    await t.db.tenant(ws, (tx) =>
      tx.update(schema.sinks).set({ verifiedAt: null }).where(eq(schema.sinks.id, sink.id)),
    );
    const attemptedAt = new Date();
    const delivered = await deliverSink(t.db, ws, delivery.id, {
      ...runtime,
      now: () => attemptedAt,
    });
    expect(delivered).toEqual({ status: 'retry_after', seconds: 3600 });
    const [after] = await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkDeliveries));
    expect(after).toMatchObject({ id: delivery.id, status: 'pending', attempts: 0 });
    expect(after?.lastError).toContain(`ocmgr connection update ${connection.id} --config`);
    expect(
      await t.db.tenant(ws, (tx) =>
        recoverSinkDeliveries(tx, 200, new Date(attemptedAt.getTime() + 60_000)),
      ),
    ).toEqual([]);
    const retryAt = new Date(attemptedAt.getTime() + 3_601_000);
    expect(await t.db.tenant(ws, (tx) => recoverSinkDeliveries(tx, 200, retryAt))).toEqual([
      expect.objectContaining({ id: delivery.id }),
    ]);
    // Upgrade recovery also restores a legacy skipped local-CONFIG row.
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ status: 'skipped', attempts: 1 })
        .where(eq(schema.sinkDeliveries.id, delivery.id)),
    );
    expect(await t.db.tenant(ws, (tx) => recoverSinkDeliveries(tx, 200, retryAt))).toEqual([
      expect.objectContaining({ id: delivery.id }),
    ]);
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({
          config: {
            connector: 'piece:snowflake',
            database: 'COMMUNITY',
            account: 'myorg-account1',
            warehouse: 'WH',
          },
        })
        .where(eq(schema.connections.id, connection.id)),
    );
    const invoke = vi.fn(async () => ok());
    expect(
      await deliverSink(t.db, ws, delivery.id, {
        connectorFor: () => connector,
        invoke,
        now: () => retryAt,
      }),
    ).toMatchObject({ status: 'sent' });
    expect(invoke).toHaveBeenCalledOnce();
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkDeliveries))).toEqual([
      expect.objectContaining({ status: 'sent', attempts: 2 }),
    ]);
    expect((await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt).toBeNull();
    expect(
      (await t.db.tenant(ws, (tx) => listAudit(tx, { action: 'sink.live_checked' }))).events,
    ).toEqual([]);
  });

  /*
   * A members sink and an organisation sink sharing a warehouse connection
   * need separate tables, or organisation upserts would fail in the members
   * table. The engine tells the piece host which subjects share the
   * connection so it can refuse the mix and name the repair.
   */
  it('refuses a members and an organisation sink sharing one warehouse table', async () => {
    const ws = await seedWorkspace(t.system);
    const snowflake = pieceMapping('snowflake');
    const connector = createPieceConnector(snowflake, {}) as unknown as Connector;
    const connect = (config: Record<string, unknown>) =>
      t.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          {
            kind: 'piece:snowflake',
            config: {
              database: 'COMMUNITY',
              account: 'myorg-account1',
              warehouse: 'WH',
              ...config,
            },
          },
          connector,
        ),
      );
    const refusal = (error: unknown) => {
      expect(error).toBeInstanceOf(PieceCredentialError);
      expect(classifyError(error)).toMatchObject({ code: 'USAGE' });
      expect((error as Error).message).toContain('organisations_table');
    };
    const shared = await connect({ table: 'COMMUNITY_PEOPLE' });
    await t.db.tenant(ws, (tx) =>
      createSink(tx, { name: 'People', mapping: 'snowflake', connectionId: shared.id }),
    );
    refusal(
      await t.db
        .tenant(ws, (tx) =>
          createSink(tx, {
            name: 'Companies',
            mapping: 'snowflake-organisations',
            connectionId: shared.id,
          }),
        )
        .catch((e: unknown) => e),
    );

    const split = await connect({
      table: 'COMMUNITY_PEOPLE',
      organisations_table: 'COMMUNITY_COMPANIES',
    });
    await t.db.tenant(ws, (tx) =>
      createSink(tx, { name: 'People 2', mapping: 'snowflake', connectionId: split.id }),
    );
    const companies = await t.db.tenant(ws, (tx) =>
      createSink(tx, {
        name: 'Companies 2',
        mapping: 'snowflake-organisations',
        connectionId: split.id,
      }),
    );
    const runtime: SinkRuntime = {
      connectorFor: () => connector,
      invoke: async () => ({
        ok: true,
        result: { status: 200, body: { targetColumns: 'present' } },
        store: {},
      }),
    };
    expect((await verifySink(t.db, ws, companies.id, runtime)).ok).toBe(true);
    // The second table taken away afterwards: verify says so before anything else.
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ config: sql`${schema.connections.config} - 'organisations_table'` })
        .where(eq(schema.connections.id, split.id)),
    );
    refusal(await verifySink(t.db, ws, companies.id, runtime).catch((e: unknown) => e));
  });

  /*
   * A warehouse piece's driver opens its own sockets, so under
   * OCMGR_EGRESS_PRIVATE=deny it cannot run at all. Every surface
   * says so before it resolves a credential or spends an attempt, and an
   * erasure owed downstream waits for the operator rather than being burnt to
   * `failed` by an allow-to-deny flip (ADR 0016).
   */
  it('refuses a warehouse sink under egress deny with the reason, and keeps erasures owed', async () => {
    const ws = await seedWorkspace(t.system);
    const postgres = pieceMapping('postgres');
    const connector = createPieceConnector(postgres, {}) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:postgres',
          config: { database: 'community', host: 'warehouse.example', port: '5432' },
        },
        connector,
      ),
    );
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(tx, { name: 'Warehouse', mapping: 'postgres', connectionId: connection.id }),
    );
    const [erased, kept] = await t.db.tenant(ws, async (tx) => {
      const rows = await tx
        .insert(schema.members)
        .values([{}, {}])
        .returning({ id: schema.members.id });
      return rows.map((r) => r.id);
    });
    if (erased === undefined || kept === undefined) throw new Error('Missing test members');
    const runtime: SinkRuntime = {
      connectorFor: () => {
        throw new Error('a refused piece resolved credentials');
      },
      invoke: async () => {
        throw new Error('a refused piece was invoked');
      },
    };
    const refusal = (error: unknown) => {
      expect(error).toBeInstanceOf(PieceCredentialError);
      expect(classifyError(error)).toMatchObject({ code: 'USAGE' });
      expect((error as Error).message).toContain('OCMGR_EGRESS_PRIVATE=deny');
    };
    configureEgress('deny');
    try {
      // Verification must respect egress policy even without a vendor call.
      refusal(await verifySink(t.db, ws, sink.id, runtime).catch((e: unknown) => e));
      expect((await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt).toBeNull();

      await t.db.tenant(ws, (tx) =>
        tx.update(schema.sinks).set({ verifiedAt: new Date() }).where(eq(schema.sinks.id, sink.id)),
      );
      refusal(
        await t.db
          .tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }))
          .catch((e: unknown) => e),
      );
      expect((await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).enabled).toBe(false);
      refusal(await sendSinkTest(t.db, ws, sink.id, kept, runtime).catch((e: unknown) => e));
      await expect(liveCheckSink(t.db, ws, sink.id, runtime)).rejects.toThrow(
        'Live checks support',
      );

      // A sink enabled while egress was allowed, and the operator then denied it.
      await t.db.tenant(ws, (tx) =>
        tx.update(schema.sinks).set({ enabled: true }).where(eq(schema.sinks.id, sink.id)),
      );
      refusal(await t.db.tenant(ws, (tx) => backfillSink(tx, sink.id)).catch((e: unknown) => e));
      const [afterRefusals] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinks).where(eq(schema.sinks.id, sink.id)),
      );
      expect(afterRefusals?.lastTestAt).toBeNull();
      expect(afterRefusals?.backfillStartedAt).toBeNull();

      const [redact, upsert] = await t.db.tenant(ws, (tx) =>
        tx
          .insert(schema.sinkDeliveries)
          .values([
            { sinkId: sink.id, eventId: crypto.randomUUID(), memberId: erased, action: 'redact' },
            { sinkId: sink.id, eventId: crypto.randomUUID(), memberId: kept, action: 'upsert' },
          ])
          .returning(),
      );
      if (redact === undefined || upsert === undefined) throw new Error('Missing deliveries');
      const at = new Date();
      expect(await deliverSink(t.db, ws, redact.id, { ...runtime, now: () => at })).toEqual({
        status: 'retry_after',
        seconds: 3600,
      });
      expect(await deliverSink(t.db, ws, upsert.id, { ...runtime, now: () => at })).toMatchObject({
        status: 'noop',
      });
      const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkDeliveries));
      const owed = rows.find((r) => r.id === redact.id);
      expect(owed).toMatchObject({ status: 'pending', attempts: 0 });
      expect(owed?.nextAttemptAt?.getTime()).toBe(at.getTime() + 3_600_000);
      expect(owed?.lastError).toContain('OCMGR_EGRESS_PRIVATE=deny');
      const skipped = rows.find((r) => r.id === upsert.id);
      expect(skipped).toMatchObject({ status: 'skipped', attempts: 0 });
      expect(skipped?.lastError).toContain('OCMGR_EGRESS_PRIVATE=deny');
    } finally {
      configureEgress('allow');
    }
    // The same erasure goes once the operator allows the piece again.
    const invoke = vi.fn(async () => ok());
    const [pending] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.action, 'redact')),
    );
    expect(
      await deliverSink(t.db, ws, pending?.id ?? '', {
        connectorFor: () => connector,
        invoke,
        now: () => new Date(Date.now() + 3_601_000),
      }),
    ).toMatchObject({ status: 'sent' });
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('creates a sink that starts switched off, and refuses to enable an unverified one', async () => {
    const { ws, sink } = await fixture({ verified: false });
    expect(sink.enabled).toBe(false);
    expect(sink.kind).toBe('crm');
    await expect(
      t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true })),
    ).rejects.toThrow(/verify/);
    expect((await t.db.tenant(ws, (tx) => listSinks(tx))).sinks).toHaveLength(1);
  });

  it('pages the sink list on a cursor, so a sink past the first page is reachable', async () => {
    const { ws, connection } = await fixture({ verified: false });
    // One transaction: the five share a created_at, so only the id orders them.
    await t.db.tenant(ws, async (tx) => {
      for (const n of [1, 2, 3, 4]) {
        await createSink(tx, {
          name: `Page ${n}`,
          mapping: 'hubspot',
          connectionId: connection.id,
        });
      }
    });
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await t.db.tenant(ws, (tx) =>
        listSinks(tx, { limit: 2, ...(cursor !== undefined ? { cursor } : {}) }),
      );
      seen.push(...page.sinks.map((s) => s.id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor !== undefined && pages < 10);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(5);
    // A full last page says nothing follows rather than sending an empty one.
    const all = await t.db.tenant(ws, (tx) => listSinks(tx, { limit: 5 }));
    expect(all.sinks).toHaveLength(5);
    expect(all.nextCursor).toBeUndefined();
  });

  it('refuses unverified activation and invalid saved filters at creation or update', async () => {
    const { ws, connection, sink } = await fixture({ verified: false });
    await expect(
      t.db.tenant(ws, (tx) =>
        createSink(tx, {
          name: 'Bypass',
          mapping: 'hubspot',
          connectionId: connection.id,
          enabled: true,
        }),
      ),
    ).rejects.toThrow(/verify/);
    for (const filter of [null, {}, { field: 'contact.nonexistent', op: 'is', value: 'x' }]) {
      await expect(
        t.db.tenant(ws, (tx) =>
          createSink(tx, {
            name: 'Invalid',
            mapping: 'hubspot',
            connectionId: connection.id,
            filter: { filter },
          }),
        ),
      ).rejects.toThrow();
      await expect(
        t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { filter: { filter } })),
      ).rejects.toThrow();
    }
    expect((await t.db.tenant(ws, (tx) => listSinks(tx))).sinks).toHaveLength(1);
    expect((await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).filter).toEqual({});
  });

  it('refuses a connection that is not the mapping’s piece, and an unknown topic', async () => {
    const ws = await seedWorkspace(t.system);
    const posthog = pieceMapping('posthog');
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:posthog',
          config: { connector: 'piece:posthog', projectId: '1' },
          credentials: { apiKey: 'k' },
        },
        createPieceConnector(posthog, {}) as unknown as Connector,
      ),
    );
    await expect(
      t.db.tenant(ws, (tx) =>
        createSink(tx, { name: 'wrong', mapping: 'hubspot', connectionId: connection.id }),
      ),
    ).rejects.toThrow(/piece-hubspot/);
  });

  /**
   * Salesforce, Snowflake, Postgres and S3 are named by sink mappings and no
   * ingest mapping. Connection kinds must include the sink catalogue so
   * these mappings have a connection to use.
   */
  it('executes the Postgres adapter with bound values, replay and typed erasure', async () => {
    await t.pool.query(
      'CREATE TABLE sink_adapter_test (member_id text primary key, name text, activity_90d integer, first_seen timestamptz)',
    );
    const execute = async (columns: Record<string, unknown>) => {
      const props = warehouseSinkProps(
        '@activepieces/piece-postgres',
        { table: 'sink_adapter_test' },
        { columns, conflict_target: 'member_id' },
      );
      await t.pool.query(props.query as string, props.args as unknown[]);
    };
    await execute({
      member_id: 'm1',
      name: "O'Brien'); DROP TABLE sink_adapter_test; --",
      activity_90d: 3,
      first_seen: '2026-09-14',
    });
    await execute({ member_id: 'm1', name: 'Updated' });
    expect((await t.pool.query('SELECT * FROM sink_adapter_test')).rows).toHaveLength(1);
    await execute({ member_id: 'm1', name: null, activity_90d: null, first_seen: null });
    expect((await t.pool.query('SELECT * FROM sink_adapter_test')).rows).toEqual([
      { member_id: 'm1', name: null, activity_90d: null, first_seen: null },
    ]);
  });

  it('creates a sink against a write-only piece, on a connection of that piece', async () => {
    const ws = await seedWorkspace(t.system);
    const salesforce = pieceMapping('piece:salesforce');
    const salesforceConnector = () => createPieceConnector(salesforce, {}) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:salesforce',
          config: { connector: 'piece:salesforce' },
          credentials: {
            access_token: 'sf-test',
            instance_url: 'https://example.my.salesforce.com',
          },
        },
        salesforceConnector(),
      ),
    );
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(tx, {
        name: 'Champions → Salesforce',
        mapping: 'salesforce',
        connectionId: connection.id,
      }),
    );
    expect(sink.mapping).toBe('salesforce');
    expect(sink.kind).toBe('crm');

    // And it verifies and delivers through the same path HubSpot does: the
    // mapping's own `key_property_check`, then the upsert.
    let completeSchema = false;
    const fields = sinkWrittenProperties(sinkMappingById('salesforce')).map((name) => ({
      name,
      type: 'string',
      ...(name.toLowerCase() === 'ocmgr_member_id__c' ? { externalId: true, unique: true } : {}),
    }));
    const piece = fakePiece(() =>
      status(200, {
        fields: completeSchema ? fields : fields.filter((field) => field.externalId),
      }),
    );
    const incomplete = await verifySink(t.db, ws, sink.id, {
      connectorFor: salesforceConnector,
      invoke: piece.invoke,
    } as SinkRuntime);
    expect(incomplete.ok).toBe(false);
    expect(incomplete.details.missingProperties).toContain('OCMGR_Tags__c');
    expect(incomplete.details.missingProperties).toContain('OCMGR_Merged_Into__c');
    expect((await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt).toBeNull();
    completeSchema = true;
    const verified = await verifySink(t.db, ws, sink.id, {
      connectorFor: salesforceConnector,
      invoke: piece.invoke,
    } as SinkRuntime);
    expect(verified.ok).toBe(true);
    expect(verified.details.piece).toBe('@activepieces/piece-salesforce');
    expect(verified.details.keyProperty).toBe('ocmgr_member_id__c');

    // The identity check still bites: a connection of a different piece is
    // refused, or the Snowflake credential would be handed to Salesforce code.
    const snowflake = pieceMapping('piece:snowflake');
    const other = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:snowflake',
          config: {
            connector: 'piece:snowflake',
            account: 'myorg-account1',
            database: 'COMMUNITY',
            warehouse: 'WH',
          },
          credentials: { programmaticAccessToken: 'pat' },
        },
        createPieceConnector(snowflake, {}) as unknown as Connector,
      ),
    );
    await expect(
      t.db.tenant(ws, (tx) =>
        createSink(tx, { name: 'wrong', mapping: 'salesforce', connectionId: other.id }),
      ),
    ).rejects.toThrow(/piece-salesforce/);
  });

  it('uses the resolved UUID for every name-addressed operation', async () => {
    const { ws, member, sink } = await fixture();
    const renamed = await t.db.tenant(ws, (tx) => updateSink(tx, sink.name, { name: 'Renamed' }));
    expect(renamed.id).toBe(sink.id);
    const piece = fakePiece((call) =>
      call.method === 'GET'
        ? status(
            200,
            withProperties('hubspot', {
              name: 'ocmgr_member_id',
              type: 'string',
              hasUniqueValue: true,
            }),
          )
        : ok(),
    );
    expect((await verifySink(t.db, ws, renamed.name, runtime(piece.invoke))).ok).toBe(true);
    expect((await sendSinkTest(t.db, ws, renamed.name, member, runtime(piece.invoke))).status).toBe(
      'sent',
    );
    const started = await t.db.tenant(ws, (tx) => backfillSink(tx, renamed.name));
    expect(started.id).toBe(sink.id);
    const page = await t.db.tenant(ws, (tx) => backfillSinkPage(tx, renamed.name));
    expect(page.enqueued).toBe(1);
    expect(
      (await t.db.tenant(ws, (tx) => listSinkDeliveries(tx, { sinkId: renamed.name }))).total,
    ).toBe(2);
  });

  it('renders a subject through the personal-data gate and nowhere else', async () => {
    const closed = await fixture();
    const open = await fixture({ personalData: true });
    const without = await t.db.tenant(closed.ws, (tx) => renderSinkSubject(tx, closed.member));
    const with_ = await t.db.tenant(open.ws, (tx) => renderSinkSubject(tx, open.member));
    expect(without?.name).toBe('Ada Lovelace');
    expect(without?.primary_email).toBeUndefined();
    expect(with_?.primary_email).toBe('ada@acme.io');
    // And the mapping cannot put back what the gate took out.
    const props = await t.db.tenant(closed.ws, async (tx) =>
      sinkProperties(
        tx,
        { sink: await rawSink(tx, closed.sink.id), mapping: sinkMappingById('hubspot') },
        closed.member,
        'upsert',
      ),
    );
    expect(props.properties.email).toBeUndefined();
    expect(props.properties.ocmgr_name).toBe('Ada Lovelace');
  });

  it('sends the organisation the product shows, not whichever row comes first', async () => {
    const { ws, member } = await fixture();
    await t.db.tenant(ws, async (tx) => {
      // The GitHub org comes first by every order an unsorted read could
      // follow — written first, the lower id, its membership written first.
      const [github, domain] = await tx
        .insert(schema.organisations)
        .values([
          {
            id: '00000000-0000-4000-8000-000000000001',
            key: 'github:acme-oss',
            kind: 'github_org',
            name: 'acme-oss',
            githubLogin: 'acme-oss',
            memberCount: 9,
          },
          {
            id: 'ffffffff-ffff-4fff-bfff-ffffffffffff',
            key: 'domain:acme.io',
            kind: 'email_domain',
            name: 'Acme',
            domain: 'acme.io',
            memberCount: 1,
          },
        ])
        .returning({ id: schema.organisations.id });
      if (!github || !domain) throw new Error('organisations not inserted');
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: github.id, memberId: member });
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: domain.id, memberId: member });
    });
    const subject = await t.db.tenant(ws, (tx) => renderSinkSubject(tx, member));
    expect(subject).toMatchObject({ organisation_name: 'Acme', organisation_domain: 'acme.io' });
    expect(subject).not.toHaveProperty('organisation_github');
  });

  it('uses a combined profile location before the city/country fallback, only with opt-in', async () => {
    const { ws, member } = await fixture();
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.memberProfiles)
        .set({ attrs: { location: 'Remote' } })
        .where(eq(schema.memberProfiles.memberId, member)),
    );
    const closed = await t.db.tenant(ws, (tx) => renderSinkSubject(tx, member));
    expect(closed).not.toHaveProperty('location');
    await t.db.tenant(ws, (tx) => setEventsIncludePersonalData(tx, true));
    expect((await t.db.tenant(ws, (tx) => renderSinkSubject(tx, member)))?.location).toBe('Remote');
  });

  it('empties a warehouse column when the title has gone from the profile', async () => {
    const { ws, member, sink } = await fixture();
    const mapping = sinkMappingById('postgres');
    const titled = (attrs: Record<string, string>) =>
      t.db.tenant(ws, async (tx) => {
        await tx
          .update(schema.memberProfiles)
          .set({ attrs })
          .where(eq(schema.memberProfiles.memberId, member));
        return (
          await sinkProperties(tx, { sink: await rawSink(tx, sink.id), mapping }, member, 'upsert')
        ).properties;
      });
    expect(await titled({ name: 'Ada', title: 'Engineer' })).toMatchObject({ title: 'Engineer' });
    // An upsert that left the column out would leave the old title in the row.
    expect(await titled({ name: 'Ada' })).toMatchObject({ name: 'Ada', title: null });
  });

  it('withholds location from subjects, payloads and retained delivery fields unless opted in', async () => {
    const { ws, member, sink } = await fixture();
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.memberProfiles)
        .set({
          attrs: { location_city: 'London', location_country: 'UK' },
        })
        .where(eq(schema.memberProfiles.memberId, member)),
    );
    const mapping = sinkMappingById('hubspot');
    const render = () =>
      t.db.tenant(ws, async (tx) =>
        sinkProperties(tx, { sink: await rawSink(tx, sink.id), mapping }, member, 'upsert'),
      );
    const closed = await render();
    expect(closed.subject).not.toHaveProperty('location');
    expect(closed.subject).not.toHaveProperty('location_city');
    expect(closed.subject).not.toHaveProperty('location_country');
    expect(closed.properties).not.toHaveProperty('city');
    expect(closed.properties).not.toHaveProperty('country');
    await t.db.tenant(ws, (tx) => setEventsIncludePersonalData(tx, true));
    const open = await render();
    expect(open.subject?.location).toBe('London, UK');
    expect(open.properties).toMatchObject({ city: 'London', country: 'UK' });
    expect(publicSinkFields(mapping, open.properties)).not.toHaveProperty('city');
    expect(publicSinkFields(mapping, open.properties)).not.toHaveProperty('country');
  });

  it.each([false, true])(
    'keeps sink selection through tag and segment renames (legacy=%s)',
    async (legacy) => {
      const { ws, member, sink } = await fixture();
      await t.db.tenant(ws, async (tx) => {
        const tag = await createTag(tx, { name: 'Champion' });
        await tagMember(tx, { memberId: member, tag: tag.id });
        const segment = await createSegment(tx, { name: 'Champions' });
        await addToSegment(tx, { segment: segment.id, memberIds: [member] });
        const filter = {
          filter: {
            all: [
              { field: 'contact.tags', op: 'any_of', value: ['Champion'] },
              { field: 'contact.segments', op: 'any_of', value: ['Champions'] },
            ],
          },
        };
        if (legacy)
          await tx.update(schema.sinks).set({ filter }).where(eq(schema.sinks.id, sink.id));
        else await updateSink(tx, sink.id, { filter });
        const event = () => ({
          eventId: crypto.randomUUID(),
          topic: 'member.updated',
          payload: { member_id: member, changed: ['tags'] },
        });
        expect(await enqueueSinkDeliveries(tx, event())).toHaveLength(1);
        await updateTag(tx, { tag: tag.id, name: 'Advocate' });
        await updateSegment(tx, { segment: segment.id, name: 'Advocates' });
        expect(await enqueueSinkDeliveries(tx, event())).toHaveLength(1);
        expect((await getSink(tx, sink.id)).filter).toMatchObject({
          filter: { all: [{ value: [tag.id] }, { value: [segment.id] }] },
        });
      });
    },
  );

  it('measures originating event recording to sink success only on first successful settlement', async () => {
    const { ws, member } = await fixture();
    const piece = fakePiece(() => ok());
    const event = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.outboundEvents)
        .values({
          topic: 'member.updated',
          payload: { member_id: member, changed: ['tags'] },
          occurredAt: new Date(),
          createdAt: new Date(Date.now() - 5000),
        })
        .returning();
      if (!row) throw new Error('Missing event');
      return row;
    });
    const [delivery] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: event.id,
        topic: event.topic,
        payload: event.payload as Record<string, unknown>,
      }),
    );
    if (!delivery) throw new Error('Missing delivery');
    const record = vi.fn();
    const reset = installRegistry({ record, observe: () => () => {} });
    try {
      await deliverSink(t.db, ws, delivery.deliveryId, runtime(piece.invoke));
      await deliverSink(t.db, ws, delivery.deliveryId, runtime(piece.invoke));
      const samples = record.mock.calls.filter(([name]) => name === 'datum.sink.delivery.lag');
      expect(samples).toHaveLength(1);
      expect(samples[0]?.[1]).toBeGreaterThanOrEqual(5);
      expect(samples[0]?.[2]).toEqual({ sink_kind: 'crm' });
    } finally {
      reset();
    }
  });
  it('an event becomes exactly one upsert, and a replay of it becomes none', async () => {
    const { ws, member, sink } = await fixture();
    const piece = fakePiece(() => ok());
    const event = {
      eventId: crypto.randomUUID(),
      topic: 'member.updated',
      payload: { member_id: member, changed: ['tags'] },
    };
    const first = await t.db.tenant(ws, (tx) => enqueueSinkDeliveries(tx, event));
    expect(first).toHaveLength(1);
    const replay = await t.db.tenant(ws, (tx) => enqueueSinkDeliveries(tx, event));
    expect(replay, 'a replayed event must not make a second delivery').toHaveLength(0);

    const outcome = await deliverSink(
      t.db,
      ws,
      first[0]?.deliveryId as string,
      runtime(piece.invoke),
    );
    expect(outcome).toEqual({ status: 'sent', farId: '4207' });
    expect(piece.calls).toHaveLength(1);
    expect(piece.calls[0]?.path).toBe('/crm/v3/objects/contacts/batch/upsert');
    const input = lastInput<{ id: string; idProperty: string }>(piece.calls);
    expect(input.idProperty, 'never email').toBe('ocmgr_member_id');
    expect(input.id).toBe(member);

    // Delivering the same row again is a no-op, not a second write.
    const again = await deliverSink(
      t.db,
      ws,
      first[0]?.deliveryId as string,
      runtime(piece.invoke),
    );
    expect(again.status).toBe('noop');
    expect(piece.calls).toHaveLength(1);
    expect((await t.db.tenant(ws, (tx) => sinkRecordsForMember(tx, member)))[0]).toMatchObject({
      sinkId: sink.id,
      farId: '4207',
    });
  });

  it('two workers racing one delivery converge on one call', async () => {
    const { ws, member } = await fixture();
    const piece = fakePiece(() => ok('one'));
    const [created] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.created',
        payload: { member_id: member, sources: ['github'] },
      }),
    );
    const id = created?.deliveryId as string;
    const outcomes = await Promise.all([
      deliverSink(t.db, ws, id, runtime(piece.invoke)),
      deliverSink(t.db, ws, id, runtime(piece.invoke)),
    ]);
    expect(piece.calls, 'the lease is what makes one claimant out of two').toHaveLength(1);
    expect(outcomes.filter((o) => o.status === 'sent')).toHaveLength(1);
    expect(outcomes.filter((o) => o.status === 'noop')).toHaveLength(1);
  });

  it('serializes a live event against a backfill for the same member, including retry waits', async () => {
    const { ws, member, sink } = await fixture();
    const [first] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.updated',
        payload: { member_id: member },
      }),
    );
    const page = await t.db.tenant(ws, (tx) => backfillSinkPage(tx, sink.id));
    const second = page.deliveries[0];
    if (first === undefined || second === undefined) throw new Error('expected both deliveries');
    let now = new Date();
    const busy = fakePiece(() => status(503));
    await deliverSink(t.db, ws, first.deliveryId, { ...runtime(busy.invoke), now: () => now });
    expect(
      (await deliverSink(t.db, ws, second.id, { ...runtime(busy.invoke), now: () => now })).status,
    ).toBe('retry_after');
    expect(busy.calls).toHaveLength(1);
    now = new Date(now.getTime() + 60_000);
    let release: () => void = () => {};
    let entered: () => void = () => {};
    const called = new Promise<void>((r) => {
      entered = r;
    });
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const invocation = vi.fn(async () => {
      entered();
      await hold;
      return ok();
    });
    const active = deliverSink(t.db, ws, first.deliveryId, {
      ...runtime(invocation),
      now: () => now,
    });
    await called;
    const waiting = await deliverSink(t.db, ws, second.id, {
      ...runtime(invocation),
      now: () => now,
    });
    expect(waiting.status).toBe('retry_after');
    expect(invocation).toHaveBeenCalledTimes(1);
    release();
    expect((await active).status).toBe('sent');
    expect(
      (await deliverSink(t.db, ws, second.id, { ...runtime(invocation), now: () => now })).status,
    ).toBe('sent');
    expect(invocation).toHaveBeenCalledTimes(2);
  });

  it('erases an in-flight first copy and every merged-away copy, even without a subscription', async () => {
    const { ws, member, sink } = await fixture();
    const loser = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.members)
        .values({ status: 'tombstone', mergedInto: member })
        .returning();
      if (row === undefined) throw new Error('expected loser');
      await tx.insert(schema.sinkDeliveries).values({
        sinkId: sink.id,
        eventId: crypto.randomUUID(),
        memberId: row.id,
        status: 'sent',
        farId: 'old',
        sentFields: { ocmgr_name: 'Old name' },
      });
      await tx
        .insert(schema.sinkDeliveries)
        .values({ sinkId: sink.id, eventId: crypto.randomUUID(), memberId: member, attempts: 1 });
      await updateSink(tx, sink.id, { topics: ['member.created'] });
      await tx
        .insert(schema.outboundEvents)
        .values({ topic: 'member.redacted', payload: { member_id: member } });
      return row.id;
    });
    const erased = await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
    expect(erased.map((row) => row.memberId).sort()).toEqual([member, loser].sort());
    const history = await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkDeliveries));
    expect(history.find((row) => row.farId === 'old')?.sentFields).toEqual({});
    expect(await t.db.tenant(ws, (tx) => sweepSinkEvents(tx))).toEqual([]);
  });

  it('does not restore retained fields when an in-flight write finishes after erasure', async () => {
    const { ws, sink, member } = await fixture();
    const [row] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.updated',
        payload: { member_id: member },
      }),
    );
    let release: () => void = () => {},
      entered: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const called = new Promise<void>((r) => {
      entered = r;
    });
    const active = deliverSink(
      t.db,
      ws,
      row?.deliveryId as string,
      runtime(async () => {
        entered();
        await held;
        return ok();
      }),
    );
    await called;
    const [redact] = await t.db.tenant(ws, async (tx) => {
      await tx
        .insert(schema.auditEvents)
        .values({ action: 'member.redacted', actorType: 'user', subjects: { memberId: member } });
      return enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.redacted',
        payload: { member_id: member },
      });
    });
    release();
    expect((await active).status).toBe('sent');
    const history = () =>
      t.db.tenant(ws, (tx) =>
        tx
          .select({ fields: schema.sinkDeliveries.sentFields })
          .from(schema.sinkDeliveries)
          .where(eq(schema.sinkDeliveries.sinkId, sink.id)),
      );
    expect((await history()).every((r) => Object.keys(r.fields ?? {}).length === 0)).toBe(true);
    expect(
      (
        await deliverSink(
          t.db,
          ws,
          redact?.deliveryId as string,
          runtime(async () => ok()),
        )
      ).status,
    ).toBe('sent');
    expect((await history()).every((r) => Object.keys(r.fields ?? {}).length === 0)).toBe(true);
  });

  /*
   * The same fence, driven by the real `redactMember()` instead of a
   * hand-written audit row — and the reason it is a separate test.
   *
   * Three load-bearing pieces of this feature read a shape *another module*
   * writes: `memberWasErased`'s `action = 'member.redacted'` and
   * `subjects->>'memberId'`, the same pair inside `backfillSinkPage`'s
   * `not exists`, and the `member_id` key on the published payload. Nothing on
   * the member row moves when somebody is erased, so those are the whole
   * fence. Every other erasure test here writes the audit row itself, which
   * asserts the implementation's own assumption and would stay green if
   * `redact.ts` spelt `subjects` differently tomorrow — while OCMGR quietly
   * went back to writing an erased person into somebody's CRM, which is the
   * one failure this feature exists to prevent (ADR 0016, ADR 0031).
   */
  it('is fenced by what redactMember actually writes, not by a hand-made audit row', async () => {
    const { ws, member, sink } = await fixture();
    const [queued] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.updated',
        payload: { member_id: member },
      }),
    );
    await redactMember(t.db, ws, { memberId: member, reason: 'a deletion request' });
    const piece = fakePiece(() => ok());
    // The delivery the queue is already holding.
    expect(
      (await deliverSink(t.db, ws, queued?.deliveryId as string, runtime(piece.invoke))).status,
    ).toBe('noop');
    // And the walk, which selects members rather than events.
    const page = await t.db.tenant(ws, (tx) => backfillSinkPage(tx, sink.id));
    expect(page.deliveries.map((row) => row.memberId)).not.toContain(member);
    expect(piece.calls, 'nothing may reach the far side for an erased member').toEqual([]);
  });

  it('does not re-create erased or merged members from already queued upserts', async () => {
    const { ws, member } = await fixture();
    const [row] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.updated',
        payload: { member_id: member },
      }),
    );
    await t.db.tenant(ws, (tx) =>
      tx
        .insert(schema.auditEvents)
        .values({ action: 'member.redacted', actorType: 'user', subjects: { memberId: member } }),
    );
    const piece = fakePiece(() => ok());
    expect(
      (await deliverSink(t.db, ws, row?.deliveryId as string, runtime(piece.invoke))).status,
    ).toBe('noop');
    expect(piece.calls).toEqual([]);
    expect((await t.db.tenant(ws, (tx) => listSinkDeliveries(tx))).deliveries[0]?.status).toBe(
      'skipped',
    );
  });

  it('patches only the key and changed activity fields on a previously sent contact', async () => {
    const { ws, member } = await fixture({ personalData: true });
    const piece = fakePiece(() => ok());
    const [first] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.updated',
        payload: { member_id: member },
      }),
    );
    if (!first) throw Error('missing profile write');
    await deliverSink(t.db, ws, first.deliveryId, runtime(piece.invoke));
    const activity = await t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx);
      const { id } = await seedIdentity(tx, source, { activity: 1 });
      await tx
        .update(schema.identities)
        .set({ memberId: member })
        .where(eq(schema.identities.id, id));
      const [row] = await tx
        .select()
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.identityId, id));
      if (!row) throw Error('missing activity');
      return row;
    });
    const event = {
      eventId: crypto.randomUUID(),
      topic: 'activity.created',
      payload: { member_id: crypto.randomUUID(), activity_id: activity.id },
    };
    const [refresh] = await t.db.tenant(ws, (tx) => enqueueSinkDeliveries(tx, event));
    if (!refresh) throw Error('missing refresh');
    expect(refresh.memberId).toBe(member);
    expect((await deliverSink(t.db, ws, refresh.deliveryId, runtime(piece.invoke))).status).toBe(
      'sent',
    );
    const { properties } = lastInput<{ properties: Record<string, unknown> }>(piece.calls);
    expect(properties).toEqual({
      ocmgr_member_id: member,
      ocmgr_activity_90d: 1,
      ocmgr_first_seen: activity.occurredAt.toISOString(),
      ocmgr_last_seen: activity.occurredAt.toISOString(),
    });
    expect(
      await t.db.tenant(ws, (tx) =>
        enqueueSinkDeliveries(tx, { ...event, eventId: crypto.randomUUID() }),
      ),
    ).toEqual([]);
    expect(piece.calls).toHaveLength(2);
  });

  it('a split schedules every recreated member without colliding on the event ID', async () => {
    const { ws, member } = await fixture();
    const other = await t.db.tenant(
      ws,
      async (tx) => (await tx.insert(schema.members).values({}).returning())[0],
    );
    if (other === undefined) throw new Error('expected split member');
    const event = {
      eventId: crypto.randomUUID(),
      topic: 'member.split',
      payload: { member_id: member, new_member_ids: [other.id] },
    };
    const deliveries = await t.db.tenant(ws, (tx) => enqueueSinkDeliveries(tx, event));
    expect(deliveries.map((row) => row.memberId).sort()).toEqual([member, other.id].sort());
    const stored = await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkDeliveries));
    expect(stored.map((row) => row.usageBackfill)).toEqual([false, false]);
    expect(await t.db.tenant(ws, (tx) => enqueueSinkDeliveries(tx, event))).toEqual([]);
  });

  it('a redaction blanks every mapped property and keeps the far id for the audit', async () => {
    const { ws, member } = await fixture({ personalData: true });
    const piece = fakePiece(() => ok('4207'));
    const [upsert] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.updated',
        payload: { member_id: member, changed: ['profile'] },
      }),
    );
    await deliverSink(t.db, ws, upsert?.deliveryId as string, runtime(piece.invoke));
    const [redact] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.redacted',
        payload: { member_id: member, identity_ids: [] },
      }),
    );
    expect(redact?.action).toBe('redact');
    await deliverSink(t.db, ws, redact?.deliveryId as string, runtime(piece.invoke));
    const props = lastInput<{ properties: Record<string, unknown> }>(piece.calls).properties;
    expect(props.email, 'the address is cleared over there').toBe('');
    expect(props.ocmgr_name).toBe('');
    expect(props.ocmgr_member_id, 'the key stays, or there is nothing to clear').toBe(member);
    const { deliveries } = await t.db.tenant(ws, (tx) =>
      listSinkDeliveries(tx, { memberId: member }),
    );
    expect(deliveries.every((d) => d.status === 'sent')).toBe(true);
    expect(deliveries.find((d) => d.action === 'redact')?.farId).toBe('4207');
  });

  /*
   * The erasure obligation applies at enqueue as well as delivery. A sink
   * that is off or archived can still hold somebody's copy downstream, so
   * its redact must be enqueued and delivered regardless of its state.
   */
  it('a redaction reaches a sink that has been switched off since it wrote the record', async () => {
    const { ws, member, sink } = await fixture();
    const piece = fakePiece(() => ok('4207'));
    const [upsert] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.updated',
        payload: { member_id: member, changed: ['tags'] },
      }),
    );
    await deliverSink(t.db, ws, upsert?.deliveryId as string, runtime(piece.invoke));

    await t.db.tenant(ws, (tx) => deleteSink(tx, sink.id));
    const [redact] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.redacted',
        payload: { member_id: member, identity_ids: [] },
      }),
    );
    expect(redact, 'an archived sink still holds the copy').toBeDefined();
    const outcome = await deliverSink(
      t.db,
      ws,
      redact?.deliveryId as string,
      runtime(piece.invoke),
    );
    expect(outcome.status, 'erasure is owed to a third party, not to the customer').toBe('sent');
    // And the audit trail of where the copy went outlives the copy (ADR 0016).
    const { deliveries } = await t.db.tenant(ws, (tx) =>
      listSinkDeliveries(tx, { memberId: member }),
    );
    expect(deliveries.find((d) => d.action === 'redact')?.farId).toBe('4207');
  });

  it('but not to a sink that never wrote them: there is nothing over there to blank', async () => {
    const { ws, member } = await fixture();
    // A live, subscribed sink that has delivered nothing. A tombstone row for
    // somebody a warehouse never held is noise a reader has to explain.
    const created = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.redacted',
        payload: { member_id: member, identity_ids: [] },
      }),
    );
    expect(created).toHaveLength(0);
  });

  /*
   * `sync.sweep` reads events through `enqueueSinkDeliveries`; an enabled,
   * verified sink must both record changes and deliver them.
   */
  it('sweeps the event log into deliveries, and a second sweep finds nothing', async () => {
    const { ws, member, sink } = await fixture();
    const piece = fakePiece(() => ok());
    const eventId = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.outboundEvents)
        .values({
          topic: 'member.updated',
          payload: { specversion: 'v1', member_id: member, changed: ['tags'] },
        })
        .returning({ id: schema.outboundEvents.id });
      return row?.id as string;
    });
    const swept = await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
    expect(swept, 'one event, one sink, one delivery').toHaveLength(1);
    expect(swept[0]?.sinkId).toBe(sink.id);
    expect(swept[0]?.memberId).toBe(member);

    // The anti-join is what stops a minute-by-minute cron re-walking the window.
    expect(await t.db.tenant(ws, (tx) => sweepSinkEvents(tx))).toHaveLength(0);

    await deliverSink(t.db, ws, swept[0]?.deliveryId as string, runtime(piece.invoke));
    expect(piece.calls).toHaveLength(1);
    const { deliveries } = await t.db.tenant(ws, (tx) => listSinkDeliveries(tx, {}));
    expect(deliveries[0]?.eventId, 'the delivery is about the event it came from').toBe(eventId);
  });

  it('sweeps retained events after an outage and advances past filtered events', async () => {
    const { ws, member, sink } = await fixture();
    const old = new Date(Date.now() - 3 * 3600_000);
    await t.db.tenant(ws, async (tx) => {
      await tx.update(schema.sinks).set({ createdAt: old }).where(eq(schema.sinks.id, sink.id));
      await updateSink(tx, sink.id, {
        filter: { filter: { field: 'contact.name', op: 'is', value: 'Ada Lovelace' } },
      });
      const [other] = await tx.insert(schema.members).values({}).returning();
      await tx.insert(schema.outboundEvents).values([
        {
          topic: 'member.updated',
          payload: { member_id: other?.id },
          createdAt: new Date(old.getTime() + 1),
        },
        {
          topic: 'member.updated',
          payload: { member_id: member },
          createdAt: new Date(old.getTime() + 2),
        },
      ]);
    });
    expect(await t.db.tenant(ws, (tx) => sweepSinkEvents(tx, { limit: 1 }))).toEqual([]);
    expect(await t.db.tenant(ws, (tx) => sweepSinkEvents(tx, { limit: 1 }))).toHaveLength(1);
    expect(await t.db.tenant(ws, (tx) => sweepSinkEvents(tx, { limit: 1 }))).toEqual([]);
  });

  it('records a full filtered sweep page in one receipt insert and consumes it exactly once', async () => {
    const { ws, sink, member } = await fixture();
    await t.db.tenant(ws, async (tx) => {
      await updateSink(tx, sink.id, {
        filter: { filter: { field: 'contact.name', op: 'is', value: 'Not Ada' } },
      });
      await tx.insert(schema.outboundEvents).values(
        Array.from({ length: 500 }, () => ({
          topic: 'member.updated',
          payload: { member_id: member },
        })),
      );
    });
    await t.db.tenant(ws, async (tx) => {
      const insert = vi.spyOn(tx, 'insert');
      try {
        expect(await sweepSinkEvents(tx)).toEqual([]);
        expect(
          insert.mock.calls.filter(([table]) => table === schema.sinkEventReceipts),
        ).toHaveLength(1);
      } finally {
        insert.mockRestore();
      }
      expect(await tx.select().from(schema.sinkEventReceipts)).toHaveLength(500);
      expect(await sweepSinkEvents(tx)).toEqual([]);
      expect(await tx.select().from(schema.sinkEventReceipts)).toHaveLength(500);
    });
  });

  it('discovers quiet workspaces in pages using only the sweeper grant', async () => {
    const first = await fixture();
    const second = await fixture();
    const found: string[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await t.db.sweeper((tx) => workspacesWithSinks(tx, 1, after));
      if (page.length === 0) break;
      found.push(...page);
      after = page[0];
    }
    expect(found).toContain(first.ws);
    expect(found).toContain(second.ws);
    expect(new Set(found).size).toBe(found.length);
  });

  it('the cron recovers its own failed enqueue on the next sweep', async () => {
    const { ws, member } = await fixture();
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.outboundEvents).values({
        topic: 'member.updated',
        payload: { member_id: member },
      }),
    );
    let now = new Date();
    const enqueue = vi
      .fn()
      .mockRejectedValueOnce(new Error('queue unavailable'))
      .mockResolvedValue('job');
    const ctx = { db: t.db, now: () => now, log: () => {}, enqueue } as unknown as JobContext;
    const jobs = sinkJobs(runtime(fakePiece(() => ok()).invoke));
    await expect(jobs.sweep.run({ workspaceId: ws }, ctx)).rejects.toThrow('queue unavailable');
    const pending = await t.db.tenant(ws, (tx) => listSinkDeliveries(tx));
    expect(pending.deliveries).toHaveLength(1);
    enqueue.mockClear();
    now = new Date(now.getTime() + 60_000);
    await jobs.sweep.run({ workspaceId: ws }, ctx);
    expect(enqueue).toHaveBeenCalledWith(
      jobs.deliver,
      expect.objectContaining({
        workspaceId: ws,
        deliveryId: pending.deliveries[0]?.id,
      }),
    );
  });

  it('preserves an eight-hour vendor Retry-After through durable recovery', async () => {
    const { ws, member } = await fixture();
    const [row] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.updated',
        payload: { member_id: member },
      }),
    );
    if (!row) throw new Error('expected a delivery');
    const now = new Date(Date.now() + 60_000);
    const piece = fakePiece(() => status(429, {}, { 'Retry-After': '28800' }));
    const invoke = { ...runtime(piece.invoke), now: () => now };
    expect(await deliverSink(t.db, ws, row.deliveryId, invoke)).toEqual({
      status: 'retry_after',
      seconds: 28800,
    });
    now.setTime(now.getTime() + 3600_000);
    expect(await t.db.tenant(ws, (tx) => recoverSinkDeliveries(tx, 200, now))).toEqual([]);
    expect(await deliverSink(t.db, ws, row.deliveryId, invoke)).toEqual({
      status: 'retry_after',
      seconds: 25200,
      reason: 'not_due',
    });
    expect(piece.calls).toHaveLength(1);
    now.setTime(now.getTime() + 7 * 3600_000);
    expect(await t.db.tenant(ws, (tx) => recoverSinkDeliveries(tx, 200, now))).toHaveLength(1);
  });

  it('recovers a committed delivery without an enqueue and honours persisted backoff', async () => {
    const { ws, member } = await fixture();
    const [row] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.updated',
        payload: { member_id: member },
      }),
    );
    const now = new Date(Date.now() + 60_000);
    expect(await t.db.tenant(ws, (tx) => recoverSinkDeliveries(tx, 200, now))).toHaveLength(1);
    if (row === undefined) throw new Error('expected a delivery');
    const piece = fakePiece(() => status(503));
    const invoke = { ...runtime(piece.invoke), now: () => now };
    expect(await deliverSink(t.db, ws, row.deliveryId, invoke)).toEqual({
      status: 'retry_after',
      seconds: 60,
    });
    expect(await t.db.tenant(ws, (tx) => recoverSinkDeliveries(tx, 200, now))).toEqual([]);
    now.setTime(now.getTime() + 60_000);
    expect(await t.db.tenant(ws, (tx) => recoverSinkDeliveries(tx, 200, now))).toHaveLength(1);
    for (let attempt = 2; attempt <= 6; attempt++) {
      const result = await deliverSink(t.db, ws, row.deliveryId, invoke);
      if (attempt < 6) {
        expect(result).toEqual({ status: 'retry_after', seconds: 60 * 2 ** (attempt - 1) });
        now.setTime(now.getTime() + 60 * 2 ** (attempt - 1) * 1000);
      } else expect(result.status).toBe('failed');
    }
    expect((await t.db.tenant(ws, sinkCounts)).failed).toBe(1);
    expect(await t.db.tenant(ws, (tx) => recoverSinkDeliveries(tx, 200, now))).toEqual([]);
  });

  it('persists only safe Snowflake diagnostics and preserves retry accounting', async () => {
    const { ws, member } = await fixture();
    const [row] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.updated',
        payload: { member_id: member },
      }),
    );
    if (!row) throw new Error('expected delivery');
    const diagnostic = {
      stage: 'decode' as const,
      operation: 'submit' as const,
      failure: 'timeout' as const,
      httpStatus: 408,
      providerCode: '000630',
      sqlState: '57014',
      handlePresent: false,
      handleValid: false,
    };
    const log = vi.fn();
    const now = new Date();
    const result = await deliverSink(t.db, ws, row.deliveryId, {
      ...runtime(async () => ({
        ok: false as const,
        error: 'timeout' as const,
        snowflake: diagnostic,
        detail: 'private-token SELECT secret',
      })),
      log,
      now: () => now,
    });
    expect(result).toEqual({ status: 'retry_after', seconds: 60 });
    const { deliveries } = await t.db.tenant(ws, (tx) => listSinkDeliveries(tx, {}));
    expect(deliveries[0]).toMatchObject({
      status: 'pending',
      attempts: 1,
      lastError: `Snowflake transport failed: ${JSON.stringify(diagnostic)}`,
    });
    expect(log).toHaveBeenCalledWith('sink: Snowflake transport failed', {
      delivery_id: row.deliveryId,
      snowflake: diagnostic,
    });
    expect(JSON.stringify([deliveries, log.mock.calls])).not.toMatch(/private-token|SELECT/);
  });

  it('recovers exhausted pending rows from an old worker or a final-attempt crash', async () => {
    const { ws, member, sink } = await fixture();
    const now = new Date();
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.sinkDeliveries).values([
        {
          sinkId: sink.id,
          eventId: crypto.randomUUID(),
          memberId: member,
          attempts: 6,
          lastError: 'obsolete provider error',
        },
        {
          sinkId: sink.id,
          eventId: crypto.randomUUID(),
          memberId: member,
          attempts: 6,
          leasedUntil: new Date(now.getTime() + 120_000),
        },
      ]),
    );
    expect(await t.db.tenant(ws, (tx) => recoverSinkDeliveries(tx, 200, now))).toEqual([]);
    expect(await t.db.tenant(ws, sinkCounts)).toMatchObject({ failed: 1, pending: 1 });
    await t.db.tenant(ws, (tx) =>
      recoverSinkDeliveries(tx, 200, new Date(now.getTime() + 121_000)),
    );
    expect(await t.db.tenant(ws, sinkCounts)).toMatchObject({ failed: 2, pending: 0 });
  });

  it('a merge re-points the loser and names the survivor', async () => {
    const { ws, member, sink } = await fixture();
    const piece = fakePiece(() => ok());
    const loser = await t.db.tenant(ws, async (tx) => {
      const [m] = await tx
        .insert(schema.members)
        .values({ status: 'tombstone', mergedInto: member })
        .returning({ id: schema.members.id });
      const id = m?.id as string;
      // Typed on it after the last export, and moved on with the merge.
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId: id, attrs: { name: 'Ada', title: 'Countess' } });
      return id;
    });
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.sinkDeliveries).values({
        sinkId: sink.id,
        eventId: crypto.randomUUID(),
        memberId: loser,
        status: 'sent',
        sentFields: { ocmgr_name: 'Ada' },
      }),
    );
    const [merge] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.merged',
        payload: { member_id: member, merged_member_ids: [loser], method: 'review' },
      }),
    );
    expect(merge?.memberId, 'the delivery is about the record that is going away').toBe(loser);
    await deliverSink(t.db, ws, merge?.deliveryId as string, runtime(piece.invoke));
    const input = lastInput<{ id: string; properties: Record<string, string> }>(piece.calls);
    expect(input.id).toBe(loser);
    expect(input.properties.ocmgr_member_id).toBe(loser);
    expect(input.properties.ocmgr_merged_into).toBe(member);
    // The log says what the contact holds. A title that was never sent is in
    // neither: an erasure would not look for it in a delivery after the merge.
    expect(input.properties).not.toHaveProperty('jobtitle');
    const [logged] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ status: schema.sinkDeliveries.status, sent: schema.sinkDeliveries.sentFields })
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.id, merge?.deliveryId as string)),
    );
    expect(logged).toEqual({ status: 'sent', sent: { ocmgr_name: 'Ada' } });
  });

  async function mergedContacts(failure?: string) {
    const { ws, sink } = await fixture({ personalData: true });
    const { retired, survivor, identityId } = await t.db.tenant(ws, async (tx) => {
      const source = await seedConnection(tx);
      const { memberId: retired, id: identityId } = await seedIdentity(tx, source, { activity: 1 });
      const survivor = (await seedIdentity(tx, source, { activity: 5 })).memberId;
      for (const [memberId, farId] of [
        [retired, '4207'],
        [survivor, '4208'],
      ] as const) {
        await tx.insert(schema.sinkDeliveries).values({
          sinkId: sink.id,
          memberId,
          farId,
          eventId: crypto.randomUUID(),
          status: 'sent',
          action: 'upsert',
        });
      }
      return { retired, survivor, identityId };
    });
    const merge = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: retired,
        otherMemberId: survivor,
        actor: { type: 'user' },
        reason: 'same account',
      }),
    );
    expect(merge.memberId).toBe(survivor);
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.memberProfiles)
        .set({
          attrs: {
            name: 'Maple',
            title: 'Editor',
            email: ['maple@example.test', 'larch@example.test'],
          },
        })
        .where(eq(schema.memberProfiles.memberId, survivor)),
    );
    const contact = (id: string, member: string, email: string, marker: string | null) => ({
      id,
      archived: false,
      updatedAt: '2026-12-01T12:00:00Z',
      properties: {
        ocmgr_member_id: member,
        ocmgr_merged_into: marker,
        email,
        address: 'CRM only',
      },
    });
    const maple = contact('4207', retired, 'Maple@example.test', survivor);
    const larch = contact('4208', survivor, 'larch@example.test', null);
    const refusal = status(400, { category: 'VALIDATION_ERROR', message: 'private@example.test' });
    const piece = fakePiece((call) => {
      if (call.method === 'GET') {
        if (failure === 'read failure') return status(403);
        const record = [maple, larch].find((c) => call.path === `/crm/v3/objects/contacts/${c.id}`);
        return record ? status(200, structuredClone(record)) : status(404);
      }
      const input = lastInput<{ id: string; properties: Record<string, string> }>([call]);
      if (failure === 'other validation' || 'email' in input.properties || input.id !== survivor)
        return refusal;
      if (call.path !== '/crm/v3/objects/contacts/batch/update') return status(405);
      if (failure === 'deleted') return status(404);
      if (failure === 'unexpected result') return ok('9999');
      Object.assign(larch.properties, input.properties);
      return ok(larch.id);
    });
    return { ws, sink, survivor, maple, larch, piece, identityId };
  }

  async function queuedMerge() {
    const { ws, survivor, maple, identityId } = await mergedContacts();
    const [merge] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.merged',
        payload: {
          member_id: survivor,
          merged_member_ids: [maple.properties.ocmgr_member_id],
          method: 'review',
        },
      }),
    );
    return { ws, survivor, identityId, deliveryId: merge?.deliveryId as string };
  }

  it('skips a queued HubSpot merge after its survivor is erased', async () => {
    const { ws, survivor, deliveryId } = await queuedMerge();
    const piece = fakePiece(() => ok());
    await redactMember(t.db, ws, { memberId: survivor, reason: 'erased after merge' });
    expect(await deliverSink(t.db, ws, deliveryId, runtime(piece.invoke))).toMatchObject({
      status: 'skipped',
    });
    expect(piece.calls).toEqual([]);
  });

  it.each(['split', 'erasure'])(
    'rechecks a merge after %s during credential loading',
    async (change) => {
      const { ws, survivor, identityId, deliveryId } = await queuedMerge();
      const piece = fakePiece(() => ok());
      let target: string | undefined;
      const resolve = oauth.resolveConnectionCredentials;
      const spy = vi
        .spyOn(oauth, 'resolveConnectionCredentials')
        .mockImplementationOnce(async (...args) => {
          if (change === 'split') {
            const split = await t.db.tenant(ws, (tx) =>
              splitMemberIdentity(tx, identityId, {
                by: { type: 'user' },
                allowPinned: true,
                reason: 'Different people',
              }),
            );
            target = split.toMemberId;
          } else await redactMember(t.db, ws, { memberId: survivor, reason: 'erased after claim' });
          return resolve(...args);
        });
      try {
        const result = await deliverSink(t.db, ws, deliveryId, runtime(piece.invoke));
        expect(spy).toHaveBeenCalledOnce();
        if (change === 'split') {
          expect(result.status).toBe('sent');
          expect(target).not.toBe(survivor);
          expect(lastInput(piece.calls)).toMatchObject({
            properties: { ocmgr_merged_into: target },
          });
        } else {
          expect(result.status).toBe('skipped');
          expect(piece.calls).toEqual([]);
          const { rows } = await t.db.tenant(ws, (tx) =>
            tx.execute(sql`select status,leased_until from sink_deliveries where id=${deliveryId}`),
          );
          expect(rows).toEqual([{ status: 'skipped', leased_until: null }]);
        }
      } finally {
        spy.mockRestore();
      }
    },
  );

  it.each([true, false])(
    'updates a merged HubSpot survivor without moving the retired email (marker sent %s)',
    async (markerSent) => {
      const { ws, sink, survivor, maple, larch, piece } = await mergedContacts();
      if (!markerSent) maple.properties.ocmgr_merged_into = null;
      const before = structuredClone(maple);
      const sent = await sendSinkTest(t.db, ws, sink.id, survivor, runtime(piece.invoke));
      expect(sent).toMatchObject({ status: 'sent', farId: larch.id });
      expect(piece.calls.map((c) => c.method)).toEqual(['POST', 'GET', 'GET', 'POST']);
      expect(piece.calls[0]?.path).toBe('/crm/v3/objects/contacts/batch/upsert');
      expect(piece.calls[3]?.path).toBe('/crm/v3/objects/contacts/batch/update');
      const first = lastInput<{ properties: Record<string, string> }>(piece.calls.slice(0, 1));
      expect(first.properties.email).toBe('maple@example.test');
      const rest = { ...first.properties };
      delete rest.email;
      expect(lastInput(piece.calls)).toEqual({
        id: survivor,
        idProperty: 'ocmgr_member_id',
        properties: rest,
      });
      expect(sent.properties).toEqual(rest);
      expect(maple).toEqual(before);
      expect(larch.properties).toMatchObject({
        email: 'larch@example.test',
        address: 'CRM only',
        ocmgr_name: 'Maple',
        jobtitle: 'Editor',
      });
      const { deliveries } = await t.db.tenant(ws, (tx) =>
        listSinkDeliveries(tx, { sinkId: sink.id }),
      );
      expect(JSON.stringify(deliveries)).not.toContain('@example.test');
      const audit = await t.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'sink.hubspot_email_preserved')),
      );
      expect(audit).toMatchObject([
        { subjects: { deliveryId: sent.deliveryId }, after: { omitted: ['email'] } },
      ]);
      expect(JSON.stringify(audit)).not.toContain('@example.test');
    },
  );

  it.each(['deleted', 'unexpected result'])(
    'never recreates a missing survivor or accepts an unconfirmed contact (%s)',
    async (failure) => {
      const { ws, sink, survivor, piece } = await mergedContacts(failure);
      const sent = await sendSinkTest(t.db, ws, sink.id, survivor, runtime(piece.invoke));
      expect(sent.status).toBe('skipped');
      expect(piece.calls.filter((c) => c.method === 'POST').map((c) => c.path)).toEqual([
        '/crm/v3/objects/contacts/batch/upsert',
        '/crm/v3/objects/contacts/batch/update',
      ]);
      const audit = await t.db.tenant(ws, (tx) =>
        listAudit(tx, { action: 'sink.hubspot_email_preserved' }),
      );
      expect(audit.events).toHaveLength(0);
    },
  );

  it('settles one queued survivor update and never resends a completed delivery', async () => {
    const { ws, survivor, piece, larch } = await mergedContacts();
    const [row] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.updated',
        payload: { member_id: survivor, changed: ['email'] },
      }),
    );
    if (!row) throw new Error('missing queued update');
    const deliver = () => deliverSink(t.db, ws, row.deliveryId, runtime(piece.invoke));
    expect(await deliver()).toEqual({ status: 'sent', farId: larch.id });
    expect(await deliver()).toMatchObject({ status: 'noop' });
    expect(piece.calls.map((c) => c.method)).toEqual(['POST', 'GET', 'GET', 'POST']);
    expect(larch.properties).toMatchObject({ email: 'larch@example.test', jobtitle: 'Editor' });
  });

  it.each([
    'email',
    'retired key',
    'missing marker',
    'survivor key',
    'marker',
    'archived',
    'no receipt',
    'read failure',
    'privacy',
    'erasure',
    'other validation',
  ] as const)(
    'keeps a HubSpot 400 visible without unsafe or repeated writes (%s)',
    async (changed) => {
      const { ws, sink, survivor, maple, larch, piece } = await mergedContacts(changed);
      if (changed === 'email') maple.properties.email = 'different@example.test';
      if (changed === 'retired key') maple.properties.ocmgr_member_id = crypto.randomUUID();
      if (changed === 'survivor key') larch.properties.ocmgr_member_id = crypto.randomUUID();
      if (changed === 'missing marker')
        Reflect.deleteProperty(maple.properties, 'ocmgr_merged_into');
      if (changed === 'marker') maple.properties.ocmgr_merged_into = crypto.randomUUID();
      if (changed === 'archived') maple.archived = true;
      if (changed === 'no receipt')
        await t.db.tenant(ws, (tx) =>
          tx
            .update(schema.sinkDeliveries)
            .set({ farId: null })
            .where(eq(schema.sinkDeliveries.memberId, survivor)),
        );
      const invoke: typeof piece.invoke = async (...args) => {
        const result = await piece.invoke(...args);
        if (piece.calls.length === 2) {
          if (changed === 'privacy')
            await t.db.tenant(ws, (tx) => setEventsIncludePersonalData(tx, false));
          if (changed === 'erasure')
            await redactMember(t.db, ws, { memberId: survivor, reason: 'during CRM check' });
        }
        return result;
      };
      const sent = await sendSinkTest(t.db, ws, sink.id, survivor, runtime(invoke));
      expect(sent).toMatchObject({
        status: 'skipped',
        reason: '400 [VALIDATION_ERROR]: invalid request or property',
      });
      const calls = piece.calls.map((call) => call.method);
      expect(calls.filter((m) => m === 'POST')).toHaveLength(
        changed === 'other validation' ? 2 : 1,
      );
      if (changed === 'no receipt') expect(calls).toEqual(['POST']);
    },
  );

  it('rechecks eligibility removed after a batched sweep before calling the destination', async () => {
    const { ws, sink, member } = await fixture();
    const queued = await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.sinks)
        .set({
          filter: { filter: { field: 'contact.name', op: 'is', value: 'Ada Lovelace' } },
        })
        .where(eq(schema.sinks.id, sink.id));
      await tx.insert(schema.outboundEvents).values({
        topic: 'member.updated',
        payload: { member_id: member },
      });
      return sweepSinkEvents(tx);
    });
    expect(queued).toHaveLength(1);
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.memberProfiles)
        .set({ attrs: { name: 'Grace Hopper' } })
        .where(eq(schema.memberProfiles.memberId, member)),
    );
    const piece = fakePiece(() => ok());
    expect(
      await deliverSink(t.db, ws, queued[0]?.deliveryId as string, runtime(piece.invoke)),
    ).toMatchObject({ status: 'noop', reason: 'member no longer selected' });
    expect(piece.calls).toHaveLength(0);
    const persisted = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.id, queued[0]?.deliveryId as string)),
    );
    expect(persisted[0]?.status).toBe('skipped');
  });

  it('a 4xx is a skip with a safe status reason; a 429 is a wait', async () => {
    const { ws, member } = await fixture();
    const refuse = fakePiece(() => status(400, { message: 'Property ocmgr_tags does not exist' }));
    const [a] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.updated',
        payload: { member_id: member, changed: ['tags'] },
      }),
    );
    const skipped = await deliverSink(t.db, ws, a?.deliveryId as string, runtime(refuse.invoke));
    expect(skipped).toMatchObject({ status: 'skipped' });
    expect(skipped.status === 'skipped' && skipped.reason).toMatch(/400: invalid request/);
    // Final: a second attempt makes no call at all.
    await deliverSink(t.db, ws, a?.deliveryId as string, runtime(refuse.invoke));
    expect(refuse.calls).toHaveLength(1);

    const busy = fakePiece(() => status(429, { message: 'slow down' }, { 'retry-after': '37' }));
    const [b] = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.created',
        payload: { member_id: member, sources: ['slack'] },
      }),
    );
    const wait = await deliverSink(t.db, ws, b?.deliveryId as string, runtime(busy.invoke));
    expect(wait).toEqual({ status: 'retry_after', seconds: 60 });
    const { deliveries } = await t.db.tenant(ws, (tx) =>
      listSinkDeliveries(tx, { status: 'pending' }),
    );
    expect(deliveries[0]?.attempts, 'the attempt is counted, so the loop is bounded').toBe(1);
    const counts = await t.db.tenant(ws, (tx) => sinkCounts(tx));
    expect(counts).toMatchObject({ sinks: 1, enabled: 1, skipped: 1, pending: 1 });
  });

  it('explains HubSpot contact conflicts without retrying, matching email or echoing provider prose', async () => {
    const { ws, sink, member } = await fixture();
    const piece = fakePiece(() =>
      status(409, { category: 'CONFLICT', message: 'secret-token private@example.com' }),
    );
    const result = await sendSinkTest(t.db, ws, sink.id, member, runtime(piece.invoke));
    expect(result).toMatchObject({ status: 'skipped' });
    const { deliveries } = await t.db.tenant(ws, (tx) =>
      listSinkDeliveries(tx, { sinkId: sink.id }),
    );
    expect(deliveries[0]?.lastError).toContain('A unique contact property, often email');
    expect(deliveries[0]?.lastError).toContain('then send this member again');
    expect(deliveries[0]?.lastError).not.toContain('secret-token');
    expect(deliveries[0]?.lastError).not.toContain('private@example.com');
    await deliverSink(t.db, ws, deliveries[0]?.id as string, runtime(piece.invoke));
    expect(piece.calls).toHaveLength(1);
    expect(piece.calls[0]?.path).toBe('/crm/v3/objects/contacts/batch/upsert');
  });

  it('persists a permanent conflict when its historical hint times out', async () => {
    const { ws, sink, member } = await fixture();
    const hint = vi
      .spyOn(hubspotConflicts, 'hubspotConflictReason')
      .mockRejectedValueOnce(
        Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
      );
    try {
      const piece = fakePiece(() => status(409, { category: 'CONFLICT' }));
      const result = await sendSinkTest(t.db, ws, sink.id, member, runtime(piece.invoke));
      expect(result.status).toBe('skipped');
      const { deliveries } = await t.db.tenant(ws, (tx) =>
        listSinkDeliveries(tx, { sinkId: sink.id }),
      );
      expect(deliveries[0]).toMatchObject({ status: 'skipped', attempts: 1 });
      expect(deliveries[0]?.lastError).toContain('then send this member again');
      expect(deliveries[0]?.lastError).not.toContain('statement timeout');
      await deliverSink(t.db, ws, result.deliveryId, runtime(piece.invoke));
      expect(piece.calls).toHaveLength(1);
    } finally {
      hint.mockRestore();
    }
  });

  it('never retains vendor prose in errors, logs or audit rows', async () => {
    const { ws, sink, member } = await fixture();
    const secret = 'Bearer ht-test ada@acme.io full request body';
    const piece = fakePiece(() => status(400, { message: secret }));
    const logs: unknown[] = [];
    const rt = {
      ...runtime(piece.invoke),
      log: (...args: unknown[]) => {
        logs.push(args);
      },
    };
    const tested = await sendSinkTest(t.db, ws, sink.id, member, rt);
    const verified = await verifySink(t.db, ws, sink.id, rt);
    const retained = await t.db.tenant(ws, async (tx) => ({
      deliveries: await tx.select().from(schema.sinkDeliveries),
      audit: await listAudit(tx),
      sink: await getSink(tx, sink.id),
    }));
    expect(JSON.stringify({ tested, verified, retained, logs })).not.toMatch(
      /ht-test|ada@acme.io|full request body/,
    );
  });

  it('backfills by keyset, honours the filter, resumes and re-runs to nothing', async () => {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:hubspot',
          config: { connector: 'piece:hubspot' },
          credentials: { access_token: 'ht' },
        },
        connectorFor(),
      ),
    );
    const ids = await t.db.tenant(ws, async (tx) => {
      const made: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
        made.push(m?.id as string);
      }
      return made;
    });
    const segment = await t.db.tenant(ws, async (tx) => {
      const [s] = await tx
        .insert(schema.segments)
        .values({ name: 'Champions' })
        .returning({ id: schema.segments.id });
      const id = s?.id as string;
      // Three of the five are in it, by hand.
      for (const memberId of ids.slice(0, 3)) {
        await tx
          .insert(schema.segmentMemberships)
          .values({ segmentId: id, memberId, kind: 'explicit' });
      }
      return id;
    });
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(tx, {
        name: 'Champions only',
        mapping: 'hubspot',
        connectionId: connection.id,
        filter: { segmentId: segment },
      }),
    );

    await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.sinks)
        .set({ verifiedAt: new Date(), enabled: true })
        .where(eq(schema.sinks.id, sink.id));
      await backfillSink(tx, sink.id);
    });
    const one = await t.db.tenant(ws, (tx) => backfillSinkPage(tx, sink.id, { pageSize: 2 }));
    expect(one).toMatchObject({ subjects: 2, enqueued: 2, done: false });
    expect(one.deliveries.map((d) => d.subjectId)).toEqual(ids.slice(0, 3).sort().slice(0, 2));
    const two = await t.db.tenant(ws, (tx) => backfillSinkPage(tx, sink.id, { pageSize: 2 }));
    expect(two, 'the third champion, and then the end of the walk').toMatchObject({
      subjects: 1,
      done: true,
    });
    const { total } = await t.db.tenant(ws, (tx) => listSinkDeliveries(tx, { sinkId: sink.id }));
    expect(total, 'only the segment’s members, never the other two').toBe(3);
    const members = await t.db.tenant(ws, (tx) =>
      tx
        .select({ id: schema.sinkDeliveries.memberId })
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.sinkId, sink.id)),
    );
    expect(new Set(members.map((m) => m.id))).toEqual(new Set(ids.slice(0, 3)));

    // Re-running the same page of the same run writes nothing new.
    const rerun = await t.db.tenant(ws, (tx) =>
      backfillSinkPage(tx, sink.id, { cursor: null, pageSize: 2 }),
    );
    expect(rerun).toMatchObject({ subjects: 0, enqueued: 0, done: true });
  });

  /*
   * Each page must carry the backfill run it belongs to. Deriving it from
   * `sinks.backfill_started_at` would let another backfill request change
   * `backfillEventId` halfway through a walk and send the same people again.
   */
  it('a page reports the run it used, so the walk keeps one', async () => {
    const { ws, sink } = await fixture();
    const started = await t.db.tenant(ws, (tx) => backfillSink(tx, sink.id));
    const first = await t.db.tenant(ws, (tx) => backfillSinkPage(tx, sink.id, { pageSize: 1 }));
    expect(first.run, 'derived from the start of this walk').toBe(started.startedAt);

    // Somebody asks for a backfill again while the walk is still going.
    await t.db.tenant(ws, (tx) => backfillSink(tx, sink.id, { restart: false }));
    const again = await t.db.tenant(ws, (tx) =>
      backfillSinkPage(tx, sink.id, { cursor: null, pageSize: 1, run: first.run }),
    );
    expect(again, 'the run the job carries is what makes the page a no-op').toMatchObject({
      subjects: 0,
      enqueued: 0,
    });
    // Without it, the same page would write a second row for the same member.
    const derived = await t.db.tenant(ws, (tx) =>
      backfillSinkPage(tx, sink.id, { cursor: null, pageSize: 1 }),
    );
    expect(derived.enqueued, 'resume without a queued run also cannot duplicate the page').toBe(0);
  });

  it('fences pages from a previous run and refuses a disabled backfill', async () => {
    const { ws, sink, member } = await fixture();
    const legacyRun = '2026-09-14T00:00:00.123Z';
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.sinks)
        .set({ backfillStartedAt: new Date(legacyRun) })
        .where(eq(schema.sinks.id, sink.id)),
    );
    expect((await t.db.tenant(ws, (tx) => backfillSink(tx, sink.id))).startedAt).toBe(legacyRun);
    expect(
      (await t.db.tenant(ws, (tx) => backfillSinkPage(tx, sink.id, { run: legacyRun }))).enqueued,
    ).toBe(1);
    // A second run in the same millisecond must fence even a queued legacy page.
    const fresh = await t.db.tenant(ws, (tx) =>
      backfillSink(tx, sink.id, { restart: true, now: new Date(legacyRun) }),
    );
    expect(fresh.startedAt).toBe('2026-09-14T00:00:00.123001Z');
    expect((await t.db.tenant(ws, (tx) => backfillSink(tx, sink.id))).startedAt).toBe(
      fresh.startedAt,
    );
    expect(
      (await t.db.tenant(ws, (tx) => backfillSinkPage(tx, sink.id, { run: legacyRun }))).enqueued,
    ).toBe(0);
    const state = await t.db.tenant(ws, (tx) => getSink(tx, sink.id));
    expect(state.backfill.startedAt).toBe(fresh.startedAt);
    expect(
      (await t.db.tenant(ws, (tx) => backfillSinkPage(tx, sink.id, { run: fresh.startedAt })))
        .enqueued,
    ).toBe(1);
    const events = await t.db.tenant(ws, (tx) =>
      tx
        .select({ event: schema.sinkDeliveries.eventId })
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.sinkId, sink.id))
        .orderBy(schema.sinkDeliveries.sequence),
    );
    expect(events).toEqual(
      [legacyRun, fresh.startedAt].map((run) => ({ event: backfillEventId(sink.id, member, run) })),
    );
    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: false }));
    await expect(t.db.tenant(ws, (tx) => backfillSink(tx, sink.id))).rejects.toThrow(
      'Enable and verify',
    );
  });

  it('verify creates the key property when it is missing, and refuses with a hint when it cannot', async () => {
    const { ws, sink } = await fixture({ verified: false });
    let created = false;
    const piece = fakePiece((call) => {
      if (isPropertyList(call)) return propertyList('hubspot');
      if (call.path.includes('/batch/create')) {
        created = true;
        return ok('prop');
      }
      return created
        ? status(
            200,
            withProperties('hubspot', {
              name: 'ocmgr_member_id',
              hasUniqueValue: true,
              type: 'string',
            }),
          )
        : status(404, { message: 'nope' });
    });
    const result = await verifySink(t.db, ws, sink.id, runtime(piece.invoke));
    expect(result.ok).toBe(true);
    expect(result.details.created).toBe(true);
    expect((await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt).toBeDefined();

    const stubborn = await fixture({ verified: false });
    const refuses = fakePiece(() => status(403, { message: 'no permission to create properties' }));
    const denied = await verifySink(t.db, stubborn.ws, stubborn.sink.id, runtime(refuses.invoke));
    expect(denied.ok).toBe(false);
    expect(refuses.calls).toHaveLength(1);
    expect(refuses.calls[0]?.method).toBe('GET');
    expect(denied.details.hint).toMatch(/ocmgr_member_id/);
    expect(
      (await t.db.tenant(stubborn.ws, (tx) => getSink(tx, stubborn.sink.id))).lastError,
    ).toMatch(/403: permission denied/);
  });

  it('reports a refused property repair as busy and leaves the sink verified', async () => {
    const { ws, sink } = await fixture();
    const piece = fakePiece((call) =>
      isPropertyList(call)
        ? status(200, { results: [] })
        : status(200, { name: 'ocmgr_member_id', hasUniqueValue: true, type: 'string' }),
    );
    const before = await t.db.tenant(ws, (tx) => getSink(tx, sink.id));
    const result = await verifySink(
      t.db,
      ws,
      sink.id,
      runtime((async (mapping: unknown, invocation: { propsValue: { url: { url: string } } }) =>
        invocation.propsValue.url.url.includes('/batch/create')
          ? { ok: false, error: 'capacity' }
          : (piece.invoke as (...args: unknown[]) => unknown)(
              mapping,
              invocation,
            )) as unknown as SinkRuntime['invoke']),
    );
    expect(result).toMatchObject({ ok: false, details: { retryable: true } });
    const after = await t.db.tenant(ws, (tx) => getSink(tx, sink.id));
    expect(after.verifiedAt).toBe(before.verifiedAt);
    expect(after.lastError).toBe(before.lastError);
  });

  /*
   * The write and schema scopes are HubSpot *optional* scopes, so
   * a connection made for reading lacks them. Verify names each one and the
   * command that reconnects, before asking HubSpot anything.
   */
  it('verify names the write scopes a read-only grant lacks, and calls nobody', async () => {
    const { ws, sink, connection } = await fixture({ verified: false });
    await t.db.tenant(ws, (tx) =>
      setCredentials(tx, connection.id, {
        access_token: 'ht-test',
        scope: 'oauth crm.objects.contacts.read crm.objects.companies.read',
      }),
    );
    const piece = fakePiece(() => ok());
    const result = await verifySink(t.db, ws, sink.id, runtime(piece.invoke));
    expect(result.ok).toBe(false);
    expect(result.details.missingScopes).toEqual([
      'crm.objects.contacts.write',
      'crm.schemas.contacts.write',
    ]);
    expect(result.message).toContain(`ocmgr connection connect ${connection.id}`);
    expect(piece.calls).toHaveLength(0);
    expect((await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).lastError).toMatch(
      /crm\.schemas\.contacts\.write/,
    );
    await t.db.tenant(ws, (tx) =>
      setCredentials(tx, connection.id, {
        access_token: 'ht-test',
        scope:
          'oauth crm.objects.contacts.read crm.objects.contacts.write crm.schemas.contacts.write',
      }),
    );
    const granted = fakePiece((call) =>
      isPropertyList(call)
        ? propertyList('hubspot')
        : status(
            200,
            withProperties('hubspot', {
              name: 'ocmgr_member_id',
              hasUniqueValue: true,
              type: 'string',
            }),
          ),
    );
    expect((await verifySink(t.db, ws, sink.id, runtime(granted.invoke))).ok).toBe(true);
  });

  /*
   * Verify checks every property the mapping writes, tries to create what
   * is missing once, and names what is still missing, with its type.
   * Checking only the key property would allow upserts to fail later.
   */
  it('verify refuses while any written property is missing or mistyped, and names each', async () => {
    const { ws, sink } = await fixture({ verified: false });
    const piece = fakePiece((call) => {
      if (isPropertyList(call)) {
        const list = propertyList('hubspot', ['ocmgr_tags', 'ocmgr_merged_into']);
        const body = (list.ok ? list.result : {}) as {
          body: { results: { name: string; type: string }[] };
        };
        for (const row of body.body.results)
          if (row.name === 'ocmgr_segments') row.type = 'enumeration';
        return list;
      }
      if (call.path.includes('/batch/create')) return status(409, { category: 'CONFLICT' });
      return status(
        200,
        withProperties('hubspot', {
          name: 'ocmgr_member_id',
          hasUniqueValue: true,
          type: 'string',
        }),
      );
    });
    const result = await verifySink(t.db, ws, sink.id, runtime(piece.invoke));
    expect(result.ok).toBe(false);
    expect(result.details.missingProperties).toEqual([
      'ocmgr_tags',
      'ocmgr_merged_into',
      'ocmgr_segments',
    ]);
    expect(result.message).toContain('ocmgr_tags (string)');
    expect(result.message).toContain('ocmgr_segments (is enumeration, must be string)');
    expect(result.details.hint).toMatch(/ocmgr_activity_90d/);
    // One creation attempt, then a second read of the list.
    expect(piece.calls.filter((c) => c.path.includes('/batch/create'))).toHaveLength(1);
    expect(piece.calls.filter(isPropertyList)).toHaveLength(2);
    expect((await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt).toBeNull();
  });

  it('remembers unchanged properties across successive partial writes and reports the actual test payload', async () => {
    const { ws, sink, member } = await fixture();
    const mapping = structuredClone(sinkMappingById('hubspot'));
    for (const field of mapping.fields) if (field.from === '/name') field.when = 'changed';
    const piece = fakePiece(() => ok());
    const rt = { ...runtime(piece.invoke), catalogue: () => mapping };
    // The newest sequence wins even if an older delivery has a later wall clock.
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.sinkDeliveries).values({
        sinkId: sink.id,
        memberId: member,
        eventId: crypto.randomUUID(),
        status: 'sent',
        sentAt: new Date(Date.now() + 86400_000),
        sentFields: { ocmgr_name: 'Stale name' },
      }),
    );
    const first = await sendSinkTest(t.db, ws, sink.id, member, rt);
    expect(first.properties).toEqual(
      lastInput<{ properties: Record<string, unknown> }>(piece.calls).properties,
    );
    for (let i = 0; i < 3; i++) {
      const [row] = await t.db.tenant(ws, (tx) =>
        enqueueSinkDeliveries(tx, {
          eventId: crypto.randomUUID(),
          topic: 'member.updated',
          payload: { member_id: member },
        }),
      );
      expect((await deliverSink(t.db, ws, row?.deliveryId as string, rt)).status).toBe('sent');
      expect(
        lastInput<{ properties: Record<string, unknown> }>(piece.calls).properties,
      ).not.toHaveProperty('ocmgr_name');
    }
  });

  it.each([429, 503, 400])(
    'keyed sink test preserves delivery backoff and recovers HTTP %s',
    async (code) => {
      const { ws, member, sink } = await fixture();
      const piece = fakePiece((_call, n) =>
        n === 1 ? status(code, {}, { 'retry-after': '600' }) : ok('recovered'),
      );
      let now = new Date();
      const rt = { ...runtime(piece.invoke), idempotency_key: 'retry-sink-test', now: () => now };
      const first = await sendSinkTest(t.db, ws, sink.id, member, rt);
      expect(first.status).toBe(code === 400 ? 'skipped' : 'retry_after');
      const early = await sendSinkTest(t.db, ws, sink.id, member, rt);
      expect(early.deliveryId).toBe(first.deliveryId);
      expect(piece.calls).toHaveLength(1);
      now = new Date(now.getTime() + 1_200_000);
      const recovered = await sendSinkTest(t.db, ws, sink.id, member, rt);
      expect(recovered.status).toBe(code === 400 ? 'skipped' : 'sent');
      expect(recovered.deliveryId).toBe(first.deliveryId);
      expect(piece.calls).toHaveLength(code === 400 ? 1 : 2);
      expect(await sendSinkTest(t.db, ws, sink.id, member, rt)).toMatchObject({
        deliveryId: first.deliveryId,
        replayed: true,
        status: recovered.status,
      });
      expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkDeliveries))).toHaveLength(
        1,
      );
    },
  );

  it('holds fresh and retrying sink tests while hosting is paused, without spending an attempt or cooldown', async () => {
    const { ws, member, sink } = await fixture();
    const piece = fakePiece((_call, n) => (n === 1 ? status(503) : ok('recovered')));
    let now = new Date();
    const rt: SinkRuntime = {
      ...runtime(piece.invoke),
      hosted: true,
      idempotency_key: 'paused-test',
      now: () => now,
    };
    const setPaused = (paused: boolean) => (paused ? pauseHosting(t) : setHosting(t, null));
    const send = () => sendSinkTest(t.db, ws, sink.id, member, rt);
    const refusal = { code: 'CONFLICT', hint: expect.stringContaining('Pay or renew') };
    await setPaused(true);
    await expect(send()).rejects.toMatchObject(refusal);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkDeliveries))).toHaveLength(0);
    expect(piece.calls).toHaveLength(0);

    await setPaused(false);
    const first = await send();
    expect(first.status).toBe('retry_after');
    now = new Date(now.getTime() + 1_200_000);
    await setPaused(true);
    await expect(send()).rejects.toMatchObject(refusal);
    expect(piece.calls).toHaveLength(1);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkDeliveries))).toMatchObject([
      { id: first.deliveryId, attempts: 1, status: 'pending' },
    ]);
    await setPaused(false);
    expect(await send()).toMatchObject({ deliveryId: first.deliveryId, status: 'sent' });
    await setPaused(true);
    expect(await send()).toMatchObject({ replayed: true, status: 'sent' });
    expect(piece.calls).toHaveLength(2);
    await setPaused(false);
  });

  it('keyed sink retry observes a delivery already completed by the worker', async () => {
    const { ws, member, sink } = await fixture();
    const piece = fakePiece((_call, n) => (n === 1 ? status(503) : ok('worker-sent')));
    let now = new Date();
    const rt: SinkRuntime = {
      ...runtime(piece.invoke),
      hosted: true,
      idempotency_key: 'worker-retry',
      now: () => now,
    };
    const first = await sendSinkTest(t.db, ws, sink.id, member, rt);
    expect(first.status).toBe('retry_after');
    now = new Date(now.getTime() + 1_200_000);
    expect((await deliverSink(t.db, ws, first.deliveryId, rt, { test: true })).status).toBe('sent');
    await pauseHosting(t);
    expect(await sendSinkTest(t.db, ws, sink.id, 'regenerated-subject', rt)).toMatchObject({
      deliveryId: first.deliveryId,
      status: 'sent',
      farId: 'worker-sent',
    });
    expect(await sendSinkTest(t.db, ws, sink.id, member, rt)).toMatchObject({ replayed: true });
    expect((await sendSinkTest(t.db, ws, sink.id, member, rt)).input_differed).toBeUndefined();
    expect((await sendSinkTest(t.db, ws, sink.id, 'regenerated-subject', rt)).input_differed).toBe(
      true,
    );
    expect(piece.calls).toHaveLength(2);
    await setHosting(t, null);
  });

  it('a test upserts one named member and reports the far id, then cools down', async () => {
    const { ws, member, sink } = await fixture();
    const piece = fakePiece(() => ok('99'));
    const result = await sendSinkTest(t.db, ws, sink.id, member, runtime(piece.invoke));
    expect(result).toMatchObject({ status: 'sent', farId: '99', memberId: member });
    expect(result.properties.ocmgr_member_id).toBe(member);
    await expect(sendSinkTest(t.db, ws, sink.id, member, runtime(piece.invoke))).rejects.toThrow(
      /less than/,
    );
  });

  it('tests a verified disabled sink without enabling its event subscription', async () => {
    const { ws, sink, member } = await fixture();
    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: false }));
    const piece = fakePiece(() => ok());
    const sent = await sendSinkTest(t.db, ws, sink.id, member, runtime(piece.invoke));
    expect(sent.status).toBe('sent');
    expect(sent.farId).toBe('4207');
    expect(piece.calls).toHaveLength(1);
    expect((await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).enabled).toBe(false);
    expect(
      await t.db.tenant(ws, (tx) =>
        enqueueSinkDeliveries(tx, {
          eventId: crypto.randomUUID(),
          topic: 'member.updated',
          payload: { member_id: member },
        }),
      ),
    ).toEqual([]);
  });

  it('verify refuses a non-unique key field', async () => {
    const { ws, sink } = await fixture({ verified: false });
    const piece = fakePiece(() =>
      status(200, { name: 'ocmgr_member_id', hasUniqueValue: false, type: 'string' }),
    );
    const result = await verifySink(t.db, ws, sink.id, runtime(piece.invoke));
    expect(result.ok, 'upserts require a unique key').toBe(false);
    expect(result.message).toMatch(/unique/);
    expect((await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt).toBeNull();
  });

  /*
   * Property checks must apply to the re-read after `key_property_create`
   * as well as the first answer, so verification consistently validates
   * what the mapping creates, including uniqueness.
   */
  it('and reads that answer after creating the property, not only before', async () => {
    const { ws, sink } = await fixture({ verified: false });
    let created = false;
    const piece = fakePiece((call) => {
      if (isPropertyList(call)) return propertyList('hubspot');
      if (call.path.includes('/batch/create')) {
        created = true;
        return ok('prop');
      }
      return created
        ? status(200, { name: 'ocmgr_member_id', hasUniqueValue: false, type: 'string' })
        : status(404, { message: 'nope' });
    });
    const result = await verifySink(t.db, ws, sink.id, runtime(piece.invoke));
    expect(result.ok, 'what it just created is what it has to judge').toBe(false);
    expect(result.message).toMatch(/unique/);
  });

  /**
   * `verify`, `test` and `backfill` are the three calls that reach
   * into a customer's CRM — a schema change, a real record, a walk of the whole
   * filtered community — and `sinks.created_by_*` says who made the sink, not
   * who sent. Without these rows, "who put forty thousand contacts in our
   * HubSpot on Tuesday" has no answer: the delivery rows name nobody.
   */
  describe('who reached into the far side', () => {
    const trail = (ws: string) =>
      t.db.tenant(ws, (tx) => listAudit(tx, { limit: 50 })).then((r) => r.events);

    it('records a verify, a test and a backfill, naming the actor and the sink', async () => {
      const { ws, member, sink } = await fixture({ verified: false });
      const actor = { type: 'user' as const, id: 'ada@acme.io' };
      const piece = fakePiece(() =>
        status(
          200,
          withProperties('hubspot', {
            name: 'ocmgr_member_id',
            hasUniqueValue: true,
            type: 'string',
          }),
        ),
      );
      const verified = await verifySink(t.db, ws, sink.id, {
        connectorFor,
        invoke: piece.invoke,
        actor,
      } as SinkRuntime);
      expect(verified.ok).toBe(true);

      const sent = fakePiece(() => ok('4207'));
      await sendSinkTest(t.db, ws, sink.id, member, {
        connectorFor,
        invoke: sent.invoke,
        actor,
      } as SinkRuntime);
      await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
      await t.db.tenant(ws, (tx) => backfillSink(tx, sink.id, { actor }));

      const events = await trail(ws);
      const byAction = new Map(events.map((e) => [e.action, e]));
      // Creating and enabling the sink are decisions with rows of their own
      // (`restore --decisions` reads them); the far-side calls are these three.
      expect([...byAction.keys()].sort()).toEqual([
        'connection.created',
        'sink.backfill_started',
        'sink.created',
        'sink.test_sent',
        'sink.updated',
        'sink.verified',
      ]);
      const farSide = ['sink.backfill_started', 'sink.test_sent', 'sink.verified'];
      for (const [action, event] of [...byAction].filter(([a]) => farSide.includes(a))) {
        expect(event.actor, action).toEqual(actor);
        expect(event.subjects.sinkId, action).toBe(sink.id);
        expect(event.subjects.mapping, action).toBe('hubspot');
      }
      // The member is on the test row and on no other: a test is the one
      // far-side call that names a person somebody chose.
      expect(byAction.get('sink.test_sent')?.subjects.memberId).toBe(member);
      expect(byAction.get('sink.verified')?.subjects.memberId).toBeUndefined();
      expect(byAction.get('sink.backfill_started')?.subjects.memberId).toBeUndefined();
    });

    it('verifies a key property the pinned action wrapped under response', async () => {
      // The pinned `custom_api_call` can hand back `{response: {status, body}}`
      // even with `failsafe: false`. `invokeSinkAction` unwraps it for the
      // status, the body and the far id; the key-property check reads `.body`
      // off the same outcome, so a raw envelope here refuses a property the
      // account has — and writes that refusal into `last_error`, where Settings
      // shows it until somebody edits a property that was always correct.
      const { ws, sink } = await fixture({ verified: false });
      const wrapped = fakePiece(() => ({
        ok: true,
        store: {},
        result: {
          response: {
            status: 200,
            body: withProperties('hubspot', {
              name: 'ocmgr_member_id',
              hasUniqueValue: true,
              type: 'string',
            }),
          },
          request: { body: 'sent-secret' },
        },
      }));
      const verified = await verifySink(t.db, ws, sink.id, {
        connectorFor,
        invoke: wrapped.invoke,
      } as SinkRuntime);
      expect(verified.ok).toBe(true);
      // The check answered 200, so nothing was created: the key, then the
      // property list, and no write.
      expect(wrapped.calls.map((c) => c.method)).toEqual(['GET', 'GET']);
      expect((await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).lastError).toBeUndefined();
    });

    it('records a refused verify too, and the row is never what fails the call', async () => {
      // "Somebody tried to add a property to our Salesforce and was refused" is
      // exactly the sort of thing an admin wants to see.
      const { ws, sink } = await fixture({ verified: false });
      const refuses = fakePiece(() => status(403, { message: 'no permission' }));
      const denied = await verifySink(t.db, ws, sink.id, {
        connectorFor,
        invoke: refuses.invoke,
        actor: { type: 'api', id: 'zapier' },
      } as SinkRuntime);
      expect(denied.ok).toBe(false);
      expect(refuses.calls).toHaveLength(1);
      expect(refuses.calls[0]?.method).toBe('GET');
      const [event] = await trail(ws);
      expect(event?.action).toBe('sink.verified');
      expect(event?.actor).toEqual({ type: 'api', id: 'zapier' });
    });

    it('attributes to a person by default, and writes nothing when nothing was called', async () => {
      const { ws, sink } = await fixture();
      await t.db.tenant(ws, (tx) => backfillSink(tx, sink.id));
      // By name: another event can carry the same time.
      const event = (await trail(ws)).find((e) => e.action === 'sink.backfill_started');
      // As routing's `{type: 'user'}` default: a terminal is a person.
      expect(event?.actor).toEqual({ type: 'user' });

      // A warehouse mapping declares no `key_property_check`, so `verify`
      // reaches nothing — and a trail of calls that were never made is the
      // noise that hides the ones that were.
      const before = (await trail(ws)).length;
      const warehouse = {
        ...sinkMappingById('hubspot'),
        sink: { ...sinkMappingById('hubspot').sink, key_property_check: undefined },
      };
      const result = await verifySink(t.db, ws, sink.id, {
        connectorFor,
        catalogue: () => warehouse,
        invoke: fakePiece(() => ok()).invoke,
        actor: { type: 'user' },
      } as SinkRuntime);
      expect(result.ok).toBe(true);
      expect(await trail(ws)).toHaveLength(before);
    });
  });

  it('addresses the live sink by name when an archived one shares it', async () => {
    const { ws, sink, connection } = await fixture();
    const archived = await t.db.tenant(ws, (tx) => deleteSink(tx, sink.id));
    expect(await t.db.tenant(ws, (tx) => deleteSink(tx, sink.id))).toEqual(archived);
    expect(await t.db.tenant(ws, (tx) => getSink(tx, sink.id))).toMatchObject({
      archivedAt: archived.archivedAt,
    });
    const again = await t.db.tenant(ws, (tx) =>
      createSink(tx, {
        name: 'Champions → HubSpot',
        mapping: 'hubspot',
        connectionId: connection.id,
      }),
    );
    // `sink verify` and `sink deliveries` load archived rows too, for erasure's
    // sake; the name still means the live one rather than being ambiguous.
    const listed = await t.db.tenant(ws, (tx) =>
      listSinkDeliveries(tx, { sinkId: 'Champions → HubSpot' }),
    );
    expect(listed.total).toBe(0);
    const result = await verifySink(t.db, ws, 'Champions → HubSpot', {
      connectorFor,
      catalogue: () => ({
        ...sinkMappingById('hubspot'),
        sink: { ...sinkMappingById('hubspot').sink, key_property_check: undefined },
      }),
      actor: { type: 'user' },
    } as SinkRuntime);
    expect(result.ok).toBe(true);
    const verified = await t.db.tenant(ws, (tx) => getSink(tx, again.id));
    expect(verified.verifiedAt).toBeDefined();
    // With no live namesake, archived ones are reached by name, and two of
    // them are still a refusal rather than a guess.
    await t.db.tenant(ws, (tx) => deleteSink(tx, again.id));
    await expect(
      t.db.tenant(ws, (tx) => listSinkDeliveries(tx, { sinkId: 'Champions → HubSpot' })),
    ).rejects.toThrow(/two sinks/);
  });

  it('addresses a sink by the name a person gave it, and refuses an ambiguous one', async () => {
    const { ws, sink } = await fixture();
    expect((await t.db.tenant(ws, (tx) => getSink(tx, 'Champions → HubSpot'))).id).toBe(sink.id);
    // A uuid is never looked up by name, or a typo in an id becomes a match.
    await expect(
      t.db.tenant(ws, (tx) => getSink(tx, '018f0000-0000-7000-8000-0000000000ff')),
    ).rejects.toThrow(SinkNotFoundError);
    await expect(t.db.tenant(ws, (tx) => getSink(tx, 'no such sink'))).rejects.toThrow(
      SinkNotFoundError,
    );
  });

  /*
   * A name somebody typed must produce a caller error, not `INTERNAL`
   * with exit 1 and HTTP 500.
   */
  it('classifies its own refusals as the mistakes they are', async () => {
    const { ws, sink, connection } = await fixture({ verified: false });
    const refusals: ClassifiedError[] = await Promise.all([
      t.db
        .tenant(ws, (tx) => updateSink(tx, sink.id, { topics: ['member.update'] }))
        .then(
          () => {
            throw new Error('this should have been refused');
          },
          (e: unknown) => classifyError(e),
        ),
      t.db
        .tenant(ws, (tx) => updateSink(tx, sink.id, { fields: ['not_a_property'] }))
        .then(
          () => {
            throw new Error('this should have been refused');
          },
          (e: unknown) => classifyError(e),
        ),
      t.db
        .tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }))
        .then(
          () => {
            throw new Error('this should have been refused');
          },
          (e: unknown) => classifyError(e),
        ),
      t.db
        .tenant(ws, (tx) =>
          createSink(tx, { name: 'x', mapping: 'snowflake', connectionId: connection.id }),
        )
        .then(
          () => {
            throw new Error('this should have been refused');
          },
          (e: unknown) => classifyError(e),
        ),
      t.db
        .tenant(ws, (tx) =>
          createSink(tx, { name: 'x', mapping: 'nope', connectionId: connection.id }),
        )
        .then(
          () => {
            throw new Error('this should have been refused');
          },
          (e: unknown) => classifyError(e),
        ),
    ]);
    expect(refusals.map((r) => r.code)).toEqual(['USAGE', 'USAGE', 'USAGE', 'USAGE', 'USAGE']);
    expect(refusals.every((r) => r.code !== 'INTERNAL')).toBe(true);
  });

  /*
   * A `piece:salesforce` connection needs a stored `instance_url`: the pinned
   * bundle builds every URL from it. A missing value requires a reconnect,
   * not a bug report, and `classifyError` has no case for a bare `Error` or
   * `ZodError`.
   */
  it('classifies an unusable piece credential as a connection to reconnect', () => {
    expect(classifyError(new PieceCredentialError('reconnect it'))).toMatchObject({
      kind: 'sink_connection',
      code: 'USAGE',
    });
  });

  it('stamps a warehouse row with the event id and a tombstone, and a CRM row with neither', async () => {
    const { ws, member, sink } = await fixture();
    const crm = await t.db.tenant(ws, async (tx) =>
      sinkProperties(
        tx,
        { sink: await rawSink(tx, sink.id), mapping: sinkMappingById('hubspot') },
        member,
        'upsert',
        { version: 'ev-1' },
      ),
    );
    expect(crm.properties.version, 'a CRM record’s version is the record').toBeUndefined();

    const warehouse = {
      ...sinkMappingById('hubspot'),
      sink: { ...sinkMappingById('hubspot').sink, kind: 'warehouse' as const },
    };
    const row = await t.db.tenant(ws, async (tx) =>
      sinkProperties(
        tx,
        { sink: await rawSink(tx, sink.id), mapping: warehouse },
        member,
        'upsert',
        {
          version: 'ev-1',
        },
      ),
    );
    expect(row.properties.version).toBe('ev-1');
    expect(row.properties.redacted).toBe(false);
    const tombstone = await t.db.tenant(ws, async (tx) =>
      sinkProperties(
        tx,
        { sink: await rawSink(tx, sink.id), mapping: warehouse },
        member,
        'redact',
        {
          version: 'ev-2',
        },
      ),
    );
    expect(tombstone.properties.redacted, 'a blanked row must say why it is blank').toBe(true);
    expect(tombstone.properties.version).toBe('ev-2');
  });

  it('creates an organisation sink, and refuses the member topics on it', async () => {
    /*
     * The mapping's subject must be carried through the sink: reporting
     * `member` for a company mapping would point a Contact renderer at an
     * Account.
     */
    const { ws, connection } = await fixture();
    const organisation = sinkMappingById('hubspot-companies');
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(
        tx,
        { name: 'Accounts → HubSpot', mapping: 'hubspot-companies', connectionId: connection.id },
        { catalogue: () => organisation },
      ),
    );
    expect(sink.subject).toBe('organisation');
    // The mapping's own topics, because there is no organisation family to
    // default to and the loader has already refused one naming an event
    // nothing publishes.
    expect(sink.topics.sort()).toEqual([
      'organisation.created',
      'organisation.dissolved',
      'organisation.updated',
    ]);
    await expect(
      t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { topics: ['member.updated'] })),
    ).rejects.toThrow(/not a topic an organisation sink may subscribe to/);
    // A segment is a list of people. Reading one as "companies somebody in it
    // works for" would be a second definition of an audience nobody wrote.
    await expect(
      t.db.tenant(ws, (tx) =>
        updateSink(tx, sink.id, { filter: { segmentId: crypto.randomUUID() } }),
      ),
    ).rejects.toThrow(/a segment is a list of people/);
  });

  /*
   * Receipt retention. A receipt records that a sink has decided about an
   * event. Keeping one per (sink, event) for ever,
   * filtered events included, is a table that grows with the log and never
   * shrinks. What may go is settled and undelivered; what stays is the trace of
   * a copy that reached somebody, because erasure is owed to them (ADR 0016).
   */
  describe('receipt retention', () => {
    const thirtyOneDaysAgo = () => new Date(Date.now() - 31 * 86400000);
    /**
     * The sweep's clock, on the minute the retention runs — and on *today*.
     *
     * These rows are aged relative to `Date.now()`. A job clock pinned to a
     * calendar date would drift away from their retention cutoff. The hour
     * is under test; the day must match the fixture's.
     */
    const sweepClock = (minute: number) => {
      const at = new Date();
      at.setUTCHours(12, minute, 0, 0);
      return at;
    };

    /** One filtered event and one delivered event, both a month old. */
    async function settled() {
      const { ws, member, sink } = await fixture();
      const old = thirtyOneDaysAgo();
      const other = await t.db.tenant(ws, async (tx) => {
        await tx.update(schema.sinks).set({ createdAt: old }).where(eq(schema.sinks.id, sink.id));
        const [row] = await tx.insert(schema.members).values({}).returning();
        await tx.insert(schema.outboundEvents).values([
          { topic: 'member.updated', payload: { member_id: member }, createdAt: old },
          {
            topic: 'member.updated',
            payload: { member_id: row?.id },
            createdAt: new Date(old.getTime() + 1),
          },
        ]);
        return row?.id as string;
      });
      // A filter that selects the first member and not the second, so one event
      // becomes a delivery and the other is consumed and thrown away.
      await t.db.tenant(ws, (tx) =>
        updateSink(tx, sink.id, {
          filter: { filter: { field: 'contact.name', op: 'is', value: 'Ada Lovelace' } },
        }),
      );
      const swept = await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
      expect(swept, 'one of the two events is about somebody the filter keeps').toHaveLength(1);
      // Ageing a receipt is nobody's job in the product: `ocmgr_app` has only
      // SELECT and INSERT on this table, and the owner is under FORCE ROW LEVEL
      // SECURITY. So the test reaches past both.
      await t.superuser.query('update sink_event_receipts set created_at = $1 where sink_id = $2', [
        old,
        sink.id,
      ]);
      const receipts = await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkEventReceipts));
      expect(receipts, 'both events are consumed, delivered or not').toHaveLength(2);
      return { ws, member, other, sink, old };
    }

    it('prunes the receipt nothing delivered and keeps the one that reached somebody', async () => {
      const { ws, sink } = await settled();
      const delivered = await t.db.tenant(ws, async (tx) => {
        const [row] = await tx.select().from(schema.sinkDeliveries);
        return row?.eventId as string;
      });
      expect(await pruneSinkReceipts(t.db, ws)).toBe(1);
      const left = await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkEventReceipts));
      expect(
        left.map((r) => r.eventId),
        'the delivered event keeps its receipt',
      ).toEqual([delivered]);
      const [row] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinks).where(eq(schema.sinks.id, sink.id)),
      );
      expect(row?.receiptsPrunedThrough, 'the boundary that makes it safe').toBeInstanceOf(Date);
    });

    it('keeps going while a pass comes back full', async () => {
      /*
       * One batch an hour is a retention rule that loses to any workspace
       * recording more than a batch an hour, and never catches up: the table
       * goes on growing while the job says it is working. A full
       * pass means there is more, so the next pass takes it — and the boundary
       * not having moved is what a resumed pass has to look past.
       */
      const { ws, other, sink } = await settled();
      const old = thirtyOneDaysAgo();
      await t.db.tenant(ws, (tx) =>
        tx.insert(schema.outboundEvents).values([
          {
            topic: 'member.updated',
            payload: { member_id: other },
            createdAt: new Date(old.getTime() + 2),
          },
          {
            topic: 'member.updated',
            payload: { member_id: other },
            createdAt: new Date(old.getTime() + 3),
          },
        ]),
      );
      await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
      await t.superuser.query('update sink_event_receipts set created_at = $1 where sink_id = $2', [
        old,
        sink.id,
      ]);
      /*
       * `now` is fixed, as `sync.sweep` fixes it from `ctx.now()`. Left to the
       * wall clock, every pass would recompute a cutoff a millisecond later
       * than the last one and move the boundary by itself — so the drain would
       * pass with `resume` ignored, and the flag this is here for would not be
       * under test at all.
       */
      expect(
        await pruneSinkReceipts(t.db, ws, { limit: 1, now: new Date() }),
        'three undelivered receipts, one batch at a time, in one invocation',
      ).toBe(3);
      expect(
        await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkEventReceipts)),
        'and the one whose event reached somebody stays',
      ).toHaveLength(1);
    });

    /** Three undelivered month-old receipts and one delivered, as the drain test has. */
    async function threeSettled() {
      const fixture = await settled();
      const { ws, other, sink } = fixture;
      const old = thirtyOneDaysAgo();
      await t.db.tenant(ws, (tx) =>
        tx.insert(schema.outboundEvents).values([
          {
            topic: 'member.updated',
            payload: { member_id: other },
            createdAt: new Date(old.getTime() + 2),
          },
          {
            topic: 'member.updated',
            payload: { member_id: other },
            createdAt: new Date(old.getTime() + 3),
          },
        ]),
      );
      await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
      await t.superuser.query('update sink_event_receipts set created_at = $1 where sink_id = $2', [
        old,
        sink.id,
      ]);
      return fixture;
    }

    it('finishes a drain that was interrupted after its first pass', async () => {
      /*
       * Pass 0 moves and commits the boundary before deleting anything. Every
       * pass must scan behind it, even if a prior drain stopped at a time or
       * pass cap: a pinned boundary must not leave those rows unreachable.
       */
      const { ws } = await threeSettled();
      const now = new Date();
      let sweeps = 0;
      const interrupted = new Proxy(t.db, {
        get(target, prop) {
          if (prop === 'sweeper') {
            return (fn: Parameters<typeof target.sweeper>[0]) => {
              sweeps += 1;
              return sweeps === 1 ? target.sweeper(fn) : Promise.reject(new Error('gone'));
            };
          }
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      await expect(pruneSinkReceipts(interrupted, ws, { limit: 1, now })).rejects.toThrow('gone');
      expect(
        await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkEventReceipts)),
        'the first pass took one; the drain stopped before the other two',
      ).toHaveLength(3);
      expect(await pruneSinkReceipts(t.db, ws, { limit: 1, now }), 'the next drain').toBe(2);
      expect(
        await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkEventReceipts)),
      ).toHaveLength(1);
    });

    it('stops a drain once it has run for its time budget', async () => {
      /*
       * The drain runs inside `sync.sweep`, a per-minute singleton
       * with a two-minute expiry, and a hundred passes of a thousand is not
       * bounded by anything but the count. It also stops once
       * `SINK_RECEIPT_PRUNE_MAX_MS` has gone by, and the rest is next hour's.
       */
      const { ws } = await threeSettled();
      const now = new Date();
      let ticks = 0;
      // Each reading of the clock is a minute after the last.
      const clock = () => {
        ticks += 1;
        return ticks * 60_000;
      };
      expect(
        await pruneSinkReceipts(t.db, ws, { limit: 1, now, clock }),
        'one pass, then out of time',
      ).toBe(1);
      expect(
        await pruneSinkReceipts(t.db, ws, { limit: 1, now }),
        'and the next drain takes the rest',
      ).toBe(2);
      expect(SINK_RECEIPT_PRUNE_MAX_MS).toBeLessThan(120_000);
    });

    it('deletes only the named workspace’s receipts, whatever ids it is handed', async () => {
      /*
       * The sweeper has no tenant — it reads every workspace's receipts — so
       * the delete carries the workspace the plan was made in.
       * Without it, the only thing between a planning bug and another
       * community's rows is the uniqueness of a uuid.
       */
      const mine = await settled();
      const theirs = await settled();
      const receipt = await t.db.tenant(
        theirs.ws,
        async (tx) => (await tx.select().from(schema.sinkEventReceipts))[0]?.id,
      );
      expect(
        await t.db.sweeper((tx) => deleteSinkReceipts(tx, mine.ws, [receipt as string])),
        'a receipt of another workspace, named with this one',
      ).toBe(0);
      expect(
        await t.db.tenant(theirs.ws, (tx) => tx.select().from(schema.sinkEventReceipts)),
        'both of theirs are still there',
      ).toHaveLength(2);
    });

    it('does not hand the pruned event back to the next sweep', async () => {
      // Without the boundary, the anti-join stops speaking for a deleted receipt:
      // a month-old event would be re-decided under today's filter, producing an
      // unrequested CRM write or another receipt every thirty days.
      const { ws, sink } = await settled();
      await pruneSinkReceipts(t.db, ws);
      await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { filter: {} }));
      expect(await t.db.tenant(ws, (tx) => sweepSinkEvents(tx))).toEqual([]);
      expect(
        await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkEventReceipts)),
      ).toHaveLength(1);
    });

    it('keeps recent receipts, and the sweeper cannot delete one whatever it is asked', async () => {
      const { ws, member } = await fixture();
      await t.db.tenant(ws, (tx) =>
        tx.insert(schema.outboundEvents).values({
          topic: 'member.updated',
          payload: { member_id: member },
        }),
      );
      await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
      const [receipt] = await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkEventReceipts));
      expect(await pruneSinkReceipts(t.db, ws), 'nothing here is thirty days old').toBe(0);
      // And the restrictive policy is the boundary rather than the planner's
      // care: asked directly, the sweeper still removes nothing.
      expect(await t.db.sweeper((tx) => deleteSinkReceipts(tx, ws, [receipt?.id as string]))).toBe(
        0,
      );
      expect(
        await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkEventReceipts)),
      ).toHaveLength(1);
    });

    it('does not prune past an event a sink has yet to consume', async () => {
      // A worker that was off for a month: the events are older than the
      // retention window and none of them has been decided about. The boundary
      // stops at the oldest of them, so the backlog is still delivered.
      const { ws, member, sink } = await fixture();
      const old = thirtyOneDaysAgo();
      await t.db.tenant(ws, async (tx) => {
        await tx.update(schema.sinks).set({ createdAt: old }).where(eq(schema.sinks.id, sink.id));
        await tx
          .insert(schema.outboundEvents)
          .values({ topic: 'member.updated', payload: { member_id: member }, createdAt: old });
      });
      expect(await pruneSinkReceipts(t.db, ws)).toBe(0);
      const [row] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinks).where(eq(schema.sinks.id, sink.id)),
      );
      expect(row?.receiptsPrunedThrough?.getTime()).toBe(old.getTime());
      expect(
        await t.db.tenant(ws, (tx) => sweepSinkEvents(tx)),
        'the backlog still goes',
      ).toHaveLength(1);
    });

    it('does not prune past the backlog a sink that is switched off will deliver', async () => {
      /*
       * A disabled sink is not a settled sink. The sweep reads only
       * `member.redacted` for one, so everything else it subscribes to is
       * waiting rather than decided — and a boundary that walked past that pile
       * would make it unreachable for ever: the day somebody switched the sink
       * back on it would deliver from the boundary and say nothing about the
       * month it was off, with no error and nothing in any log.
       */
      const { ws, member, sink } = await fixture();
      const old = thirtyOneDaysAgo();
      await t.db.tenant(ws, (tx) =>
        tx.update(schema.sinks).set({ createdAt: old }).where(eq(schema.sinks.id, sink.id)),
      );
      await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: false }));
      await t.db.tenant(ws, (tx) =>
        tx
          .insert(schema.outboundEvents)
          .values({ topic: 'member.updated', payload: { member_id: member }, createdAt: old }),
      );
      expect(await pruneSinkReceipts(t.db, ws)).toBe(0);
      const [row] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinks).where(eq(schema.sinks.id, sink.id)),
      );
      expect(row?.receiptsPrunedThrough?.getTime(), 'the boundary stops at the backlog').toBe(
        old.getTime(),
      );
      await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
      expect(
        await t.db.tenant(ws, (tx) => sweepSinkEvents(tx)),
        'the month it was off still goes when it comes back',
      ).toHaveLength(1);
    });

    it('keeps pruning after a topic is added over events the scan cannot reach', async () => {
      /*
       * The other end of the same boundary. Once it is set, `sweepSinkEvents`
       * reads nothing before it — so an old event of a topic the sink has just
       * been given is not an event it "has yet to consume", it is one it will
       * never see. Counting it as unconsumed pins the boundary where it stands,
       * and this sink's receipts then grow for ever again, which is the thing
       * the retention exists to stop.
       */
      const { ws, member, sink, old } = await settled();
      expect(await pruneSinkReceipts(t.db, ws)).toBe(1);
      const boundary = async () =>
        (
          await t.db.tenant(ws, (tx) =>
            tx.select().from(schema.sinks).where(eq(schema.sinks.id, sink.id)),
          )
        )[0]?.receiptsPrunedThrough as Date;
      const settledThrough = await boundary();
      // A month-old event of a topic this sink was not subscribed to when it
      // happened, and is subscribed to now.
      await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { topics: ['member.updated'] }));
      await t.db.tenant(ws, (tx) =>
        tx
          .insert(schema.outboundEvents)
          .values({ topic: 'member.created', payload: { member_id: member }, createdAt: old }),
      );
      await t.db.tenant(ws, (tx) =>
        updateSink(tx, sink.id, { topics: ['member.created', 'member.updated'] }),
      );
      await pruneSinkReceipts(t.db, ws, { now: new Date(Date.now() + 86_400_000) });
      expect(
        (await boundary()).getTime(),
        'the retention stopped on the day a topic was added',
      ).toBeGreaterThan(settledThrough.getTime());
    });

    it('prunes for the scheduled minute even when the scan finishes in the next minute', async () => {
      const { ws } = await settled();
      const jobs = sinkJobs({ connectorFor } as unknown as SinkRuntime);
      const ctx = (minute: number) =>
        ({
          db: t.db,
          now: () => sweepClock(minute),
          log: () => {},
          enqueue: async () => 'job',
        }) as unknown as JobContext;
      await jobs.sweep.run({ workspaceId: ws }, ctx(SINK_RECEIPT_SWEEP_MINUTE + 1));
      expect(
        await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkEventReceipts)),
      ).toHaveLength(2);
      const job = ctx(SINK_RECEIPT_SWEEP_MINUTE + 1);
      // The sweep starts at :41, then page processing crosses into :42.
      job.now = vi.fn(job.now).mockReturnValueOnce(sweepClock(SINK_RECEIPT_SWEEP_MINUTE));
      await jobs.sweep.run({ workspaceId: ws }, job);
      expect(
        await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkEventReceipts)),
      ).toHaveLength(1);
    });

    it('prunes even when both the scheduled fan-out and its workspace start late', async () => {
      const { ws } = await settled();
      const sent: unknown[] = [];
      const jobs = sinkJobs({
        connectorFor,
        workspacesWithEvents: async () => [ws],
      } as unknown as SinkRuntime);
      const ctx = (minute: number) =>
        ({
          db: t.db,
          now: () => sweepClock(minute),
          log: () => {},
          enqueue: async (_job: unknown, payload: unknown) => {
            sent.push(payload);
            return 'job';
          },
        }) as unknown as JobContext;
      await jobs.sweep.run({}, ctx(SINK_RECEIPT_SWEEP_MINUTE - 1));
      expect(sent.splice(0)).toEqual([{ workspaceId: ws, prune: false }]);
      await jobs.sweep.run({ prune: true }, ctx(SINK_RECEIPT_SWEEP_MINUTE + 1));
      expect(sent).toEqual([{ workspaceId: ws, prune: true }]);
      expect(jobs.sweep.sendOptions?.({ workspaceId: ws, prune: true })).not.toEqual(
        jobs.sweep.sendOptions?.({ workspaceId: ws, prune: false }),
      );
      // Three workspaces ahead of it in the queue: it starts two minutes late.
      await jobs.sweep.run(sent[0] as { workspaceId: string }, ctx(SINK_RECEIPT_SWEEP_MINUTE + 2));
      expect(
        await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkEventReceipts)),
      ).toHaveLength(1);
    });

    it('logs a failed retention rather than failing the sweep', async () => {
      /*
       * Retention is housekeeping beside the sweep. `sync.sweep` is a singleton
       * with no retries, so a throw from the prune would be a failed sweep once
       * an hour — on the queue somebody reads when a CRM has gone stale, for a
       * reason that has nothing to do with delivering anything.
       */
      const { ws } = await settled();
      const logged: string[] = [];
      const fields: unknown[] = [];
      const jobs = sinkJobs({ connectorFor } as unknown as SinkRuntime);
      const broken = {
        ...t.db,
        sweeper: async () => {
          throw Object.assign(
            new Error('delete from x where id = $1 -- params: ["receipt-secret"]'),
            {
              cause: Object.assign(new Error('permission denied'), { code: '42501' }),
            },
          );
        },
      };
      await expect(
        jobs.sweep.run({ workspaceId: ws }, {
          db: broken,
          now: () => sweepClock(SINK_RECEIPT_SWEEP_MINUTE),
          log: (message: string, field?: unknown) => {
            logged.push(message);
            fields.push(field);
          },
          enqueue: async () => 'job',
        } as unknown as JobContext),
      ).resolves.toBeUndefined();
      expect(logged).toContain('sink: receipt retention failed');
      // Structure, not the driver's message and its parameters.
      expect(JSON.stringify(fields)).toContain('"pg_code":"42501"');
      expect(JSON.stringify(fields)).not.toContain('receipt-secret');
      expect(
        await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkEventReceipts)),
        'nothing was removed, and next hour will try again',
      ).toHaveLength(2);
    });
  });

  it('does not deliver for a member the filter does not select', async () => {
    const { ws, member, sink } = await fixture();
    const segment = await t.db.tenant(ws, async (tx) => {
      const [s] = await tx
        .insert(schema.segments)
        .values({ name: 'Nobody' })
        .returning({ id: schema.segments.id });
      return s?.id as string;
    });
    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { filter: { segmentId: segment } }));
    const created = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.updated',
        payload: { member_id: member, changed: ['tags'] },
      }),
    );
    expect(created).toHaveLength(0);
  });
});

/**
 * The raw row, not the view: `sinkProperties` takes what the delivery path
 * holds, which is the row.
 */
async function rawSink(tx: Parameters<typeof sinkProperties>[0], id: string) {
  const [row] = await tx
    .select()
    .from(schema.sinks)
    .where(sql`${schema.sinks.id} = ${id}::uuid`)
    .limit(1);
  return row as NonNullable<typeof row>;
}
