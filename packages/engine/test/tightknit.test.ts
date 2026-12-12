import { createSlackApiConnector } from '@ocmgr/connector-slack';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeTightknit, sitePost } from '../../connectors/tightknit/test/fake-tightknit.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackfill } from '../src/backfill.js';
import { createConnection, updateConnection } from '../src/connections.js';
import { classifyError } from '../src/errors.js';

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

describe.skipIf(databaseUrl() === null)('Tightknit fills the Slack bot gap', () => {
  let t: TestDatabase;
  let fake: Awaited<ReturnType<typeof fakeTightknit>>;
  beforeAll(async () => {
    t = await freshDatabase();
    fake = await fakeTightknit();
  });
  afterAll(async () => {
    await fake?.close();
    await t?.close();
  });
  it('resumes unread history when a feed returns after a mid-walk 404', async () => {
    const provider = await fakeTightknit();
    try {
      provider.posts.splice(
        0,
        provider.posts.length,
        ...[3, 2, 1].map((n) =>
          sitePost(`post-${n}`, {
            content_created_at: `2026-09-2${n}T00:00:00Z`,
            slack_message: { message_ts: 1790000000 + n },
          }),
        ),
      );
      provider.feeds.push({ ...provider.feeds[0], id: 'other' });
      provider.postsByFeed.set('other', [
        sitePost('other', {
          slack_message: { message_ts: 1790000004 },
        }),
      ]);
      let missing = true;
      const fetcher: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        if (url.origin === 'https://api.tightknit.ai') {
          if (
            missing &&
            url.pathname.endsWith('/feed-1/posts') &&
            url.searchParams.get('page') === '1'
          )
            return new Response(null, { status: 404 });
          return provider.fetch(input, init);
        }
        const method = url.pathname.split('/').pop();
        const data: Record<string, unknown> = {
          'auth.test': { team_id: 'T1' },
          'conversations.list': { channels: [GENERAL] },
          'conversations.info': { channel: GENERAL },
          'users.list': {
            members: [{ id: 'U1', is_bot: false, name: 'ada', profile: { real_name: 'Ada' } }],
          },
          'conversations.members': { members: ['U1'] },
        };
        if (!method || !data[method]) throw new Error('Unexpected fake Slack method');
        return Response.json({
          ok: true,
          ...(data[method] as object),
          response_metadata: { next_cursor: '' },
        });
      };
      const connector = createSlackApiConnector({
        fetch: fetcher,
        sleep: async () => {},
      }) as unknown as Connector;
      const ws = await seedWorkspace(t.system);
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          {
            kind: 'slack',
            config: { history: false, pacing: 0, tightknit: { enabled: true } },
          },
          connector,
        ),
      );
      const credentials = { token: 'fake-slack', tightknitApiKey: 'fake-tightknit' };
      const first = await runBackfill(t.db, ws, connection.id, connector, credentials);
      expect(first.nextCursor).toBeNull();
      expect(first.connectorStats.missingFeeds).toBe(1);
      expect(first.activityEvents).toBe(3); // join, newest post and the other feed
      missing = false;
      for (let poll = 0; poll < 2; poll++)
        await runBackfill(t.db, ws, connection.id, connector, credentials, { kind: 'poll' });
      const activities = await t.db.tenant(ws, (tx) => tx.select().from(schema.activityEvents));
      expect(
        activities
          .filter((a) => a.type === 'message')
          .map((a) => a.externalId)
          .sort(),
      ).toEqual([1, 2, 3, 4].map((n) => `msg:C1:179000000${n}.000000`));
      expect(
        provider.requests.some(
          (url) => url.pathname.endsWith('/feed-1/posts') && url.searchParams.get('page') === '2',
        ),
      ).toBe(true);
    } finally {
      await provider.close();
    }
  });
  it('adds one site post to existing history, same author/thread, no new identity, words or email', async () => {
    const ws = await seedWorkspace(t.system);
    const c = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({ kind: 'slack', name: 'Slack', config: { history: true, pacing: 0 } })
        .returning();
      if (!row) throw new Error('missing connection');
      return row.id;
    });
    let unavailableAuthor = true;
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).startsWith('https://api.tightknit.ai')) return fake.fetch(input, init);
      const method = new URL(String(input)).pathname.split('/').pop();
      const data: Record<string, unknown> = {
        'auth.test': { team_id: 'T1' },
        'conversations.list': { channels: [GENERAL] },
        'conversations.info': { channel: GENERAL },
        // Slack lists an app's bot user beside the people; that is what keeps
        // its posts out, since a bot_id alone no longer does (a person can post
        // through an app with their own token).
        'users.list': {
          members: [
            { id: 'U1', is_bot: false, name: 'ada', profile: { real_name: 'Ada' } },
            { id: 'BOT', is_bot: true, name: 'bot', profile: { real_name: 'Bot' } },
          ],
        },
        'conversations.members': { members: ['U1'] },
        'conversations.history': {
          messages: [
            { user: 'U1', ts: '1790000000.000001', text: 'PRIVATE SLACK WORDS' },
            { user: 'BOT', bot_id: 'B1', ts: '1790000000.000005', text: 'PRIVATE BOT WORDS' },
            {
              user: 'U1',
              ts: '1790000000.000006',
              thread_ts: '1790000000.000005',
              text: 'PRIVATE REPLY WORDS',
            },
          ],
        },
      };
      // An author Slack has not classified stays retryable while the failure may
      // be about access. `user_not_found` advances instead (actors.test.ts).
      if (method === 'users.info') {
        expect(new URLSearchParams(String(init?.body ?? '')).get('user')).toBe('UNKNOWN');
        return Response.json(
          unavailableAuthor
            ? { ok: false, error: 'missing_scope' }
            : { ok: true, user: { id: 'UNKNOWN', is_bot: true } },
        );
      }
      if (!method || !data[method]) throw new Error('Unexpected fake Slack method');
      return Response.json({
        ok: true,
        ...(data[method] as object),
        response_metadata: { next_cursor: '' },
      });
    };
    const connector = createSlackApiConnector({
      fetch: fetcher,
      sleep: async () => {},
    }) as unknown as Connector;
    const credentials = { token: 'fake-slack', tightknitApiKey: 'fake-tightknit' };
    const first = await runBackfill(t.db, ws, c, connector, credentials);
    expect(first.identitiesCreated).toBe(1);
    expect(fake.requests).toHaveLength(0);
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ config: { history: true, pacing: 0, tightknit: { enabled: true } } })
        .where(eq(schema.connections.id, c)),
    );
    fake.posts.push(
      sitePost('null', { author: { slack_user_id: null } }),
      sitePost('unknown', { author: { slack_user_id: 'UNKNOWN' } }),
    );
    const interruptedWarnings: unknown[] = [];
    let committedBeforeFailure = 0;
    await expect(
      runBackfill(t.db, ws, c, connector, credentials, {
        onPage: (page) => {
          committedBeforeFailure += page.activityEvents;
        },
        log: (_message, fields) => {
          if (fields?.warning) interruptedWarnings.push(fields.warning);
        },
      }),
    ).rejects.toThrow('missing_scope');
    expect(committedBeforeFailure).toBe(1);
    unavailableAuthor = false;
    const added = await runBackfill(t.db, ws, c, connector, credentials);
    expect(added.activityEvents).toBe(0);
    expect(committedBeforeFailure + added.activityEvents).toBe(1);
    expect(added.identitiesCreated).toBe(0);
    expect(added.observations).toBe(0);
    // Only the pending unknown-author page remains; the null-author page was
    // already skipped by the interrupted run, as its warning below confirms.
    expect(added.connectorStats.skipped).toBe(1);
    expect([...interruptedWarnings, ...added.warnings]).toContain(
      '1 Tightknit site posts skipped: no usable Slack message or existing Slack author identity.',
    );
    expect((await runBackfill(t.db, ws, c, connector, credentials)).activityEvents).toBe(0);
    await t.db.tenant(ws, async (tx) => {
      const identities = await tx.select().from(schema.identities);
      expect(identities).toHaveLength(1);
      const activities = await tx.select().from(schema.activityEvents);
      const root = activities.find((a) => a.externalId === 'msg:C1:1790000000.000005');
      const reply = activities.find((a) => a.externalId === 'msg:C1:1790000000.000006');
      expect(root).toMatchObject({
        identityId: identities[0]?.id,
        threadRef: 'slack:C1:1790000000.000005',
        type: 'message',
      });
      expect(root?.threadRef).toBe(reply?.threadRef);
      expect(activities.filter((a) => a.externalId === 'msg:C1:1790000000.000001')).toHaveLength(1);
      const observations = await tx.select().from(schema.observations);
      expect(observations.filter((o) => o.field === 'email')).toEqual([]);
      const persisted = {
        activities,
        observations,
        events: await tx.select().from(schema.outboundEvents),
        runs: await tx.select().from(schema.ingestRuns),
        store: await tx.select().from(schema.pieceStore),
      };
      expect(JSON.stringify(persisted)).not.toContain('PRIVATE');
      expect(JSON.stringify(persisted)).not.toContain('private@tightknit.test');
    });
  });
  it('stores the nested tightknit switch from create and update, and refuses the dotted input name as a key', async () => {
    // The CLI, REST and MCP all reach createConnection / updateConnection;
    // dotted keys must be refused so a requested setting is not silently lost.
    const ws = await seedWorkspace(t.system);
    const connector = createSlackApiConnector() as unknown as Connector;
    const refused = (config: Record<string, unknown>) =>
      t.db
        .tenant(ws, (tx) => createConnection(tx, { kind: 'slack', config }, connector))
        .then(
          () => null,
          (err: unknown) => classifyError(err),
        );
    const dotted = await refused({ 'tightknit.enabled': true });
    expect(dotted).toMatchObject({ code: 'USAGE' });
    expect(dotted?.message).toContain('{"tightknit":{"enabled":…}}');
    expect(await refused({ tightknit: { enabld: true } })).toMatchObject({ code: 'USAGE' });
    const created = await t.db.tenant(ws, (tx) =>
      createConnection(tx, { kind: 'slack', config: {} }, connector),
    );
    await expect(
      t.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: created.id,
          config: { 'tightknit.enabled': true },
          connectorFor: () => connector,
        }),
      ),
    ).rejects.toMatchObject({ issues: [expect.objectContaining({ code: 'unrecognized_keys' })] });
    const updated = await t.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId: created.id,
        config: { tightknit: { enabled: true } },
        connectorFor: () => connector,
      }),
    );
    expect(updated.config.tightknit).toEqual({ enabled: true });
    expect(updated.changed).toEqual(['tightknit']);
  });
});
