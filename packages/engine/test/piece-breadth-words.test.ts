/**
 * Words never land. Each piece mapping is run against recorded vendor shapes
 * carrying a random sentinel in every field it must never store — a YouTube
 * comment's words, Typeform
 * answers and hidden fields nobody named, Calendly questions and answers and
 * cancellation reasons, Zoom registration questions — and the database is
 * searched for it afterwards: activity, observations, identities, community
 * events and the activity export.
 *
 * A Typeform delivery's raw body is the one copy that does hold every answer
 * (ADR 0021's transport log, 30 days); the last case checks an erasure nulls
 * it.
 */
import { randomBytes } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { fakeRuntime } from '../../pieces/host/test/breadth-fakes.js';
import { activityToCsv, exportActivityPages } from '../src/activity-export.js';
import { runBackfill } from '../src/backfill.js';
import { createConnection } from '../src/connections.js';
import { processInbound, recordInbound } from '../src/inbound.js';
import { redactMember } from '../src/redact.js';

describe.skipIf(databaseUrl() === null)('breadth-piece words never land', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `words:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  /** Every 12-character window of `words`, searched for in everything stored. */
  async function expectNowhere(ws: string, words: string) {
    const stored = await t.db.tenant(ws, async (tx) =>
      JSON.stringify({
        activity: await tx.select().from(schema.activityEvents),
        observations: await tx.select().from(schema.observations),
        identities: await tx.select().from(schema.identities),
        events: await tx.select().from(schema.communityEvents),
      }),
    );
    let exported = '';
    for await (const page of exportActivityPages((fn) => t.db.tenant(ws, fn)))
      exported += JSON.stringify(page) + activityToCsv(page);
    for (let i = 0; i <= words.length - 12; i++) {
      expect(stored.includes(words.slice(i, i + 12))).toBe(false);
      expect(exported.includes(words.slice(i, i + 12))).toBe(false);
    }
    return stored;
  }

  async function backfill(
    ws: string,
    kind: string,
    runtime: ReturnType<typeof fakeRuntime>,
    config: Record<string, unknown>,
  ) {
    const credentials = { access_token: 'token', apiKey: 'token' };
    const connector = createPieceConnector(pieceMapping(kind), runtime) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind, config, credentials }, connector),
    );
    await runBackfill(t.db, ws, connection.id, connector, credentials);
    return { connector, connection };
  }

  it('youtube: comment words travel only as the transient body', async () => {
    const ws = await seedWorkspace(t.system);
    const words = randomBytes(40).toString('hex');
    const comment = (id: string, channel: string) => ({
      id,
      snippet: {
        authorDisplayName: channel,
        authorChannelId: { value: `UC${channel.padEnd(22, 'x')}` },
        authorChannelUrl: `https://www.youtube.com/channel/UC${channel}`,
        textDisplay: words,
        textOriginal: words,
        likeCount: 3,
        publishedAt: '2026-09-15T10:00:00Z',
      },
    });
    const runtime = fakeRuntime((url) => {
      if (url === '/playlistItems')
        return {
          status: 200,
          body: {
            items: [
              {
                snippet: {
                  title: 'Launch video',
                  description: words,
                  resourceId: { videoId: 'dQw4w9WgXcQ' },
                },
              },
            ],
          },
        };
      if (url === '/commentThreads')
        return {
          status: 200,
          body: {
            items: [
              {
                id: 'T1',
                snippet: {
                  videoId: 'dQw4w9WgXcQ',
                  // YouTube always sends the count; the reply walk follows it.
                  totalReplyCount: 1,
                  topLevelComment: comment('C1', 'ada'),
                },
                replies: { comments: [comment('C1.R1', 'grace')] },
              },
            ],
          },
        };
      if (url === '/comments') {
        const reply = comment('C1.R1', 'grace');
        return {
          status: 200,
          body: { items: [{ ...reply, snippet: { ...reply.snippet, parentId: 'C1' } }] },
        };
      }
      return undefined;
    });
    await backfill(ws, 'piece:youtube', runtime, { uploads_playlist: `UU${'a'.repeat(22)}` });
    const stored = await expectNowhere(ws, words);
    expect(stored).toContain('youtube:video:dQw4w9WgXcQ');
  });

  it('zoom: registration questions, comments and phone numbers never land', async () => {
    const ws = await seedWorkspace(t.system);
    const words = randomBytes(40).toString('hex');
    const runtime = fakeRuntime((url) => {
      if (url === '/users/me/webinars')
        return {
          status: 200,
          body: {
            next_page_token: '',
            webinars: [
              {
                id: 85746065432,
                topic: 'Community call',
                agenda: words,
                start_time: '2026-09-10T17:00:00Z',
                join_url: `https://zoom.us/w/1?tk=${words}`,
              },
            ],
          },
        };
      if (url === '/webinars/85746065432/registrants')
        return {
          status: 200,
          body: {
            next_page_token: '',
            registrants: [
              {
                id: 'r1',
                email: 'ada@example.com',
                first_name: 'Ada',
                create_time: '2026-09-01T00:00:00Z',
                phone: words,
                comments: words,
                custom_questions: [{ title: 'Why?', value: words }],
                join_url: words,
              },
            ],
          },
        };
      if (url === '/past_webinars/85746065432/participants')
        return {
          status: 200,
          body: {
            next_page_token: '',
            participants: [
              {
                id: 'z1',
                registrant_id: 'r1',
                name: 'Ada',
                join_time: '2026-09-10T17:01:00Z',
                duration: 3420,
                location: words,
              },
            ],
          },
        };
      return undefined;
    });
    await backfill(ws, 'piece:zoom', runtime, {});
    const stored = await expectNowhere(ws, words);
    expect(stored).not.toContain('3420');
  });

  it('calendly: questions, answers, reasons and reminders never land', async () => {
    const ws = await seedWorkspace(t.system);
    const words = randomBytes(40).toString('hex');
    const runtime = fakeRuntime((url) => {
      if (url === '/scheduled_events')
        return {
          status: 200,
          body: {
            collection: [
              {
                uri: 'https://api.calendly.com/scheduled_events/EV-1',
                name: 'Office hours',
                status: 'active',
                start_time: '2026-09-08T15:00:00Z',
                location: { type: 'physical', location: words },
                meeting_notes_plain: words,
              },
            ],
            pagination: { next_page_token: null },
          },
        };
      if (url === '/scheduled_events/EV-1/invitees')
        return {
          status: 200,
          body: {
            collection: [
              {
                uri: 'https://api.calendly.com/scheduled_events/EV-1/invitees/INV-1',
                email: 'grace@example.com',
                name: 'Grace Hopper',
                status: 'canceled',
                created_at: '2026-09-01T09:00:00Z',
                text_reminder_number: words,
                questions_and_answers: [{ question: 'Topic?', answer: words }],
                cancellation: { created_at: '2026-09-02T09:00:00Z', reason: words },
                tracking: { utm_source: words },
              },
            ],
            pagination: { next_page_token: null },
          },
        };
      return undefined;
    });
    await backfill(ws, 'piece:calendly', runtime, {
      user: 'https://api.calendly.com/users/U-1',
      organization: 'https://api.calendly.com/organizations/O-1',
    });
    await expectNowhere(ws, words);
  });

  it('typeform: only the named fields land, and erasure nulls the raw delivery', async () => {
    const ws = await seedWorkspace(t.system);
    const words = randomBytes(40).toString('hex');
    const response = {
      form_id: 'lT4Z3j',
      token: 'tok-1',
      submitted_at: '2026-09-20T09:00:00Z',
      hidden: { member_id: 'm-1234', utm_source: words },
      metadata: { user_agent: words, referer: words },
      calculated: { score: 42 },
      definition: { id: 'lT4Z3j', title: 'Community survey', fields: [{ title: words }] },
      answers: [
        { type: 'email', email: 'ada@example.com', field: { ref: 'work_email' } },
        { type: 'email', email: `${words}@example.com`, field: { ref: 'personal_email' } },
        { type: 'text', text: words, field: { ref: 'feedback' } },
        { type: 'choice', choice: { label: words }, field: { ref: 'role' } },
      ],
    };
    const runtime = fakeRuntime((url, query) => {
      if (url === '/forms/lT4Z3j')
        return { status: 200, body: { id: 'lT4Z3j', title: 'Community survey' } };
      if (url === '/forms/lT4Z3j/responses')
        // Typeform pages backwards with `before`; the second page is empty.
        return {
          status: 200,
          body: { items: query.before ? [] : [{ ...response, token: 'tok-0' }] },
        };
      return undefined;
    });
    const { connector, connection } = await backfill(ws, 'piece:typeform', runtime, {
      form_id: 'lT4Z3j',
      identity_field: 'member_id',
      email_field_ref: 'work_email',
    });
    // A live delivery, as the gateway records it after checking the signature.
    const raw = Buffer.from(
      JSON.stringify({ event_type: 'form_response', form_response: response }),
    );
    const received = await t.db.tenant(ws, (tx) =>
      recordInbound(tx, { connectionId: connection.id, verified: true, headers: {}, raw }),
    );
    await processInbound(
      t.db,
      ws,
      received.inbound_event_id,
      async ({ row, connection, runId }) => {
        const handle = connector.handleWebhook;
        if (!handle) throw new Error('typeform has a webhook');
        const page = await handle(
          {
            connectionId: connection.id,
            ingestRunId: runId,
            config: connector.configSchema.parse(connection.config),
            credentials: {},
            now: () => '2026-09-20T09:00:01.000Z',
            webhookVerified: true,
          },
          {
            method: 'POST',
            url: 'https://ocmgr.test/webhooks/piece/c/s',
            headers: {},
            rawBody: row.rawPayload?.toString('utf8') ?? JSON.stringify(row.payload),
          },
        );
        return { page };
      },
    );
    const stored = await expectNowhere(ws, words);
    expect(stored).toContain('ada@example.com');
    expect(stored).toContain('respondent:m-1234');
    // The transport copy holds every answer, for its 30 days, until an erasure.
    const member = await t.db.tenant(ws, async (tx) => {
      const [identity] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.externalId, 'respondent:m-1234'));
      return identity?.memberId as string;
    });
    await redactMember(t.db, ws, { memberId: member, reason: 'erasure request' });
    const [inbound] = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.id, received.inbound_event_id)),
    );
    expect(inbound?.rawPayload ?? null).toBeNull();
    expect(inbound?.payload ?? null).toBeNull();
    expect(inbound?.redactedAt).not.toBeNull();
  });
});
