/**
 * An organisation sink, end to end.
 *
 * `sinks.test.ts` covers members; these are the organisation contracts:
 *
 * 1. The sweep writes deliveries with `subject_kind = 'organisation'`.
 * 2. The renderer produces exactly the organisation vocabulary, and the key it
 *    upserts on is the organisation id — never the domain.
 * 3. A dissolution reaches a sink somebody has switched off.
 * 4. The organisation filter selects by headcount, and refuses a member field
 *    by name with the path it is at.
 * 5. The backfill walks organisations by keyset, a page at a time.
 * 6. A delivery names exactly one subject, and the database is what says so.
 */
import { randomBytes } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspaceWithPersonalData,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { aliasOrganisation } from '../src/organisation-aliases.js';
import { excludeOrganisation, restoreOrganisation } from '../src/organisation-exclusions.js';
import { rebuildOrganisations, tagOrganisation } from '../src/organisations.js';
import {
  backfillSinkPage,
  createSink,
  deleteSink,
  deliverSink,
  enqueueSinkDeliveries,
  listSinkDeliveries,
  pruneSinkReceipts,
  type SinkRuntime,
  sendSinkTest,
  sweepSinkEvents,
  updateSink,
} from '../src/sinks.js';
import { renderOrganisationSubjects } from '../src/sinks-render.js';

type PieceOutcome = { ok: true; result: unknown; store: Record<string, unknown> };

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
    calls.push({
      action: invocation.name ?? '',
      method: String(props.method),
      path: String((props.url as { url?: string } | undefined)?.url),
      body: (props.body as { data?: unknown } | undefined)?.data,
    });
    return reply(calls.at(-1) as Call, calls.length);
  };
  return { calls, invoke: invoke as unknown as NonNullable<SinkRuntime['invoke']> };
}

const ok = (id = '9001'): PieceOutcome => ({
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

describe.skipIf(databaseUrl() === null)('organisation sinks', () => {
  let t: TestDatabase;
  const hubspot = pieceMapping('hubspot');
  const connectorFor = () => createPieceConnector(hubspot, {}) as unknown as Connector;

  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `orgsinks:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  const runtime = (invoke: SinkRuntime['invoke']): SinkRuntime =>
    ({ connectorFor, invoke }) as SinkRuntime;

  /** A workspace, a HubSpot connection and a verified `hubspot-companies` sink. */
  async function fixture(options: { filter?: unknown; enabled?: boolean } = {}) {
    const ws = await seedWorkspaceWithPersonalData(t.system);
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
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(tx, {
        name: 'Accounts → HubSpot',
        mapping: 'hubspot-companies',
        connectionId: connection.id,
        ...(options.filter === undefined ? {} : { filter: { filter: options.filter } }),
      }),
    );
    await t.db.tenant(ws, (tx) =>
      tx.update(schema.sinks).set({ verifiedAt: new Date() }).where(eq(schema.sinks.id, sink.id)),
    );
    if (options.enabled !== false) {
      await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: true }));
    }
    return { ws, connection, sink };
  }

  /** One derived organisation, written straight in: the rebuild is not the test. */
  async function organisation(
    ws: string,
    values: Partial<typeof schema.organisations.$inferInsert> = {},
  ): Promise<string> {
    return t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.organisations)
        .values({
          key: values.key ?? 'domain:acme.io',
          kind: values.kind ?? 'email_domain',
          name: values.name ?? 'Acme',
          domain: values.domain ?? 'acme.io',
          memberCount: values.memberCount ?? 14,
          activity90d: values.activity90d ?? 320,
          ...values,
        })
        .returning({ id: schema.organisations.id });
      return row?.id as string;
    });
  }

  /** Record an organisation event the way `rebuildOrganisations` does. */
  async function record(ws: string, topic: string, data: Record<string, unknown>): Promise<string> {
    return t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.outboundEvents)
        .values({
          topic,
          payload: {
            specversion: 'v1',
            event_id: crypto.randomUUID(),
            workspace_id: ws,
            occurred_at: new Date().toISOString(),
            ...data,
          } as never,
        })
        .returning({ id: schema.outboundEvents.id });
      return row?.id as string;
    });
  }

  const payload = (id: string) => ({
    organisation_id: id,
    key: 'domain:acme.io',
    kind: 'email_domain',
    name: 'Acme',
    domain: 'acme.io',
    github_login: null,
  });

  /** Record an event and turn it into the delivery rows it implies. */
  async function publish(ws: string, topic: string, data: Record<string, unknown>) {
    const eventId = await record(ws, topic, data);
    return t.db.tenant(ws, (tx) => enqueueSinkDeliveries(tx, { eventId, topic, payload: data }));
  }

  // -------------------------------------------------------------------------

  it('preserves microseconds in organisation observation times', async () => {
    const { ws } = await fixture();
    const id = await organisation(ws);
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`update organisations set first_seen = '2025-01-01T00:00:00.012003Z',
        last_seen = '2025-01-01T00:00:00.012004Z' where id = ${id}::uuid`);
      expect((await renderOrganisationSubjects(tx, [id])).get(id)).toMatchObject({
        first_seen: '2025-01-01T00:00:00.012003Z',
        last_seen: '2025-01-01T00:00:00.012004Z',
      });
    });
  });

  it('renders exactly the organisation vocabulary, and keys on the id', async () => {
    const { ws, sink } = await fixture();
    const id = await organisation(ws, {
      employees: 400,
      firstSeen: new Date('2025-02-01T09:00:00.000Z'),
      lastSeen: new Date('2026-09-01T09:00:00.000Z'),
    });
    const subject = await t.db.tenant(ws, async (tx) =>
      (await renderOrganisationSubjects(tx, [id])).get(id),
    );
    expect(Object.keys(subject ?? {}).sort()).toEqual([
      'activity_90d',
      'domain',
      'employees',
      'first_seen',
      'key',
      'kind',
      'last_seen',
      'members',
      'name',
      'organisation_id',
      'tags',
    ]);
    // `members` is the community headcount and `employees` is the enrichment
    // number. Two numbers, and they are not the same number.
    expect(subject?.members).toBe(14);
    expect(subject?.employees).toBe(400);

    await publish(ws, 'organisation.created', payload(id));
    const [delivery] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.sinkId, sink.id)),
    );
    expect(delivery?.subjectKind).toBe('organisation');
    expect(delivery?.organisationId).toBe(id);
    expect(delivery?.memberId).toBeNull();

    const piece = fakePiece(() => ok());
    expect(
      (await deliverSink(t.db, ws, delivery?.id as string, runtime(piece.invoke))).status,
    ).toBe('sent');
    const input = lastInput<{ id: string; properties: Record<string, unknown> }>(piece.calls);
    // The key is ours. HubSpot's own dedupe for companies is the domain, and a
    // derivation that changed its mind about which domain was canonical would
    // re-point somebody else's records.
    expect(input.id).toBe(id);
    expect(input.properties.ocmgr_organisation_id).toBe(id);
    expect(input.properties.domain).toBe('acme.io');
    expect(JSON.stringify(input)).not.toContain('idProperty":"domain');
    expect(input.properties.ocmgr_members).toBe(14);
  });

  it('delivers a dissolution to a sink that has been switched off', async () => {
    const { ws, sink } = await fixture();
    const id = await organisation(ws);
    // It has to have *sent* this organisation once, or there is nothing over
    // there to correct and the sink is not in the erasure-shaped set at all.
    await publish(ws, 'organisation.created', payload(id));
    const first = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.sinkId, sink.id)),
    );
    const piece = fakePiece(() => ok());
    await deliverSink(t.db, ws, first[0]?.id as string, runtime(piece.invoke));

    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: false }));
    // The organisation row is gone before the sweep sees the event: that is the
    // ordering the real rebuild produces, and the reason `organisation_id`
    // carries no foreign key.
    await t.db.tenant(ws, (tx) =>
      tx.delete(schema.organisations).where(eq(schema.organisations.id, id)),
    );
    await record(ws, 'organisation.dissolved', { ...payload(id), reason: 'no_members' });
    const swept = await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
    /*
     * A workspace that switched a sink off in June still has a Company record
     * in somebody's CRM claiming a community that is not there, and "they
     * switched it off" is not an answer to a wrong answer an account team is
     * acting on (ADR 0016's reasoning, one subject along).
     */
    expect(swept.map((row) => row.action)).toEqual(['dissolve']);
    const dissolve = swept[0]?.deliveryId as string;
    expect((await deliverSink(t.db, ws, dissolve, runtime(piece.invoke))).status).toBe('sent');
    const input = lastInput<{ id: string; properties: Record<string, unknown> }>(piece.calls);
    // Narrow: the key cleared, the headcount zeroed, and every other property
    // — including anything the customer's own staff typed — untouched.
    expect(input.properties).toEqual({ ocmgr_organisation_id: '', ocmgr_members: 0 });
    expect(input.id).toBe(id);
  });

  /**
   * An upsert with nothing to send is a recorded skip, never a vendor call.
   *
   * The renderer leaves out an organisation that became an alias after its
   * upsert was queued (ADR 0037). The sink's predicate excludes live aliases,
   * so delivery-time selection skips them. The empty-bag guard also prevents
   * a blank Company record if rendering stops between the check and call.
   */
  it('skips an upsert whose organisation became an alias, without calling the piece', async () => {
    const { ws, sink } = await fixture();
    const id = await organisation(ws);
    const [queued] = await publish(ws, 'organisation.updated', payload(id));
    await organisation(ws, { key: 'domain:canonical.io', domain: 'canonical.io' });
    await t.db.tenant(ws, (tx) =>
      aliasOrganisation(tx, { canonical: 'domain:canonical.io', alias: 'domain:acme.io' }),
    );

    const piece = fakePiece(() => ok('7003'));
    const logged: Array<[string, Record<string, unknown> | undefined]> = [];
    const outcome = await deliverSink(
      t.db,
      ws,
      queued?.deliveryId as string,
      {
        ...runtime(piece.invoke),
        log: (message: string, fields?: Record<string, unknown>) => logged.push([message, fields]),
      } as SinkRuntime,
    );
    expect(piece.calls).toEqual([]);
    expect(outcome).toEqual({ status: 'noop', reason: 'organisation no longer selected' });
    const [row] = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.id, queued?.deliveryId as string)),
    );
    expect(row?.status).toBe('skipped');
    expect(row?.lastError).toBe('the organisation no longer matches the sink filter');
    expect(logged).toEqual([]);
    expect(sink.id).toBe(row?.sinkId);
  });

  /**
   * `sink test` resolves an alias to its canonical organisation (ADR 0037),
   * as `get_organisation` does. Matching the alias's own row would upsert a
   * record keyed on an organisation the other surfaces fold into another.
   */
  it('tests the canonical organisation when given an alias key or id', async () => {
    const { ws, sink } = await fixture();
    const aliasId = await organisation(ws);
    const canonical = await organisation(ws, {
      key: 'domain:canonical.io',
      domain: 'canonical.io',
      name: 'Canonical',
    });
    await t.db.tenant(ws, (tx) =>
      aliasOrganisation(tx, { canonical: 'domain:canonical.io', alias: 'domain:acme.io' }),
    );
    for (const ref of ['domain:acme.io', aliasId, 'domain:canonical.io', canonical]) {
      const piece = fakePiece(() => ok('7002'));
      const result = await sendSinkTest(t.db, ws, sink.id, ref, runtime(piece.invoke));
      expect(result.organisationId, ref).toBe(canonical);
      expect(lastInput<{ id: string }>(piece.calls).id, ref).toBe(canonical);
      // A test has a cooldown; each spelling is its own test here.
      await t.db.tenant(ws, (tx) =>
        tx.update(schema.sinks).set({ lastTestAt: null }).where(eq(schema.sinks.id, sink.id)),
      );
    }
  });

  it('delivers an alias dissolution to a disabled sink while retaining the alias id', async () => {
    const { ws, sink } = await fixture();
    const id = await organisation(ws);
    // It has to have *sent* this organisation once, or there is nothing over
    // there to correct and the sink is not in the erasure-shaped set at all.
    await publish(ws, 'organisation.created', payload(id));
    const first = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.sinkId, sink.id)),
    );
    const piece = fakePiece(() => ok());
    await deliverSink(t.db, ws, first[0]?.id as string, runtime(piece.invoke));

    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: false }));
    await organisation(ws, { key: 'domain:canonical.io', domain: 'canonical.io' });
    await t.db.tenant(ws, (tx) =>
      aliasOrganisation(tx, { canonical: 'domain:canonical.io', alias: 'domain:acme.io' }),
    );
    const swept = await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
    /*
     * A workspace that switched a sink off in June still has a Company record
     * in somebody's CRM claiming a community that is not there, and "they
     * switched it off" is not an answer to a wrong answer an account team is
     * acting on (ADR 0016's reasoning, one subject along).
     */
    expect(swept.map((row) => row.action)).toEqual(['dissolve']);
    const dissolve = swept[0]?.deliveryId as string;
    expect((await deliverSink(t.db, ws, dissolve, runtime(piece.invoke))).status).toBe('sent');
    const input = lastInput<{ id: string; properties: Record<string, unknown> }>(piece.calls);
    // Narrow: the key cleared, the headcount zeroed, and every other property
    // — including anything the customer's own staff typed — untouched.
    expect(input.properties).toEqual({ ocmgr_organisation_id: '', ocmgr_members: 0 });
    expect(input.id).toBe(id);
  });

  it('delivers an exclusion dissolution to a disabled sink while retaining the organisation id', async () => {
    const { ws, sink } = await fixture();
    const id = await organisation(ws);
    // It has to have *sent* this organisation once, or there is nothing over
    // there to correct and the sink is not in the erasure-shaped set at all.
    await publish(ws, 'organisation.created', payload(id));
    const first = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.sinkId, sink.id)),
    );
    const piece = fakePiece(() => ok());
    await deliverSink(t.db, ws, first[0]?.id as string, runtime(piece.invoke));

    await t.db.tenant(ws, (tx) => updateSink(tx, sink.id, { enabled: false }));
    await t.db.tenant(ws, (tx) => excludeOrganisation(tx, { id }));
    const swept = await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
    /*
     * A workspace that switched a sink off in June still has a Company record
     * in somebody's CRM claiming a community that is not there, and "they
     * switched it off" is not an answer to a wrong answer an account team is
     * acting on (ADR 0016's reasoning, one subject along).
     */
    expect(swept.map((row) => row.action)).toEqual(['dissolve']);
    const dissolve = swept[0]?.deliveryId as string;
    expect((await deliverSink(t.db, ws, dissolve, runtime(piece.invoke))).status).toBe('sent');
    const input = lastInput<{ id: string; properties: Record<string, unknown> }>(piece.calls);
    // Narrow: the key cleared, the headcount zeroed, and every other property
    // — including anything the customer's own staff typed — untouched.
    expect(input.properties).toEqual({ ocmgr_organisation_id: '', ocmgr_members: 0 });
    expect(input.id).toBe(id);
  });

  it('restores a tracked zero-member company after delivering its exclusion dissolution', async () => {
    const { ws, sink } = await fixture();
    const id = await organisation(ws, { memberCount: 0, activity90d: 0 });
    await t.db.tenant(ws, (tx) => tagOrganisation(tx, { organisation: id, tag: 'customer' }));
    const piece = fakePiece(() => ok());
    const initial = await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
    expect(initial).toHaveLength(1);
    expect(
      (await deliverSink(t.db, ws, initial[0]?.deliveryId as string, runtime(piece.invoke))).status,
    ).toBe('sent');

    await t.db.tenant(ws, (tx) => excludeOrganisation(tx, { id }));
    const dissolved = await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
    expect(dissolved.map((row) => row.action)).toEqual(['dissolve']);
    expect(
      (await deliverSink(t.db, ws, dissolved[0]?.deliveryId as string, runtime(piece.invoke)))
        .status,
    ).toBe('sent');
    expect(lastInput<{ properties: unknown }>(piece.calls).properties).toEqual({
      ocmgr_organisation_id: '',
      ocmgr_members: 0,
    });

    await t.db.tenant(ws, async (tx) => {
      expect(await restoreOrganisation(tx, { id })).toMatchObject({ restored: true });
      expect(await restoreOrganisation(tx, { id })).toMatchObject({ restored: false });
      await rebuildOrganisations(tx);
      await rebuildOrganisations(tx);
    });
    const restored = await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
    expect(restored.map((row) => row.action)).toEqual(['upsert']);
    expect(
      (await deliverSink(t.db, ws, restored[0]?.deliveryId as string, runtime(piece.invoke)))
        .status,
    ).toBe('sent');
    expect(lastInput<{ id: string; properties: unknown }>(piece.calls)).toMatchObject({
      id,
      properties: { ocmgr_organisation_id: id, ocmgr_members: 0 },
    });
    expect(await t.db.tenant(ws, (tx) => sweepSinkEvents(tx))).toEqual([]);
    expect(
      (await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkDeliveries))).every(
        (row) => row.sinkId === sink.id,
      ),
    ).toBe(true);
  });

  it('selects by headcount, and refuses a member field by name with its path', async () => {
    const { ws, sink } = await fixture({
      filter: { field: 'organisation.members', op: 'gte', value: 3 },
    });
    const big = await organisation(ws, { key: 'domain:acme.io', memberCount: 14 });
    const small = await organisation(ws, {
      key: 'domain:tiny.io',
      domain: 'tiny.io',
      name: 'Tiny',
      memberCount: 1,
    });
    for (const id of [big, small]) {
      await publish(ws, 'organisation.created', payload(id));
    }
    const rows = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.sinkId, sink.id)),
    );
    expect(rows.map((r) => r.organisationId)).toEqual([big]);

    // The two vocabularies share no field, and the refusal says so rather than
    // saying "not a field": somebody writing an organisation filter has almost
    // certainly written a member one first.
    await expect(
      t.db.tenant(ws, (tx) =>
        updateSink(tx, sink.id, {
          filter: {
            filter: { all: [{ field: 'contact.tags', op: 'any_of', value: ['champion'] }] },
          },
        }),
      ),
    ).rejects.toThrow(/all\[0\]\.field: .*member\* filter language/);
  });

  it('walks organisations by keyset, a page at a time', async () => {
    const { ws, sink } = await fixture();
    await t.db.tenant(ws, async (tx) => {
      // Enough for three pages at a page size of two, which is the same shape
      // as 1,001 at five hundred and runs in a second rather than a minute.
      for (let n = 0; n < 5; n += 1) {
        await tx.insert(schema.organisations).values({
          key: `domain:acme${n}.io`,
          kind: 'email_domain',
          name: `Acme ${n}`,
          domain: `acme${n}.io`,
          memberCount: n + 1,
        });
      }
    });
    const pages: number[] = [];
    let cursor: string | null | undefined;
    let run: string | undefined;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await t.db.tenant(ws, (tx) =>
        backfillSinkPage(tx, sink.id, {
          pageSize: 2,
          ...(cursor === undefined ? {} : { cursor }),
          ...(run === undefined ? {} : { run }),
        }),
      );
      pages.push(page.subjects);
      expect(page.subject).toBe('organisation');
      cursor = page.cursor;
      run = page.run;
      if (page.done) break;
    }
    expect(pages).toEqual([2, 2, 1]);
    const written = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.sinkId, sink.id)),
    );
    expect(written).toHaveLength(5);
    expect(written.every((row) => row.subjectKind === 'organisation')).toBe(true);
    expect(written.every((row) => row.memberId === null)).toBe(true);
  });

  it('does not walk an aliased organisation back into the CRM', async () => {
    const { ws, sink } = await fixture();
    await organisation(ws);
    const canonical = await organisation(ws, {
      key: 'domain:canonical.io',
      domain: 'canonical.io',
      name: 'Canonical',
    });
    await t.db.tenant(ws, (tx) =>
      aliasOrganisation(tx, { canonical: 'domain:canonical.io', alias: 'domain:acme.io' }),
    );
    const page = await t.db.tenant(ws, (tx) => backfillSinkPage(tx, sink.id));
    // The alias's row is kept for reversal, and its dissolution has gone
    // downstream; an upsert for it would render nothing and still reach the
    // far side as a blank record keyed on the alias's id.
    expect(page.deliveries.map((d) => d.subjectId)).toEqual([canonical]);
  });

  it('neither sweeps nor delivers an upsert for an organisation aliased since', async () => {
    const { ws, sink } = await fixture();
    const acme = await organisation(ws);
    await organisation(ws, { key: 'domain:canonical.io', domain: 'canonical.io' });
    // One upsert already queued, and one event not yet swept, when it is aliased.
    const [queued] = await publish(ws, 'organisation.created', payload(acme));
    await record(ws, 'organisation.updated', { ...payload(acme), changed: ['members'] });
    await t.db.tenant(ws, (tx) =>
      aliasOrganisation(tx, { canonical: 'domain:canonical.io', alias: 'domain:acme.io' }),
    );
    const swept = await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
    expect(swept.filter((row) => row.organisationId === acme && row.action === 'upsert')).toEqual(
      [],
    );
    const piece = fakePiece(() => ok());
    const outcome = await deliverSink(
      t.db,
      ws,
      queued?.deliveryId as string,
      runtime(piece.invoke),
    );
    expect(outcome.status).toBe('noop');
    expect(piece.calls).toHaveLength(0);
    const rows = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.sinkId, sink.id)),
    );
    expect(rows.find((row) => row.id === queued?.deliveryId)?.status).toBe('skipped');
  });

  it('keeps the delivery receipt and withholds the organisation name during erasure and after dissolution', async () => {
    const { ws, sink } = await fixture();
    const id = await organisation(ws);
    await publish(ws, 'organisation.created', payload(id));
    const named = await t.db.tenant(ws, (tx) => listSinkDeliveries(tx, { sinkId: sink.id }));
    expect(named.deliveries[0]).toMatchObject({
      subjectKind: 'organisation',
      organisationId: id,
      organisationName: 'Acme',
    });
    await t.db.tenant(ws, async (tx) => {
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw new Error('missing test member');
      await tx.insert(schema.organisationMembers).values({
        memberId: member.id,
        organisationId: id,
        erasurePending: true,
      });
      const held = await listSinkDeliveries(tx, { sinkId: sink.id });
      expect(held.total).toBe(named.total);
      expect(held.deliveries[0]).toMatchObject({ id: named.deliveries[0]?.id, organisationId: id });
      expect(held.deliveries[0]).not.toHaveProperty('organisationName');
      await tx
        .delete(schema.organisationMembers)
        .where(eq(schema.organisationMembers.organisationId, id));
    });
    // The row outlives the thing it was about, on purpose: the record of where
    // a copy went has to survive the copy.
    await t.db.tenant(ws, (tx) =>
      tx.delete(schema.organisations).where(eq(schema.organisations.id, id)),
    );
    const orphaned = await t.db.tenant(ws, (tx) => listSinkDeliveries(tx, { sinkId: sink.id }));
    expect(orphaned.deliveries[0]?.organisationId).toBe(id);
    expect(orphaned.deliveries[0]?.organisationName).toBeUndefined();
  });

  it('never lets a member event make an organisation sink deliver', async () => {
    const { ws, sink } = await fixture();
    const member = await t.db.tenant(ws, async (tx) => {
      const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
      return m?.id as string;
    });
    const created = await t.db.tenant(ws, (tx) =>
      enqueueSinkDeliveries(tx, {
        eventId: crypto.randomUUID(),
        topic: 'member.created',
        payload: { member_id: member },
      }),
    );
    // The mapping's key, renderer and actions are for one of the two subjects.
    expect(created).toEqual([]);
    const rows = await t.db.tenant(ws, (tx) =>
      tx
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.sinkId, sink.id)),
    );
    expect(rows[0]?.n).toBe(0);
  });
  /**
   * `sink test` takes its subject kind from the sink, just as the walk does.
   * Resolving an organisation sink's argument as a member would hand the
   * organisation renderer a person's id and risk an empty Company upsert.
   */
  it('tests an organisation sink with an organisation, and refuses a member', async () => {
    const { ws, sink } = await fixture();
    const id = await organisation(ws);
    const member = await t.db.tenant(ws, async (tx) => {
      const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
      return m?.id as string;
    });

    // A member id is not an organisation, and the refusal happens before
    // anything is sent anywhere.
    const refused = fakePiece(() => ok());
    await expect(sendSinkTest(t.db, ws, sink.id, member, runtime(refused.invoke))).rejects.toThrow(
      /no organisation/,
    );
    expect(refused.calls).toEqual([]);

    const piece = fakePiece(() => ok('7001'));
    const result = await sendSinkTest(t.db, ws, sink.id, id, runtime(piece.invoke));
    expect(result.subjectKind).toBe('organisation');
    expect(result.organisationId).toBe(id);
    expect(result.memberId).toBeUndefined();
    expect(result.status).toBe('sent');
    // One record, keyed on the organisation id, carrying the organisation's own
    // properties — never a member id, and never an empty bag.
    expect(piece.calls).toHaveLength(1);
    const input = lastInput<{
      idProperty: string;
      id: string;
      properties: Record<string, unknown>;
    }>(piece.calls);
    expect(input.idProperty).toBe('ocmgr_organisation_id');
    expect(input.id).toBe(id);
    expect(input.properties).toMatchObject({
      ocmgr_organisation_id: id,
      name: 'Acme',
      domain: 'acme.io',
      ocmgr_members: 14,
    });
    const rows = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.id, result.deliveryId)),
    );
    expect(rows[0]).toMatchObject({
      subjectKind: 'organisation',
      organisationId: id,
      memberId: null,
    });
  });

  /**
   * The default page size, walked whole.
   *
   * The keyset is proved above at a page size of two; this checks five hundred
   * against 1,001 organisations, exposing an off-by-one in the `done` test.
   */
  it('walks 1,001 organisations in three pages of five hundred', async () => {
    const { ws, sink } = await fixture();
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.organisations).values(
        Array.from({ length: 1001 }, (_, n) => ({
          key: `domain:page${n}.example`,
          kind: 'email_domain',
          name: `Page ${n}`,
          domain: `page${n}.example`,
          memberCount: 1,
        })),
      );
    });
    const pages: number[] = [];
    let cursor: string | null | undefined;
    let run: string | undefined;
    for (let guard = 0; guard < 6; guard += 1) {
      const page = await t.db.tenant(ws, (tx) =>
        backfillSinkPage(tx, sink.id, {
          ...(cursor === undefined ? {} : { cursor }),
          ...(run === undefined ? {} : { run }),
        }),
      );
      pages.push(page.subjects);
      cursor = page.cursor;
      run = page.run;
      if (page.done) break;
    }
    expect(pages).toEqual([500, 500, 1]);
    const [count] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.sinkDeliveries)
        .where(eq(schema.sinkDeliveries.sinkId, sink.id)),
    );
    expect(count?.n).toBe(1001);
  });

  /**
   * Receipt retention, the organisation half.
   *
   * `planSinkReceiptPrune` asks `alwaysReadTopic` which topic a sink reads
   * however it is configured: `organisation.dissolved` for an organisation
   * sink. Using `member.redacted` would let the boundary pass an unswept
   * dissolution, making a correction owed under ADR 0016 unreachable.
   */
  describe('receipt retention', () => {
    // One instant, read once: a helper that called `Date.now()` per use would
    // make "the boundary is the month-old event" an assertion about the
    // milliseconds between two calls.
    const MONTH_AGO = new Date(Date.now() - 31 * 86400000);

    /** The sink, aged so that a month-old event is inside its lifetime. */
    async function aged(options: { filter?: unknown } = {}) {
      const made = await fixture(options);
      await t.db.tenant(made.ws, (tx) =>
        tx
          .update(schema.sinks)
          .set({ createdAt: MONTH_AGO })
          .where(eq(schema.sinks.id, made.sink.id)),
      );
      return made;
    }

    /** An organisation event a month old, straight into the log. */
    async function old(ws: string, topic: string, data: Record<string, unknown>): Promise<void> {
      await t.db.tenant(ws, (tx) =>
        tx.insert(schema.outboundEvents).values({
          topic,
          payload: {
            specversion: 'v1',
            event_id: crypto.randomUUID(),
            workspace_id: ws,
            occurred_at: MONTH_AGO.toISOString(),
            ...data,
          } as never,
          createdAt: MONTH_AGO,
        }),
      );
    }

    it('prunes the receipt of an organisation the filter threw away', async () => {
      const { ws, sink } = await aged({
        filter: { field: 'organisation.members', op: 'gte', value: 3 },
      });
      const id = await organisation(ws, {
        key: 'domain:tiny.io',
        domain: 'tiny.io',
        name: 'Tiny',
        memberCount: 1,
      });
      await old(ws, 'organisation.created', payload(id));
      expect(
        await t.db.tenant(ws, (tx) => sweepSinkEvents(tx)),
        'one person at Tiny: consumed, and thrown away',
      ).toEqual([]);
      await t.superuser.query('update sink_event_receipts set created_at = $1 where sink_id = $2', [
        MONTH_AGO,
        sink.id,
      ]);
      expect(await pruneSinkReceipts(t.db, ws)).toBe(1);
      expect(
        await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkEventReceipts)),
      ).toHaveLength(0);
    });

    it('does not prune past a dissolution an archived sink still owes', async () => {
      /*
       * Archived is the case that reads `alwaysReadTopic` and nothing else: a
       * non-deleted sink keeps its whole topic list here, on purpose, but a
       * deleted one is down to the one topic erasure is owed on — and for this
       * subject that is `organisation.dissolved`, not `member.redacted`. With
       * the member answer the month-old dissolution below is not an event this
       * sink "has yet to consume", the boundary walks past it, and the
       * correction a Company record is owed becomes unreachable in silence.
       */
      const { ws, sink } = await aged();
      const id = await organisation(ws);
      // It has to have sent this organisation once, or there is nothing over
      // there to correct and the sink holds no copy of it.
      await publish(ws, 'organisation.created', payload(id));
      const [sent] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.sinkId, sink.id)),
      );
      const piece = fakePiece(() => ok());
      await deliverSink(t.db, ws, sent?.id as string, runtime(piece.invoke));
      await t.db.tenant(ws, (tx) => deleteSink(tx, sink.id));
      await old(ws, 'organisation.dissolved', { ...payload(id), reason: 'no_members' });

      expect(await pruneSinkReceipts(t.db, ws), 'the boundary stops at the backlog').toBe(0);
      const [row] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinks).where(eq(schema.sinks.id, sink.id)),
      );
      expect(row?.receiptsPrunedThrough?.getTime()).toBe(MONTH_AGO.getTime());
      /*
       * And the reason that matters: a dissolution is swept against a sink
       * whatever its state, because a Company record claiming a community that
       * is not there is a wrong answer an account team acts on. Retention must
       * not be the thing that makes it unreachable.
       */
      expect((await t.db.tenant(ws, (tx) => sweepSinkEvents(tx))).map((r) => r.action)).toEqual([
        'dissolve',
      ]);
    });
  });
});
