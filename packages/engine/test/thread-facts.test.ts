/**
 * Thread facts: Tightknit titles and answers the threads Slack-authored posts
 * start. Every surface that shows a title falls back to the fact, and erasing
 * the root author erases the title for good.
 */
import { createSlackApiConnector } from '@ocmgr/connector-slack';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeTightknit } from '../../connectors/tightknit/test/fake-tightknit.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackfill } from '../src/backfill.js';
import { listActivity, listBusyThreads } from '../src/query.js';
import { redactMember } from '../src/redact.js';
import { loadMemberCard } from '../src/routing/cards.js';
import { loadDeliverySubject } from '../src/routing/delivery.js';
import { writeThreadFacts } from '../src/thread-facts.js';

const ROOT_TS = '1790000000.000001';
const SITE_TS = '1790000000.000005';
const ROOT_REF = `slack:C1:${ROOT_TS}`;
const SITE_REF = `slack:C1:${SITE_TS}`;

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

describe.skipIf(databaseUrl() === null)('thread facts', () => {
  let t: TestDatabase;
  let fake: Awaited<ReturnType<typeof fakeTightknit>>;
  beforeAll(async () => {
    t = await freshDatabase();
    fake = await fakeTightknit({ pageSize: 50 });
  });
  afterAll(async () => {
    await fake?.close();
    await t?.close();
  });

  /** A Slack connection whose history holds the Slack-authored root and a reply to it. */
  async function setup() {
    const ws = await seedWorkspace(t.system);
    const config = { history: true, pacing: 0, tightknit: { enabled: true } };
    const c = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({ kind: 'slack', name: 'Slack', config })
        .returning();
      if (!row) throw new Error('missing connection');
      return row.id;
    });
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).startsWith('https://api.tightknit.ai')) return fake.fetch(input, init);
      const method = new URL(String(input)).pathname.split('/').pop() ?? '';
      if (method === 'users.info') {
        const user = new URLSearchParams(String(init?.body ?? '')).get('user');
        expect(['U1', 'U2']).toContain(user);
        return Response.json({ ok: true, user: { id: user, is_bot: false } });
      }
      const data: Record<string, unknown> = {
        'auth.test': { team_id: 'T1' },
        'conversations.list': { channels: [GENERAL] },
        'conversations.info': { channel: GENERAL },
        'users.list': {
          members: [
            { id: 'U1', is_bot: false, name: 'ada', profile: { real_name: 'Ada' } },
            { id: 'U2', is_bot: false, name: 'bo', profile: { real_name: 'Bo' } },
          ],
        },
        // No membership rows: their ingest-clock stamp would headline the member card.
        'conversations.members': { members: [] },
        'conversations.history': {
          messages: [
            { user: 'U1', ts: ROOT_TS, text: 'PRIVATE ROOT WORDS' },
            { user: 'U2', ts: '1790000000.000002', thread_ts: ROOT_TS, text: 'PRIVATE REPLY' },
          ],
        },
      };
      if (!data[method]) throw new Error(`Unexpected fake Slack method ${method}`);
      return Response.json({ ok: true, ...(data[method] as object) });
    };
    const connector = createSlackApiConnector({
      fetch: fetcher,
      sleep: async () => {},
    }) as unknown as Connector;
    const credentials = { token: 'fake-slack', tightknitApiKey: 'fake-tightknit' };
    const ingest = () => runBackfill(t.db, ws, c, connector, credentials);
    const facts = () =>
      t.db.tenant(ws, (tx) =>
        tx.select().from(schema.threadFacts).orderBy(schema.threadFacts.threadRef),
      );
    return { ws, c, ingest, facts };
  }

  /** The fake's two posts: one Slack-authored (the history root), one written on the site. */
  function resetPosts(): void {
    const [slackPost, sitePost] = fake.posts as Record<string, unknown>[];
    Object.assign(slackPost ?? {}, {
      title: 'How do I rotate keys?',
      selected_answer_message_ids: [],
      comments_count: 1,
      latest_activity_at: '2026-09-21T13:00:00Z',
      slack_message: {
        message_ts: Number(ROOT_TS),
        permalink: 'https://acme.slack.com/archives/C1/p1790000000000001',
      },
      author: { slack_user_id: 'U1', email: 'private@tightknit.test' },
    });
    Object.assign(sitePost ?? {}, {
      title: 'Site question',
      selected_answer_message_ids: [],
      author: { slack_user_id: 'U1', email: 'private@tightknit.test' },
    });
  }

  it('a Slack-authored post yields a fact and no activity row; a site post yields both', async () => {
    resetPosts();
    const s = await setup();
    const report = await s.ingest();
    expect(report.done).toBe(true);
    const facts = await s.facts();
    expect(facts.map((f) => [f.threadRef, f.origin, f.title, f.source])).toEqual([
      [ROOT_REF, 'slack', 'How do I rotate keys?', 'tightknit'],
      [SITE_REF, 'site', 'Site question', 'tightknit'],
    ]);
    expect(facts[0]).toMatchObject({
      url: 'https://acme.slack.com/archives/C1/p1790000000000001',
      answerCount: 1,
      answeredAt: null,
      postedAt: new Date('2026-09-21T12:00:00Z'),
    });
    await t.db.tenant(s.ws, async (tx) => {
      const [ada] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.externalId, 'U1'));
      expect(facts.every((f) => f.rootIdentityId === ada?.id)).toBe(true);
      const activities = await tx.select().from(schema.activityEvents);
      // The Slack root and its reply from history, and the site post: the
      // Slack-authored post adds no row of its own.
      const messages = activities.filter((a) => a.type === 'message');
      expect(messages.map((a) => a.externalId).sort()).toEqual([
        `msg:C1:${ROOT_TS}`,
        'msg:C1:1790000000.000002',
        `msg:C1:${SITE_TS}`,
      ]);
      const persisted = JSON.stringify({ facts, activities });
      expect(persisted).not.toContain('PRIVATE');
      expect(persisted).not.toContain('private@tightknit.test');
    });
    const again = await s.facts();
    await s.ingest();
    expect(await s.facts()).toEqual(again);
  });

  it('upserts an edited title and a selected answer, and keeps when the answer was first seen', async () => {
    resetPosts();
    const s = await setup();
    await s.ingest();
    const [slackPost] = fake.posts as Record<string, unknown>[];
    Object.assign(slackPost ?? {}, {
      title: 'How do I rotate API keys?',
      selected_answer_message_ids: ['m-answer'],
      latest_activity_at: '2026-09-22T09:00:00Z',
      comments_count: 2,
    });
    await s.ingest();
    const [edited] = await s.facts();
    expect(edited).toMatchObject({
      title: 'How do I rotate API keys?',
      answeredAt: new Date('2026-09-22T09:00:00Z'),
      answerCount: 2,
    });
    Object.assign(slackPost ?? {}, { latest_activity_at: '2026-09-23T09:00:00Z' });
    await s.ingest();
    expect((await s.facts())[0]?.answeredAt).toEqual(new Date('2026-09-22T09:00:00Z'));
    Object.assign(slackPost ?? {}, { selected_answer_message_ids: [] });
    await s.ingest();
    expect((await s.facts())[0]?.answeredAt).toBeNull();
  });

  it('gives the root its fact title on every surface that shows one, and says it is answered', async () => {
    resetPosts();
    const [slackPost] = fake.posts as Record<string, unknown>[];
    Object.assign(slackPost ?? {}, { selected_answer_message_ids: ['m-answer'] });
    const s = await setup();
    await s.ingest();
    await t.db.tenant(s.ws, async (tx) => {
      // list_activity, and the member activity tab, which reads the same feed.
      const feed = await listActivity(tx, {});
      const root = feed.events.find((e) => e.threadRef === ROOT_REF && e.actor === 'slack:U1');
      const reply = feed.events.find((e) => e.actor === 'slack:U2');
      expect(root?.title).toBe('How do I rotate keys?');
      expect(root?.url).toBe('https://acme.slack.com/archives/C1/p1790000000000001');
      expect(reply?.url).toBe(root?.url);
      expect(reply?.threadRef).toBe(ROOT_REF);
      expect(reply?.title).toBe('How do I rotate keys?');
      const [ada] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.externalId, 'U1'));
      const tab = await listActivity(tx, { memberId: ada?.memberId ?? '' });
      expect(tab.events.find((e) => e.threadRef === ROOT_REF)?.title).toBe('How do I rotate keys?');
      // A site post's own title wins over the fact's.
      expect(feed.events.find((e) => e.threadRef === SITE_REF)?.title).toBe('Site question');

      const busy = await listBusyThreads(tx, { since: '2020-01-01T00:00:00Z' });
      expect(busy.threads.find((th) => th.threadRef === ROOT_REF)).toMatchObject({
        title: 'How do I rotate keys?',
        answered: true,
        needsReply: false,
        replies: 1,
      });

      // A routed card for the root, and the member card headlined by it.
      const [rootRow] = await tx
        .select()
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.externalId, `msg:C1:${ROOT_TS}`));
      const [rule] = await tx
        .insert(schema.routingRules)
        .values({
          name: 'Questions',
          sourceKind: 'slack',
          destinationConnectionId: s.c,
          channelId: 'C0SUPPORT',
        } as typeof schema.routingRules.$inferInsert)
        .returning();
      const [delivery] = await tx
        .insert(schema.deliveries)
        .values({
          ruleId: rule?.id ?? '',
          activityId: rootRow?.id ?? '',
          channelId: 'C0SUPPORT',
        } as typeof schema.deliveries.$inferInsert)
        .returning();
      const { subject } = await loadDeliverySubject(tx, delivery?.id ?? '');
      expect(subject.event.title).toBe('How do I rotate keys?');
      // Both root and reply cards can use the source's thread title.
      expect((await loadMemberCard(tx, ada?.memberId ?? '')).event.title).toBe(
        'How do I rotate keys?',
      );
    });
  });

  it('erasing the root author nulls the fact, and a re-read of the feed does not restore it', async () => {
    resetPosts();
    const s = await setup();
    await s.ingest();
    const memberId = await t.db.tenant(s.ws, async (tx) => {
      const [ada] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.externalId, 'U1'));
      return ada?.memberId ?? '';
    });
    const erased = await redactMember(t.db, s.ws, { memberId, reason: 'Erasure test' });
    expect(erased.threadFacts).toBe(2);
    for (const fact of await s.facts())
      expect(fact).toMatchObject({ title: null, url: null, redactedAt: expect.any(Date) });
    const report = await s.ingest();
    // Erased authors are excluded before graph ingestion, including facts.
    expect(report.erasedDropped).toBe(0);
    expect(
      (report.connectorStats.excludedNonHumanActivities ?? 0) +
        (report.connectorStats.skipped ?? 0),
    ).toBeGreaterThanOrEqual(2);
    for (const fact of await s.facts()) expect(fact).toMatchObject({ title: null, url: null });
    await t.db.tenant(s.ws, async (tx) => {
      const feed = await listActivity(tx, {});
      expect(feed.events.some((e) => e.title === 'How do I rotate keys?')).toBe(false);
      // The app role cannot write an erased fact back either.
      await expect(
        tx
          .update(schema.threadFacts)
          .set({ title: 'restored' })
          .where(eq(schema.threadFacts.threadRef, ROOT_REF)),
      ).rejects.toThrow();
    });
  });

  /*
   * A fact read before its root author's account exists is written with
   * `root_identity_id` null, and the account can arrive later (a member list
   * read after the feed, a later page). Erasure also checks the root's external
   * id within the account's id scope, so it finds the fact even without
   * `root_identity_id`.
   */
  it('erases a fact written before its root author’s account existed', async () => {
    const ws = await seedWorkspace(t.system);
    const { slack, other } = await t.db.tenant(ws, async (tx) => {
      const ids = [];
      for (const name of ['Slack', 'Other Slack'])
        ids.push(
          (
            await tx
              .insert(schema.connections)
              // Tightknit is a stream of a Slack connection, not a kind of its
              // own: this is the connection production writes facts on.
              .values({
                kind: 'slack',
                name,
                config: { teamId: 'T1', tightknit: { enabled: true } },
              })
              .returning()
          )[0]?.id ?? '',
        );
      const [slack = '', other = ''] = ids;
      const fact = (ref: string, root: string) => ({
        threadRef: ref,
        title: `Question from ${root}`,
        url: `https://acme.slack.com/archives/C1/${root}`,
        answeredAt: null,
        answerCount: 0,
        origin: 'slack' as const,
        postedAt: '2026-09-21T12:00:00Z',
        rootExternalId: root,
        source: 'tightknit' as const,
      });
      // Nobody holds U7 or U8 on either connection yet; U9 is somebody else's.
      await writeThreadFacts(tx, slack, [
        fact('slack:C1:1.1', 'U7'),
        fact('slack:C1:1.2', 'U9'),
        fact('slack:C1:1.3', 'U8'),
      ]);
      return { slack, other };
    });
    // The accounts arrive afterwards: U7 on the facts' own connection, U8 on a
    // second connection to the same Slack (a global id scope, ADR 0016).
    const memberId = await t.db.tenant(ws, async (tx) => {
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw Error('member');
      await tx.execute(sql`insert into identities(connection_id, source_kind, external_id, member_id) values
        (${slack}::uuid, 'slack', 'U7', ${member.id}::uuid),
        (${other}::uuid, 'slack', 'U8', ${member.id}::uuid)`);
      const [bystander] = await tx.insert(schema.members).values({}).returning();
      await tx.execute(sql`insert into identities(connection_id, source_kind, external_id, member_id)
        values (${slack}::uuid, 'slack', 'U9', ${bystander?.id}::uuid)`);
      return member.id;
    });
    const erased = await redactMember(t.db, ws, { memberId, reason: 'Erasure test' });
    expect(erased.threadFacts).toBe(2);
    const facts = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.threadFacts).orderBy(schema.threadFacts.threadRef),
    );
    expect(facts.map((f) => [f.threadRef, f.title])).toEqual([
      ['slack:C1:1.1', null],
      ['slack:C1:1.2', 'Question from U9'],
      ['slack:C1:1.3', null],
    ]);
  });

  it('keeps one workspace’s facts out of another’s', async () => {
    resetPosts();
    const a = await setup();
    const b = await setup();
    await a.ingest();
    expect(await a.facts()).toHaveLength(2);
    expect(await b.facts()).toHaveLength(0);
    await expect(
      t.db.tenant(b.ws, (tx) =>
        tx.insert(schema.threadFacts).values({
          workspaceId: a.ws,
          connectionId: a.c,
          threadRef: 'slack:C1:1.000000',
          title: 'Cross-tenant',
          origin: 'site',
          postedAt: new Date(),
          source: 'tightknit',
        }),
      ),
    ).rejects.toThrow();
  });
});
