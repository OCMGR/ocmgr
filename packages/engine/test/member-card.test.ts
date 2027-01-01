/**
 * Sending one person's card by hand.
 *
 * The delivery pipeline has its own suite; what is here is only what an *ad-hoc*
 * send can get wrong, and every item on that list is a way somebody's Slack gets
 * something it should not have:
 *
 * 1. **Outreach.** A card about a community member, direct-messaged to a
 *    community member, is the thing routing exists not to do. The gate is
 *    `assertDmDestinationIsTeam` inside `directMessageChannel`, and this proves
 *    the ad-hoc path goes through it rather than around it.
 * 2. **A flood.** Posting on demand needs a cooldown so retries of
 *    `sent: false` cannot flood the destination.
 * 3. **An address on a card** (ADR 0007). The card is assembled attribute by
 *    attribute for exactly this reason, and a test that reads the posted bytes
 *    is the only thing that keeps it true.
 * 4. **A record of a message that was never sent**, or none of one that was.
 */
import {
  MessageDeliveryError,
  type MessagePost,
  type MessagePoster,
  type MessagePostResult,
  type MessageRef,
} from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { recordEvent } from '@ocmgr/events';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkPair,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { getAction, reportAction } from '../src/community-actions.js';
import {
  claimMemberCard,
  classifyError,
  loadMemberCard,
  MemberCardDestinationError,
  MemberErasedError,
  mergeMembers,
  RoutingDestinationNotTeamError,
  RoutingTestCooldownError,
  redactMember,
  releaseMemberCard,
  sendMemberCard,
  TEAM_TAG,
  tagMember,
} from '../src/index.js';
import { operationsAccess } from '../src/operations-access.js';
import { placeOf } from '../src/routing/member-card.js';
import { writeThreadFacts } from '../src/thread-facts.js';

it('omits addresses from activity locations and keeps ordinary channel names', () => {
  expect(placeOf({ channelName: 'support' }, null)).toBe('#support');
  expect(placeOf({ categoryName: 'private@example.org' }, null)).toBeUndefined();
  expect(placeOf({}, 'private@example.org')).toBeUndefined();
});
it('never reads a link as the place, however its scheme is written', () => {
  expect(placeOf({}, 'https://example.test/post/1')).toBeUndefined();
  expect(placeOf({}, 'HTTPS://example.test/post/1')).toBeUndefined();
  expect(placeOf({}, 'Announcements')).toBe('Announcements');
});

class RecordedSlack implements MessagePoster {
  readonly posts: MessagePost[] = [];
  readonly opens: string[] = [];
  private seq = 0;
  async openDirectMessage(userId: string): Promise<string> {
    this.opens.push(userId);
    return `D${userId.slice(1)}`;
  }
  async post(post: MessagePost): Promise<MessagePostResult> {
    this.posts.push(post);
    this.seq += 1;
    return { channelId: post.channelId, ts: `171000000.0000${this.seq}` };
  }
  async update(_ref: MessageRef, _post: MessagePost): Promise<void> {}
}

describe.skipIf(databaseUrl() === null)('send a member card', () => {
  let dbx: TestDatabase;
  let ws: string;
  let source: string;
  let destination: string;
  let memberId: string;
  let slack: RecordedSlack;

  beforeAll(async () => {
    dbx = await freshDatabase();
  }, 180_000);
  afterAll(async () => {
    await dbx?.close();
  });

  beforeEach(async () => {
    ws = await seedWorkspace(dbx.system);
    source = await dbx.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
    destination = await dbx.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));
    slack = new RecordedSlack();
    memberId = await dbx.db.tenant(ws, async (tx) => {
      const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
      if (m === undefined) throw new Error('no member');
      const [i] = await tx
        .insert(schema.identities)
        .values({
          connectionId: source,
          sourceKind: 'github',
          externalId: 'ada-l',
          memberId: m.id,
          firstSeen: new Date('2024-06-01T00:00:00.000Z'),
        })
        .returning({ id: schema.identities.id });
      if (i === undefined) throw new Error('no identity');
      await tx.insert(schema.memberProfiles).values({
        memberId: m.id,
        attrs: { name: 'Ada Lovelace', company: 'Lattice', email: 'ada@lattice.example' },
        version: 1,
      });
      const runId = await seedIngestRun(tx, source);
      // An address on the golden record, so "the card carries none" is a claim
      // about the card rather than about a member who had none to leak.
      await tx.insert(schema.observations).values({
        identityId: i.id,
        ingestRunId: runId,
        field: 'email',
        value: 'ada@lattice.example',
        valueNorm: 'ada@lattice.example',
        verified: true,
        observedAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      await tx.insert(schema.activityEvents).values({
        connectionId: source,
        externalId: 'issue-1',
        identityId: i.id,
        type: 'issue_opened',
        occurredAt: new Date('2026-09-08T09:30:00.000Z'),
        ref: 'https://github.com/acme/widgets/issues/12',
        payload: { repo: 'acme/widgets', title: 'Crash on startup' },
      });
      return m.id;
    });
  });

  /** `at` moves the clock the cooldown is claimed against, nothing else. */
  const wire = (at?: Date) => ({
    run: <T>(fn: Parameters<typeof dbx.db.tenant<T>>[1]): Promise<T> => dbx.db.tenant(ws, fn),
    actor: { type: 'user' as const, id: 'ada@acme.io' },
    senderName: 'Ada Smith',
    posterFor: async () => ({ poster: slack as MessagePoster }),
    ...(at !== undefined ? { now: () => at } : {}),
  });

  /** A Slack account for somebody, optionally on the customer's own team. */
  const seedSlackPerson = async (userId: string, team: boolean): Promise<void> => {
    await dbx.db.tenant(ws, async (tx) => {
      const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
      if (m === undefined) throw new Error('no member');
      await tx.insert(schema.identities).values({
        connectionId: destination,
        sourceKind: 'slack',
        externalId: userId,
        memberId: m.id,
      });
      if (team) await tagMember(tx, { memberId: m.id, tag: TEAM_TAG });
    });
  };

  const selectedActivity = async () =>
    dbx.db.tenant(ws, async (tx) => {
      const [identity] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.memberId, memberId));
      if (!identity) throw new Error('missing identity');
      const [event] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: source,
          externalId: 'older-selected',
          identityId: identity.id,
          type: 'issue_comment',
          occurredAt: new Date('2025-01-01T00:00:00Z'),
          ref: 'https://github.com/acme/widgets/issues/4',
          payload: { title: 'Selected <!channel>', repo: 'acme/widgets', text: 'PRIVATE BODY' },
        })
        .returning();
      if (!event) throw new Error('missing event');
      return event;
    });

  it('sends the selected activity after a merge, audits it, and replays the event/workflow key', async () => {
    const activity = await selectedActivity();
    await dbx.db.tenant(ws, async (tx) => {
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw new Error('missing member');
      const [identity] = await tx
        .insert(schema.identities)
        .values({
          connectionId: source,
          externalId: 'merged-account',
          sourceKind: 'github',
          memberId: member.id,
        })
        .returning();
      if (!identity) throw new Error('missing identity');
      await linkPair(tx, activity.identityId, identity.id);
      // Either original id must work, including the one merged away.
      memberId = member.id;
    });
    const event = await dbx.db.tenant(ws, (tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: memberId, sources: ['github'] },
      }),
    );
    const input = {
      memberId,
      connectionId: destination,
      channelId: 'CGENERAL',
      activityId: activity.id,
      event_id: event.id,
      idempotency_key: 'route-selected',
    };
    expect((await sendMemberCard(input, wire())).sent).toBe(true);
    expect(await sendMemberCard({ ...input, note: 'Updated' }, wire())).toMatchObject({
      sent: true,
      replayed: true,
      input_differed: true,
    });
    expect(slack.posts).toHaveLength(1);
    const card = JSON.stringify(slack.posts[0]);
    expect(card).toContain('Selected &lt;!channel&gt;');
    expect(card).toContain('commented on an issue');
    expect(card).toContain('https://github.com/acme/widgets/issues/4');
    expect(card).toContain('acme/widgets');
    expect(card).not.toContain('PRIVATE BODY');
    expect(card).not.toContain('Crash on startup');
    const audit = await dbx.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'routing.card_sent')),
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.subjects).toMatchObject({ activityId: activity.id });
    expect(await dbx.db.tenant(ws, (tx) => tx.select().from(schema.deliveries))).toHaveLength(0);
  });

  it.each([false, true])(
    'refuses missing, unrelated and other-tenant activities without spending the cooldown (dryRun=%s)',
    async (dryRun) => {
      const activity = await selectedActivity();
      const otherWorkspace = await seedWorkspace(dbx.system);
      await expect(
        dbx.db.tenant(otherWorkspace, (tx) =>
          loadMemberCard(tx, memberId, { activityId: activity.id }),
        ),
      ).rejects.toThrow();
      const otherMember = await dbx.db.tenant(ws, async (tx) => {
        const [m] = await tx.insert(schema.members).values({}).returning();
        if (!m) throw new Error('missing member');
        return m.id;
      });
      for (const [member, activityId] of [
        [otherMember, activity.id],
        [memberId, otherMember],
      ]) {
        const error = await sendMemberCard(
          {
            memberId: member as string,
            connectionId: destination,
            channelId: 'CGENERAL',
            activityId: activityId as string,
            dryRun,
          },
          wire(),
        ).catch((e: unknown) => e);
        expect(classifyError(error).code).toBe('USAGE');
      }
      // The activity exists in ws but not in this tenant, even with a valid local member.
      await dbx.db.tenant(otherWorkspace, async (tx) => {
        const [m] = await tx.insert(schema.members).values({}).returning();
        if (!m) throw new Error('missing member');
        const error = await loadMemberCard(tx, m.id, { activityId: activity.id }).catch(
          (e: unknown) => e,
        );
        expect(classifyError(error).code).toBe('USAGE');
      });
      expect(slack.posts).toHaveLength(0);
      expect(
        (
          await sendMemberCard(
            { memberId, connectionId: destination, channelId: 'CGENERAL' },
            wire(),
          )
        ).sent,
      ).toBe(true);
    },
  );

  it.each([false, true])(
    'resolves email only for team on the selected connection (dryRun=%s)',
    async (dryRun) => {
      await seedSlackPerson('U0TEAM', true);
      await seedSlackPerson('U0PUBLIC', false);
      await dbx.db.tenant(ws, async (tx) => {
        const runId = await seedIngestRun(tx, destination);
        const people = await tx
          .select()
          .from(schema.identities)
          .where(eq(schema.identities.connectionId, destination));
        for (const person of people)
          await tx.insert(schema.observations).values({
            identityId: person.id,
            ingestRunId: runId,
            field: 'email',
            value:
              person.externalId === 'U0TEAM' ? 'colleague@example.com' : 'community@example.com',
            verified: true,
            observedAt: new Date(),
          });
      });
      const errors = [];
      for (const userEmail of ['community@example.com', 'missing@example.com']) {
        errors.push(
          classifyError(
            await sendMemberCard(
              { memberId, connectionId: destination, userEmail, dryRun },
              wire(),
            ).catch((e: unknown) => e),
          ),
        );
      }
      expect(errors[0]).toEqual(errors[1]);
      expect(errors[0]?.code).toBe('USAGE');
      const wrongConnection = await sendMemberCard(
        { memberId, connectionId: source, userEmail: 'colleague@example.com', dryRun },
        wire(),
      ).catch((e: unknown) => e);
      expect(classifyError(wrongConnection).code).toBe('USAGE');
      expect(slack.opens).toHaveLength(0);
      expect(slack.posts).toHaveLength(0);
      const activity = await selectedActivity();
      const preview = await sendMemberCard(
        {
          memberId,
          connectionId: destination,
          userEmail: ' COLLEAGUE@example.com ',
          activityId: activity.id,
          dryRun: true,
        },
        wire(),
      );
      expect(preview).toMatchObject({
        dryRun: true,
        sent: false,
        wouldSend: true,
        userId: 'U0TEAM',
      });
      expect(slack.opens).toHaveLength(0);
      expect(slack.posts).toHaveLength(0);
      const result = await sendMemberCard(
        {
          memberId,
          connectionId: destination,
          userEmail: ' COLLEAGUE@example.com ',
          activityId: activity.id,
        },
        wire(),
      );
      expect(result).toMatchObject({ sent: true, userId: 'U0TEAM' });
      expect(slack.opens).toEqual(['U0TEAM']);
      expect(JSON.stringify(slack.posts)).not.toContain('colleague@example.com');
    },
  );

  it.each(['slack', 'teams'])(
    'confirms one %s team post on a matching provider response, without counting outreach',
    async (provider) => {
      const opts = wire();
      if (provider === 'teams') {
        destination = await dbx.db.tenant(ws, async (tx) => {
          const id = await seedConnection(tx, 'generic');
          await tx
            .update(schema.connections)
            .set({ config: { connector: 'teams' } })
            .where(eq(schema.connections.id, id));
          return id;
        });
        const post = slack.post.bind(slack);
        slack.post = async (p) => ({ ...(await post(p)), ts: '1700000000000' });
      }
      const user = operationsAccess(opts.actor, false, false);
      const action = await opts.run((tx) =>
        reportAction(tx, user, {
          member_id: memberId,
          kind: 'team_card',
          state: 'attempted',
          operation_key: 'share',
          update_id: 'started',
        }),
      );
      const input = {
        memberId,
        connectionId: destination,
        channelId: 'CGENERAL',
        actionId: action.id,
      };
      await expect(
        sendMemberCard(input, { ...opts, actor: { type: 'user', id: 'someone-else' } }),
      ).rejects.toThrow();
      expect((await sendMemberCard({ ...input, dryRun: true }, opts)).dryRun).toBe(true);
      expect((await opts.run((tx) => getAction(tx, user, action.id))).evidence).toBe('reported');
      expect(slack.posts).toHaveLength(0);
      expect((await sendMemberCard(input, opts)).sent).toBe(true);
      expect((await sendMemberCard(input, opts)).replayed).toBe(true);
      expect(slack.posts).toHaveLength(1);
      const detail = await opts.run((tx) => getAction(tx, user, action.id));
      expect(detail).toMatchObject({
        state: 'succeeded',
        kind: 'team_card',
        evidence: 'confirmed',
      });
      expect(detail.history.filter((e) => e.source === `${provider}_receipt`)).toHaveLength(1);
      expect(JSON.stringify(detail)).not.toContain('CGENERAL');
      if (provider === 'slack') {
        const mirror = async (channel: string) =>
          opts.run(async (tx) => {
            await writeThreadFacts(tx, destination, [
              {
                source: 'tightknit',
                origin: 'slack',
                threadRef: `slack:${channel}:171000000.00001`,
                title: null,
                url: null,
                rootExternalId: null,
                answerCount: 0,
                postedAt: new Date().toISOString(),
                answeredAt: null,
              },
            ]);
            return (await getAction(tx, user, action.id)).history.filter(
              (e) => e.source === 'tightknit_mirror',
            );
          });
        expect(await mirror('COTHER')).toHaveLength(0);
        expect(await mirror('CGENERAL')).toHaveLength(1);
        expect(await mirror('CGENERAL')).toHaveLength(1);
      }
    },
  );
  it('replays an event-derived Slack send with regenerated text without a second post', async () => {
    const event = await dbx.db.tenant(ws, (tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: memberId, sources: ['github'] },
      }),
    );
    const input = {
      memberId,
      connectionId: destination,
      channelId: 'CGENERAL',
      event_id: event.id,
      note: 'Welcome',
    };
    const first = await sendMemberCard(input, wire());
    expect(first.sent).toBe(true);
    expect(first.idempotency_replayed).toBe(false);
    expect(await sendMemberCard(input, wire())).toEqual({
      ...first,
      replayed: true,
      idempotency_replayed: true,
    });
    expect(slack.posts).toHaveLength(1);
    expect(await sendMemberCard({ ...input, note: 'Regenerated welcome text' }, wire())).toEqual({
      ...first,
      replayed: true,
      idempotency_replayed: true,
      input_differed: true,
    });
    expect(slack.posts).toHaveLength(1);
  });

  it.each([1, 2])(
    'retries only the audit after %i rejected inserts and logs no personal data',
    async (failures) => {
      // Sequences survive rollback, so the trigger can refuse the first insert
      // and allow the repair in a fresh tenant transaction.
      await dbx.superuser.query(`
      create sequence card_audit_attempts;
      grant usage on sequence card_audit_attempts to ocmgr_app;
      create function reject_card_audit() returns trigger language plpgsql as $$
      begin
        if new.action = 'routing.card_sent' and nextval('card_audit_attempts') <= ${failures} then
          raise exception 'private member ada@acme.io token xoxb-private';
        end if;
        return new;
      end $$;
      create trigger reject_card_audit before insert on audit_events
        for each row execute function reject_card_audit();
    `);
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const now = new Date();
        const result = await sendMemberCard(
          { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
          wire(now),
        );
        expect(result).toMatchObject({ sent: true, slackTs: expect.any(String) });
        expect(slack.posts).toHaveLength(1);
        const audits = await dbx.db.tenant(ws, (tx) =>
          tx
            .select()
            .from(schema.auditEvents)
            .where(eq(schema.auditEvents.action, 'routing.card_sent')),
        );
        expect(audits).toHaveLength(failures === 1 ? 1 : 0);
        if (failures === 1) {
          expect(result.reason).toBeUndefined();
          expect(audits[0]?.after).toEqual({ slackTs: result.slackTs });
        } else expect(result.reason).toContain('Do not resend');
        expect(
          (await dbx.superuser.query('select last_value from card_audit_attempts')).rows[0]
            .last_value,
        ).toBe('2');
        const logs = stderr.mock.calls.map(([line]) => JSON.parse(String(line)));
        expect(logs).toEqual(
          Array.from({ length: failures }, (_, i) => ({
            event: 'routing.card_sent.audit_failed',
            attempt: i + 1,
            willRetry: i === 0,
          })),
        );
        const [cooldown] = await dbx.db.tenant(ws, (tx) => tx.select().from(schema.cardSends));
        expect(cooldown?.lastSentAt).toEqual(now);
        await expect(
          sendMemberCard(
            { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
            wire(now),
          ),
        ).rejects.toBeInstanceOf(RoutingTestCooldownError);
        expect(slack.posts).toHaveLength(1);
      } finally {
        stderr.mockRestore();
        await dbx.superuser.query(`
        drop trigger reject_card_audit on audit_events;
        drop function reject_card_audit();
        drop sequence card_audit_attempts;
      `);
      }
    },
  );
  it('does not duplicate the audit when its commit acknowledgement is lost', async () => {
    const options = wire();
    let lost = false;
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const result = await sendMemberCard(
        { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
        {
          ...options,
          run: async (fn) => {
            const value = await options.run(fn);
            if (slack.posts.length && !lost) {
              lost = true;
              throw new Error('commit acknowledgement lost');
            }
            return value;
          },
        },
      );
      expect(result.sent).toBe(true);
      expect(result.reason).toBeUndefined();
      expect(slack.posts).toHaveLength(1);
      const audits = await dbx.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'routing.card_sent')),
      );
      expect(audits).toHaveLength(1);
    } finally {
      stderr.mockRestore();
    }
  });
  it('posts the real card, names the sender, and carries no address', async () => {
    const result = await sendMemberCard(
      { memberId, connectionId: destination, channelId: 'C0SUPPORT', note: 'worth a reply' },
      wire(),
    );
    expect(result.sent).toBe(true);
    expect(result.channelId).toBe('C0SUPPORT');

    const post = slack.posts[0] as MessagePost;
    const rendered = JSON.stringify(post);
    expect(rendered).toContain('Ada Lovelace');
    expect(rendered).toContain('Lattice');
    expect(rendered).toContain('Latest activity');
    expect(rendered).toContain('Crash on startup');
    expect(rendered).toContain('worth a reply — sent by Ada Smith');
    // ADR 0007: the member has an address on the golden record and on an
    // observation, and neither reaches Slack.
    expect(rendered).not.toContain('ada@lattice.example');
    expect(rendered).not.toContain('@lattice');
    expect(rendered).not.toContain('ada@acme.io');
  });

  it('will not use an address as the name, however the graph came by one', async () => {
    // The member an ad-hoc card is most likely to be about: no golden-record
    // name at all, and one account whose `handle` is an address — which is what
    // a CSV whose "username" column actually holds emails produces, since the
    // catalogue's `handle` transform accepts any non-empty cell.
    const bare = await dbx.db.tenant(ws, async (tx) => {
      const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
      if (m === undefined) throw new Error('no member');
      const [i] = await tx
        .insert(schema.identities)
        .values({ connectionId: source, sourceKind: 'csv', externalId: 'row-9', memberId: m.id })
        .returning({ id: schema.identities.id });
      if (i === undefined) throw new Error('no identity');
      const runId = await seedIngestRun(tx, source);
      await tx.insert(schema.observations).values({
        identityId: i.id,
        ingestRunId: runId,
        field: 'handle',
        value: 'grace@lattice.example',
        valueNorm: 'grace@lattice.example',
        verified: false,
        observedAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      return m.id;
    });

    const result = await sendMemberCard(
      { memberId: bare, connectionId: destination, channelId: 'C0SUPPORT' },
      wire(),
    );
    expect(result.sent).toBe(true);
    const rendered = JSON.stringify(slack.posts[0]);
    expect(rendered).not.toContain('grace@lattice.example');
    expect(rendered).toContain('Somebody');
    expect(rendered).not.toMatch(/row-9|joined|Latest activity/);
  });

  it.each([
    {
      company: 'billing@lattice.example',
      title: 'Contact ada.l@lattice.example',
      retained: [],
    },
    {
      company: ['Contact billing@lattice。example'],
      title: ['ada.l@lattice.example'],
      retained: [],
    },
    {
      company: 'Lattice',
      title: 'ada.l@lattice.example',
      retained: ['Lattice'],
    },
    {
      company: 'billing@lattice.example',
      title: 'Engineer',
      retained: ['Engineer'],
    },
    {
      company: ['Lattice'],
      title: ['Engineer'],
      retained: ['Lattice', 'Engineer'],
    },
  ])('withholds addresses but retains safe company/title values: %j', async (attrs) => {
    // Both are golden-record strings a source or a CSV column chose, exactly
    // like the name: a "title" column holding addresses must not reach Slack.
    // Golden-record values can also be arrays; each field is withheld independently.
    await dbx.db.tenant(ws, (tx) =>
      tx
        .update(schema.memberProfiles)
        .set({
          attrs: {
            name: 'Ada Lovelace',
            company: attrs.company,
            title: attrs.title,
          },
        })
        .where(eq(schema.memberProfiles.memberId, memberId)),
    );
    const result = await sendMemberCard(
      { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
      wire(),
    );
    expect(result.sent).toBe(true);
    const rendered = JSON.stringify(slack.posts[0]);
    expect(rendered).toContain('Ada Lovelace');
    expect(rendered).not.toContain('billing@lattice');
    expect(rendered).not.toContain('ada.l@lattice.example');
    for (const value of attrs.retained) expect(rendered).toContain(value);
  });

  it('uses the acting handle on selected cards and the newest handle on profiles', async () => {
    // Chips must be keyed by account: using only the source would give both
    // GitHub accounts the last observed handle.
    const twoAccounts = await dbx.db.tenant(ws, async (tx) => {
      const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
      if (m === undefined) throw new Error('no member');
      const runId = await seedIngestRun(tx, source);
      // The older observation sorts first by identity and shares a millisecond with the newer.
      const [home, work] = [crypto.randomUUID(), crypto.randomUUID()].sort();
      if (!home || !work) throw new Error('missing account ids');
      for (const [id, externalId, handle, observedAt] of [
        [home, '101', 'ada-home', '2026-01-01T00:00:00.000001Z'],
        [work, '102', 'ada-work', '2026-01-01T00:00:00.000002Z'],
      ] as const) {
        const [i] = await tx
          .insert(schema.identities)
          .values({ id, connectionId: source, sourceKind: 'github', externalId, memberId: m.id })
          .returning({ id: schema.identities.id });
        if (i === undefined) throw new Error('no identity');
        await tx.insert(schema.observations).values({
          identityId: i.id,
          ingestRunId: runId,
          field: 'handle',
          value: handle,
          valueNorm: handle,
          verified: false,
          observedAt: sql`${observedAt}::timestamptz`,
        });
      }
      const [event] = await tx
        .insert(schema.activityEvents)
        .values({
          identityId: home,
          connectionId: source,
          externalId: 'planned',
          type: 'issue',
          occurredAt: sql`now() + interval '1 day'`,
          payload: { title: 'Planned' },
        })
        .returning();
      if (!event) throw new Error('missing event');
      const profile = await loadMemberCard(tx, m.id);
      expect(profile.noActivity).toBe(true);
      expect(profile.member.name).toBe('ada-work');
      const selected = await loadMemberCard(tx, m.id, { activityId: event.id });
      expect(selected.event.title).toBe('Planned');
      expect(selected.member.name).toBe('ada-home');
      expect(selected.member.identities).toEqual([{ source: 'github', handle: 'ada-work' }]);
      // now() is stable within this transaction. Include the boundary itself.
      await tx.insert(schema.activityEvents).values({
        identityId: work,
        connectionId: source,
        externalId: 'current',
        type: 'issue',
        occurredAt: sql`now()`,
        payload: { title: 'Current' },
      });
      expect((await loadMemberCard(tx, m.id)).event.title).toBe('Current');
      return m.id;
    });
    await sendMemberCard(
      { memberId: twoAccounts, connectionId: destination, channelId: 'C0SUPPORT' },
      wire(),
    );
    const rendered = JSON.stringify(slack.posts[0]);
    expect(rendered).toContain('ada-home');
    expect(rendered).toContain('ada-work');
  });

  it('records the send, and only after Slack took it', async () => {
    await sendMemberCard({ memberId, connectionId: destination, channelId: 'C0SUPPORT' }, wire());
    const rows = await dbx.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'routing.card_sent')),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actorId).toBe('ada@acme.io');
    expect(rows[0]?.subjects).toMatchObject({ memberId, channelId: 'C0SUPPORT' });
    expect(rows[0]?.after).toMatchObject({ slackTs: expect.any(String) });

    // No delivery row: `deliveries` is unique on (rule, activity) and is the
    // record of what *routing* did. This belongs to no rule.
    const deliveries = await dbx.db.tenant(ws, (tx) =>
      tx.select({ id: schema.deliveries.id }).from(schema.deliveries),
    );
    expect(deliveries).toEqual([]);
  });

  it.each([false, true])(
    'direct-messages your own team, and refuses everybody else (dryRun=%s)',
    async (dryRun) => {
      await seedSlackPerson('U0ADA', true);
      await seedSlackPerson('U0CARL', false);

      const sent = await sendMemberCard(
        { memberId, connectionId: destination, userId: 'U0ADA' },
        wire(),
      );
      expect(sent.sent).toBe(true);
      expect(sent.channelId).toBe('D0ADA');
      expect(slack.opens).toEqual(['U0ADA']);

      // A card *about* a community member, *to* a community member, is outreach.
      // It throws rather than reporting `sent: false`: this is a refusal, not a
      // failure somebody can fix by trying again.
      await expect(
        sendMemberCard(
          { memberId, connectionId: destination, userId: 'U0CARL', dryRun },
          // A minute on, so what refuses this is the team gate rather than the
          // cooldown the send above just took.
          wire(new Date(Date.now() + 61_000)),
        ),
      ).rejects.toBeInstanceOf(RoutingDestinationNotTeamError);
      expect(slack.posts).toHaveLength(1);
    },
  );

  it('refuses a card about an erased member, and records no send', async () => {
    await redactMember(dbx.db, ws, { memberId, reason: 'card test erasure' });
    await expect(
      sendMemberCard({ memberId, connectionId: destination, channelId: 'C0SUPPORT' }, wire()),
    ).rejects.toBeInstanceOf(MemberErasedError);
    expect(slack.posts).toEqual([]);
    const sends = await dbx.db.tenant(ws, (tx) =>
      tx.select().from(schema.cardSends).where(eq(schema.cardSends.memberId, memberId)),
    );
    expect(sends).toEqual([]);
  });

  it.each([false, true])('needs exactly one destination (dryRun=%s)', async (dryRun) => {
    for (const destinationFields of [
      {},
      { channelId: 'C0SUPPORT', userId: 'U0ADA' },
      // A person given as the channel would reach their DMs without the team
      // gate a person destination goes through.
      { channelId: 'U0CARL' },
      { channelId: 'D0CARL' },
    ] as const) {
      await expect(
        sendMemberCard(
          { memberId, connectionId: destination, ...destinationFields, dryRun },
          wire(),
        ),
      ).rejects.toBeInstanceOf(MemberCardDestinationError);
    }
    expect(slack.posts).toEqual([]);
  });

  it('takes the cooldown itself, so no caller can post around it', async () => {
    /*
     * The cooldown belongs in `sendMemberCard`, where every caller must pass
     * it. Checking only in the CLI or MCP handler would let other callers
     * flood the destination.
     */
    const first = await sendMemberCard(
      { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
      wire(),
    );
    expect(first.sent).toBe(true);
    const duplicate = sendMemberCard(
      { memberId, connectionId: destination, channelId: 'COTHER' },
      wire(),
    );
    await expect(duplicate).rejects.toBeInstanceOf(RoutingTestCooldownError);
    await expect(duplicate).rejects.toThrow(/this member.*Wait \d+s.*different destination/);
    await expect(duplicate).rejects.not.toThrow(/test|[a-f0-9-]{36}/i);
    expect(slack.posts).toHaveLength(1);

    // …and the minute is a minute, not a lock.
    const later = await sendMemberCard(
      { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
      wire(new Date(Date.now() + 61_000)),
    );
    expect(later.sent).toBe(true);
    expect(slack.posts).toHaveLength(2);
  });

  it('spends no cooldown on a card it refuses to address', async () => {
    // The claim is after the destination check: a caller that mistypes its way
    // to a `MemberCardDestinationError` has not lost the minute it will want
    // when it gets the call right.
    await expect(
      sendMemberCard({ memberId, connectionId: destination }, wire()),
    ).rejects.toBeInstanceOf(MemberCardDestinationError);
    const sent = await sendMemberCard(
      { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
      wire(),
    );
    expect(sent.sent).toBe(true);
  });

  it('reports the newest card claim across the survivor and its aliases', async () => {
    const start = Date.parse('2026-09-09T12:00:00Z');
    await dbx.db.tenant(ws, async (tx) => {
      const other = await seedIdentity(tx, source, { activity: 3 });
      await claimMemberCard(tx, memberId, new Date(start));
      await claimMemberCard(tx, other.memberId, new Date(start + 30_000));
      const merged = await mergeMembers(tx, { memberId, otherMemberId: other.memberId });
      expect(merged.memberId).toBe(other.memberId);
      await expect(
        claimMemberCard(tx, other.memberId, new Date(start + 40_000)),
      ).rejects.toMatchObject({ retryAfterSeconds: 50 });
    });
  });

  it('keeps the minute across a merge: a card for one id holds the member it merged into', async () => {
    const now = new Date('2026-09-09T12:00:00.000Z');
    // More activity, so this member survives and the claim above is the absorbed id's.
    const other = (await dbx.db.tenant(ws, (tx) => seedIdentity(tx, source, { activity: 3 })))
      .memberId;
    await dbx.db.tenant(ws, (tx) => claimMemberCard(tx, memberId, now));
    const merged = await dbx.db.tenant(ws, (tx) =>
      mergeMembers(tx, { memberId: other, otherMemberId: memberId, reason: 'same person' }),
    );
    expect(merged.memberId).toBe(other);
    for (const id of [merged.memberId, memberId, other]) {
      const refusal = await dbx.db
        .tenant(ws, (tx) => claimMemberCard(tx, id, new Date(now.getTime() + 20_000)))
        .catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(RoutingTestCooldownError);
      expect((refusal as RoutingTestCooldownError).retryAfterSeconds).toBe(40);
    }
    await expect(
      dbx.db.tenant(ws, (tx) => claimMemberCard(tx, other, new Date(now.getTime() + 61_000))),
    ).resolves.toMatchObject({ memberId: merged.memberId });
  });

  it('allows one card per person per minute, and says how long to wait', async () => {
    const now = new Date('2026-09-09T12:00:00.000Z');
    await dbx.db.tenant(ws, (tx) => claimMemberCard(tx, memberId, now));
    await expect(
      dbx.db.tenant(ws, (tx) => claimMemberCard(tx, memberId, new Date(now.getTime() + 20_000))),
    ).rejects.toBeInstanceOf(RoutingTestCooldownError);
    // …and it is over when the minute is.
    await expect(
      dbx.db.tenant(ws, (tx) => claimMemberCard(tx, memberId, new Date(now.getTime() + 61_000))),
    ).resolves.toMatchObject({ memberId });
  });

  /**
   * The other half of the cooldown: it is a rule about flooding a channel, and
   * a call that put a card nowhere flooded nothing. Charging it
   * the minute means an agent that reads `sent: false`, fixes the cause and
   * tries again is refused by a rule about a problem it does not have.
   */
  describe('a minute is only spent on a card somebody can see', () => {
    /** What `card_sends` says about this person, straight out of the table. */
    const lastSentAt = async (): Promise<Date | null | undefined> => {
      const [row] = await dbx.db.tenant(ws, (tx) =>
        tx
          .select({ at: schema.cardSends.lastSentAt })
          .from(schema.cardSends)
          .where(eq(schema.cardSends.memberId, memberId)),
      );
      return row?.at;
    };

    it('gives it back when there is no poster to send with', async () => {
      const skipped = await sendMemberCard(
        { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
        { ...wire(), posterFor: async () => ({ skip: 'no SLACK_BOT_TOKEN' }) },
      );
      expect(skipped.sent).toBe(false);
      expect(skipped.reason).toBe('no SLACK_BOT_TOKEN');
      expect(await lastSentAt()).toBeNull();

      // The same second, with a token: the caller that fixed the cause is not
      // told to wait for a card that was never sent.
      const sent = await sendMemberCard(
        { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
        wire(),
      );
      expect(sent.sent).toBe(true);
    });

    it('gives it back when the credential cannot be read, and still says why', async () => {
      // A connection that needs reconnecting throws from the credential read
      // that builds the poster, rather than returning a skip.
      await expect(
        sendMemberCard(
          { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
          {
            ...wire(),
            posterFor: async () => {
              throw new Error('the Slack connection needs reconnecting');
            },
          },
        ),
      ).rejects.toThrow(/needs reconnecting/);
      expect(await lastSentAt()).toBeNull();
      const sent = await sendMemberCard(
        { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
        wire(),
      );
      expect(sent.sent).toBe(true);
    });

    /** A code the caller can act on: the scope, the channel, the invite. */
    const refusing = (code: string, retryable: boolean): MessagePoster => ({
      openDirectMessage: () => Promise.reject(new Error('unreachable')),
      post: () => Promise.reject(new MessageDeliveryError(code, `Slack said ${code}`, retryable)),
      update: () => Promise.resolve(),
    });

    it('gives it back when Slack named something fixable, and back to the last real send', async () => {
      const first = new Date('2026-09-09T12:00:00.000Z');
      const sent = await sendMemberCard(
        { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
        wire(first),
      );
      expect(sent.sent).toBe(true);
      expect(await lastSentAt()).toEqual(first);

      const minuteLater = new Date(first.getTime() + 61_000);
      const failed = await sendMemberCard(
        { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
        {
          ...wire(minuteLater),
          posterFor: async () => ({ poster: refusing('not_in_channel', false) }),
        },
      );
      expect(failed.sent).toBe(false);
      expect(failed.reason).toContain('not_in_channel');
      // The code, never the provider's own sentence.
      expect(failed.reason).not.toContain('Slack said');
      // Not null: the row is the record of when a card was last *sent*, and
      // one was, a minute ago.
      expect(await lastSentAt()).toEqual(first);

      // …and the retry, in the same second the failure happened.
      const retried = await sendMemberCard(
        { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
        wire(minuteLater),
      );
      expect(retried.sent).toBe(true);
      expect(slack.posts).toHaveLength(2);
    });

    /**
     * A `ratelimited` response keeps the cooldown: immediate retries could
     * extend Slack’s rate limit. This minute is the ad-hoc send’s only rate
     * limit, since the CLI and MCP do not supply the worker’s `ChannelPacer`.
     */
    it('keeps it when the failure is one nobody can fix', async () => {
      const at = new Date('2026-09-09T12:00:00.000Z');
      const failed = await sendMemberCard(
        { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
        { ...wire(at), posterFor: async () => ({ poster: refusing('ratelimited', true) }) },
      );
      expect(failed.sent).toBe(false);
      expect(failed.reason).toContain('ratelimited');
      expect(await lastSentAt()).toEqual(at);

      // The loop's next turn is refused by the cooldown, and Slack is not asked
      // a second time.
      await expect(
        sendMemberCard(
          { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
          { ...wire(at), posterFor: async () => ({ poster: refusing('ratelimited', true) }) },
        ),
      ).rejects.toBeInstanceOf(RoutingTestCooldownError);
      expect(slack.posts).toHaveLength(0);
    });

    /**
     * The release is a compare-and-swap, because a claim can outlive its own
     * minute: the Slack call is outside every transaction and the client sleeps
     * out a 429's `Retry-After` up to three times. A blind write would erase a
     * card a *later* call really did post, and hand the next caller an instant
     * claim inside a minute in which somebody did receive one.
     */
    it('does not give back a minute another call has since taken', async () => {
      const first = new Date('2026-09-09T12:00:00.000Z');
      // The slow call takes the claim…
      const stale = await dbx.db.tenant(ws, (tx) => claimMemberCard(tx, memberId, first));
      expect(await lastSentAt()).toEqual(first);

      // …the window elapses and a second call posts a real card…
      const later = new Date(first.getTime() + 61_000);
      const sent = await sendMemberCard(
        { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
        wire(later),
      );
      expect(sent.sent).toBe(true);
      expect(await lastSentAt()).toEqual(later);

      // …and only then does the slow one give up.
      await dbx.db.tenant(ws, (tx) =>
        releaseMemberCard(tx, stale, new Date(later.getTime() + 1_000)),
      );
      expect(await lastSentAt()).toEqual(later);
      // Which means the minute the second call paid for is still standing.
      await expect(
        sendMemberCard(
          { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
          wire(new Date(later.getTime() + 2_000)),
        ),
      ).rejects.toBeInstanceOf(RoutingTestCooldownError);
      expect(slack.posts).toHaveLength(1);
    });

    it('gives it back when a DM is refused for not being team', async () => {
      await seedSlackPerson('U0CARL', false);
      await expect(
        sendMemberCard({ memberId, connectionId: destination, userId: 'U0CARL' }, wire()),
      ).rejects.toBeInstanceOf(RoutingDestinationNotTeamError);
      expect(await lastSentAt()).toBeNull();

      // A destination refusal leaves the cooldown available, so the caller can
      // immediately retry with a valid channel.
      const sent = await sendMemberCard(
        { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
        wire(),
      );
      expect(sent.sent).toBe(true);
    });

    it('keeps it when Slack took the card, whatever failed afterwards', async () => {
      const at = new Date('2026-09-09T12:00:00.000Z');
      const sent = await sendMemberCard(
        { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
        wire(at),
      );
      expect(sent.sent).toBe(true);
      expect(await lastSentAt()).toEqual(at);
      await expect(
        sendMemberCard(
          { memberId, connectionId: destination, channelId: 'C0SUPPORT' },
          wire(new Date(at.getTime() + 20_000)),
        ),
      ).rejects.toBeInstanceOf(RoutingTestCooldownError);
    });
  });
});
