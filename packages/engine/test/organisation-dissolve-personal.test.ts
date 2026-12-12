/**
 * The dissolution of a one-person organisation blanks what can name its
 * person (ADR 0031's amendment), at both personal-data settings.
 *
 * With `events_include_personal_data` on, a vanity `ada-lovelace.com` is sent
 * to an organisation sink as "Ada Lovelace". When Ada is erased the
 * organisation dissolves, and a dissolution that only cleared the key would
 * leave her name and domain on a record nothing can reach again. So:
 *
 * 1. Every organisation upsert records the community headcount it rendered
 *    (`sink_deliveries.organisation_headcount`).
 * 2. A dissolve whose last sent upsert with anybody in it had at most one
 *    person also blanks the name, domain, key and GitHub login, and clears the
 *    earlier rows' recorded properties; a company that had two people when it
 *    was sent keeps them. A tagged organisation sent at zero is judged by the
 *    send before.
 * 3. A row sent before the column existed falls back to its recorded headcount.
 * 4. With personal data off a one-person organisation was never sent, so there
 *    is no name to blank, and a company still dissolves narrowly.
 *
 * The warehouse mappings null the matching columns; their recorded samples are
 * checked in the catalogue, and one is checked here through `sinkProperties`.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { ORGANISATION_IDENTITY_KEYS, setEventsIncludePersonalData } from '@ocmgr/events';
import {
  createPieceConnector,
  ORGANISATION_PERSONAL_SINK_FIELDS,
  pieceMapping,
  sinkMappingById,
} from '@ocmgr/pieces-host';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { rebuildOrganisations, tagOrganisation, untagOrganisation } from '../src/organisations.js';
import { redactMember } from '../src/redact.js';
import { sinkProperties } from '../src/sinks/runtime.js';
import {
  createSink,
  deliverSink,
  type SinkRuntime,
  sweepSinkEvents,
  updateSink,
} from '../src/sinks.js';

/** One member with a verified corporate address, so the domain derivation finds them. */
async function seedAt(tx: TenantTx, connectionId: string, runId: string, address: string) {
  const identity = await seedIdentity(tx, connectionId);
  await tx.insert(schema.observations).values({
    identityId: identity.id,
    ingestRunId: runId,
    field: 'email',
    value: address,
    valueNorm: address.toLowerCase(),
    verified: true,
    observedAt: new Date(),
  });
  return identity;
}

describe.skipIf(databaseUrl() === null)('dissolving a one-person organisation', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `orgdissolve:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  const hubspot = pieceMapping('hubspot');
  const connectorFor = () => createPieceConnector(hubspot, {}) as unknown as Connector;
  const runtime = {
    connectorFor,
    invoke: (async () => ({
      ok: true,
      result: { status: 200, body: { results: [{ id: '9001' }] } },
      store: {},
    })) as unknown as NonNullable<SinkRuntime['invoke']>,
  } satisfies SinkRuntime;

  /** Deliver one row, returning the properties it handed the piece. */
  async function deliver(ws: string, deliveryId: string) {
    let properties: Record<string, unknown> | undefined;
    const outcome = await deliverSink(t.db, ws, deliveryId, runtime, {
      onProperties: (p) => {
        properties = p;
      },
    });
    return { outcome, properties };
  }

  const idOf = async (tx: TenantTx, key: string) => {
    const [row] = await tx
      .select({ id: schema.organisations.id })
      .from(schema.organisations)
      .where(eq(schema.organisations.key, key));
    return row?.id as string;
  };

  /**
   * An enabled `hubspot-companies` sink; Ada alone at her vanity domain and
   * Ann and Bob at Acme; their upserts delivered.
   */
  async function world(personal: boolean) {
    const ws = await seedWorkspace(t.system);
    const hub = await t.db.tenant(ws, async (tx) => {
      if (personal) await setEventsIncludePersonalData(tx, true);
      return createConnection(
        tx,
        {
          kind: 'piece:hubspot',
          config: { connector: 'piece:hubspot' },
          credentials: { access_token: 'ht-test' },
        },
        connectorFor(),
      );
    });
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(tx, {
        name: 'Accounts → HubSpot',
        mapping: 'hubspot-companies',
        connectionId: hub.id,
      }),
    );
    await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.sinks)
        .set({ verifiedAt: new Date() })
        .where(eq(schema.sinks.id, sink.id));
      await updateSink(tx, sink.id, { enabled: true });
    });
    const seeded = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const runId = await seedIngestRun(tx, connection);
      const ada = await seedAt(tx, connection, runId, 'ada@ada-lovelace.com');
      const ann = await seedAt(tx, connection, runId, 'ann@acme.io');
      const bob = await seedAt(tx, connection, runId, 'bob@acme.io');
      await rebuildOrganisations(tx);
      return {
        people: { ada: ada.memberId, ann: ann.memberId, bob: bob.memberId },
        vanity: await idOf(tx, 'domain:ada-lovelace.com'),
        acme: await idOf(tx, 'domain:acme.io'),
      };
    });
    const swept = await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
    const upsert = (id: string) =>
      swept.find((row) => row.subjectId === id && row.action === 'upsert')?.deliveryId as string;
    const vanityUpsert = await deliver(ws, upsert(seeded.vanity));
    const acmeUpsert = await deliver(ws, upsert(seeded.acme));
    return { ws, sink, ...seeded, upsert, vanityUpsert, acmeUpsert };
  }

  /** Erase people, let the organisations they were the whole of dissolve, and sweep. */
  async function erase(ws: string, memberIds: readonly string[]) {
    for (const memberId of memberIds) await redactMember(t.db, ws, { memberId, reason: 'erasure' });
    await t.db.tenant(ws, (tx) => rebuildOrganisations(tx));
    return (await t.db.tenant(ws, (tx) => sweepSinkEvents(tx))).filter(
      (row) => row.action === 'dissolve',
    );
  }

  const rowsFor = (ws: string, sinkId: string, organisationId: string) =>
    t.db.tenant(ws, (tx) =>
      tx
        .select({
          action: schema.sinkDeliveries.action,
          status: schema.sinkDeliveries.status,
          headcount: schema.sinkDeliveries.organisationHeadcount,
          sentFields: schema.sinkDeliveries.sentFields,
        })
        .from(schema.sinkDeliveries)
        .where(
          and(
            eq(schema.sinkDeliveries.sinkId, sinkId),
            eq(schema.sinkDeliveries.organisationId, organisationId),
          ),
        )
        .orderBy(schema.sinkDeliveries.sequence),
    );

  it('blanks the name and domain of a one-person organisation with personal data on', async () => {
    const w = await world(true);
    expect(w.vanityUpsert.outcome.status).toBe('sent');
    expect(w.vanityUpsert.properties).toMatchObject({
      domain: 'ada-lovelace.com',
      ocmgr_key: 'domain:ada-lovelace.com',
    });
    const [upserted] = await rowsFor(w.ws, w.sink.id, w.vanity);
    expect(upserted?.headcount, 'the headcount the upsert wrote').toBe(1);
    expect((await rowsFor(w.ws, w.sink.id, w.acme))[0]?.headcount).toBe(2);

    const dissolves = await erase(w.ws, [w.people.ada]);
    const vanity = dissolves.find((row) => row.subjectId === w.vanity);
    expect(vanity, 'the vanity organisation dissolves').toBeDefined();
    // The connection may stay disconnected indefinitely. Local erasure
    // commits with the cleanup obligation, before a vendor call is possible.
    const queued = await rowsFor(w.ws, w.sink.id, w.vanity);
    expect(queued[0]?.sentFields).toEqual({});
    expect(queued.at(-1)?.status).toBe('pending');
    expect(JSON.stringify(queued)).not.toContain('ada-lovelace');
    const { outcome, properties } = await deliver(w.ws, vanity?.deliveryId as string);
    expect(outcome.status).toBe('sent');
    expect(properties).toEqual({
      ocmgr_organisation_id: '',
      ocmgr_members: 0,
      name: '',
      domain: '',
      ocmgr_key: '',
      ocmgr_github: '',
    });

    // Nor does our own log of what went there keep her name.
    const rows = await rowsFor(w.ws, w.sink.id, w.vanity);
    expect(rows.map((row) => row.action)).toEqual(['upsert', 'dissolve']);
    expect(rows[0]?.sentFields).toEqual({});
    expect(JSON.stringify(rows)).not.toContain('ada-lovelace');
  });

  it('keeps history scrubbed when the earlier upsert finishes after dissolution is queued', async () => {
    const w = await world(true);
    const [pending] = await t.db.tenant(w.ws, (tx) =>
      tx
        .insert(schema.sinkDeliveries)
        .values({
          sinkId: w.sink.id,
          eventId: randomUUID(),
          subjectKind: 'organisation',
          organisationId: w.vanity,
          action: 'upsert',
        })
        .returning({ id: schema.sinkDeliveries.id }),
    );
    if (!pending) throw new Error('Missing fixture delivery');
    let queued = false;
    const result = await deliverSink(t.db, w.ws, pending.id, {
      ...runtime,
      invoke: async (...args) => {
        if (!queued) {
          const rows = await erase(w.ws, [w.people.ada]);
          queued = rows.some((row) => row.subjectId === w.vanity);
          expect(queued).toBe(true);
        }
        return runtime.invoke(...args);
      },
    });
    expect(result.status).toBe('sent');
    expect(queued).toBe(true);
    const history = await rowsFor(w.ws, w.sink.id, w.vanity);
    expect(history.map((row) => row.sentFields)).toEqual([{}, {}, {}]);
    expect(history.at(-1)?.status).toBe('pending');
  });

  it('dissolves a company that had two people narrowly, at both settings', async () => {
    for (const personal of [false, true]) {
      const w = await world(personal);
      expect(w.acmeUpsert.outcome.status).toBe('sent');
      const dissolves = await erase(w.ws, [w.people.ann, w.people.bob]);
      const acme = dissolves.find((row) => row.subjectId === w.acme);
      expect(acme, `acme dissolves (personal data ${personal})`).toBeDefined();
      const { outcome, properties } = await deliver(w.ws, acme?.deliveryId as string);
      expect(outcome.status).toBe('sent');
      expect(properties, `personal data ${personal}`).toEqual({
        ocmgr_organisation_id: '',
        ocmgr_members: 0,
      });
      const rows = await rowsFor(w.ws, w.sink.id, w.acme);
      expect(rows[0]?.sentFields, 'the company record is untouched').toMatchObject({
        name: 'Acme',
        domain: 'acme.io',
      });
    }
  });

  it('never sent a one-person organisation with personal data off, so has no name to blank', async () => {
    const w = await world(false);
    expect(w.vanityUpsert.outcome.status).toBe('skipped');
    const [skipped] = await rowsFor(w.ws, w.sink.id, w.vanity);
    expect(skipped?.status).toBe('skipped');
    expect(skipped?.headcount, 'a withheld upsert records nothing').toBeNull();
    /*
     * The local skip spent an attempt, which the dissolve selection reads as a
     * copy that may exist, so a dissolve is still made. It is the narrow one:
     * nothing personal was ever sent, so there is nothing to blank.
     */
    const dissolves = await erase(w.ws, [w.people.ada]);
    const vanity = dissolves.find((row) => row.subjectId === w.vanity);
    if (vanity !== undefined) {
      const { properties } = await deliver(w.ws, vanity.deliveryId);
      expect(properties).toEqual({ ocmgr_organisation_id: '', ocmgr_members: 0 });
    }
  });

  it('judges a tagged organisation sent at zero by the send before', async () => {
    const w = await world(true);
    await t.db.tenant(w.ws, async (tx) => {
      await tagOrganisation(tx, { organisation: w.vanity, tag: 'customer' });
      await tagOrganisation(tx, { organisation: w.acme, tag: 'customer' });
    });
    // Tagged, so nobody being left there takes each to zero rather than
    // dissolving it, and the zero is upserted.
    for (const memberId of [w.people.ada, w.people.ann, w.people.bob])
      await redactMember(t.db, w.ws, { memberId, reason: 'erasure' });
    await t.db.tenant(w.ws, (tx) => rebuildOrganisations(tx));
    const zeroed = await t.db.tenant(w.ws, (tx) => sweepSinkEvents(tx));
    expect(zeroed.filter((row) => row.action === 'dissolve')).toEqual([]);
    for (const row of zeroed.filter((r) => r.action === 'upsert'))
      await deliver(w.ws, row.deliveryId);
    for (const id of [w.vanity, w.acme])
      expect((await rowsFor(w.ws, w.sink.id, id)).at(-1)?.headcount).toBe(0);

    // A tagged, empty organisation can be backfilled repeatedly. The older
    // nonzero send still determines which identity fields the dissolve clears.
    await t.db.tenant(w.ws, (tx) =>
      tx.execute(sql`
      insert into sink_deliveries (sink_id, event_id, subject_kind, organisation_id, action,
        status, organisation_headcount)
      select ${w.sink.id}::uuid, gen_random_uuid(), 'organisation', o.id, 'upsert', 'sent', 0
      from (values (${w.vanity}::uuid), (${w.acme}::uuid)) o(id), generate_series(1, 105)
    `),
    );
    await t.db.tenant(w.ws, async (tx) => {
      await untagOrganisation(tx, { organisation: w.vanity, tag: 'customer' });
      await untagOrganisation(tx, { organisation: w.acme, tag: 'customer' });
      await rebuildOrganisations(tx);
    });
    const dissolves = (await t.db.tenant(w.ws, (tx) => sweepSinkEvents(tx))).filter(
      (row) => row.action === 'dissolve',
    );
    const of = async (id: string) =>
      (await deliver(w.ws, dissolves.find((row) => row.subjectId === id)?.deliveryId as string))
        .properties;
    // Ada's was last sent with one person in it: blanked.
    expect(await of(w.vanity)).toMatchObject({ name: '', domain: '', ocmgr_key: '' });
    // Acme's with two: a zero says nothing about whose name it is.
    expect(await of(w.acme)).toEqual({ ocmgr_organisation_id: '', ocmgr_members: 0 });
  });

  it('keeps a personal attempt through an uncertain retry until a positive upsert succeeds', async () => {
    const w = await world(true);
    const [retry] = await t.db.tenant(w.ws, (tx) =>
      tx
        .insert(schema.sinkDeliveries)
        .values({
          sinkId: w.sink.id,
          eventId: randomUUID(),
          subjectKind: 'organisation',
          organisationId: w.acme,
          action: 'upsert',
          attempts: 1,
          organisationHeadcount: 1,
        })
        .returning({ id: schema.sinkDeliveries.id }),
    );
    if (!retry) throw new Error('Missing fixture delivery');
    const uncertain = await deliverSink(t.db, w.ws, retry.id, {
      ...runtime,
      invoke: async () => {
        throw new Error('fixture: no vendor response');
      },
    });
    expect(uncertain.status).toBe('retry_after');
    expect((await rowsFor(w.ws, w.sink.id, w.acme)).at(-1)?.headcount).toBe(1);
    const confirmed = await deliverSink(t.db, w.ws, retry.id, {
      ...runtime,
      now: () => new Date(Date.now() + 86_400_000),
    });
    expect(confirmed.status).toBe('sent');
    expect((await rowsFor(w.ws, w.sink.id, w.acme)).at(-1)?.headcount).toBe(2);
  });

  it('reads the recorded headcount for an upsert sent before the column existed', async () => {
    const w = await world(true);
    await t.db.tenant(w.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ organisationHeadcount: null })
        .where(eq(schema.sinkDeliveries.sinkId, w.sink.id)),
    );
    const [legacy] = await rowsFor(w.ws, w.sink.id, w.vanity);
    expect(legacy?.sentFields).toMatchObject({ ocmgr_members: 1, domain: 'ada-lovelace.com' });
    const dissolves = await erase(w.ws, [w.people.ada]);
    expect((await rowsFor(w.ws, w.sink.id, w.vanity))[0]?.sentFields).toEqual({
      ocmgr_members: 1,
    });
    const vanity = dissolves.find((row) => row.subjectId === w.vanity);
    const { properties } = await deliver(w.ws, vanity?.deliveryId as string);
    expect(properties).toMatchObject({ name: '', domain: '', ocmgr_key: '' });
  });

  it('nulls the matching warehouse columns and keeps the row’s id', async () => {
    const mapping = sinkMappingById('postgres-organisations');
    const id = '018f0000-0000-7000-8000-0000000000a1';
    const ws = await seedWorkspace(t.system);
    const loaded = { sink: { fields: [] } as never, mapping };
    const [narrow, personal] = await t.db.tenant(ws, async (tx) => [
      (await sinkProperties(tx, loaded, id, 'dissolve', { version: 'e1' })).properties,
      (
        await sinkProperties(tx, loaded, id, 'dissolve', {
          version: 'e1',
          personalOrganisation: true,
        })
      ).properties,
    ]);
    expect(narrow).toEqual({ organisation_id: id, members: 0, version: 'e1', dissolved: true });
    expect(personal).toEqual({
      ...narrow,
      organisation_key: null,
      name: null,
      domain: null,
      github_login: null,
    });
    // The same four keys an `organisation.*` event withholds.
    expect([...ORGANISATION_PERSONAL_SINK_FIELDS].sort()).toEqual(
      [...ORGANISATION_IDENTITY_KEYS].sort(),
    );
  });
});
