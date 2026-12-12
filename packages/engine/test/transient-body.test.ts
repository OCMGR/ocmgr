import { randomBytes } from 'node:crypto';
import { SourceKind, transientBody } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parsePost } from '../../connectors/discourse/src/parse.js';
import { GitHubConfig } from '../../connectors/github/src/config.js';
import { parseGitHubWebhook } from '../../connectors/github/src/webhook.js';
import { parseMessages } from '../../connectors/slack/src/parse.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { activityToCsv, exportActivityPages } from '../src/activity-export.js';
import { processInbound, pushSourceData, recordInbound } from '../src/inbound.js';
import { ingest } from '../src/ingest.js';
import { loadDeliverySubject } from '../src/routing/delivery.js';
import { createRoutingRule, evaluateActivity, routingCandidate } from '../src/routing.js';
import { buildRoutingMessage } from '../src/routing-message.js';

const at = '2026-09-24T12:00:00.000Z';

describe.skipIf(databaseUrl() === null)('transient message boundary', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function cardFor(ws: string, eventId: string) {
    return t.db.tenant(ws, async (tx) => {
      const candidate = await routingCandidate(tx, eventId);
      if (!candidate) throw new Error('missing routing candidate');
      const destination = await seedConnection(tx, 'slack');
      const rule = await createRoutingRule(tx, {
        name: 'Privacy invariant',
        source: candidate.source,
        eventTypes: [],
        filter: {},
        destinationConnectionId: destination,
        destinationChannelId: 'C123',
        checkDestination: async () => ({
          connector: 'slack',
          scopes: ['chat:write'],
          hasChatWrite: true,
          hasImWrite: false,
          joinChannels: false,
        }),
      });
      // The fixtures carry historical dates. Make the rule/connection older so
      // the real routing history guard permits this test's event.
      const before = new Date(Date.parse(candidate.occurredAt) - 86400000);
      await tx
        .update(schema.routingRules)
        .set({ createdAt: before })
        .where(eq(schema.routingRules.id, rule.id));
      await tx.update(schema.connections).set({ createdAt: before });
      const evaluated = await evaluateActivity(tx, eventId);
      expect(evaluated.created).toHaveLength(1);
      const delivery = evaluated.created[0];
      if (!delivery) throw new Error('missing delivery');
      return buildRoutingMessage((await loadDeliverySubject(tx, delivery.deliveryId)).subject);
    });
  }

  it.each(SourceKind.options)('%s words never reach graph, export or card', async (source) => {
    const ws = await seedWorkspace(t.system);
    // Random sentinel avoids printing or snapshotting message text even on failure.
    const words = randomBytes(40).toString('hex');
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, source);
      const ingestRunId = await seedIngestRun(tx, connectionId);
      const ctx = { connectionId, ingestRunId, now: () => at };
      const page =
        source === 'slack'
          ? parseMessages(ctx, 'support', [{ user: 'U1', ts: '1790251200.000001', text: words }], {
              storeMessageText: true,
            })
          : source === 'discourse'
            ? parsePost(
                ctx,
                { id: 1, user_id: 1, topic_id: 1, post_number: 1, raw: words, created_at: at },
                { baseUrl: 'https://forum.example', storeText: true },
              )
            : source === 'github'
              ? await parseGitHubWebhook(
                  {
                    ...ctx,
                    config: GitHubConfig.parse({ org: 'example' }),
                    credentials: {},
                    webhookVerified: true,
                  },
                  {
                    method: 'POST',
                    url: 'https://example.test/webhook',
                    headers: { 'x-github-event': 'issues' },
                    rawBody: JSON.stringify({
                      action: 'opened',
                      repository: { full_name: 'example/repo', owner: { login: 'example' } },
                      issue: {
                        number: 1,
                        created_at: at,
                        user: { id: 1, login: 'someone' },
                        body: words,
                      },
                    }),
                  },
                )
              : {
                  fragments: [],
                  activities: [
                    {
                      source,
                      connectionId,
                      ingestRunId,
                      externalId: 'fixture:message:1',
                      identityExternalId: 'fixture:author:1',
                      type: 'message',
                      occurredAt: at,
                      payload: { channel: 'support' },
                      ...transientBody(words),
                    },
                  ],
                };
      expect(page.activities.length).toBe(1);
      expect(page.activities[0]?.body === words).toBe(true);
      for (const a of page.activities)
        a.payload.nested = {
          text: words,
          items: [{ body: words, raw: words, content: words, message: words }],
        };
      const result = await ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: page.fragments,
        activities: page.activities,
      });
      expect(result.activityEvents).toBe(1);
      const stored = JSON.stringify({
        result,
        events: await tx.select().from(schema.activityEvents),
        observations: await tx.select().from(schema.observations),
      });
      for (let i = 0; i <= words.length - 12; i++)
        expect(stored.includes(words.slice(i, i + 12))).toBe(false);
      const [event] = await tx.select().from(schema.activityEvents);
      expect(
        JSON.stringify(event?.payload).match(/"(?:body|text|raw|content|message)":/),
      ).toBeNull();
    });
    for await (const page of exportActivityPages((fn) => t.db.tenant(ws, fn))) {
      const card = await cardFor(ws, page[0]?.id as string);
      const output = JSON.stringify({ page, csv: activityToCsv(page), card });
      for (let i = 0; i <= words.length - 12; i++)
        expect(output.includes(words.slice(i, i + 12))).toBe(false);
    }
  });

  it('maps inbound transport text transiently and never copies it into graph, receipts or exports', async () => {
    const ws = await seedWorkspace(t.system);
    const words = randomBytes(40).toString('hex');
    const received = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'generic');
      return pushSourceData(tx, {
        id: connection,
        payload: {
          activities: [
            { id: 'event1', userId: 'author1', type: 'message', occurredAt: at, text: words },
          ],
        },
      });
    });
    const receipt = await processInbound(t.db, ws, received.inbound_event_id);
    const stored = await t.db.tenant(ws, async (tx) =>
      JSON.stringify({
        receipt,
        events: await tx.select().from(schema.activityEvents),
        observations: await tx.select().from(schema.observations),
      }),
    );
    for (let i = 0; i <= words.length - 12; i++)
      expect(stored.includes(words.slice(i, i + 12))).toBe(false);
    for await (const page of exportActivityPages((fn) => t.db.tenant(ws, fn))) {
      const exported = JSON.stringify({ page, csv: activityToCsv(page) });
      for (let i = 0; i <= words.length - 12; i++)
        expect(exported.includes(words.slice(i, i + 12))).toBe(false);
    }
  });

  it('maps a verified native webhook through the transport log without copying its words', async () => {
    const ws = await seedWorkspace(t.system);
    const words = randomBytes(40).toString('hex');
    const received = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      return recordInbound(tx, {
        connectionId,
        verified: true,
        headers: { 'x-github-event': 'issues' },
        raw: Buffer.from(
          JSON.stringify({
            action: 'opened',
            repository: { full_name: 'example/repo', owner: { login: 'example' } },
            issue: { number: 1, created_at: at, user: { id: 1, login: 'someone' }, body: words },
          }),
        ),
      });
    });
    const receipt = await processInbound(
      t.db,
      ws,
      received.inbound_event_id,
      async ({ row, connection, runId }) => {
        const page = await parseGitHubWebhook(
          {
            connectionId: connection.id,
            ingestRunId: runId,
            now: () => at,
            config: GitHubConfig.parse({ org: 'example' }),
            credentials: {},
            webhookVerified: true,
          },
          {
            method: 'POST',
            url: 'https://example.test/webhook',
            headers: { 'x-github-event': 'issues' },
            rawBody: row.rawPayload?.toString('utf8') ?? JSON.stringify(row.payload),
          },
        );
        expect(page.activities[0]?.body === words).toBe(true);
        return { page };
      },
    );
    const stored = await t.db.tenant(ws, async (tx) =>
      JSON.stringify({
        receipt,
        events: await tx.select().from(schema.activityEvents),
        observations: await tx.select().from(schema.observations),
      }),
    );
    for (let i = 0; i <= words.length - 12; i++)
      expect(stored.includes(words.slice(i, i + 12))).toBe(false);
    for await (const page of exportActivityPages((fn) => t.db.tenant(ws, fn))) {
      const card = await cardFor(ws, page[0]?.id as string);
      const output = JSON.stringify({ page, csv: activityToCsv(page), card });
      for (let i = 0; i <= words.length - 12; i++)
        expect(output.includes(words.slice(i, i + 12))).toBe(false);
    }
  });

  it('normalises and bounds the transient body', () => {
    expect(transientBody('  one\n\t two  ')).toEqual({ body: 'one two' });
    expect(transientBody('x'.repeat(5000)).body?.length).toBe(4000);
    expect(transientBody(null)).toEqual({});
  });
});
