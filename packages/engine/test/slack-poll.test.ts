/**
 * The Slack connection's scheduled poll through the engine: the first
 * scheduled walk is history, later ones are polls, and a live Events API
 * delivery of messages keeps the poll off history.
 */
import { createSlackApiConnector } from '@ocmgr/connector-slack';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { and, eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { fakeTightknit } from '../../connectors/tightknit/test/fake-tightknit.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackfill } from '../src/backfill.js';
import { ingest } from '../src/ingest.js';
import { startIngestRun } from '../src/runs.js';

// Public-channel metadata, as Slack returns it: history is collected only for
// channels that say so (conversations.list, and conversations.info per page).
const GENERAL = {
  id: 'C1',
  name: 'general',
  is_channel: true,
  is_private: false,
  is_member: true,
  is_archived: false,
};
const RANDOM = { ...GENERAL, id: 'C2', name: 'random' };

describe.skipIf(databaseUrl() === null)('Slack polling through the engine', () => {
  let t: TestDatabase;
  let fake: Awaited<ReturnType<typeof fakeTightknit>>;
  beforeAll(async () => {
    t = await freshDatabase();
    fake = await fakeTightknit({ pageSize: 50 });
    Object.assign(fake.feeds[0] ?? {}, { slack_channel_id: 'C1' });
  });
  afterAll(async () => {
    await fake?.close();
    await t?.close();
  });

  it('labels the first scheduled walk backfill and later ones poll, and leaves history to live Events deliveries', async () => {
    const ws = await seedWorkspace(t.system);
    const config = { history: true, pacing: 0, enabled: true, tightknit: { enabled: true } };
    const c = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({ kind: 'slack', name: 'Slack', config })
        .returning();
      if (!row) throw new Error('missing connection');
      return row.id;
    });
    const calls: string[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).startsWith('https://api.tightknit.ai')) return fake.fetch(input, init);
      const method = new URL(String(input)).pathname.split('/').pop() ?? '';
      calls.push(method);
      const data: Record<string, unknown> = {
        'conversations.list': { channels: [GENERAL] },
        'conversations.info': { channel: GENERAL },
        'auth.test': { team_id: 'T1' },
        'users.info': {
          user: { id: 'U1', is_bot: false, name: 'ada', profile: { real_name: 'Ada' } },
        },
        'users.list': {
          members: [{ id: 'U1', is_bot: false, name: 'ada', profile: { real_name: 'Ada' } }],
        },
        'conversations.members': { members: ['U1'] },
        'conversations.history': {
          messages: [{ user: 'U1', ts: '1790000000.000001', text: 'PRIVATE SLACK WORDS' }],
        },
      };
      if (!data[method]) throw new Error('Unexpected fake Slack method');
      return Response.json({ ok: true, ...(data[method] as object) });
    };
    const connector = createSlackApiConnector({
      fetch: fetcher,
      sleep: async () => {},
    }) as unknown as Connector;
    const credentials = { token: 'fake-slack', tightknitApiKey: 'fake-tightknit' };
    const kindOf = (id: string | null) =>
      t.db.tenant(ws, async (tx) => {
        const [row] = await tx
          .select({ kind: schema.ingestRuns.kind })
          .from(schema.ingestRuns)
          .where(eq(schema.ingestRuns.id, id ?? ''));
        return row?.kind;
      });

    const first = await runBackfill(t.db, ws, c, connector, credentials, { scheduled: true });
    expect(first.done).toBe(true);
    expect(await kindOf(first.ingestRunId)).toBe('backfill');
    expect(calls).toContain('users.list');

    calls.length = 0;
    // With no webhook run on the connection, the live-delivery
    // question is answered from ingest_runs alone, never by scanning the
    // workspace's day of activity rows.
    const sent: string[] = [];
    const query = pg.Client.prototype.query;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      const first = args[0] as { text?: unknown } | string;
      sent.push(String(typeof first === 'string' ? first : first?.text));
      return (query as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof query);
    let poll: Awaited<ReturnType<typeof runBackfill>>;
    try {
      poll = await runBackfill(t.db, ws, c, connector, credentials, { scheduled: true });
    } finally {
      spy.mockRestore();
    }
    expect(
      sent.filter((q) => q.includes('from "activity_events" inner join "ingest_runs"')),
    ).toEqual([]);
    expect(await kindOf(poll.ingestRunId)).toBe('poll');
    // Each history page checks its channel. The Tightknit companion also
    // rechecks the feed's Slack channel before reading its pages.
    expect(calls).toEqual([
      'conversations.info',
      'conversations.history',
      'auth.test',
      'conversations.info',
      'conversations.history',
      'conversations.info',
      'conversations.info',
      'auth.test',
    ]);
    expect(poll.identitiesCreated).toBe(0);

    // A signed Events API delivery of a message, as `processInbound` records
    // one: a `webhook` run with a `message` activity on this connection,
    // posted two hours ago (after the walk's message, before the clock margin).
    const delivered = new Date(Date.now() - 2 * 3_600_000).toISOString();
    await t.db.tenant(ws, async (tx) => {
      const run = await startIngestRun(tx, c, 'webhook');
      await ingest(tx, {
        connectionId: c,
        ingestRunId: run,
        fragments: [],
        labels: [],
        activities: [
          {
            source: 'slack',
            connectionId: c,
            ingestRunId: run,
            externalId: 'msg:C1:1790000100.000001',
            identityExternalId: 'U1',
            type: 'message',
            occurredAt: delivered,
            payload: { channel: 'C1', length: 1 },
          },
        ],
      });
    });
    calls.length = 0;
    const live = await runBackfill(t.db, ws, c, connector, credentials, { scheduled: true });
    expect(await kindOf(live.ingestRunId)).toBe('poll');
    expect(calls).not.toContain('conversations.history');
    expect(fake.requests.length).toBeGreaterThan(0);
    // C1's mark moves to its own newest delivered message, not to
    // the start of the live window.
    const [stored] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ value: schema.pieceStore.value })
        .from(schema.pieceStore)
        .where(and(eq(schema.pieceStore.connectionId, c), eq(schema.pieceStore.key, 'slack:poll'))),
    );
    expect((stored?.value as { history?: Record<string, string> } | undefined)?.history?.C1).toBe(
      (Date.parse(delivered) / 1000).toFixed(6),
    );
  });

  /*
   * A connection with completed ingests but no `walkedAt` needs a baseline
   * for its next scheduled poll. `runBackfill` passes the last completed
   * ingest's start, so enabling polling and history together cannot import
   * all history as a live run.
   */
  it('polls, not re-walks, a connection walked before its poll state existed', async () => {
    const ws = await seedWorkspace(t.system);
    const c = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({
          kind: 'slack',
          name: 'Slack',
          config: { history: false, pacing: 0, enabled: true },
        })
        .returning();
      if (!row) throw new Error('missing connection');
      return row.id;
    });
    const params: { method: string; oldest: string | null }[] = [];
    const fetcher: typeof fetch = async (input, init) => {
      const method = new URL(String(input)).pathname.split('/').pop() ?? '';
      const body =
        init?.body instanceof URLSearchParams
          ? init.body
          : new URLSearchParams(String(init?.body ?? ''));
      const oldest = body.get('oldest') ?? new URL(String(input)).searchParams.get('oldest');
      params.push({ method, oldest });
      const data: Record<string, unknown> = {
        'conversations.list': { channels: [GENERAL] },
        'conversations.info': { channel: GENERAL },
        'auth.test': { team_id: 'T1' },
        'users.info': {
          user: { id: 'U1', is_bot: false, name: 'ada', profile: { real_name: 'Ada' } },
        },
        'users.list': {
          members: [{ id: 'U1', is_bot: false, name: 'ada', profile: { real_name: 'Ada' } }],
        },
        'conversations.members': { members: ['U1'] },
        // Slack's `oldest` is exclusive: a poll from a later baseline gets nothing.
        'conversations.history': {
          messages: [{ user: 'U1', ts: '1790000000.000001', text: 'an old message' }].filter(
            (m) => oldest === null || Number(m.ts) > Number(oldest),
          ),
        },
      };
      if (!data[method]) throw new Error('Unexpected fake Slack method');
      return Response.json({ ok: true, ...(data[method] as object) });
    };
    const connector = createSlackApiConnector({
      fetch: fetcher,
      sleep: async () => {},
    }) as unknown as Connector;
    const credentials = { token: 'fake-slack' };
    const first = await runBackfill(t.db, ws, c, connector, credentials, { scheduled: true });
    expect(first.done).toBe(true);
    // Legacy state has no poll mark; history is switched on.
    await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.pieceStore)
        .set({ value: null })
        .where(and(eq(schema.pieceStore.connectionId, c), eq(schema.pieceStore.key, 'slack:poll')));
      await tx
        .update(schema.connections)
        .set({ config: { history: true, pacing: 0, enabled: true, connector: 'slack' } })
        .where(eq(schema.connections.id, c));
    });
    params.length = 0;
    const poll = await runBackfill(t.db, ws, c, connector, credentials, { scheduled: true });
    const history = params.filter((p) => p.method === 'conversations.history');
    expect(history.length).toBeGreaterThan(0);
    // The new-root read starts at the seeded mark. Later pages are the older-root
    // reply scan, which reads without `oldest` but only discovers threads: the
    // old root itself must not be inserted, checked below.
    expect(history[0]?.oldest).not.toBeNull();
    const inserted = await t.db.tenant(ws, (tx) =>
      tx
        .select({ externalId: schema.activityEvents.externalId })
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.ingestRunId, poll.ingestRunId ?? '')),
    );
    expect(inserted.map((r) => r.externalId)).not.toContain('msg:C1:1790000000.000001');
  });

  /*
   * A walk run one page at a time (queued or `ingest --pages 1`) can finish
   * long after it reads a channel. The poll must start from the walk's first
   * page, or messages posted before the finishing run would be skipped.
   */
  it('seeds a legacy poll from the start of a walk run one page at a time', async () => {
    const ws = await seedWorkspace(t.system);
    const c = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({
          kind: 'slack',
          name: 'Slack',
          config: { history: true, pacing: 0, enabled: true },
        })
        .returning();
      if (!row) throw new Error('missing connection');
      return row.id;
    });
    const history: Record<string, { user: string; ts: string; text: string }[]> = {
      C1: [],
      C2: [],
    };
    const fetcher: typeof fetch = async (input, init) => {
      const method = new URL(String(input)).pathname.split('/').pop() ?? '';
      const body =
        init?.body instanceof URLSearchParams
          ? init.body
          : new URLSearchParams(String(init?.body ?? ''));
      const oldest = body.get('oldest');
      const data: Record<string, unknown> = {
        'conversations.list': { channels: [GENERAL, RANDOM] },
        'conversations.info': {
          channel: [GENERAL, RANDOM].find((ch) => ch.id === body.get('channel')),
        },
        'auth.test': { team_id: 'T1' },
        'users.info': {
          user: { id: 'U1', is_bot: false, name: 'ada', profile: { real_name: 'Ada' } },
        },
        'users.list': {
          members: [{ id: 'U1', is_bot: false, name: 'ada', profile: { real_name: 'Ada' } }],
        },
        'conversations.members': { members: ['U1'] },
        'conversations.history': {
          messages: (history[body.get('channel') ?? ''] ?? []).filter(
            (m) => oldest === null || Number(m.ts) > Number(oldest),
          ),
        },
      };
      if (!data[method]) throw new Error('Unexpected fake Slack method');
      return Response.json({ ok: true, ...(data[method] as object) });
    };
    const connector = createSlackApiConnector({
      fetch: fetcher,
      sleep: async () => {},
    }) as unknown as Connector;
    const credentials = { token: 'fake-slack' };
    // users, members of C1 and C2, history of C1 and C2: one run each.
    const runs: string[] = [];
    for (let page = 0; page < 10; page++) {
      const r = await runBackfill(t.db, ws, c, connector, credentials, { pages: 1 });
      if (r.ingestRunId) runs.push(r.ingestRunId);
      if (r.done) break;
      if (runs.length === 4) {
        // C1's history has been read. An hour passes before the last page runs,
        // and somebody posts in C1 in the middle of it.
        await t.superuser.query(
          `update ingest_runs set started_at = started_at - interval '1 hour',
             finished_at = finished_at - interval '1 hour' where connection_id = $1`,
          [c],
        );
        history.C1?.push({
          user: 'U1',
          ts: ((Date.now() - 30 * 60_000) / 1000).toFixed(6),
          text: 'posted while the walk was paused',
        });
      }
    }
    expect(runs).toHaveLength(5);
    // Legacy state has no poll mark.
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.pieceStore)
        .set({ value: null })
        .where(and(eq(schema.pieceStore.connectionId, c), eq(schema.pieceStore.key, 'slack:poll'))),
    );
    const poll = await runBackfill(t.db, ws, c, connector, credentials, { scheduled: true });
    const inserted = await t.db.tenant(ws, (tx) =>
      tx
        .select({ type: schema.activityEvents.type })
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.ingestRunId, poll.ingestRunId ?? '')),
    );
    expect(inserted.map((r) => r.type)).toContain('message');
  });
});
