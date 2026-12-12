/**
 * A one-person organisation's name, at both personal-data settings (ADR 0017's
 * and ADR 0031's amendments).
 *
 * Derivation turns any non-freemail domain into an organisation, so a vanity
 * `ada-lovelace.com` becomes "Ada Lovelace", and its domain is half of one
 * person's address. With `events_include_personal_data` off:
 *
 * 1. `organisation.created` and `organisation.updated` for an organisation with
 *    at most one person in the community carry `organisation_id` and no key,
 *    name, domain or GitHub login — and carry them again once a second person
 *    is there. Staff do not count towards the second person.
 * 2. `organisation.dissolved` never carries them: nobody is left in it.
 * 3. An organisation sink does not render such an organisation, and its
 *    delivery is a skip that says why, rather than a blank Company.
 * 4. `recordEvents` refuses an `organisation.*` event that skipped the gate.
 *
 * With it on, every one of those carries the name.
 */
import { randomBytes } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { listEvents, recordEvents, setEventsIncludePersonalData } from '@ocmgr/events';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq, sql } from 'drizzle-orm';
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
import { tagMember } from '../src/labels.js';
import { rebuildOrganisations } from '../src/organisations.js';
import { redactMember } from '../src/redact.js';
import {
  createSink,
  deliverSink,
  type SinkRuntime,
  sweepSinkEvents,
  updateSink,
} from '../src/sinks.js';
import { renderOrganisationSubjects } from '../src/sinks-render.js';
import { observeGithubMembership } from './github-membership-fixture.js';

interface Recorded {
  topic: string;
  payload: Record<string, unknown>;
}

/** Everything `organisation.*` recorded since the last call. */
function watcher(tx: TenantTx) {
  const seen = new Set<string>();
  return async (): Promise<Recorded[]> => {
    const rows = await tx.execute<{ id: string; topic: string; payload: Record<string, unknown> }>(
      sql`select id, topic, payload from outbound_events where topic like 'organisation.%'`,
    );
    return rows.rows
      .filter((row) => !seen.has(row.id) && seen.add(row.id))
      .map((row) => ({ topic: row.topic, payload: row.payload }));
  };
}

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

const byKey = (rows: readonly Recorded[], topic: string, domain: string) =>
  rows.find(
    (row) =>
      row.topic === topic &&
      (row.payload.domain === domain || row.payload.organisation_id === domain),
  );

const IDENTITY = ['key', 'name', 'domain', 'github_login'];

describe.skipIf(databaseUrl() === null)('one-person organisation names', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `orgprivacy:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  const idOf = async (tx: TenantTx, key: string) => {
    const [row] = await tx
      .select({ id: schema.organisations.id })
      .from(schema.organisations)
      .where(eq(schema.organisations.key, key));
    return row?.id as string;
  };

  it('announces a one-person organisation by id alone with personal data off, and names it once a second person is there', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const since = watcher(tx);
      const connection = await seedConnection(tx);
      const runId = await seedIngestRun(tx, connection);
      await seedAt(tx, connection, runId, 'ada@ada-lovelace.com');
      await seedAt(tx, connection, runId, 'ann@acme.io');
      await seedAt(tx, connection, runId, 'bob@acme.io');
      // One person and one of the workspace's own staff: still one person.
      await seedAt(tx, connection, runId, 'dan@solo.dev');
      const cat = await seedAt(tx, connection, runId, 'cat@solo.dev');
      await tagMember(tx, { memberId: cat.memberId, tag: 'team' });
      await rebuildOrganisations(tx);

      const created = (await since()).filter((row) => row.topic === 'organisation.created');
      const vanity = await idOf(tx, 'domain:ada-lovelace.com');
      const solo = await idOf(tx, 'domain:solo.dev');
      for (const id of [vanity, solo]) {
        const row = created.find((r) => r.payload.organisation_id === id);
        expect(row, 'still announced').toBeDefined();
        for (const key of IDENTITY) expect(row?.payload, key).not.toHaveProperty(key);
        expect(row?.payload.kind).toBe('email_domain');
      }
      // A company with two people in the community is a fact about a company.
      expect(byKey(created, 'organisation.created', 'acme.io')?.payload).toMatchObject({
        key: 'domain:acme.io',
        name: 'Acme',
        domain: 'acme.io',
      });

      // A second person at the vanity domain: the headcount moved, and the
      // update that says so names it, because it is no longer one person's.
      await seedAt(tx, connection, runId, 'charles@ada-lovelace.com');
      await rebuildOrganisations(tx);
      const updated = (await since()).find(
        (row) => row.topic === 'organisation.updated' && row.payload.organisation_id === vanity,
      );
      expect(updated?.payload).toMatchObject({
        key: 'domain:ada-lovelace.com',
        domain: 'ada-lovelace.com',
        members: 2,
      });
      expect(updated?.payload.name).toBeTypeOf('string');
    });
  });

  it('never names a dissolved organisation with personal data off, and does with it on', async () => {
    for (const personal of [false, true]) {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        if (personal) await setEventsIncludePersonalData(tx, true);
        const since = watcher(tx);
        // The GitHub derivation, because it is the one a test can take away.
        const connection = await seedConnection(tx);
        await tx
          .update(schema.connections)
          .set({ config: { org: 'ada-labs' } })
          .where(eq(schema.connections.id, connection));
        await seedIdentity(tx, connection);
        await observeGithubMembership(tx, connection);
        await rebuildOrganisations(tx);
        const [created] = await since();
        expect(created?.topic).toBe('organisation.created');
        expect(created?.payload.key).toBe(personal ? 'github:ada-labs' : undefined);
        expect(created?.payload.github_login).toBe(personal ? 'ada-labs' : undefined);

        await tx
          .update(schema.connections)
          .set({ config: {} })
          .where(eq(schema.connections.id, connection));
        await rebuildOrganisations(tx);
        const dissolved = (await since()).find((row) => row.topic === 'organisation.dissolved');
        expect(dissolved?.payload.organisation_id).toBe(created?.payload.organisation_id);
        expect(dissolved?.payload.reason).toBe('no_members');
        if (personal) expect(dissolved?.payload.key).toBe('github:ada-labs');
        else for (const key of IDENTITY) expect(dissolved?.payload).not.toHaveProperty(key);
      });
    }
  });

  it('names a one-person organisation in its events with personal data on', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await setEventsIncludePersonalData(tx, true);
      const since = watcher(tx);
      const connection = await seedConnection(tx);
      const runId = await seedIngestRun(tx, connection);
      await seedAt(tx, connection, runId, 'ada@ada-lovelace.com');
      await rebuildOrganisations(tx);
      const [created] = await since();
      expect(created?.payload).toMatchObject({
        key: 'domain:ada-lovelace.com',
        domain: 'ada-lovelace.com',
      });
      expect(created?.payload.name).toBeTypeOf('string');
    });
  });

  it('clears the sole member’s legacy and new snapshots and still emits the dissolution', async () => {
    const ws = await seedWorkspace(t.system);
    const { memberId, solo, shared } = await t.db.tenant(ws, async (tx) => {
      await setEventsIncludePersonalData(tx, true);
      const connection = await seedConnection(tx);
      const run = await seedIngestRun(tx, connection);
      const { memberId } = await seedAt(tx, connection, run, 'solo@vanity.example');
      await seedAt(tx, connection, run, 'first@shared.example');
      await seedAt(tx, connection, run, 'second@shared.example');
      await rebuildOrganisations(tx);
      return {
        memberId,
        solo: await idOf(tx, 'domain:vanity.example'),
        shared: await idOf(tx, 'domain:shared.example'),
      };
    });
    // A pre-upgrade snapshot has no private member attribution.
    await t.superuser.query(
      "update outbound_events set organisation_subject_member_id = null where workspace_id = $1 and payload->>'organisation_id' = $2",
      [ws, solo],
    );
    await redactMember(t.db, ws, { memberId, reason: 'test erasure' });
    const events = await t.db.tenant(ws, (tx) => watcher(tx)());
    const personal = events.filter((row) => row.payload.organisation_id === solo);
    expect(personal.map((row) => row.topic)).toEqual(
      expect.arrayContaining(['organisation.created', 'organisation.dissolved']),
    );
    for (const row of personal)
      for (const key of IDENTITY) expect(row.payload).not.toHaveProperty(key);
    expect(events.find((row) => row.payload.organisation_id === shared)?.payload.domain).toBe(
      'shared.example',
    );
  });

  it('attributes an already dissolved organisation without exposing the member to subscribers', async () => {
    const ws = await seedWorkspace(t.system);
    const { memberId, organisationId } = await t.db.tenant(ws, async (tx) => {
      await setEventsIncludePersonalData(tx, true);
      const connection = await seedConnection(tx);
      await tx
        .update(schema.connections)
        .set({ config: { org: 'personal-labs' } })
        .where(eq(schema.connections.id, connection));
      const { memberId } = await seedIdentity(tx, connection);
      await observeGithubMembership(tx, connection);
      await rebuildOrganisations(tx);
      const organisationId = await idOf(tx, 'github:personal-labs');
      await tx
        .update(schema.connections)
        .set({ config: {} })
        .where(eq(schema.connections.id, connection));
      await rebuildOrganisations(tx);
      const events = await watcher(tx)();
      expect(
        events.find((row) => row.topic === 'organisation.dissolved')?.payload.github_login,
      ).toBe('personal-labs');
      for (const row of events) expect(JSON.stringify(row.payload)).not.toContain(memberId);
      return { memberId, organisationId };
    });
    const page = await t.db.tenant(ws, (tx) => listEvents(tx, {}));
    const publicRows = page.events.filter((row) => row.payload.organisation_id === organisationId);
    expect(publicRows).toHaveLength(2);
    expect(JSON.stringify(publicRows)).not.toContain(memberId);
    await redactMember(t.db, ws, { memberId, reason: 'test erasure' });
    const events = (await t.db.tenant(ws, (tx) => watcher(tx)())).filter(
      (row) => row.payload.organisation_id === organisationId,
    );
    expect(events).toHaveLength(2);
    const attributed = await t.db.tenant(ws, (tx) =>
      tx.execute(sql`
      select id from outbound_events where payload->>'organisation_id' = ${organisationId}
        and organisation_subject_member_id is not null`),
    );
    expect(attributed.rows).toEqual([]);
    for (const row of events)
      for (const key of IDENTITY) expect(row.payload).not.toHaveProperty(key);
  });

  it('refuses an organisation event recorded without the gate', async () => {
    const ws = await seedWorkspace(t.system);
    await expect(
      t.db.tenant(ws, (tx) =>
        recordEvents(tx, [
          {
            topic: 'organisation.created',
            data: {
              organisation_id: crypto.randomUUID(),
              key: 'domain:ada-lovelace.com',
              kind: 'email_domain',
              name: 'Ada Lovelace',
              domain: 'ada-lovelace.com',
              github_login: null,
            },
          },
        ]),
      ),
    ).rejects.toThrow(/recordOrganisationEvents/);
  });

  describe('an organisation sink', () => {
    const hubspot = pieceMapping('hubspot');
    const connectorFor = () => createPieceConnector(hubspot, {}) as unknown as Connector;
    const sent: unknown[] = [];
    const invoke = (async (_mapping: unknown, invocation: { propsValue?: unknown }) => {
      sent.push(invocation.propsValue);
      return { ok: true, result: { status: 200, body: { results: [{ id: '9001' }] } }, store: {} };
    }) as unknown as NonNullable<SinkRuntime['invoke']>;
    const runtime = { connectorFor, invoke } as SinkRuntime;

    /**
     * A workspace with an enabled `hubspot-companies` sink, then Ada alone at
     * her vanity domain and two people at Acme, and the deliveries their
     * creation implies.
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
      const ids = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const runId = await seedIngestRun(tx, connection);
        const solo = await seedAt(tx, connection, runId, 'ada@ada-lovelace.com');
        await seedAt(tx, connection, runId, 'ann@acme.io');
        await seedAt(tx, connection, runId, 'bob@acme.io');
        await rebuildOrganisations(tx);
        return {
          solo: solo.memberId,
          vanity: await idOf(tx, 'domain:ada-lovelace.com'),
          acme: await idOf(tx, 'domain:acme.io'),
        };
      });
      const swept = await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
      const delivery = (id: string) =>
        swept.find((row) => row.subjectId === id && row.action === 'upsert')?.deliveryId as string;
      return { ws, sink, ...ids, delivery };
    }

    it('waits for a confirmed erasure to rebuild a queued company before sending', async () => {
      const w = await world(true);
      sent.length = 0;
      await redactMember(
        {
          ...t.db,
          redactor: async (workspaceId, run) => {
            const result = await t.db.redactor(workspaceId, run);
            expect(await deliverSink(t.db, w.ws, w.delivery(w.vanity), runtime)).toMatchObject({
              status: 'retry_after',
            });
            expect(sent).toEqual([]);
            expect((await deliverSink(t.db, w.ws, w.delivery(w.acme), runtime)).status).toBe(
              'sent',
            );
            return result;
          },
        },
        w.ws,
        { memberId: w.solo, reason: 'test erasure' },
      );
      expect((await deliverSink(t.db, w.ws, w.delivery(w.vanity), runtime)).status).toBe('noop');
      expect(JSON.stringify(sent)).not.toContain('ada-lovelace.com');
    });

    it('does not render a one-person organisation with personal data off', async () => {
      const off = await world(false);
      const withheld = new Set<string>();
      const subjects = await t.db.tenant(off.ws, (tx) =>
        renderOrganisationSubjects(tx, [off.vanity, off.acme], { withheld }),
      );
      expect([...subjects.keys()]).toEqual([off.acme]);
      expect(subjects.get(off.acme)).toMatchObject({ name: 'Acme', domain: 'acme.io', members: 2 });
      expect([...withheld]).toEqual([off.vanity]);

      const on = await world(true);
      const rendered = await t.db.tenant(on.ws, (tx) =>
        renderOrganisationSubjects(tx, [on.vanity, on.acme]),
      );
      expect(rendered.get(on.vanity)).toMatchObject({
        key: 'domain:ada-lovelace.com',
        domain: 'ada-lovelace.com',
        members: 1,
      });
    });

    it('skips the delivery and says why, rather than writing a blank Company', async () => {
      for (const personal of [false, true]) {
        const w = await world(personal);
        expect(w.delivery(w.vanity), 'an upsert for the vanity organisation').toBeDefined();
        sent.length = 0;
        const outcome = await deliverSink(t.db, w.ws, w.delivery(w.vanity), runtime);
        if (personal) {
          expect(outcome.status).toBe('sent');
          expect(JSON.stringify(sent)).toContain('ada-lovelace.com');
        } else {
          expect(outcome.status).toBe('skipped');
          expect((outcome as { reason: string }).reason).toMatch(/^personal_organisation: /);
          expect(sent).toEqual([]);
          const [row] = await t.db.tenant(w.ws, (tx) =>
            tx
              .select({ status: schema.sinkDeliveries.status })
              .from(schema.sinkDeliveries)
              .where(eq(schema.sinkDeliveries.id, w.delivery(w.vanity))),
          );
          expect(row?.status).toBe('skipped');
        }
        expect((await deliverSink(t.db, w.ws, w.delivery(w.acme), runtime)).status).toBe('sent');
      }
    });
  });
});
