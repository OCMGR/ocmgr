/**
 * An erased person's activity keeps its `ref` only as a surrogate.
 *
 * `activity_events.ref` locates activity on its source and can contain a
 * personal title slug or profile handle. Like `redactThreadFacts`, erasure
 * must remove those personal URLs. The ref is not a key — a re-read dedupes
 * on `(connection, external_id)` — but equal refs are compared
 * (`activityShapes`), so a keyed surrogate keeps equality among the person's
 * rows without retaining their content. `thread_ref` stays: it is the
 * conversation's key, derived from source ids and shared with everybody
 * else's rows, so a bystander's question the erased person answered still
 * reads as answered.
 */

import type { ActivityEvent, ObservationField } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BettermodeConfig } from '../../connectors/bettermode/src/config.js';
import {
  type Ctx as BettermodeContext,
  post as bettermodePost,
} from '../../connectors/bettermode/src/parse.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest, listActivity } from '../src/index.js';
import { redactMember } from '../src/redact.js';

const FORUM = 'https://forum.example';
const SLUG = 'ada-lovelace-asks-about-engines';
const TITLE = 'Ada Lovelace asks about engines';
const T0 = '2026-08-01T10:00:00.000Z';

describe.skipIf(databaseUrl() === null)('erasure and activity refs', () => {
  let t: TestDatabase;
  let ws: string;
  let connectionId: string;
  let page: () => Promise<Awaited<ReturnType<typeof ingest>>>;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx, 'discourse'));
    const fragment = (externalId: string, field: ObservationField, value: string) => ({
      source: 'discourse' as const,
      connectionId,
      externalId,
      field,
      value,
      verified: false,
      observedAt: T0,
    });
    const activity = (
      externalId: string,
      who: string,
      type: string,
      at: string,
      ref: string,
      topic: string,
      extra: Record<string, unknown> = {},
    ): Omit<ActivityEvent, 'ingestRunId'> => ({
      source: 'discourse',
      connectionId,
      externalId,
      identityExternalId: who,
      type,
      occurredAt: at,
      ref,
      payload: { topic_id: topic, ...extra },
    });
    // Ada's own topic and a reply to it, and Ada's answer to Bo's question.
    const activities = [
      activity('topic:1', 'ada', 'topic_created', T0, `${FORUM}/t/${SLUG}/1/1`, '1'),
      activity('post:2', 'ada', 'reply', '2026-08-01T11:00:00Z', `${FORUM}/t/${SLUG}/1/2`, '1'),
      activity('post:3', 'bo', 'question', '2026-08-02T10:00:00Z', `${FORUM}/t/engines/2/1`, '2'),
      activity('post:4', 'ada', 'reply', '2026-08-02T11:00:00Z', `${FORUM}/t/engines/2/2`, '2'),
      // A channel ref names a place, not a person.
      activity('post:5', 'ada', 'reaction', '2026-08-03T10:00:00Z', '#general', '3'),
      // A Slack group DM's folder is made of its members' usernames.
      activity(
        'post:8',
        'ada',
        'message',
        '2026-08-03T11:00:00Z',
        '#mpdm-ada.lovelace--bo--cy-1',
        '4',
      ),
      // Bo's reply and like in Ada's topic: Discourse copies the topic's title
      // onto every reply and its slug into every post's URL.
      activity(
        'post:6',
        'bo',
        'post_created',
        '2026-08-01T12:00:00Z',
        `${FORUM}/t/${SLUG}/1/3`,
        '1',
        {
          title: TITLE,
        },
      ),
      activity('like:7', 'bo', 'like', '2026-08-01T12:30:00Z', `${FORUM}/t/${SLUG}/1/1`, '1'),
    ];
    page = () =>
      t.db.tenant(ws, async (tx) => {
        const runId = await seedIngestRun(tx, connectionId);
        return ingest(tx, {
          connectionId,
          ingestRunId: runId,
          fragments: [
            { ...fragment('ada', 'name', 'Ada Lovelace'), ingestRunId: runId },
            { ...fragment('bo', 'name', 'Bo Bystander'), ingestRunId: runId },
          ],
          activities: activities.map((a) => ({ ...a, ingestRunId: runId })),
        });
      });
    await page();
    const memberId = await t.db.tenant(ws, async (tx) => {
      const [ada] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.externalId, 'ada'));
      return ada?.memberId ?? '';
    });
    await redactMember(t.db, ws, { memberId, reason: 'erasure request' });
  });
  afterAll(async () => {
    await t?.close();
  });

  const rows = () =>
    t.db.tenant(ws, (tx) =>
      tx
        .select({
          externalId: schema.activityEvents.externalId,
          ref: schema.activityEvents.ref,
          threadRef: schema.activityEvents.threadRef,
        })
        .from(schema.activityEvents)
        .orderBy(schema.activityEvents.externalId),
    );

  it('replaces the erased person’s refs with a surrogate that says nothing', async () => {
    const all = await rows();
    const ada = all.filter((r) => ['topic:1', 'post:2', 'post:4'].includes(r.externalId));
    expect(JSON.stringify(ada)).not.toContain('lovelace');
    for (const r of ada) expect(r.ref).toMatch(/^erased:[0-9a-f]{64}$/);
    expect(all.find((r) => r.externalId === 'post:5')?.ref).toBe('#general');
    expect(all.find((r) => r.externalId === 'post:8')?.ref).toMatch(/^erased:[0-9a-f]{64}$/);
    // Distinct refs stay distinct, so nothing that compares them changes.
    expect(new Set(ada.map((r) => r.ref)).size).toBe(3);
    // The bystander's row is not the person's.
    expect(all.find((r) => r.externalId === 'post:3')?.ref).toBe(`${FORUM}/t/engines/2/1`);
  });

  it('keeps every row in its thread, so an answered question stays answered', async () => {
    // Ordered by external id: like:7, post:2 … post:6, post:8, topic:1.
    expect((await rows()).map((r) => r.threadRef)).toEqual([
      'discourse:topic:1',
      'discourse:topic:1',
      'discourse:topic:2',
      'discourse:topic:2',
      'discourse:topic:3',
      'discourse:topic:1',
      'discourse:topic:4',
      'discourse:topic:1',
    ]);
    const waiting = await t.db.tenant(ws, (tx) => listActivity(tx, { needsReply: true }));
    expect(waiting.events).toEqual([]);
  });

  it('a re-read of the same page duplicates nothing and restores nothing', async () => {
    const again = await page();
    expect(again.activityEvents).toBe(0);
    const all = await rows();
    expect(all).toHaveLength(8);
    expect(JSON.stringify(all)).not.toContain('lovelace');
  });

  /*
   * The erased person's topic title can appear in everybody else's rows
   * in their thread: the slug in each post's URL, the title in each reply's
   * payload, and the URL in each retained activity.created must be scrubbed.
   */
  it('strips the title of a thread the person started from other people’s rows', async () => {
    const stored = await t.db.tenant(ws, async (tx) => ({
      activity: await tx
        .select({
          externalId: schema.activityEvents.externalId,
          ref: schema.activityEvents.ref,
          payload: schema.activityEvents.payload,
        })
        .from(schema.activityEvents),
      events: await tx
        .select({ payload: schema.outboundEvents.payload })
        .from(schema.outboundEvents),
    }));
    const text = JSON.stringify(stored).toLowerCase();
    expect(text).not.toContain('lovelace');
    const bo = new Map(stored.activity.map((r) => [r.externalId, r]));
    // The URL still works: Discourse routes on the topic id, not the slug.
    expect(bo.get('post:6')?.ref).toBe(`${FORUM}/t/-/1/3`);
    expect(bo.get('like:7')?.ref).toBe(`${FORUM}/t/-/1/1`);
    expect(bo.get('post:6')?.payload).toEqual({ topic_id: '1' });
    // Bo's own thread keeps its title and slug.
    expect(bo.get('post:3')?.ref).toBe(`${FORUM}/t/engines/2/1`);
  });
});

/**
 * The title strip runs only on a thread whose ROOT ROW is the erased
 * person's, recognised by the connector's own root id, on every connector
 * that copies a root's title or slug onto other people's rows, and on every
 * connection reading the same forum.
 */
describe.skipIf(databaseUrl() === null)('erasure and thread titles across connectors', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  type Row = Omit<ActivityEvent, 'ingestRunId' | 'connectionId' | 'source'>;
  /** One workspace: connections of a kind, people, rows; then Ada is erased. */
  async function scenario(
    kind:
      | 'discourse'
      | 'flarum'
      | 'vanilla'
      | 'stackoverflow'
      | 'dev'
      | 'circle'
      | 'verint'
      | 'gainsight-cc'
      | 'bettermode'
      | 'slack',
    connections: { config?: Record<string, unknown>; rows: Row[] }[],
  ) {
    const ws = await seedWorkspace(t.system);
    const ids: string[] = [];
    for (const c of connections) {
      const connectionId = await t.db.tenant(ws, async (tx) => {
        const id = await seedConnection(tx, kind);
        if (c.config)
          await tx
            .update(schema.connections)
            .set({ config: c.config })
            .where(eq(schema.connections.id, id));
        return id;
      });
      ids.push(connectionId);
      await t.db.tenant(ws, async (tx) => {
        const runId = await seedIngestRun(tx, connectionId);
        const people = [...new Set(c.rows.map((r) => r.identityExternalId))];
        await ingest(tx, {
          connectionId,
          ingestRunId: runId,
          fragments: people.flatMap((who) => {
            const name = {
              source: kind,
              connectionId,
              externalId: who,
              field: 'name' as const,
              value: who === 'ada' ? 'Ada Lovelace' : `Person ${who}`,
              verified: false,
              observedAt: T0,
              ingestRunId: runId,
            };
            return kind === 'slack'
              ? [name, { ...name, field: 'handle' as const, value: who }]
              : [name];
          }),
          activities: c.rows.map((r) => ({ ...r, source: kind, connectionId, ingestRunId: runId })),
        });
      });
    }
    const memberId = await t.db.tenant(ws, async (tx) => {
      const [ada] = await tx
        .select({ m: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.externalId, 'ada'));
      return ada?.m ?? '';
    });
    await redactMember(t.db, ws, { memberId, reason: 'erasure request' });
    const rows = await t.db.tenant(ws, (tx) =>
      tx
        .select({
          externalId: schema.activityEvents.externalId,
          ref: schema.activityEvents.ref,
          payload: schema.activityEvents.payload,
        })
        .from(schema.activityEvents),
    );
    return { ws, byId: new Map(rows.map((r) => [r.externalId, r])) };
  }
  const row = (
    externalId: string,
    who: string,
    type: string,
    at: string,
    ref: string,
    payload: Record<string, unknown>,
  ): Row => ({ externalId, identityExternalId: who, type, occurredAt: at, ref, payload });

  it('erases group DM folder refs from every participant and retained event in the same Slack', async () => {
    const ref = '#mpdm-ada--bo--cy-1';
    const { ws, byId } = await scenario('slack', [
      {
        config: { connector: 'slack-export', teamId: 'TONE' },
        rows: [
          row('msg:G1:1', 'ada', 'message', T0, ref, { channel: 'G1', ts: '1' }),
          row('msg:G1:2', 'bo', 'message', T0, ref, { channel: 'G1', ts: '2' }),
          row('msg:C1:3', 'bo', 'message', T0, '#general', { channel: 'C1', ts: '3' }),
        ],
      },
      {
        config: { connector: 'slack-export', teamId: 'TONE' },
        rows: [
          row('msg:G1:4', 'cy', 'message', T0, ref, { channel: 'G1', ts: '4' }),
          row('msg:G2:1', 'cy', 'message', T0, '#mpdm-cy--ada-2', { channel: 'G2', ts: '1' }),
          row('msg:G3:1', 'cy', 'message', T0, '#mpdm-cy--adam-2', { channel: 'G3', ts: '1' }),
        ],
      },
      {
        config: { connector: 'slack-export', teamId: 'TTWO' },
        rows: [row('msg:G1:5', 'other', 'message', T0, ref, { channel: 'G1', ts: '5' })],
      },
    ]);
    const erasedRef = byId.get('msg:G1:1')?.ref;
    expect(erasedRef).toMatch(/^erased:[0-9a-f]{64}$/);
    expect(byId.get('msg:G1:2')?.ref).toBe(erasedRef);
    expect(byId.get('msg:G1:4')?.ref).toBe(erasedRef);
    expect(byId.get('msg:C1:3')?.ref).toBe('#general');
    expect(byId.get('msg:G1:5')?.ref).toBe(ref);
    expect(byId.get('msg:G2:1')?.ref).toMatch(/^erased:[0-9a-f]{64}$/);
    expect(byId.get('msg:G3:1')?.ref).toBe('#mpdm-cy--adam-2');
    const events = await t.db.tenant(ws, (tx) => tx.select().from(schema.outboundEvents));
    const retained = events.filter(
      (event) => event.topic === 'activity.created' && event.payload?.ref === erasedRef,
    );
    expect(retained).toHaveLength(2);
    expect(retained.every((event) => event.redactedAt === null)).toBe(true);
  });

  /*
   * Cy's topic 20 was never ingested (a backfill window, a deleted first
   * post), so Ada's reply is the earliest row of it. It is still Cy's thread:
   * Bo's reply keeps Cy's title and slug when Ada is erased.
   */
  it('leaves the title of a thread whose root was never read', async () => {
    const { byId } = await scenario('discourse', [
      {
        rows: [
          row('post:21', 'ada', 'post_created', '2026-08-01T10:00:00Z', `${FORUM}/t/cy-asks/20/2`, {
            topic_id: '20',
            title: 'Cy asks',
          }),
          row('post:22', 'bo', 'post_created', '2026-08-01T11:00:00Z', `${FORUM}/t/cy-asks/20/3`, {
            topic_id: '20',
            title: 'Cy asks',
          }),
        ],
      },
    ]);
    expect(byId.get('post:22')).toMatchObject({
      ref: `${FORUM}/t/cy-asks/20/3`,
      payload: { topic_id: '20', title: 'Cy asks' },
    });
  });

  /*
   * Flarum copies a discussion's title onto every reply (its refs carry no
   * slug); Stack Overflow copies the question's title onto every answer and
   * the answer's link carries the question's slug; DEV copies the article's
   * title onto every comment and the comment's link is the article's URL,
   * which holds the author's username and the title's slug. None of them
   * records a thread_ref.
   */
  it('strips a Flarum discussion title from other people’s replies', async () => {
    const base = 'https://flarum.example';
    const { byId } = await scenario('flarum', [
      {
        rows: [
          row('discussion:5', 'ada', 'discussion_created', T0, `${base}/d/5`, {
            discussion_id: '5',
            title: TITLE,
          }),
          row('post:9', 'bo', 'post_created', '2026-08-01T11:00:00Z', `${base}/d/5/2`, {
            discussion_id: '5',
            post_id: '9',
            title: TITLE,
            parentExternalId: 'discussion:5',
          }),
        ],
      },
    ]);
    expect(byId.get('post:9')).toMatchObject({
      ref: `${base}/d/5/2`,
      payload: { discussion_id: '5', post_id: '9', parentExternalId: 'discussion:5' },
    });
    expect(JSON.stringify([...byId.values()]).toLowerCase()).not.toContain('lovelace');
  });

  it('strips a Vanilla discussion’s title from the address of other people’s replies', async () => {
    const base = 'https://vanilla.example';
    const { byId } = await scenario('vanilla', [
      {
        rows: [
          row(
            'discussion:12',
            'ada',
            'vanilla.discussion.created',
            T0,
            `${base}/discussion/12/ada-lovelace-hello`,
            { recordId: '12', discussionId: '12' },
          ),
          row(
            'comment:9',
            'bo',
            'vanilla.comment.created',
            '2026-08-01T11:00:00Z',
            `${base}/discussion/12/ada-lovelace-hello/p2#Comment_9`,
            { recordId: '9', discussionId: '12' },
          ),
          row(
            'comment:10',
            'bo',
            'vanilla.comment.created',
            '2026-08-01T12:00:00Z',
            `${base}/discussion/comment/10#Comment_10`,
            { recordId: '10', discussionId: '12' },
          ),
          row(
            'comment:11',
            'bo',
            'vanilla.comment.created',
            '2026-08-01T13:00:00Z',
            `${base}/discussion/13/engines#Comment_11`,
            { recordId: '11', discussionId: '13' },
          ),
        ],
      },
    ]);
    expect(byId.get('comment:9')?.ref).toBe(`${base}/discussion/12#Comment_9`);
    expect(byId.get('comment:10')?.ref).toBe(`${base}/discussion/comment/10#Comment_10`);
    expect(byId.get('comment:11')?.ref).toBe(`${base}/discussion/13/engines#Comment_11`);
    expect(JSON.stringify([...byId.values()]).toLowerCase()).not.toContain('lovelace');
  });

  it('strips a Stack Overflow question title and slug from other people’s answers', async () => {
    const q = 'https://stackoverflow.com/questions/100/how-does-ada-lovelace-engine-work';
    const { byId } = await scenario('stackoverflow', [
      {
        rows: [
          row('question:100', 'ada', 'question', T0, q, { title: TITLE, question_id: 100 }),
          row('answer:200', 'bo', 'answer', '2026-08-01T11:00:00Z', `${q}/200#200`, {
            title: TITLE,
            question_id: 100,
          }),
        ],
      },
    ]);
    expect(byId.get('answer:200')).toMatchObject({
      ref: 'https://stackoverflow.com/questions/100#200',
      payload: { question_id: 100 },
    });
    expect(JSON.stringify([...byId.values()]).toLowerCase()).not.toContain('lovelace');
  });

  it.each([
    ['circle', 'community:post_created:7', 'post_created', { postId: '7' }],
    ['verint', 'thread:7', 'discussion_created', { thread_id: '7' }],
    ['gainsight-cc', 'topic:7', 'gainsight-cc.question.created', { parentExternalId: 'topic:7' }],
  ] as const)(
    'strips %s root slugs but preserves unrelated threads',
    async (kind, root, type, parent) => {
      const url = `https://community.example/${SLUG}`;
      const forged = `erased:${Buffer.from('ada@example.com').toString('hex').padEnd(64, '0')}`;
      const { ws, byId } = await scenario(kind, [
        {
          rows: [
            row(root, 'ada', type, T0, url, {}),
            row('reply:8', 'bo', 'comment', T0, `${url}#8`, parent),
            row('reply:9', 'bo', 'comment', T0, 'https://community.example/unrelated', {}),
            row('reply:10', 'bo', 'comment', T0, 'erased:ada@example.com', parent),
            row('reply:11', 'bo', 'comment', T0, forged, parent),
          ],
        },
      ]);
      expect(byId.get('reply:8')?.ref).toMatch(/^erased:[0-9a-f]{64}$/);
      expect(byId.get('reply:8')?.payload).toEqual(parent);
      expect(byId.get('reply:9')?.ref).toBe('https://community.example/unrelated');
      expect(byId.get('reply:10')?.ref).toMatch(/^erased:[0-9a-f]{64}$/);
      expect(byId.get('reply:11')?.ref).toMatch(/^erased:[0-9a-f]{64}$/);
      expect(byId.get('reply:11')?.ref).not.toBe(forged);
      const events = await t.db.tenant(ws, (tx) =>
        tx.select({ payload: schema.outboundEvents.payload }).from(schema.outboundEvents),
      );
      expect(JSON.stringify(events)).not.toContain(SLUG);
      expect(JSON.stringify(events)).not.toContain(forged);
    },
  );

  it('hashes copied refs once when source twins expose the same root twice', async () => {
    const url = 'https://dev.to/adalovelace/engines-and-me-1abc';
    const { byId } = await scenario('dev', [
      { rows: [row('article:7', 'ada', 'article', T0, url, { title: TITLE })] },
      {
        rows: [
          row('article:7', 'ada', 'article', T0, url, { title: TITLE }),
          row('comment:x1', 'bo', 'comment', T0, url, { title: TITLE, article_id: 7 }),
        ],
      },
    ]);
    expect(byId.get('article:7')?.ref).toMatch(/^erased:[0-9a-f]{64}$/);
    expect(byId.get('comment:x1')?.ref).toBe(byId.get('article:7')?.ref);
  });

  it('strips Bettermode root slugs using the real parser’s hashed activity IDs', async () => {
    const context = {
      config: BettermodeConfig.parse({ networkId: 'network', spaceIds: ['space'] }),
    } as BettermodeContext;
    const parsed = (id: string, who: string, parent?: string): Row => {
      const result = bettermodePost(context, {
        id,
        networkId: 'network',
        spaceId: 'space',
        createdById: who,
        isAnonymous: false,
        status: 'PUBLISHED',
        createdAt: T0,
        publishedAt: T0,
        ...(parent ? { repliedToId: parent } : {}),
        url: `https://community.example/${SLUG}#${id}`,
      });
      const activity = result?.activities[0];
      if (!activity) throw new Error('Bettermode fixture did not parse');
      return { ...activity, identityExternalId: who };
    };
    const root = parsed('7', 'ada');
    const reply = parsed('8', 'bo', '7');
    const unrelated = parsed('9', 'bo', 'other');
    const { ws, byId } = await scenario('bettermode', [{ rows: [root, reply, unrelated] }]);
    expect(byId.get(reply.externalId)?.ref).toMatch(/^erased:[0-9a-f]{64}$/);
    expect(byId.get(reply.externalId)?.payload).toMatchObject({ parentPostId: '7' });
    expect(byId.get(unrelated.externalId)?.ref).toBe(unrelated.ref);
    const events = await t.db.tenant(ws, (tx) =>
      tx.select({ payload: schema.outboundEvents.payload }).from(schema.outboundEvents),
    );
    expect(JSON.stringify(events)).not.toContain(`${SLUG}#8`);
  });

  it('strips a DEV article title and its author’s URL from other people’s comments', async () => {
    const url = 'https://dev.to/adalovelace/engines-and-me-1abc';
    const { byId } = await scenario('dev', [
      {
        rows: [
          row('article:7', 'ada', 'article', T0, url, { title: TITLE, tags: [] }),
          row('comment:x1', 'bo', 'comment', '2026-08-01T11:00:00Z', `${url}#comment-x1`, {
            title: TITLE,
            article_id: 7,
          }),
        ],
      },
    ]);
    expect(byId.get('comment:x1')?.ref).toMatch(/^erased:[0-9a-f]{64}$/);
    expect(byId.get('comment:x1')?.payload).toEqual({ article_id: 7 });
    expect(JSON.stringify([...byId.values()]).toLowerCase()).not.toContain('lovelace');
  });

  /*
   * Two connections to one forum (ADR 0016's shared tombstone). Ada's
   * topic is read by the first, Bo's reply to it by the second: the reply is
   * in her thread whichever connection read it.
   */
  it('strips the title from a reply read by a second connection to the same forum', async () => {
    const { byId } = await scenario('discourse', [
      {
        config: { baseUrl: FORUM },
        rows: [
          row('topic:30', 'ada', 'topic_created', T0, `${FORUM}/t/${SLUG}/30/1`, {
            topic_id: 30,
            title: TITLE,
          }),
        ],
      },
      {
        config: { baseUrl: FORUM },
        rows: [
          row('post:31', 'bo', 'post_created', '2026-08-01T11:00:00Z', `${FORUM}/t/${SLUG}/30/2`, {
            topic_id: 30,
            title: TITLE,
          }),
        ],
      },
    ]);
    expect(byId.get('post:31')).toMatchObject({
      ref: `${FORUM}/t/-/30/2`,
      payload: { topic_id: 30 },
    });
  });
});
