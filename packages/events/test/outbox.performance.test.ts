import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { recordEvent } from '../src/log.js';
import { mcpLiveEventId, mcpTenantId } from '../src/mcp-tenant.js';
import { listOutbox, OutboxQuery, outboxStatement, triggerCounts } from '../src/outbox.js';

import { publishTracked } from '../src/outbox-publish.js';
import { expireOutbox, syncOutboxPage } from '../src/outbox-sync.js';
import type { EventsClient } from '../src/outpost.js';

const owner = { principal: 'user:owner', client: '', owner: true, human: true, operator: false };

const memberNames = async (ids: string[]) => new Map(ids.map((id) => [id, id]));

const perf = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
describe.skipIf(databaseUrl() === null)('Outbox', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('shows native sink writes during outages and never treats a matched publication as an acknowledgement', async () => {
    const workspace = await seedWorkspace(t.system);
    const scope = { workspace, agents: [], memberNames, reader: owner };
    const sink = randomUUID(),
      event = randomUUID(),
      member = randomUUID();
    const connection = await t.db.tenant(workspace, (tx) => seedConnection(tx));
    await t.superuser.query(
      `insert into sinks(id,workspace_id,name,kind,mapping,connection_id) values ($1,$2,'Contacts','crm','hubspot',$3)`,
      [sink, workspace, connection],
    );
    await t.superuser.query('insert into members(id,workspace_id) values($1,$2)', [
      member,
      workspace,
    ]);
    await t.superuser.query(
      `insert into sink_deliveries(workspace_id,sink_id,event_id,member_id,status,sent_at,attempts) values ($1,$2,$3,$4,'sent',now(),1)`,
      [workspace, sink, event, member],
    );
    const read = () => t.db.tenant(workspace, (tx) => listOutbox(tx, { eventId: event }, scope));
    expect((await read()).deliveries).toMatchObject([
      { channel: 'sink', status: 'saved', destinationId: sink },
    ]);
    const client = {
      publish: async () => ({ destinationIds: ['webhook', 'webhook'], duplicate: false }),
    } as unknown as EventsClient;
    await publishTracked(
      (fn) => t.db.tenant(workspace, fn),
      client,
      workspace,
      async () => ({
        id: event,
        topic: 'member.created',
        workspaceId: workspace,
        data: {},
        occurredAt: new Date(),
        createdAt: new Date().toISOString(),
      }),
    );
    const counts = await t.db.tenant(workspace, (tx) =>
      triggerCounts(tx, [event, randomUUID()], []),
    );
    expect([...counts]).toEqual([[event, 2]]);
    expect((await read()).deliveries).toMatchObject([
      { channel: 'destination', status: 'waiting', attempts: 0 },
      { channel: 'sink', status: 'saved' },
    ]);
  });
  it('distinguishes sink holds from scheduled retries in receipts and attention filters', async () => {
    const workspace = await seedWorkspace(t.system);
    const scope = { workspace, agents: [], reader: owner };
    const sink = randomUUID();
    const member = randomUUID();
    const connection = await t.db.tenant(workspace, (tx) => seedConnection(tx));
    await t.superuser.query(
      `insert into sinks(id,workspace_id,name,kind,mapping,connection_id) values ($1,$2,'Contacts','crm','hubspot',$3)`,
      [sink, workspace, connection],
    );
    await t.superuser.query('insert into members(id,workspace_id) values($1,$2)', [
      member,
      workspace,
    ]);
    const retry = new Date(Date.now() + 60000).toISOString();
    await t.superuser.query(
      `insert into sink_deliveries(workspace_id,sink_id,event_id,member_id,status,next_attempt_at,last_error) values
       ($1,$2,$3,$4,'pending','9999-12-31T00:00:00Z','The sink connection changed; run sink verify again.'),
       ($1,$2,$5,$4,'pending',$6,'Vendor busy')`,
      [workspace, sink, randomUUID(), member, randomUUID(), retry],
    );
    for (const filter of [
      { status: 'held' },
      { attention: 'delivery' },
      { attention: 'any' },
      { status: 'attention' },
    ] as const) {
      const page = await t.db.tenant(workspace, (tx) => listOutbox(tx, filter, scope));
      expect(page.deliveries).toMatchObject([{ status: 'held', nextAttemptAt: null }]);
    }
    const waiting = await t.db.tenant(workspace, (tx) =>
      listOutbox(tx, { status: 'waiting' }, scope),
    );
    expect(waiting.deliveries).toMatchObject([{ status: 'waiting', nextAttemptAt: retry }]);
  });
  it('groups successes across pages, isolates subscriptions and never exposes a callback body', async () => {
    const workspace = await seedWorkspace(t.system);
    const tenant = mcpTenantId(workspace, 'user:one');
    const event = randomUUID();
    const destination = 'sub_one';
    const now = new Date();
    const attempt = {
      eventId: mcpLiveEventId(workspace, event, tenant, destination),
      destinationId: destination,
      time: now.toISOString(),
      manual: false,
      attemptNumber: 2,
      topic: null,
    };
    const client = {
      attempts: async (_: string, { cursor }: { cursor?: string }) =>
        cursor
          ? {
              attempts: [
                {
                  ...attempt,
                  id: 'a',
                  attemptNumber: 1,
                  time: new Date(now.getTime() - 2000).toISOString(),
                  status: 'failed',
                  code: '500',
                },
              ],
            }
          : {
              attempts: [
                { ...attempt, id: 'b', status: 'success', code: '202', response: 'sensitive' },
              ],
              nextCursor: 'more',
            },
    } as unknown as EventsClient;
    const scope = { workspace, agents: [{ tenant, destination }], memberNames, reader: owner };
    const read = () => t.db.tenant(workspace, (tx) => listOutbox(tx, {}, scope));
    expect(await syncOutboxPage(t.db, client, workspace, tenant, now)).toBe(true);
    expect((await read()).remoteThrough).toBeNull();
    expect(await syncOutboxPage(t.db, client, workspace, tenant, now)).toBe(false);
    const result = await read();
    expect(result.deliveries).toEqual([
      expect.objectContaining({
        eventId: event,
        status: 'received',
        code: '202',
        attemptId: 'b',
        attempts: 2,
        channel: 'agent',
      }),
    ]);
    // The older failed attempt arrived on the second page.
    expect(Date.parse(result.deliveries[0]?.createdAt ?? '')).toBe(now.getTime() - 2000);
    expect(JSON.stringify(result)).not.toContain('sensitive');
    for (const agents of [
      [],
      [{ tenant, destination: 'sub_else' }],
      [{ tenant: 'other', destination }],
    ]) {
      expect(
        (await t.db.tenant(workspace, (tx) => listOutbox(tx, {}, { ...scope, agents }))).deliveries,
      ).toEqual([]);
    }
    const other = await seedWorkspace(t.system);
    expect((await t.db.tenant(other, (tx) => listOutbox(tx, {}, scope))).deliveries).toEqual([]);
    await expireOutbox(t.db);
    expect((await read()).deliveries).toHaveLength(1);
    await t.superuser.query(
      "update outbox_deliveries set first_at=now()-interval '15 days' where workspace_id=$1",
      [workspace],
    );
    await expireOutbox(t.db);
    expect(
      (
        await t.superuser.query('select id from outbox_deliveries where workspace_id=$1', [
          workspace,
        ])
      ).rows,
    ).toEqual([]);
  });
  it('repairs native and Common Room topics independently when the publication receipt is missing', async () => {
    const workspace = await seedWorkspace(t.system);
    const { id } = await t.db.tenant(workspace, (tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: randomUUID(), sources: ['github'] },
      }),
    );
    const now = new Date();
    const client = {
      attempts: async () => ({
        attempts: [id, `${id}.commonroom`].map((eventId) => ({
          id: randomUUID(),
          eventId,
          destinationId: 'webhook',
          status: 'success',
          code: '200',
          attemptNumber: 1,
          manual: false,
          time: now.toISOString(),
          topic: null,
        })),
      }),
    } as unknown as EventsClient;
    await syncOutboxPage(t.db, client, workspace, workspace, now);
    for (const [topic, eventId] of [
      ['member.created', id],
      ['commonroom.contact', `${id}.commonroom`],
    ] as const) {
      const page = await t.db.tenant(workspace, (tx) =>
        listOutbox(tx, { topic }, { workspace, agents: [], reader: owner }),
      );
      expect(page.deliveries.map((row) => row.eventId)).toEqual([eventId]);
    }
  });

  it('keeps the full precision of both ends of an implicit seven-day window', async () => {
    const workspace = await seedWorkspace(t.system);
    const scope = { workspace, agents: [], reader: owner };
    await t.db.tenant(workspace, async (tx) => {
      await tx.execute(sql`
        insert into outbox_deliveries(tenant,destination_id,event_key,transport_id,first_at,last_at,state)
        select ${workspace}, 'des_date', label, label, stamp, stamp, 'received'
        from (values
          ('before', '2024-01-01T00:00:00.123456Z'::timestamptz),
          ('first', '2024-01-01T00:00:00.123457Z'::timestamptz),
          ('last', '2024-01-08T00:00:00.123456Z'::timestamptz),
          ('after', '2024-01-08T00:00:00.123457Z'::timestamptz)
        ) rows(label, stamp)
      `);
      const until = '2024-01-08T01:00:00.1234561+01:00';
      const page = await listOutbox(tx, { until }, scope);
      expect(page.deliveries.map((d) => d.eventId)).toEqual(['last', 'first']);
      for (const row of page.deliveries) expect(row.updatedAt).toBe(row.createdAt);
    });
  });
  it('refuses unknown filters and unbounded windows, and reads older history with until alone', async () => {
    expect(OutboxQuery.safeParse({ destination: 'typo' }).success).toBe(false);
    const since = '2026-01-01T00:00:00.000001Z';
    expect(
      OutboxQuery.safeParse({ since, until: '2026-02-01T01:00:00.00000100000+01:00' }).success,
    ).toBe(true);
    expect(OutboxQuery.safeParse({ since, until: '2026-02-01T00:00:00.000002Z' }).success).toBe(
      false,
    );
    const day = 86400000;
    const old = (days: number) => new Date(Date.now() - days * day).toISOString();
    expect(OutboxQuery.safeParse({ since: old(40) }).success).toBe(false);
    expect(OutboxQuery.safeParse({ since: old(40), until: old(10) }).success).toBe(true);
    expect(OutboxQuery.safeParse({ since: old(30) }).success).toBe(true);
    const workspace = await seedWorkspace(t.system);
    const scope = { workspace, agents: [], webhookReports: true, reader: owner };
    await t.superuser.query(
      `insert into outbox_deliveries(workspace_id,tenant,destination_id,event_key,transport_id,first_at,last_at,state)
 values ($1::uuid,$1::uuid::text,'des_old','old','old',now()-interval '10 days',now()-interval '10 days','received')`,
      [workspace],
    );
    const read = (query: Parameters<typeof listOutbox>[1]) =>
      t.db.tenant(workspace, (tx) => listOutbox(tx, query, scope));
    expect((await read({})).deliveries).toEqual([]);
    expect((await read({ until: old(9) })).deliveries).toMatchObject([{ eventId: 'old' }]);
  });
  it.skipIf(!perf)(
    'filters sparse failed runs without reading half a million transitions',
    async () => {
      const workspace = await seedWorkspace(t.system);
      const scope = { workspace, agents: [], webhookReports: true, reader: owner };
      vi.stubEnv('OCMGR_WORKFLOWS', 'on');
      try {
        await t.superuser.query(
          `insert into outbox_deliveries(workspace_id,tenant,destination_id,event_key,transport_id,first_at,last_at,state)
      select $1::uuid,$1::uuid::text,'dest_'||(n%10),n::text,n::text,now()-n*interval '1 second',now(),'received' from generate_series(1,100000)n`,
          [workspace],
        );
        await t.superuser.query(
          `insert into workflow_dispatches(workspace_id,tenant,destination_id,event_key,transport_id,definition_id,latest_run,state)
      select workspace_id,tenant,destination_id,event_key,transport_id,gen_random_uuid(),gen_random_uuid(),case when event_key::int%1000=0 then 'failed' else 'completed' end from outbox_deliveries where workspace_id=$1`,
          [workspace],
        );
        await t.superuser.query(
          `insert into workflow_runs(workspace_id,id,dispatch_id,principal,execution_key,state,sequence)
      select workspace_id,latest_run,id,'workspace','initial',state,5 from workflow_dispatches where workspace_id=$1`,
          [workspace],
        );
        await t.superuser.query(
          `insert into workflow_steps(workspace_id,run_id,source,update_id,sequence,digest)
    select workspace_id,latest_run,'reported',n::text,n,'fixture' from workflow_dispatches cross join generate_series(1,5)n where workspace_id=$1`,
          [workspace],
        );
        await t.superuser.query('analyze workflow_dispatches; analyze outbox_deliveries');
        const first = await t.db.tenant(workspace, (tx) =>
          listOutbox(tx, { workflow: 'failed', limit: 50 }, scope),
        );
        expect(first.deliveries).toHaveLength(50);
        for (const filters of [{}, { cursor: first.nextCursor }, { destinationId: 'dest_0' }]) {
          const query = outboxStatement({ ...filters, workflow: 'failed', limit: 50 }, scope);
          if (!query) throw Error('Missing workflow query');
          const result = await t.db.tenant(workspace, (tx) =>
            tx.execute<{ 'QUERY PLAN': { Plan: Record<string, number> }[] }>(
              sql`explain(analyze,buffers,format json) ${query}`,
            ),
          );
          const plan = result.rows[0]?.['QUERY PLAN'][0]?.Plan;
          expect(JSON.stringify(plan)).not.toContain('workflow_steps');
          expect(JSON.stringify(plan)).toContain('workflow_states');
          expect(plan?.['Actual Total Time']).toBeLessThan(300);
          expect(
            (plan?.['Shared Hit Blocks'] ?? 0) + (plan?.['Shared Read Blocks'] ?? 0),
          ).toBeLessThan(3000);
        }
      } finally {
        vi.unstubAllEnvs();
      }
    },
    120000,
  );
  it('uses bounded index walks for a deep cursor, destination, topic and sparse failures', async () => {
    const workspace = await seedWorkspace(t.system);
    const scope = { workspace, agents: [], memberNames, reader: owner };
    const count = perf ? 100000 : 2000;
    await t.superuser.query(
      `insert into outbox_deliveries(workspace_id,tenant,destination_id,event_key,transport_id,first_at,last_at,state,topic)
 select $1::uuid,$1::uuid::text,'dest_'||(n%10),n::text,n::text,now()-(n/100)*interval '1 second',now(),
 case when n%1000=0 then 'failed' else 'received' end,'topic.'||(n%20)
 from generate_series(1,$2::int) n`,
      [workspace, count],
    );
    await t.superuser.query('analyze outbox_deliveries');
    const first = await t.db.tenant(workspace, (tx) => listOutbox(tx, { limit: 50 }, scope));
    const second = await t.db.tenant(workspace, (tx) =>
      listOutbox(tx, { limit: 50, cursor: first.nextCursor }, scope),
    );
    expect(new Set([...first.deliveries, ...second.deliveries].map((d) => d.id)).size).toBe(100);
    expect(OutboxQuery.safeParse({ cursor: 'bad' }).success).toBe(false);
    const [deep] = (
      await t.superuser.query(
        `select id,first_at from outbox_deliveries where workspace_id=$1 order by first_at desc,id desc offset $2 limit 1`,
        [workspace, count - 300],
      )
    ).rows;
    const cursor = Buffer.from(
      JSON.stringify({ at: deep.first_at.toISOString(), source: 'remote', key: deep.id }),
    ).toString('base64url');
    for (const q of [
      { cursor },
      { status: 'attention' as const },
      { destinationId: 'dest_5' },
      { topic: 'topic.3' },
      { channel: 'destination' as const, status: 'attention' as const },
    ]) {
      const statement = outboxStatement(q, scope);
      if (!statement) throw Error('Expected query');
      const result = await t.db.tenant(workspace, (tx) =>
        tx.execute<{ 'QUERY PLAN': { Plan: Record<string, number> }[] }>(
          sql`explain(analyze,buffers,format json) ${statement}`,
        ),
      );
      const plan = result.rows[0]?.['QUERY PLAN'][0]?.Plan;
      expect(plan).toBeDefined();
      if (perf && plan) {
        expect(JSON.stringify(plan)).toContain('outbox_');
        expect((plan['Shared Hit Blocks'] ?? 0) + (plan['Shared Read Blocks'] ?? 0)).toBeLessThan(
          3000,
        );
        expect(plan['Actual Total Time']).toBeLessThan(300);
      }
    }
  });
});
