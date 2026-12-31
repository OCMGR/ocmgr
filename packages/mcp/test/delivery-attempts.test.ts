import { randomUUID } from 'node:crypto';
import type { Actor } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  type AttemptQuery,
  type AttemptView,
  createRoutine,
  type EventsClient,
  mcpTenantId,
  recordEvent,
} from '@ocmgr/events';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  seedWorkspaceWithOrganisation,
  type TestDatabase,
} from '../../db/test/harness.js';
import { directContext } from '../src/context.js';
import {
  get_delivery_attempt,
  list_delivery_attempts,
  list_outbox_deliveries,
} from '../src/tools/events.js';

const day = new Date();
day.setUTCHours(12, 0, 0, 0);
const time = (seconds: number) => new Date(+day + seconds * 1000);
const remoteAttempt = (i: number, destinationId = 'webhook-1'): AttemptView => ({
  id: `outpost-${i}`,
  destinationId,
  eventId: `event-${i}`,
  topic: null,
  status: 'failed',
  time: time(2 * i).toISOString(),
  code: '503',
  attemptNumber: 1,
  manual: false,
});

describe.skipIf(databaseUrl() === null)('combined delivery history', () => {
  let t: TestDatabase;
  let workspaceId: string;
  let routineId: string;
  const actor = { type: 'user' as const, id: 'history-reader' };
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    t = await freshDatabase();
    workspaceId = await seedWorkspace(t.system);
    await t.db.tenant(workspaceId, async (tx) => {
      const { destination } = await createRoutine(
        tx,
        {
          type: 'claude_routine',
          topics: ['member.created'],
          config: { url: 'https://api.anthropic.com/v1/claude_code/routines/trig_TEST/fire' },
          credentials: { token: 'test-routine-token' },
        },
        actor,
      );
      routineId = destination.id;
      for (let i = 0; i < 33; i++) {
        await tx.insert(schema.routineDeliveries).values({
          id: `rd_history_${i}`,
          destinationId: routineId,
          eventId: `event-${i}`,
          status: i === 0 ? 'success' : 'failed',
          sessionUrl: i === 0 ? 'https://claude.ai/code/session_TEST' : null,
          attempts: 1,
          createdAt: time(100 - i),
          lastAttemptAt: time(3 * i),
          finishedAt: time(3 * i + 1),
        });
      }
    });
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });
  const context = (client?: EventsClient, adminEnabled = true, ws = workspaceId) => ({
    ...directContext({ db: t.db, workspaceId: ws, actor, writeEnabled: false, adminEnabled }),
    eventsClient: () => client ?? null,
  });
  const remoteRows = Array.from({ length: 25 }, (_, i) => remoteAttempt(24 - i));
  const client = (rows = remoteRows) => {
    const attempts = vi.fn(async (_tenant: string, query: AttemptQuery) => {
      const selected = rows.filter(
        (r) =>
          (!query.eventId || r.eventId === query.eventId) &&
          (!query.status || r.status === query.status),
      );
      const start = Number(query.cursor ?? 0);
      return {
        attempts: selected.slice(start, start + 20),
        ...(selected.length > start + 20 ? { nextCursor: String(start + 20) } : {}),
      };
    });
    return { attempts } as Pick<EventsClient, 'attempts'> as EventsClient;
  };
  it.each([false, true])(
    'pages every local attempt with Outpost configured=%s, newest first without duplicates',
    async (configured) => {
      const ctx = context(configured ? client() : undefined);
      const rows: AttemptView[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await list_delivery_attempts.handler(ctx, { cursor });
        expect(page.attempts.length).toBeLessThanOrEqual(20);
        rows.push(...page.attempts);
        cursor = page.nextCursor;
        expect(++pages).toBeLessThan(6);
      } while (cursor);
      expect(rows).toHaveLength(configured ? 58 : 33);
      expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
      expect(rows.map((r) => r.time)).toEqual(
        rows
          .map((r) => r.time)
          .sort()
          .reverse(),
      );
      expect(rows.filter((r) => r.destinationId === routineId)).toHaveLength(33);
    },
  );
  it.each([true, false])(
    'protects session links across both attempt reads (admin=%s)',
    async (admin) => {
      const ctx = context(undefined, admin);
      const expected = admin ? 'https://claude.ai/code/session_TEST' : undefined;
      const list = await list_delivery_attempts.handler(ctx, {
        destinationId: routineId,
        eventId: 'event-0',
      });
      expect(list.attempts).toHaveLength(1);
      expect(list.attempts[0]?.sessionUrl).toBe(expected);
      const detail = await get_delivery_attempt.handler(ctx, { id: 'rd_history_0' });
      expect(detail.sessionUrl).toBe(expected);
    },
  );
  it('filters both sources by event and status, works with no delivery service, and isolates workspaces', async () => {
    for (const remote of [undefined, client()]) {
      const ctx = context(remote, false);
      const event = await list_delivery_attempts.handler(ctx, {
        eventId: 'event-1',
        status: 'failed',
      });
      expect(event.attempts.map((r) => r.id).sort()).toEqual(
        remote ? ['outpost-1', 'rd_history_1'] : ['rd_history_1'],
      );
      const success = await list_delivery_attempts.handler(ctx, { status: 'success' });
      expect(success.attempts.map((r) => r.id)).toEqual(['rd_history_0']);
    }
    const other = await seedWorkspace(t.system);
    expect(await list_delivery_attempts.handler(context(undefined, true, other), {})).toEqual({
      attempts: [],
    });
  });
  it('keeps the subscriber principal tenant and hides other subscribers on the workspace log', async () => {
    const foreign = remoteAttempt(30, 'sub_foreign');
    const remote = client([foreign, ...remoteRows]);
    const unowned = await list_delivery_attempts.handler(context(remote, false), {});
    expect(unowned.attempts.some((r) => r.destinationId === 'sub_foreign')).toBe(false);
    await t.db.tenant(workspaceId, (tx) =>
      tx.insert(schema.mcpSubscriptions).values({
        id: 'sub_own',
        principal: `user:${actor.id}`,
        eventName: 'member.created',
        arguments: {},
        callbackHash: 'test',
        expiresAt: new Date(Date.now() + 86400_000),
      }),
    );
    const own = remoteAttempt(40, 'sub_own');
    const tenant = mcpTenantId(workspaceId, `user:${actor.id}`);
    const attempts = vi.fn(async (id: string) => ({ attempts: id === tenant ? [own] : [foreign] }));
    const ctx = context({ attempts } as unknown as EventsClient, false);
    const page = await list_delivery_attempts.handler(ctx, {});
    expect(page.attempts).toContainEqual(own);
    expect(page.attempts.some((r) => r.destinationId === routineId)).toBe(true);
    expect(page.attempts).not.toContainEqual(foreign);
    expect(attempts).toHaveBeenCalledWith(tenant, expect.anything());
    await expect(
      list_delivery_attempts.handler(ctx, { destinationId: 'sub_foreign' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  it('scopes principal-tenant history to the acting client, including across a filtered page', async () => {
    const ws = await seedWorkspace(t.system);
    const calendar = remoteAttempt(90, 'sub_calendar');
    const chat = remoteAttempt(91, 'sub_chat');
    const rows = [calendar, chat];
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.mcpSubscriptions).values(
        ['calendar', 'chat'].map((name) => ({
          id: `sub_${name}`,
          principal: `user:${actor.id}`,
          clientId: `oauth:${name}`,
          eventName: 'member.created',
          arguments: {},
          callbackHash: 'fixture',
          expiresAt: time(100),
        })),
      ),
    );
    const remote = {
      attempts: vi.fn(async (_tenant: string, query: AttemptQuery) =>
        query.destinationId
          ? { attempts: rows.filter((r) => r.destinationId === query.destinationId) }
          : query.cursor
            ? { attempts: [chat] }
            : { attempts: [calendar], nextCursor: 'next' },
      ),
      attempt: vi.fn(async (_tenant: string, id: string) => rows.find((r) => r.id === id)),
    } as unknown as EventsClient;
    const ctx = { ...context(remote, false, ws), actor: { ...actor, clientId: 'oauth:chat' } };
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.outboxDeliveries).values(
        ['sub_calendar', 'sub_chat'].map((destinationId) => ({
          tenant: mcpTenantId(ws, `user:${actor.id}`),
          destinationId,
          eventKey: 'event',
          transportId: 'event',
          firstAt: new Date(),
          lastAt: new Date(),
          state: 'received',
        })),
      ),
    );
    const visible = await list_outbox_deliveries.handler(ctx, { limit: 1 });
    expect(visible.deliveries.map((d) => d.destinationId)).toEqual(['sub_chat']);
    expect(visible.nextCursor).toBeUndefined();
    expect(
      (await list_outbox_deliveries.handler(ctx, { destinationId: 'sub_calendar' })).deliveries,
    ).toEqual([]);
    expect(remote.attempts).not.toHaveBeenCalled();
    const first = await list_delivery_attempts.handler(ctx, {});
    expect(first.attempts).toEqual([]);
    expect(first.nextCursor).toBeDefined();
    expect(
      (await list_delivery_attempts.handler(ctx, { cursor: first.nextCursor })).attempts,
    ).toEqual([chat]);
    expect(
      (await list_delivery_attempts.handler(ctx, { destinationId: chat.destinationId })).attempts,
    ).toEqual([chat]);
    expect(await get_delivery_attempt.handler(ctx, { id: chat.id })).toEqual(chat);
    await expect(
      list_delivery_attempts.handler(ctx, { destinationId: calendar.destinationId }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    for (const destinationId of [undefined, calendar.destinationId, chat.destinationId])
      await expect(
        get_delivery_attempt.handler(ctx, { id: calendar.id, destinationId }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const browser = { ...context(remote, false, ws), surface: 'web' as const };
    for (const viewer of [browser, context(remote, true, ws)]) {
      expect(
        (await list_delivery_attempts.handler(viewer, { destinationId: calendar.destinationId }))
          .attempts,
      ).toEqual([calendar]);
      expect(
        await get_delivery_attempt.handler(viewer, {
          id: calendar.id,
          destinationId: calendar.destinationId,
        }),
      ).toEqual(calendar);
    }
  });
  it('keeps outcome starts out of non-admin Outbox and attempts before paging', async () => {
    const ws = await seedWorkspace(t.system);
    const destinationId = 'cr_outcome';
    const memberId = randomUUID();
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into members(id) values(${memberId})`);
      await tx.execute(sql`insert into routine_destinations(id,url,topics,token_enc)
        values(${destinationId},'https://example.com','{}','')`);
      const events = [
        randomUUID(),
        `member_${randomUUID()}`,
        ...Array.from({ length: 21 }, () => `outcome_${randomUUID()}`),
      ];
      await tx.insert(schema.routineDeliveries).values(
        events.map((eventId, i) => ({
          id: `rd_group_${i}`,
          eventId,
          memberId,
          destinationId,
          createdAt: new Date(Date.now() - (30 - i) * 1000),
        })),
      );
    });
    const admin = context(undefined, true, ws);
    const reader = context(undefined, false, ws);
    const id = 'rd_group_22';
    expect((await list_outbox_deliveries.handler(admin, { limit: 1 })).deliveries).toMatchObject([
      { id, topic: 'outcome.started' },
    ]);
    expect(
      (await list_delivery_attempts.handler(admin, { destinationId })).attempts[0],
    ).toMatchObject({ id, memberId });
    expect(await get_delivery_attempt.handler(admin, { id })).toMatchObject({ memberId });
    const visible = [{ id: 'rd_group_1' }, { id: 'rd_group_0' }];
    expect((await list_outbox_deliveries.handler(reader, { limit: 2 })).deliveries).toMatchObject(
      visible,
    );
    expect(
      (await list_delivery_attempts.handler(reader, { destinationId })).attempts,
    ).toMatchObject(visible);
    await expect(get_delivery_attempt.handler(reader, { id })).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it('scopes Outbox issues by OAuth client even for admins and hides them from unidentified readers', async () => {
    const ws = await seedWorkspaceWithOrganisation(t.system, 'Outbox');
    const user = randomUUID(),
      client = randomUUID(),
      grant = randomUUID();
    const principal = `user:${user}`,
      clientId = `oauth:${client}`;
    const sub = `sub_${randomUUID()}`,
      tenant = mcpTenantId(ws, principal);
    const resource = `https://datum.example/mcp/${ws}`;
    await t.superuser.query(
      "insert into auth_user(id,name,email) values($1,'User',$1||'@example.test')",
      [user],
    );
    await t.superuser.query(
      "insert into auth_member(id,user_id,organization_id,role) values($1,$1,$2,'owner')",
      [user, ws],
    );
    await t.superuser.query('insert into auth_oauth_client(id,client_id,name) values($1,$1,$1)', [
      client,
    ]);
    await t.superuser.query(
      `insert into auth_oauth_consent(id,client_id,user_id,resources,scopes)
      values($1,$2,$3,jsonb_build_array($4::text),'["read","write"]')`,
      [grant, client, user, resource],
    );
    const issue = randomUUID(),
      definition = randomUUID(),
      dispatch = randomUUID();
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into mcp_subscriptions(id,principal,client_id,grant_id,resource,event_name,arguments,callback_hash,expires_at)
        values(${sub},${principal},${clientId},${grant},${resource},'member.created','{}','test',now()+interval '1 day')`);
      await tx.execute(sql`insert into workflow_definitions(id,principal,client_id,subscription_id,revision,enabled)
        values(${definition},${principal},${clientId},${sub},1,true)`);
      await tx.execute(sql`insert into workflow_dispatches(id,definition_id,tenant,destination_id,event_key,transport_id)
        values(${dispatch},${definition},${tenant},${sub},'event','event')`);
      await tx.execute(sql`insert into outbox_deliveries(tenant,destination_id,event_key,transport_id,first_at,last_at,state)
        values(${tenant},${sub},'event','event',now(),now(),'received')`);
      await tx.execute(sql`insert into attention_items(id,principal,client_id,kind,source,source_key,service,reason)
        values(${issue},${principal},${clientId},'issue','gateway_call','hash','Protected action','blocked')`);
      await tx.execute(sql`insert into issue_occurrences(item_id,episode,operation,dispatch_id)
        values(${issue},1,'blocked',${dispatch})`);
    });
    // Every admin can read the receipt. Only the reporting client can read its issue.
    const read = async (actor: Actor) =>
      (
        await list_outbox_deliveries.handler(
          directContext({ db: t.db, workspaceId: ws, actor, adminEnabled: true }),
          { destinationId: sub },
        )
      ).deliveries;
    expect(await read({ type: 'user', id: user, clientId })).toMatchObject([
      { issueId: issue, result: 'blocked' },
    ]);
    for (const viewer of [
      { type: 'user', id: user, clientId: 'oauth:other' },
      { type: 'api', id: randomUUID() },
      { type: 'system' },
    ] as const) {
      expect(await read(viewer)).toMatchObject([
        { issueId: null, result: 'no_update', attention_reasons: [] },
      ]);
    }
  });
  async function historyFixture(count = 24) {
    const ws = await seedWorkspace(t.system);
    const destinationId = `cr_${randomUUID()}`;
    const insert = (i: number) => ({
      id: `rd_${randomUUID()}`,
      destinationId,
      eventId: `fixture-${i}`,
      status: 'failed' as const,
      attempts: 1,
      createdAt: time(i - 1),
      lastAttemptAt: time(i),
      finishedAt: time(i),
    });
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.routineDestinations).values({
        id: destinationId,
        provider: 'claude_routine',
        url: 'https://example.org',
        topics: [],
        tokenEnc: Buffer.from('unused'),
      });
      if (count)
        await tx
          .insert(schema.routineDeliveries)
          .values(Array.from({ length: count }, (_, i) => insert(i * 2 + 1)));
    });
    return { ws, destinationId, insert };
  }

  it('continues a mixed page when new deliveries arrive in both histories', async () => {
    // Uneven streams leave both the first and second combined pages mid-provider.
    const { ws, insert } = await historyFixture(30);
    const remote = [...remoteRows];
    const ctx = context(client(remote), true, ws);
    const read = async (cursor?: string) => list_delivery_attempts.handler(ctx, { cursor });
    const first = await read();
    const second = await read(first.nextCursor);
    const expected = second.attempts.map((a) => a.id);
    const tail = await read(second.nextCursor);
    expect(tail.attempts).toHaveLength(15);
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.routineDeliveries).values([insert(60), insert(61)]),
    );
    remote.unshift(remoteAttempt(31));
    expect((await read(first.nextCursor)).attempts.map((a) => a.id)).toEqual(expected);
    remote.unshift(...Array.from({ length: 20 }, (_, i) => remoteAttempt(51 - i)));
    expect((await read(first.nextCursor)).attempts.map((a) => a.id)).toEqual(expected);
    expect(await read(second.nextCursor)).toEqual(tail);
  });

  it('keeps a fixed routine boundary through retry, and accepts old ID cursors', async () => {
    const { ws, destinationId } = await historyFixture();
    const ctx = context(undefined, true, ws);
    const read = async (cursor?: string) =>
      list_delivery_attempts.handler(ctx, { destinationId, cursor });
    const first = await read();
    const boundary = first.attempts.at(-1);
    if (!boundary || !first.nextCursor) throw new Error('missing fixture boundary');
    const expected = await read(boundary.id);
    expect(expected.attempts).toHaveLength(4);
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`update routine_deliveries set last_attempt_at=${time(100)}, attempts=2,
      finished_at=${time(100)},status='success' where id=${boundary.id}`),
    );
    expect(await read(first.nextCursor)).toEqual(expected);
    await expect(read('rd_v2:invalid')).rejects.toThrow('Invalid routine delivery cursor');
  });

  it('preserves precise routine times and includes only attempted failures awaiting retry', async () => {
    const { ws, destinationId, insert } = await historyFixture(0);
    const ctx = context(undefined, true, ws);
    const since = '2026-11-03T14:00:00.238267Z';
    const stamp = sql`${since}::timestamptz`;
    const pending = {
      ...insert(120),
      status: 'pending' as const,
      createdAt: stamp,
      lastAttemptAt: stamp,
      errorCode: 'http_503',
      nextAttemptAt: stamp,
      finishedAt: null,
    };
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.routineDeliveries).values([
        pending,
        {
          ...pending,
          id: `rd_${randomUUID()}`,
          eventId: 'queued',
          attempts: 0,
          errorCode: null,
          lastAttemptAt: null,
        },
        {
          ...pending,
          id: `rd_${randomUUID()}`,
          eventId: 'in-flight',
          status: 'sending',
          errorCode: null,
        },
      ]),
    );
    const page = await list_delivery_attempts.handler(ctx, {
      destinationId,
      since,
      status: 'failed',
    });
    expect(page.attempts).toMatchObject([
      {
        id: pending.id,
        time: since,
        nextAttemptAt: since,
        deliveryStatus: 'pending',
        status: 'failed',
      },
    ]);
    expect(await get_delivery_attempt.handler(ctx, { id: pending.id })).toMatchObject({
      time: since,
      nextAttemptAt: since,
      deliveryStatus: 'pending',
      status: 'failed',
    });
    const queued = await list_delivery_attempts.handler(ctx, {
      destinationId,
      eventId: 'queued',
      since,
    });
    expect(queued.attempts).toMatchObject([
      { time: since, attemptNumber: 0, deliveryStatus: 'pending' },
    ]);
    const box = await list_outbox_deliveries.handler(ctx, {
      destinationId,
      since,
      until: '2026-11-04T00:00:00Z',
    });
    expect(box.deliveries.find((r) => r.id === pending.id)).toMatchObject({
      createdAt: since,
      updatedAt: since,
      nextAttemptAt: since,
    });
  });

  it('rejects malformed combined cursors without passing them to a provider', async () => {
    await expect(
      list_delivery_attempts.handler(context(client()), { cursor: 'history1:invalid' }),
    ).rejects.toThrow('Invalid delivery history cursor');
  });
  it('keeps routine topics and inclusive since filters through list and detail', async () => {
    const event = await t.db.tenant(workspaceId, (tx) =>
      recordEvent(tx, {
        topic: 'member.updated',
        data: { member_id: crypto.randomUUID(), changed: ['name'] },
      }),
    );
    await t.db.tenant(workspaceId, (tx) =>
      tx.insert(schema.routineDeliveries).values({
        id: 'rd_native_topic',
        destinationId: routineId,
        eventId: event.id,
        status: 'success',
        createdAt: time(200),
        lastAttemptAt: time(200),
      }),
    );
    for (const destinationId of [undefined, routineId]) {
      const page = await list_delivery_attempts.handler(context(), {
        destinationId,
        since: time(200).toISOString(),
      });
      expect(page.attempts).toMatchObject([
        { id: 'rd_native_topic', eventId: event.id, topic: 'member.updated' },
      ]);
      expect(page.attempts).toHaveLength(1);
      expect(
        (
          await list_delivery_attempts.handler(context(), {
            destinationId,
            since: time(201).toISOString(),
          })
        ).attempts,
      ).toEqual([]);
    }
    expect(await get_delivery_attempt.handler(context(), { id: 'rd_native_topic' })).toMatchObject({
      topic: 'member.updated',
      eventId: event.id,
    });
  });
});
