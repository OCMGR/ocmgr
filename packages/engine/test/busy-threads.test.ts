import { randomUUID } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkPair,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { tagMember } from '../src/labels.js';
import { listActivity, listBusyThreads } from '../src/query.js';
import { decodeThreadCursor, encodeCursor } from '../src/query-helpers.js';
import { routingCandidate } from '../src/routing/evaluation.js';
import { matchesRule, type RoutingCandidate } from '../src/routing-match.js';
import { addToSegment, createSegment } from '../src/segments.js';
import { toneSummary } from '../src/tone-summary.js';

async function seedSourceIdentity(
  tx: TenantTx,
  connectionId: string,
  sourceKind: 'discord' | 'github',
) {
  const [member] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
  if (!member) throw new Error('Missing fixture member');
  const [identity] = await tx
    .insert(schema.identities)
    .values({
      connectionId,
      sourceKind,
      externalId: randomUUID(),
      memberId: member.id,
    })
    .returning({ id: schema.identities.id });
  if (!identity) throw new Error('Missing fixture identity');
  return { id: identity.id, memberId: member.id };
}

describe.skipIf(databaseUrl() === null)('busiest observed threads', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('uses the thread fact when the source title contains only whitespace', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const author = await seedIdentity(tx, connectionId);
      const at = new Date('2026-09-01T12:00:00Z');
      for (const [i, title] of ['\t', '\u00a0', ' \n ', '\u3000'].entries()) {
        const threadRef = `topic:${i}`;
        await tx.insert(schema.activityEvents).values({
          connectionId,
          identityId: author.id,
          externalId: threadRef,
          threadRef,
          type: 'issue',
          occurredAt: at,
          payload: { title },
        });
        await tx.insert(schema.threadFacts).values({
          connectionId,
          threadRef,
          title: 'Useful title',
          source: 'tightknit',
          origin: 'site',
          postedAt: at,
        });
      }
      const { threads } = await listBusyThreads(tx);
      expect(threads.map((t) => t.title)).toEqual(Array(4).fill('Useful title'));
    });
  });
  it.each(['metadata-first', 'starter-first', 'same-time'] as const)(
    'counts one Discord reply while retaining both opening records (%s)',
    async (order) => {
      const own = await seedWorkspace(t.system);
      await t.db.tenant(own, async (tx) => {
        const connection = await seedConnection(tx, 'discord');
        const author = await seedSourceIdentity(tx, connection, 'discord');
        const responder = await seedSourceIdentity(tx, connection, 'discord');
        const threadRef = 'discord:thread:1566367458858901575';
        const metadataMinute = order === 'starter-first' ? 1 : 0;
        const starterMinute = order === 'metadata-first' ? 1 : 0;
        for (const [identity, externalId, type, minute] of [
          [author, 'thread:1566367458858901575', 'thread_created', metadataMinute],
          [author, 'message:1566367458858901575', 'message', starterMinute],
          [responder, 'message:1566367458858901576', 'message', 2],
        ] as const) {
          await tx.insert(schema.activityEvents).values({
            connectionId: connection,
            identityId: identity.id,
            externalId,
            type,
            threadRef,
            occurredAt: new Date(Date.UTC(2026, 8, 1, 0, minute)),
            payload: type === 'thread_created' ? { title: 'Discord topic' } : {},
          });
        }
        const expected = { threadRef, replies: 1, participants: 2, title: 'Discord topic' };
        expect((await listBusyThreads(tx)).threads).toMatchObject([expected]);
        expect((await listBusyThreads(tx, { memberId: author.memberId })).threads).toMatchObject([
          { ...expected, replies: 0, participants: 1 },
        ]);
        expect(
          (await listBusyThreads(tx, { since: '2026-09-01T00:02:00Z' })).threads,
        ).toMatchObject([{ ...expected, participants: 1 }]);
        // A metadata-only filter still shows the thread, but cannot count it as a reply.
        expect((await listBusyThreads(tx, { type: 'thread_created' })).threads).toMatchObject([
          { ...expected, replies: 0, participants: 1 },
        ]);
        expect((await listActivity(tx)).events).toHaveLength(3);
      });
    },
  );

  it('leaves Discord metadata-only threads and other sources with the same type intact', async () => {
    const own = await seedWorkspace(t.system);
    await t.db.tenant(own, async (tx) => {
      for (const source of ['discord', 'github'] as const) {
        const connection = await seedConnection(tx, source);
        const author = await seedSourceIdentity(tx, connection, source);
        await tx.insert(schema.activityEvents).values(
          (source === 'discord' ? ['thread_created'] : ['issue', 'thread_created']).map(
            (type, minute) => ({
              connectionId: connection,
              identityId: author.id,
              externalId: `${type}:1`,
              type,
              threadRef: `${source}:thread:1`,
              occurredAt: new Date(Date.UTC(2026, 8, 1, 0, minute)),
              payload: { title: 'Retained opening' },
            }),
          ),
        );
      }
      expect((await listBusyThreads(tx)).threads).toMatchObject([
        { source: 'github', replies: 1, participants: 1 },
        { source: 'discord', replies: 0, participants: 1, title: 'Retained opening' },
      ]);
      expect((await listActivity(tx)).events).toHaveLength(3);
    });
  });

  it('ranks replies then unique community participants, excludes reactions, and separates connections', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const other = await seedConnection(tx);
      const alice = await seedIdentity(tx, connection);
      const bob = await seedIdentity(tx, connection);
      const staff = await seedIdentity(tx, connection);
      const outsider = await seedIdentity(tx, other);
      await tagMember(tx, { memberId: staff.memberId, tag: 'team' });
      const rows = [
        [alice, 'root', 'issue', 0],
        [bob, 'reply1', 'comment', 1],
        [alice, 'reply2', 'comment', 2],
        [staff, 'reply3', 'comment', 3],
        [bob, 'reaction', 'reaction', 4],
        [outsider, 'other-root', 'issue', 0],
      ] as const;
      for (const [identity, externalId, type, minute] of rows)
        await tx.insert(schema.activityEvents).values({
          connectionId: identity.connectionId,
          identityId: identity.id,
          externalId,
          type,
          occurredAt: new Date(Date.UTC(2026, 8, 1, 0, minute)),
          threadRef: 'same-ref',
          ref: 'https://example.org/thread',
          payload: { body: 'NEVER SHOW THIS' },
        });
      const first = await listBusyThreads(tx, { limit: 1 });
      expect(first.threads[0]).toMatchObject({
        connectionId: connection,
        replies: 2,
        participants: 2,
      });
      expect(JSON.stringify(first)).not.toContain('NEVER SHOW THIS');
      expect(first.nextCursor).toBeDefined();
      const next = await listBusyThreads(tx, { cursor: first.nextCursor as string, limit: 1 });
      expect(next.threads[0]).toMatchObject({
        connectionId: other,
        replies: 0,
        participants: 1,
        // GitHub thread refs are global: the reply on the first connection
        // answers this thread too, even though ranking counts each separately.
        needsReply: false,
      });
      expect(first.threads[0]?.needsReply).toBe(false);
      expect((await listActivity(tx, { needsReply: true })).events).toEqual([]);
      expect(
        (await listBusyThreads(tx, { since: '2026-09-01T00:01:00Z' })).threads[0],
      ).toMatchObject({ replies: 2, participants: 2 });
      expect((await listBusyThreads(tx, { team: true })).threads[0]).toMatchObject({
        replies: 1,
        participants: 1,
      });
    });
  });

  it('includes passive participation when explicitly requested without counting it as replies', async () => {
    const own = await seedWorkspace(t.system);
    await t.db.tenant(own, async (tx) => {
      const connection = await seedConnection(tx);
      const author = await seedIdentity(tx, connection);
      const reactor = await seedIdentity(tx, connection);
      for (const [identity, type, threadRef, minute] of [
        [author, 'issue', 'answered', 0],
        [author, 'comment', 'answered', 1],
        [reactor, 'reaction', 'answered', 2],
        [reactor, 'reaction', 'passive-only', 3],
      ] as const) {
        await tx.insert(schema.activityEvents).values({
          connectionId: connection,
          identityId: identity.id,
          externalId: `passive-${minute}`,
          type,
          threadRef,
          occurredAt: new Date(Date.UTC(2026, 8, 1, 0, minute)),
        });
      }
      const defaultRead = await listBusyThreads(tx);
      expect(defaultRead.threads).toHaveLength(1);
      expect(defaultRead.threads[0]).toMatchObject({ replies: 1, participants: 1 });
      const inclusive = await listBusyThreads(tx, { initiatedByMember: false });
      expect(inclusive.threads).toMatchObject([
        {
          threadRef: 'answered',
          replies: 1,
          participants: 2,
          lastActivityAt: '2026-09-01T00:02:00.000Z',
        },
        { threadRef: 'passive-only', replies: 0, participants: 1 },
      ]);
    });
  });

  it('leaves registrations and attendance out of threads, and keeps comments on an event', async () => {
    const own = await seedWorkspace(t.system);
    await t.db.tenant(own, async (tx) => {
      const connection = await seedConnection(tx);
      const host = await seedIdentity(tx, connection);
      const guest = await seedIdentity(tx, connection);
      for (const [identity, type, threadRef, minute] of [
        [host, 'event_registered', 'signups-only', 0],
        [guest, 'event_registered', 'signups-only', 1],
        [guest, 'event_attended', 'signups-only', 2],
        [host, 'session_attended', 'signups-only', 2.5],
        [guest, 'form_submitted', 'signups-only', 2.6],
        // Circle uses a separate registration and confirmed attendance on the same event.
        [guest, 'event_rsvp', 'circle-event', 2.7],
        [guest, 'circle.event_attended', 'circle-event', 2.8],
        [guest, 'tightknit.event_registered', 'tightknit-event', 2.9],
        // A signup before the first post does not open its thread or answer it.
        [guest, 'event_registered', 'discussed', 3],
        [host, 'issue', 'discussed', 4],
        [guest, 'event_registered', 'discussed', 5],
        [host, 'comment', 'discussed', 6],
        [guest, 'event_registered', 'waiting', 7],
        [host, 'issue', 'waiting', 8],
        [guest, 'event_attended', 'waiting', 9],
        // Only the signup names this event.
        [guest, 'event_registered', 'event', 10],
        [host, 'comment', 'event', 11],
        [guest, 'circle.event_attended', 'event', 12],
      ] as const)
        await tx.insert(schema.activityEvents).values({
          connectionId: connection,
          identityId: identity.id,
          externalId: `event-thread-${minute}`,
          type,
          threadRef,
          ref: threadRef,
          occurredAt: new Date(Date.UTC(2026, 8, 1, 0, minute)),
          ...(type === 'comment' ? {} : { payload: { title: `${type} title` } }),
        });
      expect((await listBusyThreads(tx)).threads).toMatchObject([
        {
          threadRef: 'discussed',
          title: 'issue title',
          replies: 1,
          participants: 1,
          needsReply: false,
        },
        { threadRef: 'event', title: 'event_registered title', replies: 0 },
        { threadRef: 'waiting', title: 'issue title', replies: 0, needsReply: true },
      ]);
      const all = await listBusyThreads(tx, { initiatedByMember: false });
      expect(all.threads).toHaveLength(3);
      expect(all.threads.find((thread) => thread.threadRef === 'event')).toMatchObject({
        replies: 0,
        participants: 1,
      });
      expect((await listBusyThreads(tx, { type: 'event_rsvp' })).threads).toHaveLength(0);
      expect(
        (await listBusyThreads(tx, { type: 'circle.event_attended', initiatedByMember: false }))
          .threads,
      ).toHaveLength(0);
      expect((await listActivity(tx, { needsReply: true })).events).toMatchObject([
        { type: 'issue', ref: 'waiting' },
      ]);
    });
  });

  it('counts a negative label as negative only when it is at least half sure', async () => {
    const own = await seedWorkspace(t.system);
    await t.db.tenant(own, async (tx) => {
      const connection = await seedConnection(tx);
      const alice = await seedIdentity(tx, connection);
      const bob = await seedIdentity(tx, connection);
      const at = (minute: number) => new Date(Date.UTC(2026, 8, 1, 0, minute));
      const tone = [
        // thread-a: a sure negative, then an unsure one as the latest word.
        ['thread-a', alice, 'a-root', 0, 0.9],
        ['thread-a', bob, 'a-reply', 1, 0.4],
        // thread-b: only an unsure negative.
        ['thread-b', bob, 'b-root', 2, 0.3],
      ] as const;
      for (const [threadRef, identity, externalId, minute, confidence] of tone) {
        const [event] = await tx
          .insert(schema.activityEvents)
          .values({
            connectionId: connection,
            identityId: identity.id,
            externalId,
            type: minute === 1 ? 'comment' : 'issue',
            occurredAt: at(minute),
            threadRef,
            payload: { title: threadRef },
          })
          .returning({ id: schema.activityEvents.id });
        await tx.insert(schema.activityTone).values({
          activityEventId: event?.id as string,
          threadRef,
          label: 'negative',
          probability: confidence,
          confidence,
          provider: 'fake',
          model: 'fake',
          requestedModel: 'fake',
          textHash: externalId,
        });
      }
      const threads = (await listBusyThreads(tx, { since: '2026-08-01T00:00:00Z' })).threads;
      const byRef = new Map(threads.map((th) => [th.threadRef, th]));
      // The 0.4 and 0.3 labels are "unclear", not negative — and
      // a thread whose latest label is one reads `unclear` too,
      // rather than reporting `tone: negative` beside `negative: 0`.
      expect(byRef.get('thread-a')).toMatchObject({ negative: 1, tone: 'unclear' });
      expect(byRef.get('thread-b')).toMatchObject({ negative: 0, tone: 'unclear' });

      // The activity filter selects an unsure label only as `unclear`.
      const events = await tx
        .select({ id: schema.activityEvents.id, externalId: schema.activityEvents.externalId })
        .from(schema.activityEvents);
      const idOf = (externalId: string) => events.find((e) => e.externalId === externalId)?.id;
      const externalIdOf = (id: string) => events.find((e) => e.id === id)?.externalId;
      const selected = async (tone: ('negative' | 'unclear')[]) =>
        (await listActivity(tx, { tone })).events.map((e) => externalIdOf(e.id)).sort();
      expect(await selected(['negative'])).toEqual(['a-root']);
      expect(await selected(['unclear'])).toEqual(['a-reply', 'b-root']);
      expect(await selected(['negative', 'unclear'])).toEqual(['a-reply', 'a-root', 'b-root']);

      // And no routing rule fires on it: the candidate carries no tone.
      const negativeRule = {
        eventTypes: [],
        filter: { tone: ['negative' as const], not_team: false, first_time_contributor: false },
      };
      const sure = await routingCandidate(tx, idOf('a-root') as string);
      const unsure = await routingCandidate(tx, idOf('b-root') as string);
      expect(sure?.tone).toBe('negative');
      expect(unsure?.tone).toBeNull();
      expect(matchesRule(negativeRule, sure as RoutingCandidate)).toBe(true);
      expect(matchesRule(negativeRule, unsure as RoutingCandidate)).toBe(false);

      const segment = await createSegment(tx, { name: 'Tone people' });
      await addToSegment(tx, { segment: segment.id, memberIds: [alice.memberId, bob.memberId] });
      const report = await toneSummary(
        tx,
        { segment: segment.id, days: 365 },
        new Date('2026-09-02T00:00:00Z'),
      );
      // Both threads' latest label is an unsure negative: neither is negative.
      expect(report.threads).toBe(2);
      expect(report.by_label.negative).toBe(0);
      expect(report.negative_threads).toEqual([]);
      // The gap between `threads` and `by_label` is said, not inferred.
      expect(report.unclear).toBe(2);
      expect(Object.values(report.by_label).reduce((a, b) => a + b, 0)).toBe(
        report.threads - report.unclear,
      );
    });
  });

  it('does not start a thread with a membership or a namespaced reaction', async () => {
    /*
     * A Slack channel membership has its own thread_ref
     * (`slack:<channel>:<user>`), but passive types are not conversations.
     * Namespaced reactions must also stay passive: an earlier
     * `vanilla.reaction.added` must not become the discussion's root.
     */
    const own = await seedWorkspace(t.system);
    await t.db.tenant(own, async (tx) => {
      const slack = await seedConnection(tx, 'slack');
      const vanilla = await seedConnection(tx, 'vanilla');
      const ada = await seedIdentity(tx, slack);
      const bea = await seedIdentity(tx, vanilla);
      const cy = await seedIdentity(tx, vanilla);
      const rows = [
        [ada, 'member:C1:U1', 'membership', 0, 'slack:C1:U1'],
        [ada, 'join:C1:1', 'join', 0, 'slack:C1:1'],
        [cy, 'r1', 'vanilla.reaction.added', 0, 'vanilla:d1'],
        [bea, 'd1', 'vanilla.discussion.created', 1, 'vanilla:d1'],
        [cy, 'c1', 'vanilla.comment.created', 2, 'vanilla:d1'],
      ] as const;
      for (const [identity, externalId, type, minute, threadRef] of rows)
        await tx.insert(schema.activityEvents).values({
          connectionId: identity.connectionId,
          identityId: identity.id,
          externalId,
          type,
          occurredAt: new Date(Date.UTC(2026, 8, 1, 0, minute)),
          threadRef,
          payload: {},
        });
      const { threads } = await listBusyThreads(tx, {});
      expect(threads.map((th) => [th.threadRef, th.replies, th.participants])).toEqual([
        ['vanilla:d1', 1, 2],
      ]);
      const started = await listActivity(tx, { initiatedByMember: true, limit: 50 });
      expect(started.events.map((e) => e.type).sort()).toEqual([
        'vanilla.comment.created',
        'vanilla.discussion.created',
      ]);
    });
  });

  it('groups GitHub repository spellings while retaining the opening link and title', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const root = await seedIdentity(tx, connectionId);
      const other = await seedIdentity(tx, connectionId);
      const opening = {
        connectionId,
        identityId: root.id,
        type: 'issue',
        occurredAt: new Date('2025-01-01'),
        externalId: 'issue:Org/App#1',
        threadRef: 'github:Org/App#1',
        ref: 'https://github.com/Org/App/issues/1',
        payload: { title: 'Help' },
      };
      await tx.insert(schema.activityEvents).values([
        opening,
        {
          ...opening,
          externalId: 'issue:Org/App#2',
          threadRef: 'github:Org/App#2',
        },
        {
          connectionId,
          identityId: other.id,
          type: 'comment',
          externalId: 'comment:org/app:5',
          threadRef: 'github:org/app#1',
          ref: 'comment',
          occurredAt: new Date('2025-01-02'),
        },
      ]);
      expect((await listBusyThreads(tx)).threads).toMatchObject([
        {
          threadRef: opening.threadRef,
          ref: opening.ref,
          title: 'Help',
          replies: 1,
          needsReply: false,
        },
        { threadRef: 'github:Org/App#2', replies: 0, needsReply: true },
      ]);
      expect((await listActivity(tx, { needsReply: true })).events).toMatchObject([
        { threadRef: 'github:Org/App#2' },
      ]);
    });
  });

  it('does not count a pull request saved under two repository spellings as its own reply', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const author = await seedIdentity(tx, connectionId);
      const reviewer = await seedIdentity(tx, connectionId);
      const row = (repo: string, identityId: string, type: string, day: number) => ({
        connectionId,
        identityId,
        type,
        externalId: `${type}:${repo}#7`,
        threadRef: `github:${repo}#7`,
        ref: 'support',
        occurredAt: new Date(Date.UTC(2025, 0, day)),
      });
      await tx
        .insert(schema.activityEvents)
        .values([row('Org/App', author.id, 'pr', 1), row('org/app', author.id, 'pr', 1)]);
      expect((await listBusyThreads(tx)).threads).toMatchObject([{ replies: 0 }]);
      await tx.insert(schema.activityEvents).values(row('org/app', reviewer.id, 'comment', 2));
      expect((await listBusyThreads(tx)).threads).toMatchObject([{ replies: 1 }]);
    });
  });

  it('pins the needs-reply filter and status when a reply is backfilled between pages', async () => {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const reply = await run(async (tx) => {
      const connectionId = await seedConnection(tx);
      const root = await seedIdentity(tx, connectionId);
      const responder = await seedIdentity(tx, connectionId);
      await tx.insert(schema.activityEvents).values(
        ['older', 'newer'].map((threadRef, i) => ({
          connectionId,
          identityId: root.id,
          type: 'issue',
          ref: 'support',
          externalId: threadRef,
          threadRef,
          occurredAt: new Date(Date.UTC(2025, 0, i + 1)),
        })),
      );
      return {
        connectionId,
        identityId: responder.id,
        type: 'comment',
        ref: 'support',
        externalId: 'answer',
        threadRef: 'older',
        occurredAt: new Date('2025-01-03'),
      };
    });
    const first = await run((tx) => listBusyThreads(tx, { limit: 1, needsReply: true }));
    expect(first.threads).toMatchObject([{ threadRef: 'newer' }]);
    if (!first.nextCursor) throw new Error('Missing cursor');
    const cursor = first.nextCursor;
    await run((tx) => tx.insert(schema.activityEvents).values(reply));
    expect(
      (await run((tx) => listBusyThreads(tx, { cursor, needsReply: true }))).threads,
    ).toMatchObject([{ threadRef: 'older', replies: 0, needsReply: true }]);
    expect((await run((tx) => listBusyThreads(tx, { needsReply: true }))).threads).toMatchObject([
      { threadRef: 'newer' },
    ]);
  });

  it('pages a keyset pinned to the walk, so arriving activity neither repeats nor skips a thread', async () => {
    const own = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(own, fn);
    const { connection, people } = await run(async (tx) => {
      const c = await seedConnection(tx);
      const ps = [];
      for (let n = 0; n < 4; n += 1) ps.push(await seedIdentity(tx, c));
      return { connection: c, people: ps };
    });
    let serial = 0;
    /** `replies` contributions after a root, each by the next person round. */
    const thread = (ref: string, replies: number) =>
      run(async (tx) => {
        for (let n = 0; n <= replies; n += 1) {
          const who = people[n % people.length];
          if (who === undefined) throw new Error('no person');
          serial += 1;
          await tx.insert(schema.activityEvents).values({
            connectionId: connection,
            identityId: who.id,
            externalId: `e-${serial}`,
            type: n === 0 ? 'issue' : 'comment',
            occurredAt: new Date(Date.UTC(2026, 8, 2, 0, serial)),
            threadRef: ref,
          });
        }
      });
    await thread('a', 3);
    await thread('b', 2);
    await thread('c', 1);
    const first = await run((tx) => listBusyThreads(tx, { limit: 1 }));
    expect(first.threads.map((x) => x.threadRef)).toEqual(['a']);
    // Mid-walk, each in a transaction that began after the first page's, so
    // recorded after it: `c` becomes the busiest thread, and a busier `d` opens.
    await thread('c', 6);
    await thread('d', 9);
    const seen = [...first.threads];
    let cursor = first.nextCursor;
    while (cursor !== undefined) {
      const after: string = cursor;
      const page = await run((tx) => listBusyThreads(tx, { limit: 1, cursor: after }));
      seen.push(...page.threads);
      cursor = page.nextCursor;
    }
    expect(seen.map((x) => [x.threadRef, x.replies])).toEqual([
      ['a', 3],
      ['b', 2],
      ['c', 1],
    ]);
    // …and the next walk sees what arrived.
    const fresh = await run((tx) => listBusyThreads(tx, { limit: 10 }));
    expect(fresh.threads.map((x) => x.threadRef)).toEqual(['d', 'c', 'a', 'b']);
  });

  it.each([
    ['ordinary multibyte', '界'.repeat(1024), true],
    ['long', 'a'.repeat(2200), false],
    ['heavily escaped', '\u001f'.repeat(2000), false],
  ] as const)(
    'uses a compatible cursor or a matching event for %s references',
    async (_, ref, inline) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx);
        const root = await seedIdentity(tx, connectionId);
        const reader = await seedIdentity(tx, connectionId);
        const replyId = randomUUID();
        const common = { connectionId, threadRef: ref, occurredAt: new Date('2026-09-02') };
        await tx.insert(schema.activityEvents).values([
          {
            ...common,
            identityId: root.id,
            externalId: 'root',
            type: 'issue',
            occurredAt: new Date('2026-09-01'),
          },
          { ...common, identityId: reader.id, externalId: 'reply', type: 'comment', id: replyId },
          {
            ...common,
            identityId: reader.id,
            externalId: 'other',
            type: 'issue',
            threadRef: 'other',
          },
        ]);
        const options = { memberId: reader.memberId, limit: 1 };
        const first = await listBusyThreads(tx, options);
        if (!first.nextCursor) throw new Error('Missing cursor');
        const { p } = JSON.parse(Buffer.from(first.nextCursor, 'base64url').toString());
        expect(decodeThreadCursor(p)).toMatchObject({
          keyset: { threadRef: inline ? ref : { eventId: replyId } },
        });
        const next = await listBusyThreads(tx, { ...options, cursor: first.nextCursor });
        expect(next.threads.map((thread) => thread.threadRef)).toEqual(['other']);
      });
    },
  );

  it('refuses unbound offsets, changed filters and forged keys', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const author = await seedIdentity(tx, connection);
      for (const threadRef of ['first', 'second'])
        await tx.insert(schema.activityEvents).values({
          connectionId: connection,
          identityId: author.id,
          externalId: threadRef,
          type: 'issue',
          occurredAt: new Date('2026-09-01T00:00:00Z'),
          threadRef,
        });
    });
    await expect(
      t.db.tenant(ws, (tx) => listBusyThreads(tx, { limit: 1, cursor: encodeCursor(1) })),
    ).rejects.toThrow(/cursor/i);
    const page = await t.db.tenant(ws, (tx) => listBusyThreads(tx, { limit: 1 }));
    expect(page.nextCursor).toBeDefined();
    await expect(
      t.db.tenant(ws, (tx) =>
        listBusyThreads(tx, { limit: 1, team: true, cursor: page.nextCursor as string }),
      ),
    ).rejects.toThrow(/filters or sort/);
    const forged = Buffer.from(
      JSON.stringify({ k: 'thread', a: 'yesterday', r: 1, p: 1, t: 'now', c: 'x', th: 'y' }),
    ).toString('base64url');
    await expect(t.db.tenant(ws, (tx) => listBusyThreads(tx, { cursor: forged }))).rejects.toThrow(
      /cursor/i,
    );
  });
  it('uses current identity links even within a cursor walk, so a merge can move a seen thread', async () => {
    const own = await seedWorkspace(t.system);
    const people = await t.db.tenant(own, async (tx) => {
      const connection = await seedConnection(tx);
      const people = [];
      for (let n = 0; n < 4; n += 1) people.push(await seedIdentity(tx, connection));
      for (const [index, who] of people.entries())
        await tx.insert(schema.activityEvents).values({
          connectionId: connection,
          identityId: who.id,
          externalId: `merge-${index}`,
          type: index % 2 === 0 ? 'issue' : 'comment',
          occurredAt: new Date(Date.UTC(2026, 8, 1, index < 2 ? 1 : 0, index % 2)),
          threadRef: index < 2 ? 'a' : 'b',
        });
      return people;
    });
    const first = await t.db.tenant(own, (tx) => listBusyThreads(tx, { limit: 1 }));
    expect(first.threads.map((thread) => [thread.threadRef, thread.participants])).toEqual([
      ['a', 2],
    ]);
    await t.db.tenant(own, (tx) => linkPair(tx, people[0]?.id as string, people[1]?.id as string));
    const next = await t.db.tenant(own, (tx) =>
      listBusyThreads(tx, { limit: 10, cursor: first.nextCursor as string }),
    );
    // The old cursor key still has two participants. A now has one, so it
    // falls behind that key and appears again. Clients can restart to refresh.
    expect(next.threads.map((thread) => [thread.threadRef, thread.participants])).toEqual([
      ['b', 2],
      ['a', 1],
    ]);
    const fresh = await t.db.tenant(own, (tx) => listBusyThreads(tx, { limit: 10 }));
    expect(fresh.threads.map((thread) => [thread.threadRef, thread.participants])).toEqual([
      ['b', 2],
      ['a', 1],
    ]);
  });
});
