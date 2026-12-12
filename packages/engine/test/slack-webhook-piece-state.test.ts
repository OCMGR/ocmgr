/**
 * A Slack webhook does not write piece state. Commits are fenced by a revision
 * read before each delivery's or page's network calls, so bumping it in a
 * webhook would fail whichever concurrent writer committed second.
 */
import { randomUUID } from 'node:crypto';
import {
  createSlackApiConnector,
  SlackApiConfig,
  UNCLASSIFIED_ACTORS_WARNING,
} from '@ocmgr/connector-slack';
import { type Connector, WebhookResult } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackfill } from '../src/backfill.js';
import { listConnectionRuns } from '../src/connection-reads.js';
import { type InboundPrepare, processInbound, recordInbound } from '../src/inbound.js';
import { readPieceStore } from '../src/piece-store.js';

const GENERAL = {
  id: 'C1',
  name: 'general',
  is_channel: true,
  is_private: false,
  is_member: true,
  is_archived: false,
};
const CONFIG = { teamId: 'T1', pacing: 0, profileFields: false };

/** `during` runs inside a Slack call, after the caller read the revision. */
function slack(
  during: (method: string) => Promise<void> = async () => {},
  { gone = [] as string[], members = [] as string[] } = {},
) {
  const fetcher: typeof fetch = async (input, init) => {
    const method = new URL(String(input)).pathname.split('/').pop() ?? '';
    await during(method);
    const user = new URLSearchParams(String(init?.body)).get('user') ?? '';
    if (method === 'users.info' && gone.includes(user))
      return Response.json({ ok: false, error: 'user_not_found' });
    const data: Record<string, unknown> = {
      'auth.test': { team_id: 'T1' },
      'conversations.list': { channels: [GENERAL] },
      'conversations.info': { channel: GENERAL },
      'conversations.members': { members },
      'users.info': { user: { id: user, is_bot: false } },
      'users.list': { members: [{ id: 'UMEMBER', is_bot: false, name: 'member' }] },
    };
    if (!data[method]) throw new Error('Unexpected fake Slack method');
    return Response.json({ ok: true, ...(data[method] as object) });
  };
  return createSlackApiConnector({ fetch: fetcher, sleep: async () => {} });
}

/** The fields of `nativeInboundPrepare` this connector reads, without the app's vault. */
const prepareWith =
  (connector: ReturnType<typeof slack>): InboundPrepare =>
  async ({ row, connection, runId, pieceStore }) => ({
    page: WebhookResult.parse(
      await connector.handleWebhook?.(
        {
          connectionId: connection.id,
          ingestRunId: runId,
          config: SlackApiConfig.parse(CONFIG),
          credentials: { token: 'fake-slack' },
          now: () => row.observedAt.toISOString(),
          webhookVerified: true,
          deferRateLimits: true,
          ...(pieceStore ? { pieceStore } : {}),
        },
        {
          method: 'POST',
          url: 'https://ocmgr.invalid/webhooks/slack/connection',
          headers: {},
          rawBody: row.rawPayload?.toString('utf8') ?? JSON.stringify(row.payload),
        },
      ),
    ),
  });

describe.skipIf(databaseUrl() === null)('Slack webhooks and the piece-state fence', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  const setup = async () => {
    const ws = await seedWorkspace(t.system);
    const connection = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({ kind: 'slack', name: 'Slack', config: CONFIG })
        .returning();
      if (!row) throw new Error('missing connection');
      return row.id;
    });
    const deliver = (user: string, n: number) =>
      t.db.tenant(ws, async (tx) => {
        const receipt = await recordInbound(tx, {
          connectionId: connection,
          providerEventId: `Ev${n}`,
          raw: Buffer.from(
            JSON.stringify({
              type: 'event_callback',
              team_id: 'T1',
              event_id: `Ev${n}`,
              event: {
                type: 'message',
                user,
                channel: 'C1',
                channel_type: 'channel',
                ts: `179000000${n}.000001`,
              },
            }),
          ),
          verified: true,
          adapter: 'connector',
        });
        return receipt.inbound_event_id;
      });
    const statuses = (ids: string[]) =>
      t.db.tenant(ws, async (tx) => {
        const rows = await tx
          .select({ status: schema.inboundEvents.status })
          .from(schema.inboundEvents)
          .where(inArray(schema.inboundEvents.id, ids));
        return rows.map((row) => row.status);
      });
    return { ws, connection, deliver, statuses };
  };

  it('processes two deliveries that both read the revision before either commits', async () => {
    const { ws, connection, deliver, statuses } = await setup();
    const ids = [await deliver('UONE', 1), await deliver('UTWO', 2)];
    let arrived = 0;
    let release: () => void = () => {};
    const bothPrepared = new Promise<void>((resolve) => {
      release = resolve;
    });
    const connector = slack(async (method) => {
      if (method !== 'users.info') return;
      if (++arrived === 2) release();
      await bothPrepared;
    });
    const results = await Promise.all(
      ids.map((id) => processInbound(t.db, ws, id, prepareWith(connector))),
    );
    expect(arrived).toBe(2);
    expect(results.every((result) => result !== null)).toBe(true);
    expect(await statuses(ids)).toEqual(['processed', 'processed']);
    const activity = await t.db.tenant(ws, (tx) =>
      tx
        .select({ type: schema.activityEvents.type })
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.connectionId, connection)),
    );
    expect(activity).toHaveLength(2);
    const state = await t.db.tenant(ws, (tx) => readPieceStore(tx, connection));
    expect(state.revision).toBe(0);
  });

  it('lets a backfill page commit when a webhook committed while the page was fetching', async () => {
    const { ws, connection, deliver, statuses } = await setup();
    const id = await deliver('UONE', 1);
    const webhooks = slack();
    let committed = false;
    const paged = slack(async (method) => {
      if (method !== 'users.list' || committed) return;
      committed = true;
      await processInbound(t.db, ws, id, prepareWith(webhooks));
    });
    const report = await runBackfill(
      t.db,
      ws,
      connection,
      paged as unknown as Connector,
      { token: 'fake-slack' },
      { pages: 1 },
    );
    expect(committed).toBe(true);
    expect(report.pages).toBe(1);
    expect(await statuses([id])).toEqual(['processed']);
    const state = await t.db.tenant(ws, (tx) => readPieceStore(tx, connection));
    expect(state.revision).toBe(1);
    expect(state.store['slack:actors']).toBeDefined();
  });

  it('records an excluded account on the run an owner reads, for a webhook and a queued page', async () => {
    const webhook = await setup();
    const id = await webhook.deliver('UGONE', 1);
    await processInbound(t.db, webhook.ws, id, prepareWith(slack(undefined, { gone: ['UGONE'] })));
    expect(await webhook.statuses([id])).toEqual(['processed']);
    const fromWebhook = await t.db.tenant(webhook.ws, (tx) =>
      listConnectionRuns(tx, { id: webhook.connection }),
    );
    expect(fromWebhook.runs).toHaveLength(1);
    expect(fromWebhook.runs[0]).toMatchObject({
      kind: 'webhook',
      counts: { unclassifiedActors: 1 },
      warnings: [UNCLASSIFIED_ACTORS_WARNING],
    });
    expect(JSON.stringify(fromWebhook)).not.toContain('UGONE');

    const queued = await setup();
    const connector = slack(undefined, { gone: ['UGONE'], members: ['UGONE', 'UMEMBER'] });
    let cursor: unknown;
    let unclassified = 0;
    for (let page = 0; page < 5 && cursor !== null; page++) {
      const report = await runBackfill(
        t.db,
        queued.ws,
        queued.connection,
        connector as unknown as Connector,
        { token: 'fake-slack' },
        {
          pages: 1,
          queuedPageId: randomUUID(),
          ...(cursor === undefined ? {} : { continuation: true, cursor }),
        },
      );
      unclassified += report.connectorStats.unclassifiedActors ?? 0;
      cursor = report.nextCursor;
    }
    expect(unclassified).toBeGreaterThan(0);
    const fromQueue = await t.db.tenant(queued.ws, (tx) =>
      listConnectionRuns(tx, { id: queued.connection }),
    );
    const walk = fromQueue.runs.find((run) => run.counts.unclassifiedActors);
    expect(walk?.counts.unclassifiedActors).toBe(unclassified);
    expect(walk?.warnings).toEqual([UNCLASSIFIED_ACTORS_WARNING]);
    expect(JSON.stringify(fromQueue)).not.toContain('UGONE');
  });

  it('adds no warning to a run that excluded nobody', async () => {
    const { ws, connection, deliver } = await setup();
    await processInbound(t.db, ws, await deliver('UONE', 1), prepareWith(slack()));
    const { runs } = await t.db.tenant(ws, (tx) => listConnectionRuns(tx, { id: connection }));
    expect(runs[0]?.warnings).toBeUndefined();
    expect(runs[0]?.counts.unclassifiedActors).toBeUndefined();
  });
});
