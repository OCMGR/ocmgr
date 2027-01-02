import { randomUUID } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import { recordEvent, setEventsIncludePersonalData } from '@ocmgr/events';
import { createPieceConnector, pieceMapping, sinkMappingById } from '@ocmgr/pieces-host';
import { eq, type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { tagMember } from '../src/labels.js';
import { aliasOrganisation } from '../src/organisation-aliases.js';
import {
  createSink,
  previewSinkBackfill,
  recoverSinkDeliveries,
  SendToSinkInput,
  sendToSink,
  sinkProperties,
} from '../src/sinks.js';

const actor = { type: 'user' as const, id: 'admin-a' };
describe.skipIf(databaseUrl() === null)('selected sink sends', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  async function fixture(organisation = false) {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        { kind: 'piece:s3', config: { connector: 'piece:s3', bucket: 'send-test' } },
        createPieceConnector(pieceMapping('piece:s3'), {}) as never,
      ),
    );
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(tx, {
        name: 'Selected records',
        mapping: organisation ? 's3-organisations' : 's3',
        connectionId: connection.id,
      }),
    );
    const ids = await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.sinks)
        .set({ enabled: true, verifiedAt: new Date() })
        .where(eq(schema.sinks.id, sink.id));
      const people = await tx
        .insert(schema.members)
        .values([{}, {}])
        .returning({ id: schema.members.id });
      if (!organisation) return people.map((row) => row.id);
      // The reference-resolution fixtures intentionally send one-person companies.
      await setEventsIncludePersonalData(tx, true);
      const orgs = await tx
        .insert(schema.organisations)
        .values([
          {
            key: 'domain:acme.io',
            kind: 'email_domain',
            name: 'Acme',
            domain: 'acme.io',
            memberCount: 1,
          },
          {
            key: 'github:acme',
            kind: 'github_org',
            name: 'Acme GitHub',
            githubLogin: 'acme',
            memberCount: 1,
          },
        ])
        .returning({ id: schema.organisations.id });
      await tx.insert(schema.organisationMembers).values(
        orgs.map((org, i) => ({
          organisationId: org.id,
          memberId: people[i]?.id as string,
        })),
      );
      return orgs.map((row) => row.id);
    });
    const input = {
      sink: sink.id,
      ...(organisation ? { organisation_ids: ids } : { member_ids: ids }),
      confirm: true,
    };
    return { ws, sink, ids, input };
  }
  it('validates the bounded, exclusive selection', () => {
    for (const selection of [
      {},
      { member_ids: [] },
      { member_ids: ['bad'] },
      { member_ids: Array.from({ length: 501 }, () => randomUUID()) },
      { member_ids: [randomUUID()], organisation_ids: ['domain:acme.io'] },
    ]) {
      expect(SendToSinkInput.safeParse({ sink: 'test', ...selection }).success).toBe(false);
    }
  });
  it('plans without writes, requires confirmation, queues once and records the admin', async () => {
    const { ws, sink, ids, input } = await fixture();
    const run = (value: typeof input & { dry_run?: boolean; idempotency_key?: string }) =>
      t.db.tenant(ws, (tx) => sendToSink(tx, value, actor));
    const before = await t.db.tenant(ws, (tx) => tx.select().from(schema.auditEvents));
    expect(
      await run({ ...input, confirm: false, dry_run: true, idempotency_key: 'plan' }),
    ).toMatchObject({
      sink: sink.id,
      queued: 0,
      deliveryIds: [],
      plan: { name: sink.name, count: 2, ids },
    });
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.toolIdempotency))).toHaveLength(0);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.auditEvents))).toHaveLength(
      before.length,
    );
    await expect(run({ ...input, confirm: false })).rejects.toMatchObject({ code: 'USAGE' });
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkDeliveries))).toHaveLength(0);
    const first = await run({ ...input, idempotency_key: 'selection' });
    expect(first.queued).toBe(2);
    expect(
      await run({ ...input, member_ids: [ids[0] as string], idempotency_key: 'selection' }),
    ).toMatchObject({
      deliveryIds: first.deliveryIds,
      queued: 2,
      replayed: true,
      input_differed: true,
    });
    expect(await t.db.tenant(ws, (tx) => recoverSinkDeliveries(tx))).toHaveLength(0);
    const pending = await t.db.tenant(ws, (tx) =>
      recoverSinkDeliveries(tx, 200, new Date(Date.now() + 31_000)),
    );
    expect(pending.map((row) => row.id).sort()).toEqual([...first.deliveryIds].sort());
    const audit = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'sink.send_requested')),
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorId: actor.id, subjects: { sinkId: sink.id } });
    // The unique delivery index remains a backstop after the 30-day receipt expires.
    await t.db.tenant(ws, (tx) =>
      tx.update(schema.toolIdempotency).set({ expiresAt: new Date(0) }),
    );
    expect(await run({ ...input, idempotency_key: 'selection' })).toMatchObject({
      queued: 0,
      deliveryIds: [],
    });
    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkDeliveries));
    expect(rows).toHaveLength(2);
    expect(
      rows.every((row) => row.idempotencyKey?.length === 64 && row.idempotencyKey !== 'selection'),
    ).toBe(true);
    // Nullable keys allow separate deliberate sends, with no one-minute cooldown.
    expect((await run(input)).queued).toBe(2);
    expect((await run(input)).queued).toBe(2);
  });
  it('serializes concurrent retries, scopes principals and derives event workflow keys', async () => {
    const { ws, input, ids } = await fixture();
    const event = await t.db.tenant(ws, (tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: ids[0] as string, sources: ['github'] },
      }),
    );
    const value = { ...input, event_id: event.id };
    const run = (who = actor, extra = {}) =>
      t.db.tenant(ws, (tx) => sendToSink(tx, { ...value, ...extra }, who));
    const results = await Promise.all([run(), run()]);
    expect(results[0]?.deliveryIds).toEqual(results[1]?.deliveryIds);
    expect(results.filter((r) => r.replayed)).toHaveLength(1);
    expect((await run({ ...actor, id: 'admin-b' })).replayed).toBe(false);
    expect((await run(actor, { idempotency_key: 'another-workflow' })).replayed).toBe(false);
    await expect(run(actor, { event_id: randomUUID() })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.outboundEvents)
        .set({ redactedAt: new Date() })
        .where(eq(schema.outboundEvents.id, event.id)),
    );
    await expect(run()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  it('refuses unavailable sinks, wrong subjects and cross-tenant references atomically', async () => {
    const { ws, sink, input, ids } = await fixture();
    const other = await fixture();
    const run = (value: Parameters<typeof sendToSink>[1]) =>
      t.db.tenant(ws, (tx) => sendToSink(tx, value, actor));
    await expect(
      run({ sink: sink.id, organisation_ids: ['domain:acme.io'], confirm: true }),
    ).rejects.toMatchObject({ code: 'USAGE' });
    await expect(run({ ...input, sink: other.sink.id })).rejects.toThrow();
    await expect(
      run({ ...input, member_ids: [...ids, other.ids[0] as string] }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkDeliveries))).toHaveLength(0);
    await t.db.tenant(ws, (tx) =>
      tx.update(schema.sinks).set({ verifiedAt: null }).where(eq(schema.sinks.id, sink.id)),
    );
    await expect(run(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.sinks)
        .set({ verifiedAt: new Date(), enabled: false })
        .where(eq(schema.sinks.id, sink.id)),
    );
    await expect(run(input)).rejects.toMatchObject({ code: 'CONFLICT' });
  });
  it('skips erased or filtered people and uses the live personal-data gate', async () => {
    const { ws, sink, input, ids } = await fixture();
    await t.db.tenant(ws, async (tx) => {
      await tx
        .insert(schema.auditEvents)
        .values({ actorType: 'user', action: 'member.redacted', subjects: { memberId: ids[0] } });
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId: ids[1] as string, attrs: { name: 'Ada', email: ['ada@acme.io'] } });
    });
    const result = await t.db.tenant(ws, (tx) =>
      sendToSink(
        tx,
        { ...input, member_ids: [ids[0] as string, ids[1] as string, ids[1] as string] },
        actor,
      ),
    );
    expect(result.queued).toBe(1);
    expect(result.skipped).toHaveLength(2);
    const properties = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx.select().from(schema.sinks).where(eq(schema.sinks.id, sink.id));
      if (!row) throw new Error('Missing test sink');
      const loaded = { sink: row, mapping: sinkMappingById('s3') };
      return {
        closed: await sinkProperties(tx, loaded, ids[1] as string, 'upsert'),
        open: await sinkProperties(tx, loaded, ids[1] as string, 'upsert', {
          includePersonalData: true,
        }),
      };
    });
    expect(properties.closed.properties.email).toBeUndefined();
    expect(properties.open.properties.email).toBe('ada@acme.io');
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.sinks)
        .set({ filter: { filter: { field: 'contact.name', op: 'is', value: 'Nobody' } } })
        .where(eq(schema.sinks.id, sink.id)),
    );
    expect((await t.db.tenant(ws, (tx) => sendToSink(tx, input, actor))).queued).toBe(0);
  });
  it('counts and queues only organisations the personal-data setting permits', async () => {
    const { ws, ids, sink, input } = await fixture(true);
    await t.db.tenant(ws, async (tx) => {
      await setEventsIncludePersonalData(tx, false);
      const [peer] = await tx.insert(schema.members).values({}).returning();
      if (!peer || !ids[0]) throw new Error('Missing fixture member or company');
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: ids[0], memberId: peer.id });
      // The materialised headcount still says one. The renderer checks live membership.
      expect((await previewSinkBackfill(tx, sink.id)).groups).toBe(1);
      const dry = await sendToSink(tx, { ...input, dry_run: true }, actor);
      expect(dry.plan).toMatchObject({ count: 1, ids: [ids[0]] });
      expect(dry.skipped.map((r) => r.id)).toEqual([ids[1]]);
      const result = await sendToSink(tx, input, actor);
      expect(result.queued).toBe(1);
      expect(result.skipped).toEqual(dry.skipped);
      await tagMember(tx, { memberId: peer.id, tag: 'team', actor });
      expect((await previewSinkBackfill(tx, sink.id)).groups).toBe(0);
      await setEventsIncludePersonalData(tx, true);
      expect((await previewSinkBackfill(tx, sink.id)).groups).toBe(2);
    });
  });
  it('skips a company whose only member is staff', async () => {
    const { ws, ids, input } = await fixture(true);
    await t.db.tenant(ws, async (tx) => {
      const [membership] = await tx
        .select()
        .from(schema.organisationMembers)
        .where(eq(schema.organisationMembers.organisationId, ids[0] as string));
      await tagMember(tx, { memberId: membership?.memberId as string, tag: 'team', actor });
    });
    const result = await t.db.tenant(ws, (tx) =>
      sendToSink(tx, { ...input, organisation_ids: ['domain:Acme.io', ids[1] as string] }, actor),
    );
    expect(result.queued).toBe(1);
    expect(result.skipped).toEqual([expect.objectContaining({ id: ids[0] })]);
  });
  it('resolves organisation ids, keys and aliases, deduplicating canonical subjects', async () => {
    const { ws, sink, ids } = await fixture(true);
    await t.db.tenant(ws, (tx) =>
      aliasOrganisation(tx, { alias: 'github:acme', canonical: 'domain:acme.io', actor }),
    );
    const result = await t.db.tenant(ws, (tx) =>
      sendToSink(
        tx,
        {
          sink: sink.name,
          organisation_ids: [ids[0] as string, 'domain:Acme.io', 'github:acme'],
          confirm: true,
          idempotency_key: 'org',
        },
        actor,
      ),
    );
    expect(result.queued).toBe(1);
    expect(result.skipped).toEqual([
      { id: ids[0], reason: 'duplicate subject' },
      { id: ids[0], reason: 'duplicate subject' },
    ]);
    const [receipt] = await t.db.tenant(ws, (tx) => tx.select().from(schema.toolIdempotency));
    expect(receipt?.result?.skipped).toEqual(result.skipped);
    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkDeliveries));
    expect(rows.find((row) => row.id === result.deliveryIds[0])).toMatchObject({
      organisationId: ids[0],
      memberId: null,
      action: 'upsert',
    });
    expect(
      (
        await t.db.tenant(ws, (tx) =>
          tx.execute(
            sql`select indexdef from pg_indexes where indexname = 'sink_deliveries_sink_subject_idempotency_key'`,
          ),
        )
      ).rows,
    ).toHaveLength(1);
  });
  it.each(['keys', 'ids', 'mixed'] as const)(
    'resolves 500 %s through bounded indexed lookups',
    async (mode) => {
      const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
      const { ws, sink } = await fixture(true);
      const selected = await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`insert into organisations(key, kind, name, domain, member_count)
          select 'domain:company-' || n || '.example', 'email_domain', 'Company ' || n,
            'company-' || n || '.example', 1
          from generate_series(1, ${benchmark ? 20_000 : 500}) n`);
        const rows = (
          await tx.execute<{ id: string; key: string }>(sql`
          select id, key from organisations where key like 'domain:company-%' order by key limit 500
        `)
        ).rows;
        const [member] = await tx.insert(schema.members).values({}).returning();
        if (!member) throw new Error('Missing fixture member');
        await tx.insert(schema.organisationMembers).values(
          rows.map((row) => ({
            organisationId: row.id,
            memberId: member.id,
          })),
        );
        // Live aliases need not retain a derived organisation row. Removed
        // aliases must not redirect the canonical keys selected alongside them.
        await tx.insert(schema.organisationAliases).values(
          rows.flatMap((row, i) => [
            { aliasKey: `github:alias-${i}`, canonicalKey: row.key },
            { aliasKey: row.key, canonicalKey: 'domain:acme.io', removedAt: new Date() },
          ]),
        );
        return rows;
      });
      // Statistics maintenance uses the fixture owner; the measured query runs
      // through db.tenant with the production role and RLS, as the send does.
      await t.superuser.query('analyze organisations');
      await t.superuser.query('analyze organisation_aliases');
      const refs = selected.map((row, i) =>
        mode === 'ids'
          ? row.id.toUpperCase()
          : mode === 'mixed' && i % 3 === 0
            ? row.id
            : mode === 'mixed' && i % 3 === 1
              ? ` github:ALIAS-${i} `
              : ` ${row.key.toUpperCase()} `,
      );
      let measured = 0;
      await t.db.tenant(ws, async (tx) => {
        const proxy = new Proxy(tx, {
          get(target, key, receiver) {
            if (key !== 'execute') return Reflect.get(target, key, receiver);
            return async (q: SQLWrapper) => {
              const statement = new PgDialect().sqlToQuery(q.getSQL()).sql;
              if (statement.includes('select r.ref, o.id')) {
                measured++;
                if (benchmark) {
                  interface Plan {
                    'Actual Rows': number;
                    'Actual Loops': number;
                    'Rows Removed by Filter'?: number;
                    'Rows Removed by Join Filter'?: number;
                    'Shared Hit Blocks': number;
                    'Shared Read Blocks': number;
                    Plans?: Plan[];
                  }
                  const work = (p: Plan): number =>
                    (p['Actual Rows'] +
                      (p['Rows Removed by Filter'] ?? 0) +
                      (p['Rows Removed by Join Filter'] ?? 0)) *
                      p['Actual Loops'] +
                    (p.Plans ?? []).reduce((n, child) => n + work(child), 0);
                  const result = await target.execute<{
                    'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[];
                  }>(sql`explain (analyze, buffers, format json) ${q.getSQL()}`);
                  const plan = result.rows[0]?.['QUERY PLAN'][0];
                  if (!plan) throw new Error('Missing selected-send resolution plan');
                  console.info('selected sink resolution', {
                    mode,
                    work: work(plan.Plan),
                    ms: plan['Execution Time'],
                    buffers: plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks'],
                  });
                  // Count work at every plan node, including rows passed from
                  // a scan into a hash. Allow both batched hash joins and
                  // indexed probes, but not a graph scan per reference.
                  expect(work(plan.Plan)).toBeLessThan(200_000);
                  expect(
                    plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks'],
                  ).toBeLessThan(30_000);
                }
                expect(statement).not.toContain('id::text');
              }
              return target.execute(q as never);
            };
          },
        }) as TenantTx;
        const result = await sendToSink(
          proxy,
          {
            sink: sink.id,
            organisation_ids: refs,
            dry_run: true,
          },
          actor,
        );
        expect(result.plan?.ids).toEqual(selected.map((row) => row.id));
        expect(result.plan?.count).toBe(500);
        expect(result.skipped).toEqual([]);
      });
      expect(measured).toBe(1);
    },
  );
});
