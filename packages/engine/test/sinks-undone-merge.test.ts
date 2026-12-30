/**
 * What an undone merge owes a CRM: the fields Datum wrote while two people
 * were one member, and nothing anybody typed.
 *
 * The mappings are the real ones and the CRM is a small stand-in that keeps
 * records, so each case can edit one the way somebody's staff would.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { recordEvent, setEventsIncludePersonalData } from '@ocmgr/events';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { and, asc, eq } from 'drizzle-orm';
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
import { mergeMembers } from '../src/merge-members.js';
import { recomputeProfiles } from '../src/profiles.js';
import { redactMember } from '../src/redact.js';
import { skipSinkDelivery } from '../src/sinks/delivery.js';
import { insertSinkDeliveries } from '../src/sinks/queue.js';
import { loadSink } from '../src/sinks/runtime.js';
import { readContact } from '../src/sinks/undone-merge.js';
import {
  createSink,
  deliverSink,
  type SinkRuntime,
  sweepSinkEvents,
  updateSink,
} from '../src/sinks.js';
import { splitMemberIdentity, unmergeLink } from '../src/unmerge.js';

type Values = Record<string, unknown>;
type ObservationField = (typeof schema.observations.$inferInsert)['field'];

const NAMES = {
  hubspot: {
    name: 'ocmgr_name',
    title: 'jobtitle',
    email: 'email',
    city: 'city',
    url: 'website',
    key: 'ocmgr_member_id',
  },
  salesforce: {
    name: 'LastName',
    title: 'Title',
    email: 'Email',
    city: 'MailingCity',
    url: 'OCMGR_Profile_Url__c',
    key: 'OCMGR_Member_Id__c',
  },
} as const;
type Crm = keyof typeof NAMES;

/** Keeps one record per member, and answers as the mapping's vendor does. */
function fakeCrm(crm: Crm) {
  const records = new Map<string, Values>();
  const reads: string[] = [];
  let oneContactPerAddress = false;
  let duringWrite: (() => Promise<unknown>) | undefined;
  let refuseReads: { code: number; times: number } | undefined;
  const answer = (code: number, body: unknown = {}) => ({
    ok: true as const,
    result: { status: code, body, headers: {} },
    store: {},
  });
  const write = (id: string, values: Values) => records.set(id, { ...records.get(id), ...values });
  const invoke = async (_mapping: unknown, call: { propsValue?: Values }) => {
    const props = call.propsValue ?? {};
    const path = String((props.url as { url?: string }).url);
    const query = (props.queryParams ?? {}) as Values;
    const body = (props.body as { data?: Values } | undefined)?.data ?? {};
    if (props.method === 'GET') {
      const id = path.split('/').at(-1) as string;
      const names = String(query.properties ?? query.fields).split(',');
      // Salesforce's own look at FirstName before a named PATCH is not ours.
      const ours = names[0]?.toLowerCase() === NAMES[crm].key.toLowerCase();
      if (ours) reads.push(id);
      if (ours && refuseReads && refuseReads.times-- > 0) return answer(refuseReads.code);
      // An unknown Salesforce contact reads as an empty one, so a PATCH creates it.
      const record = records.get(id) ?? (crm === 'salesforce' ? {} : undefined);
      if (!record) return answer(404, [{ errorCode: 'NOT_FOUND' }]);
      const found = Object.fromEntries(
        names.map((name) => {
          const own = Object.keys(record).find((k) => k.toLowerCase() === name.toLowerCase());
          return [own ?? name, own ? record[own] : null];
        }),
      );
      return answer(200, crm === 'hubspot' ? { id: '1', properties: found } : found);
    }
    const meanwhile = duringWrite;
    duringWrite = undefined;
    await meanwhile?.();
    if (crm === 'hubspot') {
      const input = (body.inputs as { id: string; properties: Values }[])[0] as {
        id: string;
        properties: Values;
      };
      if (path.endsWith('/update') && !records.has(input.id))
        return answer(404, { category: 'OBJECT_NOT_FOUND' });
      // An address belongs to one contact.
      const email = oneContactPerAddress && input.properties.email;
      if (email && [...records].some(([id, r]) => id !== input.id && r.email === email))
        return answer(409, { category: 'CONFLICT' });
      write(input.id, input.properties);
      return answer(200, { results: [{ id: '4207' }] });
    }
    const id = path.split('/').at(-1) as string;
    write(id, { [NAMES.salesforce.key]: id, ...body });
    return answer(200, { id: '003000000000001' });
  };
  return {
    records,
    reads,
    invoke: invoke as unknown as NonNullable<SinkRuntime['invoke']>,
    keepAddressesUnique: () => {
      oneContactPerAddress = true;
    },
    during: (work: () => Promise<unknown>) => {
      duringWrite = work;
    },
    refuse: (code: number, times: number) => {
      refuseReads = { code, times };
    },
  };
}

describe.skipIf(databaseUrl() === null)('a CRM record after an undone merge', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `sinks:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  /** Two people, wrongly one member, whose joint record the CRM already holds. */
  async function merged(
    crm: Crm,
    options: {
      personalData?: boolean;
      filter?: unknown;
      kept?: Partial<Record<ObservationField, string>>;
      undoInFlight?: boolean;
    } = {},
  ) {
    const ws = await seedWorkspace(t.system);
    const kind = `piece:${crm}`;
    const connectorFor = () => createPieceConnector(pieceMapping(kind), {}) as unknown as Connector;
    const far = fakeCrm(crm);
    const runtime = { connectorFor, invoke: far.invoke } as SinkRuntime;
    const f = await t.db.tenant(ws, async (tx) => {
      await setEventsIncludePersonalData(tx, options.personalData !== false);
      const connection = await createConnection(
        tx,
        {
          kind,
          config: { connector: kind },
          credentials: { access_token: 'x', instance_url: 'https://example.my.salesforce.com' },
        },
        connectorFor(),
      );
      const sink = await createSink(tx, {
        name: crm,
        mapping: crm,
        connectionId: connection.id,
        ...(options.filter ? { filter: { filter: options.filter } as never } : {}),
      });
      await tx
        .update(schema.sinks)
        .set({ verifiedAt: new Date() })
        .where(eq(schema.sinks.id, sink.id));
      await updateSink(tx, sink.id, { enabled: true });
      const source = await seedConnection(tx);
      const kept = await seedIdentity(tx, source, { activity: 5 });
      const other = await seedIdentity(tx, source, { activity: 1 });
      await observe(tx, source, kept.id, { name: 'Ada', ...options.kept });
      await observe(tx, source, other.id, {
        name: 'Grace',
        title: 'Rear Admiral',
        email: 'Grace@navy.example',
        location_city: 'Arlington',
        profile_url: 'https://people.example/grace',
      });
      await recomputeProfiles(tx, [kept.memberId, other.memberId]);
      const merge = await mergeMembers(tx, {
        memberId: other.memberId,
        otherMemberId: kept.memberId,
        actor: { type: 'user' },
        reason: 'thought to be one person',
      });
      expect(merge.memberId).toBe(kept.memberId);
      return { sink, source, kept, other, linkId: merge.linkId as string };
    });
    const names = NAMES[crm];
    const deliver = async (options: { last?: string; newest?: boolean } = {}) => {
      await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
      const pending = await t.db.tenant(ws, (tx) =>
        tx
          .select({ id: schema.sinkDeliveries.id, memberId: schema.sinkDeliveries.memberId })
          .from(schema.sinkDeliveries)
          .where(
            and(
              eq(schema.sinkDeliveries.sinkId, f.sink.id),
              eq(schema.sinkDeliveries.status, 'pending'),
            ),
          )
          .orderBy(asc(schema.sinkDeliveries.sequence)),
      );
      pending.sort((a, b) => +(a.memberId === options.last) - +(b.memberId === options.last));
      const results = [];
      // One delivery to a member, the way a queue with nothing waiting has it.
      const older = options.newest
        ? pending.filter((a, n) => pending.slice(n + 1).some((b) => b.memberId === a.memberId))
        : [];
      for (const { id } of older)
        await t.db.tenant(ws, (tx) => skipSinkDelivery(tx, id, 'superseded'));
      for (const { id } of pending) results.push(await deliverSink(t.db, ws, id, runtime));
      return results;
    };
    const undo = () =>
      t.db.tenant(ws, (tx) =>
        unmergeLink(tx, f.linkId, {
          by: { type: 'user' },
          allowPinned: true,
          reason: 'different people',
        }),
      );
    if (options.undoInFlight)
      far.during(async () => {
        await undo();
        await t.db.tenant(ws, (tx) => sweepSinkEvents(tx));
      });
    await deliver({ newest: options.undoInFlight === true });
    const record = () => far.records.get(f.kept.memberId) as Values;
    if (!options.undoInFlight) expect(record()).toMatchObject({ [names.title]: 'Rear Admiral' });
    if (!options.undoInFlight)
      expect(far.reads, 'no contact is read before anything is undone').toEqual([]);
    /** Any later change to somebody, as the graph announces it. */
    const touch = (memberId: string) =>
      t.db.tenant(ws, (tx) =>
        recordEvent(tx, {
          topic: 'member.updated',
          data: { member_id: memberId, changed: ['profile'] },
        }),
      );
    const memberOf = async (identityId: string) => {
      const [row] = await t.db.tenant(ws, (tx) =>
        tx
          .select({ memberId: schema.identities.memberId })
          .from(schema.identities)
          .where(eq(schema.identities.id, identityId)),
      );
      return row?.memberId as string;
    };
    const receipts = () =>
      t.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.sinkDeliveries)
          .where(eq(schema.sinkDeliveries.sinkId, f.sink.id))
          .orderBy(asc(schema.sinkDeliveries.sequence)),
      );
    return { ws, far, names, deliver, record, undo, runtime, touch, memberOf, receipts, ...f };
  }

  async function observe(
    tx: TenantTx,
    source: string,
    identityId: string,
    values: Partial<Record<ObservationField, string>>,
  ) {
    const ingestRunId = await seedIngestRun(tx, source);
    await tx.insert(schema.observations).values(
      Object.entries(values).map(([field, value]) => ({
        identityId,
        ingestRunId,
        field: field as ObservationField,
        value,
        valueNorm: value.toLowerCase(),
        verified: field === 'email',
        observedAt: new Date(),
      })),
    );
  }

  /** Links only ever change by being removed, so their times are set by hand. */
  const byHand = async (...statements: string[]) => {
    const c = await t.superuser.connect();
    try {
      await c.query('set session_replication_role = replica');
      for (const statement of statements) await c.query(statement);
    } finally {
      await c.query('set session_replication_role = default');
      c.release();
    }
  };

  const blank = (value: unknown) => value === '' || value === null || value === undefined;

  it.each(['hubspot', 'salesforce'] as const)(
    'empties what Datum sent about the other person (%s)',
    async (crm) => {
      const f = await merged(crm);
      expect(String(f.record()[f.names.email]).toLowerCase()).toBe('grace@navy.example');
      expect(f.record()[f.names.city]).toBe('Arlington');
      expect(blank(f.record()[f.names.url])).toBe(false);
      await f.undo();
      expect((await f.deliver()).every((r) => r.status === 'sent')).toBe(true);
      for (const name of [f.names.title, f.names.email, f.names.city, f.names.url])
        expect(blank(f.record()[name]), name).toBe(true);
      // The other person's own record has their details.
      expect([...f.far.records.values()].map((r) => r[f.names.title])).toContain('Rear Admiral');

      // Looked at once: whatever somebody types there now is theirs, also when
      // it is what Datum once sent, and the next change reads nothing.
      const reads = f.far.reads.length;
      const typed = {
        [f.names.title]: 'Rear Admiral',
        [f.names.email]: 'grace@navy.example',
        [f.names.city]: 'Arlington',
      };
      Object.assign(f.record(), typed);
      await f.touch(f.kept.memberId);
      expect((await f.deliver()).every((r) => r.status === 'sent')).toBe(true);
      expect(f.far.reads).toHaveLength(reads);
      expect(f.record()).toMatchObject(typed);
    },
  );

  it.each(['hubspot', 'salesforce'] as const)(
    'leaves what somebody typed over it (%s)',
    async (crm) => {
      const f = await merged(crm);
      Object.assign(f.record(), {
        [f.names.title]: 'Head of Community',
        [f.names.email]: 'ada@typed.example',
        notes: 'met at the summit',
      });
      await f.undo();
      await f.deliver();
      expect(f.record()).toMatchObject({
        [f.names.title]: 'Head of Community',
        [f.names.email]: 'ada@typed.example',
        notes: 'met at the summit',
      });
      expect(blank(f.record()[f.names.city])).toBe(true);
      // Nor is it ours if they later type what we once sent.
      const [last] = await t.db.tenant(f.ws, (tx) =>
        tx
          .select({ sent: schema.sinkDeliveries.sentFields })
          .from(schema.sinkDeliveries)
          .where(
            and(
              eq(schema.sinkDeliveries.memberId, f.kept.memberId),
              eq(schema.sinkDeliveries.status, 'sent'),
            ),
          )
          .orderBy(asc(schema.sinkDeliveries.sequence))
          .then((rows) => rows.slice(-1)),
      );
      expect(last?.sent).not.toHaveProperty(f.names.title);
    },
  );

  it('covers an account split out as well as a merge undone', async () => {
    const f = await merged('hubspot');
    await t.db.tenant(f.ws, (tx) =>
      splitMemberIdentity(tx, f.other.id, {
        by: { type: 'user' },
        allowPinned: true,
        reason: 'different people',
      }),
    );
    await f.deliver();
    expect(f.record()).toMatchObject({ jobtitle: '', email: '', city: '', website: '' });
  });

  it('says nothing about personal fields the workspace does not send', async () => {
    const f = await merged('hubspot', { personalData: false });
    Object.assign(f.record(), { email: 'grace@navy.example' });
    await f.undo();
    await f.deliver();
    expect(f.record()).toMatchObject({ jobtitle: '', email: 'grace@navy.example' });
  });

  it('sends the update without clearing when the contact cannot be read', async () => {
    const f = await merged('hubspot');
    f.far.refuse(403, 1);
    await f.undo();
    expect((await f.deliver()).every((r) => r.status === 'sent')).toBe(true);
    expect(f.record()).toMatchObject({ ocmgr_name: 'Ada', jobtitle: 'Rear Admiral' });
  });

  it('tries again when the read fails in passing', async () => {
    const f = await merged('hubspot');
    f.far.refuse(503, 1);
    await f.undo();
    const before = { ...f.record() };
    expect((await f.deliver()).map((r) => r.status)).toContain('retry_after');
    expect(f.record(), 'nothing is written until the contact has been read').toEqual(before);
    await t.db.tenant(f.ws, (tx) =>
      tx
        .update(schema.sinkDeliveries)
        .set({ nextAttemptAt: null })
        .where(eq(schema.sinkDeliveries.status, 'pending')),
    );
    await f.deliver();
    expect(f.record()).toMatchObject({ jobtitle: '', email: '', city: '', website: '' });
  });

  it('puts the details back when the two are merged again', async () => {
    const f = await merged('hubspot');
    await f.undo();
    await f.deliver();
    expect(f.record().jobtitle).toBe('');
    await t.db.tenant(f.ws, async (tx) => {
      const [account] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, f.other.id));
      await mergeMembers(tx, {
        memberId: account?.memberId as string,
        otherMemberId: f.kept.memberId,
        actor: { type: 'user' },
        reason: 'one person after all',
        overrideAssertion: true,
      });
    });
    await f.deliver();
    expect(f.record().jobtitle).toBe('Rear Admiral');
  });

  it('leaves a value that Datum knew and never sent', async () => {
    const f = await merged('hubspot', { personalData: false });
    Object.assign(f.record(), { email: 'grace@navy.example', city: 'Arlington' });
    await t.db.tenant(f.ws, (tx) => setEventsIncludePersonalData(tx, true));
    await f.undo();
    await f.deliver();
    expect(f.record()).toMatchObject({
      jobtitle: '',
      email: 'grace@navy.example',
      city: 'Arlington',
    });
  });

  it('empties what was sent when the other person has changed since', async () => {
    const f = await merged('hubspot');
    await f.undo();
    await t.db.tenant(f.ws, (tx) => observe(tx, f.source, f.other.id, { location_city: 'Boston' }));
    const grace = await f.memberOf(f.other.id);
    await t.db.tenant(f.ws, (tx) => recomputeProfiles(tx, [grace]));
    await f.deliver();
    expect(f.far.records.get(grace)).toMatchObject({ city: 'Boston' });
    expect(f.record().city).toBe('');
  });

  it.each(['hubspot', 'salesforce'] as const)(
    'cleans up after somebody the undo takes out of the audience (%s)',
    async (crm) => {
      const f = await merged(crm, {
        filter: { field: 'contact.title', op: 'contains', value: 'Admiral' },
      });
      f.record()[f.names.city] = 'Typed City';
      await f.undo();
      await f.deliver();
      for (const name of [f.names.title, f.names.email, f.names.url])
        expect(blank(f.record()[name]), name).toBe(true);
      expect(f.record()).toMatchObject({ [f.names.city]: 'Typed City', [f.names.name]: 'Ada' });

      // HubSpot gets the other person again, now that their address is free.
      await f.deliver();

      // Once: whatever changes later, nothing is sent or read, and what
      // somebody types there now stays.
      const [reads, rows] = [f.far.reads.length, (await f.receipts()).length];
      f.record()[f.names.title] = 'Typed Title';
      for (const title of ['Engineer', 'Lead', 'Director']) {
        await t.db.tenant(f.ws, (tx) => observe(tx, f.source, f.kept.id, { title }));
        await t.db.tenant(f.ws, (tx) => recomputeProfiles(tx, [f.kept.memberId]));
        await f.touch(f.kept.memberId);
        expect(await f.deliver()).toEqual([]);
      }
      expect(f.far.reads).toHaveLength(reads);
      expect(await f.receipts()).toHaveLength(rows);
      expect(f.record()[f.names.title]).toBe('Typed Title');
    },
  );

  it('leaves out of the audience a contact that is gone', async () => {
    const f = await merged('hubspot', {
      filter: { field: 'contact.title', op: 'contains', value: 'Admiral' },
    });
    f.far.records.delete(f.kept.memberId);
    await f.undo();
    expect((await f.deliver()).map((r) => r.status).sort()).toEqual(['sent', 'skipped']);
    expect(f.far.records.has(f.kept.memberId)).toBe(false);
    const reads = f.far.reads.length;
    await f.touch(f.kept.memberId);
    expect(await f.deliver()).toEqual([]);
    expect(f.far.reads).toHaveLength(reads);
  });

  const ADMIRALS = { field: 'contact.title', op: 'contains', value: 'Admiral' };

  it('replaces the other value too for somebody the undo takes out of the audience', async () => {
    const f = await merged('hubspot', { filter: ADMIRALS, kept: { location_city: 'Paris' } });
    expect(f.record().city).toBe('Arlington');
    await f.undo();
    await f.deliver();
    expect(f.record()).toMatchObject({ ocmgr_name: 'Ada', city: 'Paris', email: '' });
  });

  it('says nothing about an undone merge the contact was never sent with', async () => {
    const f = await merged('hubspot');
    await f.undo();
    await f.deliver();
    await t.db.tenant(f.ws, async (tx) => {
      await updateSink(tx, f.sink.id, { filter: { filter: ADMIRALS } as never });
      await tx.update(schema.sinks).set({ verifiedAt: new Date() });
    });
    const third = await t.db.tenant(f.ws, async (tx) => {
      const row = await seedIdentity(tx, f.source, { activity: 1 });
      await observe(tx, f.source, row.id, { name: 'Cy', company: 'Cy Ltd' });
      await recomputeProfiles(tx, [row.memberId]);
      return row;
    });
    await new Promise((done) => setTimeout(done, 200));
    const merge = await t.db.tenant(f.ws, (tx) =>
      mergeMembers(tx, {
        memberId: third.memberId,
        otherMemberId: f.kept.memberId,
        actor: { type: 'user' },
        reason: 'a second mistake',
      }),
    );
    await t.db.tenant(f.ws, async (tx) => {
      await observe(tx, f.source, f.kept.id, { title: 'Engineer', company: 'Own Ltd' });
      await unmergeLink(tx, merge.linkId as string, {
        by: { type: 'user' },
        allowPinned: true,
        reason: 'different people',
      });
      await recomputeProfiles(tx, [f.kept.memberId]);
    });
    await f.touch(f.kept.memberId);
    const before = { ...f.record() };
    const reads = f.far.reads.length;
    await f.deliver();
    expect(f.record()).toEqual(before);
    expect(f.far.reads).toHaveLength(reads);
  });

  it.each([undefined, ADMIRALS])(
    'cleans up when the undo lands while the first export is on its way (filter %o)',
    async (filter) => {
      const f = await merged('hubspot', { undoInFlight: true, ...(filter ? { filter } : {}) });
      expect(f.record(), 'what was on its way still arrived').toMatchObject({
        jobtitle: 'Rear Admiral',
      });
      await f.deliver();
      await f.deliver();
      expect(f.record()).toMatchObject({ ocmgr_name: 'Ada', jobtitle: '', email: '', city: '' });
      expect(await f.deliver(), 'and then it stops').toEqual([]);
    },
  );

  it('looks again after the permission to read was missing', async () => {
    const f = await merged('hubspot', { filter: ADMIRALS });
    f.far.refuse(403, 1);
    await f.undo();
    await f.deliver();
    expect(f.record()).toMatchObject({ jobtitle: 'Rear Admiral' });
    await f.touch(f.kept.memberId);
    await f.deliver();
    expect(f.record()).toMatchObject({ ocmgr_name: 'Ada', jobtitle: '', email: '', city: '' });
  });

  it.each([{ filter: null }, { filter: ADMIRALS }])(
    'does not send for ever when the contact may never be read ($filter)',
    async ({ filter }) => {
      const f = await merged('hubspot', { filter });
      f.far.refuse(403, Number.POSITIVE_INFINITY);
      await f.undo();
      for (let round = 0; round < 3; round++) await f.deliver();
      expect(await f.deliver()).toEqual([]);
      expect(f.record()).toMatchObject({ jobtitle: 'Rear Admiral' });
    },
  );

  it('looks again when the permission to read comes hours after the undo', async () => {
    const f = await merged('hubspot');
    await byHand(
      `update links set created_at = now() - interval '6 hours'`,
      `update sink_deliveries set created_at = now() - interval '5 hours',
        sent_at = now() - interval '5 hours'`,
    );
    await f.undo();
    await byHand(`update links set removed_at = now() - interval '3 hours'
      where removed_at is not null`);
    f.far.refuse(403, 1);
    await f.touch(f.kept.memberId);
    await f.deliver({ newest: true });
    expect(f.record()).toMatchObject({ ocmgr_name: 'Ada', jobtitle: 'Rear Admiral' });
    await f.touch(f.kept.memberId);
    await f.deliver();
    expect(f.record()).toMatchObject({ jobtitle: '', email: '', city: '' });
  });

  it('looks again after HubSpot refused the clean-up of somebody outside the audience', async () => {
    const f = await merged('hubspot', { filter: ADMIRALS, kept: { email: 'ada@example.com' } });
    f.far.keepAddressesUnique();
    // Datum had put the other person's address there, so Ada's own is new to it.
    f.far.records.set('someone-else', { email: 'ada@example.com' });
    f.record().email = 'grace@navy.example';
    await f.undo();
    await f.deliver();
    const refused = (await f.receipts()).some((row) => row.status === 'skipped');
    expect(refused).toBe(true);
    expect(f.record()).toMatchObject({ jobtitle: 'Rear Admiral' });
    f.far.records.delete('someone-else');
    await f.touch(f.kept.memberId);
    await f.deliver();
    expect(f.record()).toMatchObject({ ocmgr_name: 'Ada', jobtitle: '', city: '' });
  });

  it.each([{ filter: null }, { filter: ADMIRALS }])(
    'waits for a field that may not be sent for now ($filter)',
    async ({ filter }) => {
      const f = await merged('hubspot', { filter });
      const personal = (on: boolean) =>
        t.db.tenant(f.ws, (tx) => setEventsIncludePersonalData(tx, on));
      await personal(false);
      await f.undo();
      await f.deliver();
      expect(f.record()).toMatchObject({ jobtitle: '', city: 'Arlington' });
      f.record().jobtitle = 'Rear Admiral';
      await f.touch(f.kept.memberId);
      await f.deliver();
      expect(f.far.reads, 'nothing it may look at is left').toHaveLength(1);
      await personal(true);
      await f.touch(f.kept.memberId);
      await f.deliver();
      expect(f.record()).toMatchObject({ email: '', city: '', jobtitle: 'Rear Admiral' });
      const reads = f.far.reads.length;
      await f.touch(f.kept.memberId);
      await f.deliver();
      expect(f.far.reads).toHaveLength(reads);
    },
  );

  it('does not follow a refresh with a full update when the contact may never be read', async () => {
    const f = await merged('hubspot');
    f.far.refuse(403, Number.POSITIVE_INFINITY);
    await f.undo();
    await f.deliver();
    await byHand(
      `update links set created_at = created_at - interval '3 days',
        removed_at = removed_at - interval '3 days'`,
      `update sink_deliveries set created_at = created_at - interval '3 days',
        sent_at = sent_at - interval '3 days',
        sent_fields = case when sent_fields #> '{~open,since}' is null then sent_fields
          else jsonb_set(sent_fields, '{~open,since}',
            to_jsonb((sent_fields #>> '{~open,since}')::timestamptz - interval '3 days')) end`,
    );
    // Something for the refresh to say.
    await byHand(`update sink_deliveries
      set sent_fields = sent_fields || '{"ocmgr_activity_90d": 0}' where sent_fields <> '{}'`);
    f.record().ocmgr_name = 'Ada, as staff call them';
    await t.db.tenant(f.ws, (tx) =>
      insertSinkDeliveries(tx, [
        {
          sinkId: f.sink.id,
          eventId: randomUUID(),
          subjectKind: 'member',
          subjectId: f.kept.memberId,
          memberId: f.kept.memberId,
          action: 'upsert',
          activityRefresh: true,
        },
      ]),
    );
    expect(await f.deliver()).toMatchObject([{ status: 'sent' }]);
    expect(await f.deliver()).toEqual([]);
    expect(f.record().ocmgr_name).toBe('Ada, as staff call them');
  });

  it('leaves alone a field that was the person’s own since the undo', async () => {
    const f = await merged('hubspot');
    const title = async (value?: string) => {
      const { rowCount } = await t.superuser.query(
        `update member_profiles set attrs = attrs - 'title' || $2::jsonb where member_id = $1`,
        [f.kept.memberId, JSON.stringify(value ? { title: value } : {})],
      );
      expect(rowCount).toBe(1);
      await f.touch(f.kept.memberId);
      await f.deliver();
    };
    await t.db.tenant(f.ws, (tx) => setEventsIncludePersonalData(tx, false));
    await f.undo();
    await f.deliver();
    expect(f.record().jobtitle).toBe('');
    await title('Countess');
    expect(f.record().jobtitle).toBe('Countess');
    await title();
    expect(f.record().jobtitle).toBe('Countess');
    await t.db.tenant(f.ws, (tx) => setEventsIncludePersonalData(tx, true));
    await f.touch(f.kept.memberId);
    await f.deliver();
    expect(f.record()).toMatchObject({ jobtitle: 'Countess', email: '', city: '' });
  });

  it('settles without waiting for the vault, which an erasure takes first', async () => {
    const f = await merged('hubspot');
    let release = () => {};
    let holding: Promise<unknown> | undefined;
    f.far.during(async () => {
      await new Promise<void>((held) => {
        holding = t.db.tenant(f.ws, async (tx) => {
          await lockVault(tx, 'exclusive');
          held();
          await new Promise<void>((done) => {
            release = done;
          });
        });
      });
    });
    await f.touch(f.kept.memberId);
    const sent = f.deliver();
    const first = await Promise.race([
      sent,
      new Promise((done) => setTimeout(() => done('still waiting'), 5_000)),
    ]);
    release();
    await holding;
    expect(first).toMatchObject([{ status: 'sent' }]);
    await sent;
  });

  it('looks when the only whole delivery was an activity refresh', async () => {
    const f = await merged('hubspot');
    await t.db.tenant(f.ws, (tx) =>
      tx.update(schema.sinkDeliveries).set({ activityRefresh: true }),
    );
    await f.undo();
    await f.deliver();
    expect(f.record()).toMatchObject({ jobtitle: '', email: '', city: '', website: '' });
  });

  it('sends the other person again once their address is free', async () => {
    const f = await merged('hubspot');
    f.far.keepAddressesUnique();
    await f.undo();
    const grace = await f.memberOf(f.other.id);
    const statuses = (await f.deliver({ last: f.kept.memberId })).map((r) => r.status);
    expect(statuses, 'their own update is refused first').toContain('skipped');
    expect(f.far.records.has(grace)).toBe(false);
    await f.deliver();
    expect(String(f.far.records.get(grace)?.email).toLowerCase()).toBe('grace@navy.example');
  });

  it('sends the other person again when their address made way for another', async () => {
    const f = await merged('hubspot', { kept: { email: 'ada@own.example' } });
    f.far.keepAddressesUnique();
    expect(String(f.record().email).toLowerCase()).toBe('grace@navy.example');
    await f.undo();
    await f.deliver({ last: f.kept.memberId });
    await f.deliver();
    expect(f.record().email).toBe('ada@own.example');
    const grace = f.far.records.get(await f.memberOf(f.other.id));
    expect(String(grace?.email).toLowerCase()).toBe('grace@navy.example');
  });

  it('keeps no personal value in the log, and no digest after an erasure', async () => {
    const f = await merged('hubspot');
    const held = async () =>
      (await f.receipts())
        .filter((row) => row.memberId === f.kept.memberId)
        .map((row) => JSON.stringify(row.sentFields))
        .join();
    expect(await held()).toContain('~sent');
    expect(await held()).not.toMatch(/navy|Arlington|people\.example/i);
    await f.undo();
    await redactMember(t.db, f.ws, { memberId: await f.memberOf(f.other.id), reason: 'asked' });
    await t.db.tenant(f.ws, (tx) => sweepSinkEvents(tx));
    expect(await held()).not.toMatch(/~sent|Rear Admiral/);
    await f.deliver();
    expect(f.record()).toMatchObject({ ocmgr_name: 'Ada', jobtitle: '', email: '', city: '' });
  });

  it('knows a date that Salesforce stored without its milliseconds', async () => {
    const f = await merged('salesforce');
    const field = {
      to: 'OCMGR_First_Seen__c',
      write: null,
      kind: 'time' as const,
      sent: '2026-03-04T05:06:07.891Z',
    };
    const held = async (value: string) =>
      t.db.tenant(f.ws, async (tx) =>
        readContact(tx, await loadSink(tx, f.sink.id, f.runtime), f.kept.memberId, [field], {
          status: 'ok',
          code: 200,
          response: { body: { OCMGR_Member_Id__c: f.kept.memberId, OCMGR_First_Seen__c: value } },
        } as never),
      );
    expect(await held('2026-03-04T05:06:07.000+0000')).toEqual({ ours: [field], theirs: [] });
    expect(await held('2026-03-04T05:06:08.000+0000')).toEqual({ ours: [], theirs: [field] });
  });
});
