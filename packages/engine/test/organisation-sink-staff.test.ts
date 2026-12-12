/**
 * Organisation sinks and `organisation.member_count` count the community, not
 * the staff (ADR 0036).
 *
 * The materialised organisation row counts everybody derived into it, staff
 * included — it is a derivation over addresses. Every headline count in the
 * product leaves the workspace's own staff out, and an organisation sink is a
 * headline count written into somebody's CRM, so:
 *
 * - its `members`, `activity_90d`, `first_seen` and `last_seen` leave staff out,
 *   and its filter is evaluated over the same numbers;
 * - a company only staff work at is never sent;
 * - an existing sink's next upsert carries the community count;
 * - a company that becomes staff-only is dissolved over there, once;
 * - a segment filter on `organisation.member_count` counts the same community.
 */
import { randomBytes } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq, type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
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
import { tagMember, tagMembers, untagMember } from '../src/labels.js';
import { classifyNonPersonAccounts, recordNonPersonEvidence } from '../src/non-person-accounts.js';
import { rebuildOrganisations } from '../src/organisations.js';
import { segmentPredicate } from '../src/segment-filter.js';
import {
  lockSinkReconciliation,
  reconcileStaffOnlyCopies,
} from '../src/sinks/organisation-cleanup.js';
import {
  backfillSinkPage,
  closeHeldSinkErasure,
  createSink,
  deliverSink,
  type SinkRuntime,
  sweepSinkEvents,
  updateSink,
} from '../src/sinks.js';
import { renderOrganisationSubjects } from '../src/sinks-render.js';
import { setWorkspaceSettings } from '../src/team.js';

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

/** What dissolving Acme sends: it was last sent with one person in the community. */
const ONE_PERSON_DISSOLVE = {
  ocmgr_organisation_id: '',
  ocmgr_members: 0,
  name: '',
  domain: '',
  ocmgr_key: '',
  ocmgr_github: '',
};

describe.skipIf(databaseUrl() === null)('organisation sinks leave the staff out', () => {
  let t: TestDatabase;
  const hubspot = pieceMapping('hubspot');
  const connectorFor = () => createPieceConnector(hubspot, {}) as unknown as Connector;
  const runtime = (invoke: SinkRuntime['invoke']): SinkRuntime =>
    ({ connectorFor, invoke }) as SinkRuntime;

  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `staffsinks:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  /**
   * Acme: ada (community, two events) and sam (staff, three events).
   * OurCo: pat, staff, and nobody else — the customer's own company.
   */
  async function world(options: { filter?: unknown } = {}) {
    const ws = await seedWorkspaceWithPersonalData(t.system);
    const seeded = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const runId = await seedIngestRun(tx, connection);
      const at = async (address: string, activity: number, first: string) => {
        const identity = await seedIdentity(tx, connection, { activity });
        await tx
          .update(schema.identities)
          .set({ firstSeen: new Date(first), lastSeen: new Date(first) })
          .where(eq(schema.identities.id, identity.id));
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
      };
      const ada = await at('ada@acme.io', 2, '2026-03-01T00:00:00Z');
      const sam = await at('sam@acme.io', 3, '2025-01-01T00:00:00Z');
      const pat = await at('pat@ourco.io', 1, '2025-01-01T00:00:00Z');
      const [team] = await tx.insert(schema.tags).values({ name: 'team' }).returning();
      if (!team) throw new Error('no team tag');
      for (const staff of [sam, pat])
        await tx.insert(schema.memberTags).values({ memberId: staff.memberId, tagId: team.id });
      return { connection, runId, ada, sam, pat, teamTag: team.id };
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
      createSink(tx, {
        name: 'Companies',
        mapping: 'hubspot-companies',
        connectionId: hub.id,
        ...(options.filter === undefined ? {} : { filter: { filter: options.filter } }),
      }),
    );
    await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.sinks)
        .set({ verifiedAt: new Date() })
        .where(eq(schema.sinks.id, sink.id));
      await updateSink(tx, sink.id, { enabled: true });
      // After the sink exists, so its sweep reads the organisation.created events.
      await rebuildOrganisations(tx);
    });
    const ids = await t.db.tenant(ws, async (tx) => {
      const rows = await tx
        .select({ id: schema.organisations.id, key: schema.organisations.key })
        .from(schema.organisations);
      return Object.fromEntries(rows.map((r) => [r.key, r.id]));
    });
    return { ws, sink, ...seeded, acme: ids['domain:acme.io'], ourco: ids['domain:ourco.io'] };
  }

  it('renders the community counts and does not render a staff-only company', async () => {
    const w = await world();
    const subjects = await t.db.tenant(w.ws, (tx) =>
      renderOrganisationSubjects(tx, [w.acme as string, w.ourco as string]),
    );
    expect(subjects.get(w.acme as string)).toMatchObject({
      members: 1,
      activity_90d: 2,
      first_seen: '2026-03-01T00:00:00.000Z',
    });
    expect(subjects.has(w.ourco as string), 'only staff work there').toBe(false);
    // The materialised row counts everybody: the product's other
    // surfaces choose with `team`.
    const [row] = await t.db.tenant(w.ws, (tx) =>
      tx
        .select({ n: schema.organisations.memberCount })
        .from(schema.organisations)
        .where(eq(schema.organisations.id, w.acme as string)),
    );
    expect(row?.n).toBe(2);
  });

  it('sends the community count, never sends a staff-only company, and dissolves one that becomes staff-only', async () => {
    const w = await world();
    const piece = fakePiece();
    const drain = async () => {
      const swept = await t.db.tenant(w.ws, (tx) => sweepSinkEvents(tx));
      for (const row of swept)
        expect((await deliverSink(t.db, w.ws, row.deliveryId, runtime(piece.invoke))).status).toBe(
          'sent',
        );
      return swept;
    };
    const first = await drain();
    expect(
      first.map((row) => [row.organisationId, row.action]),
      'Acme is sent; OurCo, staff only, is not',
    ).toEqual([[w.acme, 'upsert']]);
    expect(propertiesOf(piece.bodies.at(-1))).toMatchObject({ ocmgr_members: 1 });

    // Ada becomes staff, and another of the team joins Acme: the rebuild's
    // organisation.updated now describes a company only staff work at.
    await t.db.tenant(w.ws, async (tx: TenantTx) => {
      await tx.insert(schema.memberTags).values({ memberId: w.ada.memberId, tagId: w.teamTag });
      const lee = await seedIdentity(tx, w.connection);
      await tx.insert(schema.memberTags).values({ memberId: lee.memberId, tagId: w.teamTag });
      await tx.insert(schema.observations).values({
        identityId: lee.id,
        ingestRunId: w.runId,
        field: 'email',
        value: 'lee@acme.io',
        valueNorm: 'lee@acme.io',
        verified: true,
        observedAt: new Date(),
      });
      await rebuildOrganisations(tx);
    });
    const second = await drain();
    expect(second.map((row) => [row.organisationId, row.action])).toEqual([[w.acme, 'dissolve']]);
    // Acme was sent with one person in the community, so its name may have
    // been theirs and the dissolution blanks it too (ADR 0031's amendment).
    expect(propertiesOf(piece.bodies.at(-1))).toEqual(ONE_PERSON_DISSOLVE);

    // Still staff-only on the next change: dissolved once, not again.
    await t.db.tenant(w.ws, async (tx) => {
      const kim = await seedIdentity(tx, w.connection);
      await tx.insert(schema.memberTags).values({ memberId: kim.memberId, tagId: w.teamTag });
      await tx.insert(schema.observations).values({
        identityId: kim.id,
        ingestRunId: w.runId,
        field: 'email',
        value: 'kim@acme.io',
        valueNorm: 'kim@acme.io',
        verified: true,
        observedAt: new Date(),
      });
      await rebuildOrganisations(tx);
    });
    expect(await drain()).toEqual([]);
  });

  for (const change of ['tag', 'bulk', 'domains', 'legacy'] as const)
    it(`durably dissolves sent staff-only copies after ${change}, once even across backfills`, async () => {
      const w = await world();
      const piece = fakePiece();
      const first = await t.db.tenant(w.ws, (tx) => sweepSinkEvents(tx));
      for (const row of first) await deliverSink(t.db, w.ws, row.deliveryId, runtime(piece.invoke));
      expect(propertiesOf(piece.bodies.at(-1))).toMatchObject({ ocmgr_members: 1 });
      // Cleanup is owed even when the holder is disabled and unsubscribed.
      if (change !== 'legacy')
        await t.db.tenant(w.ws, (tx) => updateSink(tx, w.sink.id, { enabled: false }));
      await t.db.tenant(w.ws, async (tx) => {
        if (change === 'tag') await tagMember(tx, { memberId: w.ada.memberId, tag: 'team' });
        if (change === 'bulk') await tagMembers(tx, { memberIds: [w.ada.memberId], tag: 'team' });
        if (change === 'domains') await setWorkspaceSettings(tx, { teamDomains: ['acme。io｡'] });
        // An old installation has no team-change hook to recover: backfill must reconcile it.
        if (change === 'legacy') {
          await tx.insert(schema.memberTags).values({ memberId: w.ada.memberId, tagId: w.teamTag });
          const page = await backfillSinkPage(tx, w.sink.id);
          expect(page.deliveries.map((d) => d.subjectId)).toEqual([w.acme]);
        }
      });
      const pending = await t.db.tenant(w.ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(sql`action = 'dissolve'`),
      );
      expect(pending.map((d) => d.organisationId)).toEqual([w.acme]);
      const dissolve = pending[0];
      if (!dissolve) throw new Error('missing durable dissolve');
      expect((await deliverSink(t.db, w.ws, dissolve.id, runtime(piece.invoke))).status).toBe(
        'sent',
      );
      expect(propertiesOf(piece.bodies.at(-1))).toEqual(ONE_PERSON_DISSOLVE);
      const calls = piece.bodies.length;
      await deliverSink(t.db, w.ws, dissolve.id, runtime(piece.invoke));
      expect(piece.bodies).toHaveLength(calls);
      await t.db.tenant(w.ws, async (tx) => {
        await updateSink(tx, w.sink.id, { enabled: true });
        await tagMember(tx, { memberId: w.ada.memberId, tag: 'team' });
        await tx
          .update(schema.sinks)
          .set({ backfillCompletedAt: null, backfillCursor: null })
          .where(eq(schema.sinks.id, w.sink.id));
        expect((await backfillSinkPage(tx, w.sink.id)).deliveries).toEqual([]);
        expect(await sweepSinkEvents(tx)).toEqual([]);
      });
      // Returning to the community permits a new copy and a later cleanup.
      const reopened = await t.db.tenant(w.ws, async (tx) => {
        await setWorkspaceSettings(tx, { teamDomains: [] });
        await untagMember(tx, { memberId: w.ada.memberId, tag: 'team' });
        await tx
          .update(schema.sinks)
          .set({
            backfillCompletedAt: null,
            backfillCursor: null,
            backfillStartedAt: new Date(Date.now() + 1000),
          })
          .where(eq(schema.sinks.id, w.sink.id));
        const page = await backfillSinkPage(tx, w.sink.id);
        expect(page.deliveries.map((d) => d.subjectId)).toEqual([w.acme]);
        return page.deliveries;
      });
      for (const row of reopened) await deliverSink(t.db, w.ws, row.id, runtime(piece.invoke));
      await t.db.tenant(w.ws, (tx) => tagMember(tx, { memberId: w.ada.memberId, tag: 'team' }));
      const again = await t.db.tenant(w.ws, (tx) =>
        tx
          .select()
          .from(schema.sinkDeliveries)
          .where(sql`action = 'dissolve' and status = 'pending'`),
      );
      expect(again).toHaveLength(1);
    });

  it('says before classifying a bot that a CRM company would be dissolved, and writes nothing', async () => {
    const w = await world();
    const piece = fakePiece();
    for (const row of await t.db.tenant(w.ws, (tx) => sweepSinkEvents(tx)))
      await deliverSink(t.db, w.ws, row.deliveryId, runtime(piece.invoke));
    await t.db.tenant(w.ws, async (tx) => {
      const [ada] = await tx
        .select({ externalId: schema.identities.externalId })
        .from(schema.identities)
        .where(eq(schema.identities.id, w.ada.id));
      if (!ada) throw new Error('missing identity');
      await recordNonPersonEvidence(tx, w.connection, {
        bots: [ada.externalId],
        people: [],
        observedAt: '2026-10-01T00:00:00.000Z',
      });
    });
    const dissolves = () =>
      t.db.tenant(w.ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(sql`action = 'dissolve'`),
      );
    const by = { type: 'user' as const };
    // Acme's only community member is the bot; the rest of Acme is staff.
    const dry = await t.db.tenant(w.ws, (tx) =>
      classifyNonPersonAccounts(tx, { dryRun: true, by }),
    );
    expect(dry).toMatchObject({
      dryRun: true,
      classifiedAccounts: 1,
      organisationDissolves: 1,
      organisationDissolveIds: [w.acme],
    });
    expect(await dissolves()).toEqual([]);
    const accounts = await t.db.tenant(w.ws, (tx) => tx.select().from(schema.nonPersonAccounts));
    expect(accounts[0]?.classifiedAt).toBeNull();
    const real = await t.db.tenant(w.ws, (tx) => classifyNonPersonAccounts(tx, { by }));
    expect(real).toMatchObject({ organisationDissolves: 1, organisationDissolveIds: [w.acme] });
    expect((await dissolves()).map((row) => row.organisationId)).toEqual([w.acme]);
    // Nothing further to dissolve the second time.
    expect(await t.db.tenant(w.ws, (tx) => classifyNonPersonAccounts(tx, { by }))).toMatchObject({
      organisationDissolves: 0,
    });
  });

  it('does not make a new dissolve after an owner closed one with its attempts refunded', async () => {
    const w = await world();
    const piece = fakePiece();
    for (const row of await t.db.tenant(w.ws, (tx) => sweepSinkEvents(tx)))
      await deliverSink(t.db, w.ws, row.deliveryId, runtime(piece.invoke));
    await t.db.tenant(w.ws, (tx) => tagMember(tx, { memberId: w.ada.memberId, tag: 'team' }));
    const dissolves = () =>
      t.db.tenant(w.ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(sql`action = 'dissolve'`),
      );
    const [held] = await dissolves();
    if (!held) throw new Error('missing durable dissolve');
    const refused = (async () => ({
      ok: false,
      error: 'http',
      httpStatus: 403,
    })) as unknown as NonNullable<SinkRuntime['invoke']>;
    expect((await deliverSink(t.db, w.ws, held.id, runtime(refused))).status).toBe('retry_after');
    await t.db.tenant(w.ws, (tx) =>
      closeHeldSinkErasure(tx, held.id, {
        actor: { type: 'user', id: 'owner' },
        confirm: true,
        reason: 'TICKET-4',
      }),
    );
    const [closed] = await dissolves();
    expect(closed).toMatchObject({ status: 'skipped', attempts: 0 });

    await t.db.tenant(w.ws, async (tx) => {
      expect(await reconcileStaffOnlyCopies(tx)).toEqual([]);
      await rebuildOrganisations(tx);
      expect(await sweepSinkEvents(tx)).toEqual([]);
    });
    expect(await dissolves()).toHaveLength(1);
  });

  it('does not hold the sink row while waiting for concurrent cleanup', async () => {
    const w = await world();
    const first = await t.db.tenant(w.ws, (tx) => sweepSinkEvents(tx));
    const piece = fakePiece();
    for (const row of first) await deliverSink(t.db, w.ws, row.deliveryId, runtime(piece.invoke));
    await t.db.tenant(w.ws, (tx) =>
      tx.insert(schema.memberTags).values({ memberId: w.ada.memberId, tagId: w.teamTag }),
    );
    let held!: () => void;
    let release!: () => void;
    let waiting!: () => void;
    const locked = new Promise<void>((resolve) => {
      held = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waitingOnSweep = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    const sweep = t.db.tenant(w.ws, async (tx) => {
      await lockSinkReconciliation(tx, w.sink.id);
      held();
      await released;
    });
    await locked;
    const backfill = t.db.tenant(w.ws, async (tx) => {
      const measured = new Proxy(tx, {
        get(target, property, receiver) {
          if (property === 'execute')
            return (query: string | SQLWrapper) => {
              if (
                typeof query !== 'string' &&
                new PgDialect().sqlToQuery(query.getSQL()).sql.includes('pg_advisory_xact_lock')
              )
                waiting();
              return target.execute(query);
            };
          return Reflect.get(target, property, receiver);
        },
      }) as TenantTx;
      return backfillSinkPage(measured, w.sink.id);
    });
    try {
      await waitingOnSweep;
      // This is the row lock required by a cleanup delivery's foreign key.
      // Holding UPDATE while waiting on the sweep would fail here with 55P03;
      // a real cleanup insert would instead deadlock.
      await t.db.tenant(w.ws, (tx) =>
        tx.execute(sql`select id from sinks where id = ${w.sink.id}::uuid for key share nowait`),
      );
    } finally {
      release();
      await sweep;
      await backfill;
    }
  });

  it('evaluates the sink filter over the community count, and never walks a staff-only company', async () => {
    const w = await world({ filter: { field: 'organisation.members', op: 'gte', value: 2 } });
    // Acme has two people derived into it, one of them staff: not two.
    const swept = await t.db.tenant(w.ws, (tx) => sweepSinkEvents(tx));
    expect(swept).toEqual([]);
    const page = await t.db.tenant(w.ws, (tx) => backfillSinkPage(tx, w.sink.id));
    expect(page.deliveries).toEqual([]);

    const open = await world();
    const walked = await t.db.tenant(open.ws, (tx) => backfillSinkPage(tx, open.sink.id));
    expect(walked.deliveries.map((d) => d.subjectId)).toEqual([open.acme]);
  });

  it('counts the community in the organisation.member_count segment field', async () => {
    const w = await world();
    const matching = async (op: string, value: number) =>
      t.db.tenant(w.ws, async (tx) => {
        const predicate = await segmentPredicate(tx, {
          filter: { field: 'organisation.member_count', op, value },
        } as never);
        if (predicate === null) throw new Error('no predicate');
        const rows = await tx.execute<{ id: string }>(sql`
          select m.id from members m left join member_profiles p on p.member_id = m.id
          where ${predicate}`);
        return rows.rows.map((r) => r.id).sort();
      });
    expect(await matching('gte', 2), 'Acme has one community member, not two').toEqual([]);
    expect(await matching('eq', 1)).toEqual([w.ada.memberId, w.sam.memberId].sort());
    // OurCo's community is nobody.
    expect(await matching('eq', 0)).toEqual([w.pat.memberId]);
  });
});
