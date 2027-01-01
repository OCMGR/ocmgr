import { createTag, updateTag } from '../src/labels.js';

/**
 * The routing pipeline against a real Postgres, with a recorded Slack client.
 *
 * The assertions that matter most are the ones about *counting*: the same
 * webhook replayed three times must produce one delivery and one post, and a
 * rate limit must not consume the retry budget. Those are the properties the
 * unique constraint and the attempt counter exist for, and the only honest way
 * to check them is to drive the whole thing.
 */

import { OAuthClientError } from '@ocmgr/connector-oauth';
import { createSlackPoster } from '@ocmgr/connector-slack';
import {
  type Connector,
  MessageDeliveryError,
  type MessagePost,
  type MessagePoster,
  type MessagePostResult,
  type MessageRef,
} from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { recordEvent } from '@ocmgr/events';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  pauseHosting,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  setHosting,
  type TestDatabase,
} from '../../db/test/harness.js';
import { connectionActivated } from '../src/connection-activation.js';
import { ConnectionConfigChangedError, classifyError } from '../src/errors.js';
import {
  ChannelPacer,
  claimDeliveryAttempt,
  claimRoutingTest,
  claimUserTest,
  createRoutingRule,
  createSegment,
  DELIVERY_LEASE_SECONDS,
  deleteRoutingRule,
  deliver,
  evaluateActivity,
  getRoutingRule,
  listDeliveries,
  listRoutingRules,
  loadDeliverySubject,
  MAX_DELIVERY_ATTEMPTS,
  RoutingDestinationError,
  RoutingDestinationNotTeamError,
  RoutingRuleNotFoundError,
  RoutingScopeError,
  RoutingTokenMissingError,
  redactMember,
  refreshDeliveriesForMember,
  routingCandidate,
  runDiscover,
  sendRoutingTest,
  sendUserTest,
  setWorkspaceSettings,
  skipDelivery,
  slackUserIdForEmail,
  sweepReplyRoutes,
  TEAM_TAG,
  tagActivity,
  tagMember,
  teamSlackUserIds,
  unroutedActivityIds,
  untagMember,
  updateRoutingRule,
  verifyConnection,
} from '../src/index.js';
import {
  holdForReconnect,
  ROUTING_RECONNECT_ERROR,
  ROUTING_RELEASED,
  settleHeldForRule,
} from '../src/routing/reconnect-hold.js';
import { strandedDeliveries } from '../src/routing/recovery.js';
import { routingJobs } from '../src/routing-jobs.js';

const hasDb = databaseUrl() !== null;

/**
 * A Slack that records instead of posting, and can be told to misbehave.
 *
 * Every failure mode routing has to handle is a scripted response here: a rate
 * limit with a `Retry-After`, a permanent `missing_scope`, a transient network
 * failure. That is the whole reason the poster is an injected interface.
 */
class RecordedSlack implements MessagePoster {
  readonly posts: MessagePost[] = [];
  readonly updates: { ref: MessageRef; post: MessagePost }[] = [];
  /** Every `conversations.open`, so "once per person" is countable. */
  readonly opens: string[] = [];
  /** Queue of failures to raise, one per call, before behaving. */
  readonly failures: (MessageDeliveryError | null)[] = [];
  /** Raised by `openDirectMessage` instead of answering, when set. */
  openFailure: MessageDeliveryError | null = null;
  private seq = 0;

  async openDirectMessage(userId: string): Promise<string> {
    this.opens.push(userId);
    if (this.openFailure !== null) throw this.openFailure;
    return `D${userId.slice(1)}`;
  }

  async post(post: MessagePost): Promise<MessagePostResult> {
    const failure = this.failures.shift();
    if (failure !== undefined && failure !== null) throw failure;
    this.posts.push(post);
    this.seq += 1;
    return { channelId: post.channelId, ts: `171000000.0000${this.seq}` };
  }

  async update(ref: MessageRef, post: MessagePost): Promise<void> {
    this.updates.push({ ref, post });
  }
}

/** A pacer that records the waits instead of taking them. */
function fakePacer(): { pacer: ChannelPacer; waits: number[] } {
  const waits: number[] = [];
  let clock = 0;
  const pacer = new ChannelPacer(
    1000,
    () => clock,
    async (ms) => {
      waits.push(ms);
      clock += ms;
    },
  );
  return { pacer, waits };
}

describe.skipIf(!hasDb)('routing', () => {
  let dbx: TestDatabase;
  let ws: string;
  /** The GitHub connection the activity comes from. */
  let sourceConnection: string;
  /** The Slack connection a rule posts through. */
  let destination: string;
  let identityId: string;
  let memberId: string;

  const okDestination = async () => ({
    connector: 'slack',
    scopes: ['chat:write', 'im:write'],
    hasChatWrite: true,
    hasImWrite: true,
    joinChannels: false,
  });

  beforeAll(async () => {
    dbx = await freshDatabase();
  }, 180_000);

  afterAll(async () => {
    await dbx?.close();
  });

  beforeEach(async () => {
    // A fresh *workspace* per test, not a truncation: `deliveries` has no
    // DELETE grant on purpose (it is the record of what we posted into
    // somebody's Slack), and the counting assertions here are about "one
    // delivery", not "one more delivery".
    ws = await seedWorkspace(dbx.system);
    sourceConnection = await dbx.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
    destination = await dbx.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));
    /*
     * The source has been connected for years.
     *
     * `evaluateActivity` holds an event to *two* anchors — its rule's creation
     * and its connection's — so a connection made a moment ago would announce
     * nothing that happened yesterday, and every counting assertion below would
     * pass for the wrong reason. The tests that are *about* the connection
     * anchor make their own connection and leave it dated now.
     */
    await backdateConnection(sourceConnection, new Date('2020-01-01T00:00:00.000Z'));
    const seeded = await dbx.db.tenant(ws, async (tx) => {
      const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
      if (m === undefined) throw new Error('no member');
      const [i] = await tx
        .insert(schema.identities)
        .values({
          connectionId: sourceConnection,
          sourceKind: 'github',
          externalId: `gh-${Date.now()}`,
          memberId: m.id,
          firstSeen: new Date('2024-06-01T00:00:00.000Z'),
        })
        .returning({ id: schema.identities.id });
      if (i === undefined) throw new Error('no identity');
      await tx
        .insert(schema.memberProfiles)
        .values({
          memberId: m.id,
          attrs: { name: 'Ada Lovelace', company: 'Lattice' },
          version: 1,
        })
        .onConflictDoNothing();
      return { memberId: m.id, identityId: i.id };
    });
    memberId = seeded.memberId;
    identityId = seeded.identityId;
  });

  describe('B13 routing filters', () => {
    const now = new Date('2026-09-10T09:30:00.000Z');
    it('sweeps aged roots exactly once, excludes replies, unthreaded and handled roots', async () => {
      const rule = await seedRule({ filter: { needs_reply: { after_hours: 24 } } });
      const root = await seedActivity({ type: 'question', threadRef: 'unanswered' });
      await seedActivity({ type: 'question', threadRef: 'answered' });
      await seedActivity({
        type: 'comment',
        threadRef: 'answered',
        occurredAt: new Date('2026-09-09T09:30:00Z'),
      });
      await seedActivity({ type: 'question' });
      const handled = await seedActivity({ type: 'question', threadRef: 'handled' });
      await dbx.db.tenant(ws, (tx) => tagActivity(tx, { eventId: handled, tag: 'handled' }));
      await seedActivity({
        type: 'question',
        threadRef: 'young',
        occurredAt: new Date('2026-09-10T08:30:00Z'),
      });
      await seedActivity({
        type: 'question',
        threadRef: 'boundary',
        occurredAt: new Date('2026-09-09T09:30:00Z'),
      });
      expect((await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, root))).created).toEqual([]);
      const swept = await dbx.db.tenant(ws, (tx) => sweepReplyRoutes(tx, rule.id, { now }));
      expect(swept.created).toHaveLength(1);
      const listed = await dbx.db.tenant(ws, (tx) => listDeliveries(tx));
      expect(listed.deliveries[0]?.activityId).toBe(root);
      const delayed = listed.deliveries[0];
      if (!delayed) throw Error('missing reply delivery');
      const poster = new RecordedSlack();
      expect(
        await deliver(dbx.db, ws, delayed.id, {
          poster,
          connectionId: destination,
          now: () => now,
        }),
      ).toMatchObject({ status: 'sent' });
      expect(poster.posts[0]?.text).toContain('Unanswered for at least 24h');
      expect(
        (await dbx.db.tenant(ws, (tx) => sweepReplyRoutes(tx, rule.id, { now }))).created,
      ).toEqual([]);
      const other = await seedWorkspace(dbx.system);
      expect(
        (await dbx.db.tenant(other, (tx) => sweepReplyRoutes(tx, rule.id, { now }))).created,
      ).toEqual([]);
    });

    it('does not spend a reply page on a root just before the precise cutoff', async () => {
      const rule = await seedRule({ filter: { needs_reply: { after_hours: 1 } } });
      await dbx.db.tenant(ws, (tx) =>
        tx.execute(sql`
        update routing_rules set created_at = '2026-09-08T10:00:00.891462Z' where id = ${rule.id}::uuid`),
      );
      await seedActivity({
        type: 'question',
        threadRef: 'older',
        occurredAt: '2026-09-08T09:55:00.891461Z',
      });
      const boundary = await seedActivity({
        type: 'question',
        threadRef: 'boundary',
        occurredAt: '2026-09-08T09:55:00.891462Z',
      });
      const page = await dbx.db.tenant(ws, (tx) =>
        sweepReplyRoutes(tx, rule.id, { now, limit: 1 }),
      );
      expect(page.created).toHaveLength(1);
      expect(page.nextCursor?.id).toBe(boundary);
    });

    it('continues beyond non-matching pages and honours rule and source anchors', async () => {
      const rule = await seedRule({
        filter: { needs_reply: { after_hours: 1 }, repo_names: ['wanted/repo'] },
      });
      await seedActivity({
        type: 'question',
        threadRef: 'no',
        repo: 'other/repo',
        occurredAt: '2026-09-08T09:30:00.000123Z',
      });
      await seedActivity({
        type: 'question',
        threadRef: 'yes',
        repo: 'wanted/repo',
        occurredAt: new Date('2026-09-08T10:30:00Z'),
      });
      const first = await dbx.db.tenant(ws, (tx) =>
        sweepReplyRoutes(tx, rule.id, { now, limit: 1 }),
      );
      expect(first.created).toEqual([]);
      if (!first.nextCursor) throw new Error('missing continuation');
      const cursor = first.nextCursor;
      expect(cursor.occurredAt).toBe('2026-09-08T09:30:00.000123Z');
      const next = await dbx.db.tenant(ws, (tx) =>
        sweepReplyRoutes(tx, rule.id, { now, limit: 1, after: cursor }),
      );
      expect(next.created).toHaveLength(1);
      const lateRule = await seedRule({ now, filter: { needs_reply: { after_hours: 1 } } });
      expect(
        (await dbx.db.tenant(ws, (tx) => sweepReplyRoutes(tx, lateRule.id, { now }))).created,
      ).toEqual([]);
      await backdateConnection(sourceConnection, now);
      const afterConnection = await seedRule({ filter: { needs_reply: { after_hours: 1 } } });
      expect(
        (await dbx.db.tenant(ws, (tx) => sweepReplyRoutes(tx, afterConnection.id, { now })))
          .created,
      ).toEqual([]);
    });

    it.each([false, true])(
      'excludes the disabled-period reply backlog (previously enabled=%s)',
      async (previouslyEnabled) => {
        const rule = await seedRule({
          enabled: previouslyEnabled,
          filter: { needs_reply: { after_hours: 1 } },
        });
        if (previouslyEnabled)
          await dbx.db.tenant(ws, (tx) =>
            updateRoutingRule(tx, {
              rule: rule.id,
              enabled: false,
              now: new Date('2026-09-07'),
            }),
          );
        const dormant = await seedActivity({ type: 'question', threadRef: 'disabled' });
        await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, dormant));
        await dbx.db.tenant(ws, (tx) =>
          updateRoutingRule(tx, {
            rule: rule.id,
            enabled: true,
            now,
            checkDestination: okDestination,
          }),
        );
        expect(
          (await dbx.db.tenant(ws, (tx) => sweepReplyRoutes(tx, rule.id, { now }))).created,
        ).toEqual([]);
        // Exercise a persisted activation and two roots within the same millisecond.
        await dbx.db.tenant(ws, (tx) =>
          tx
            .update(schema.routingRules)
            .set({ replyEnabledAt: sql`'2026-09-10T09:30:00.000456Z'::timestamptz` })
            .where(eq(schema.routingRules.id, rule.id)),
        );
        await seedActivity({
          type: 'question',
          threadRef: 'before-reactivation',
          occurredAt: '2026-09-10T09:30:00.000455Z',
        });
        // A worker outage must still catch up activity from the enabled period.
        const fresh = await seedActivity({
          type: 'question',
          threadRef: 'enabled',
          occurredAt: '2026-09-10T09:30:00.000456Z',
        });
        const later = new Date(now.getTime() + 7 * 86_400_000);
        // Renaming (or redundantly enabling) must not move the activation boundary.
        await dbx.db.tenant(ws, (tx) =>
          updateRoutingRule(tx, { rule: rule.id, name: 'renamed', enabled: true, now: later }),
        );
        expect(
          (await dbx.db.tenant(ws, (tx) => sweepReplyRoutes(tx, rule.id, { now: later }))).created,
        ).toHaveLength(1);
        expect(
          (await dbx.db.tenant(ws, (tx) => listDeliveries(tx))).deliveries.map((d) => d.activityId),
        ).toEqual([fresh]);
      },
    );

    it('a live rule edited to watch for unanswered roots does not announce the backlog', async () => {
      // A live rule that announced only releases since 2020, so it never
      // delivered the question below. Turning it into a reply rule is
      // switching a reply rule on: roots from before the edit are history.
      const rule = await seedRule({ eventTypes: ['release_published'] });
      const backlog = await seedActivity({ type: 'question', threadRef: 'months-old' });
      await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, backlog));
      await dbx.db.tenant(ws, (tx) =>
        updateRoutingRule(tx, {
          rule: rule.id,
          eventTypes: [],
          filter: { needs_reply: { after_hours: 1 } },
          now,
        }),
      );
      expect(
        (await dbx.db.tenant(ws, (tx) => sweepReplyRoutes(tx, rule.id, { now }))).created,
      ).toEqual([]);
      // A root after the edit is still announced once it has waited.
      const fresh = await seedActivity({
        type: 'question',
        threadRef: 'after-edit',
        occurredAt: new Date(now.getTime() + 60_000),
      });
      const later = new Date(now.getTime() + 2 * 3_600_000);
      expect(
        (await dbx.db.tenant(ws, (tx) => sweepReplyRoutes(tx, rule.id, { now: later }))).created,
      ).toHaveLength(1);
      expect(
        (await dbx.db.tenant(ws, (tx) => listDeliveries(tx))).deliveries.map((d) => d.activityId),
      ).toEqual([fresh]);
    });

    it('bounds reply-rule discovery and continues beyond the first page', async () => {
      const ids = await dbx.db.tenant(ws, (tx) =>
        tx
          .insert(schema.routingRules)
          .values(
            Array.from({ length: 501 }, (_, i) => ({
              name: `reply-${i}`,
              sourceKind: 'github' as const,
              destinationConnectionId: destination,
              destinationChannelId: 'C0SUPPORT',
              filter: { needs_reply: { after_hours: 1 } },
            })),
          )
          .returning({ id: schema.routingRules.id }),
      );
      await seedRule({ enabled: false, filter: { needs_reply: { after_hours: 1 } } });
      await seedRule();
      const jobs = routingJobs({ posterFor: async () => ({ poster: new RecordedSlack() }) });
      const queued: { workspaceId?: string; ruleId?: string; ruleAfter?: string }[] = [];
      const ctx = {
        db: dbx.db,
        now: () => now,
        log: vi.fn(),
        enqueue: async (_job: unknown, payload: (typeof queued)[number]) => {
          queued.push(payload);
          return 'queued';
        },
      } as never;
      let payload: (typeof queued)[number] = { workspaceId: ws };
      const seen: string[] = [];
      for (let page = 0; page < 3; page++) {
        queued.length = 0;
        await jobs.replySweep.run(payload, ctx);
        expect(queued.length).toBeLessThanOrEqual(201);
        const rules = queued.flatMap((p) => (p.ruleId ? [p.ruleId] : []));
        expect(rules).toHaveLength(page < 2 ? 200 : 101);
        seen.push(...rules);
        const continuation = queued.find((p) => !p.ruleId);
        if (page < 2) {
          expect(continuation?.ruleAfter).toBe(rules.at(-1));
          expect(jobs.replySweep.sendOptions?.(continuation ?? {}).singletonKey).not.toBe(
            jobs.replySweep.sendOptions?.(payload).singletonKey,
          );
          payload = continuation ?? {};
        } else expect(continuation).toBeUndefined();
      }
      expect(seen).toEqual(ids.map((r) => r.id).sort());
      const other = await seedWorkspace(dbx.system);
      queued.length = 0;
      await jobs.replySweep.run({ workspaceId: other }, ctx);
      expect(queued).toEqual([]);
    });

    it('always excludes the team from needs_reply, even with not_team false', async () => {
      const rule = await seedRule({ filter: { needs_reply: { after_hours: 1 }, not_team: false } });
      await seedActivity({ type: 'question', threadRef: 'staff' });
      await dbx.db.tenant(ws, (tx) => tagMember(tx, { memberId, tag: 'team' }));
      expect(
        (await dbx.db.tenant(ws, (tx) => sweepReplyRoutes(tx, rule.id, { now }))).created,
      ).toEqual([]);
    });

    it('resolves organisation tag names and ids across sources, survives rename, and excludes staff-only organisations', async () => {
      const tag = await dbx.db.tenant(ws, (tx) =>
        createTag(tx, { name: 'Customer', entityTypes: ['organisation'] }),
      );
      await dbx.db.tenant(ws, async (tx) => {
        const [org] = await tx
          .insert(schema.organisations)
          .values({ key: 'domain:customer.example', name: 'Customer', kind: 'email_domain' })
          .returning();
        if (!org) throw new Error('no organisation');
        await tx.insert(schema.organisationMembers).values({ organisationId: org.id, memberId });
        await tx.insert(schema.organisationTags).values({ organisationId: org.id, tagId: tag.id });
      });
      const all = await seedRule({
        source: undefined,
        filter: { organisation_tags: ['CUSTOMER'], not_team: false },
      });
      const narrowed = await seedRule({ filter: { organisation_tags: [tag.id.toUpperCase()] } });
      expect(all.source).toBeUndefined();
      expect(all.filter.organisation_tags).toEqual([tag.id]);
      await dbx.db.tenant(ws, (tx) => updateTag(tx, { tag: tag.id, name: 'Renamed' }));
      const event = await seedActivity();
      expect((await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, event))).matched.sort()).toEqual(
        [all.id, narrowed.id].sort(),
      );
      await dbx.db.tenant(ws, (tx) => tagMember(tx, { memberId, tag: 'team' }));
      expect((await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, event))).matched).toEqual([]);
      await expect(
        seedRule({ source: undefined, filter: { organisation_tags: [] } }),
      ).rejects.toThrow();
      await expect(
        seedRule({
          source: undefined,
          eventTypes: ['segment.entered'],
          filter: { segment: 'anything', organisation_tags: [tag.id] },
        }),
      ).rejects.toThrow();
    });
  });

  /** Move a connection's `created_at`, which is one of the two routing anchors. */
  const backdateConnection = async (connectionId: string, at: Date): Promise<void> => {
    await dbx.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ createdAt: at })
        .where(eq(schema.connections.id, connectionId)),
    );
  };

  /** One activity event, as a connector would have written it. */
  const seedActivity = async (
    over: {
      type?: string;
      repo?: string;
      title?: string;
      externalId?: string;
      occurredAt?: Date | string;
      connectionId?: string;
      threadRef?: string;
    } = {},
  ): Promise<string> =>
    dbx.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.activityEvents)
        .values({
          connectionId: over.connectionId ?? sourceConnection,
          externalId: over.externalId ?? `issue-${Math.random()}`,
          identityId,
          type: over.type ?? 'issue_opened',
          occurredAt:
            typeof over.occurredAt === 'string'
              ? sql`${over.occurredAt}::timestamptz`
              : (over.occurredAt ?? new Date('2026-09-08T09:30:00.000Z')),
          threadRef: over.threadRef ?? null,
          ref: 'https://github.com/acme/widgets/issues/12',
          payload: { repo: over.repo ?? 'acme/widgets', title: over.title ?? 'Crash on startup' },
        })
        .returning({ id: schema.activityEvents.id });
      if (row === undefined) throw new Error('no activity');
      return row.id;
    });

  /**
   * A rule, dated before the fixture activity on purpose.
   *
   * A rule only routes what happened after it was created (the backfill guard
   * in `evaluateActivity`), and `seedActivity` puts its events in September
   * 2026. A rule made "now" would therefore match nothing, and every counting
   * assertion below would pass for the wrong reason. Tests that are *about*
   * the guard pass their own `now`.
   */
  const seedRule = async (over: Record<string, unknown> = {}) =>
    dbx.db.tenant(ws, (tx) =>
      createRoutingRule(tx, {
        name: `rule-${Math.random()}`,
        source: 'github',
        destinationConnectionId: destination,
        destinationChannelId: 'C0SUPPORT',
        destinationChannelName: 'support',
        checkDestination: okDestination,
        now: new Date('2020-01-01T00:00:00.000Z'),
        ...over,
      }),
    );

  it('routes Teams cards, validates connection changes and fences DMs to staff on that roster', async () => {
    const channel = '19:abc_123@thread.tacv2';
    const user = '00000000-0000-4000-8000-000000000001';
    const scopes = ['ChannelMessage.Send', 'User.Read', 'TeamMember.Read.All', 'Chat.ReadWrite'];
    const teams = await dbx.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'teams' } })
        .where(eq(schema.connections.id, connectionId));
      await connectionActivated(tx, connectionId, { grantedScopes: scopes });
      const [identity] = await tx
        .insert(schema.identities)
        .values({
          connectionId,
          sourceKind: 'generic',
          externalId: user,
          memberId,
          firstSeen: new Date(),
        })
        .returning({ id: schema.identities.id });
      if (!identity) throw Error('missing Teams identity');
      await tx.insert(schema.observations).values({
        identityId: identity.id,
        ingestRunId: await seedIngestRun(tx, connectionId),
        field: 'email',
        value: 'staff@example.test',
        verified: false,
        observedAt: new Date(),
      });
      return connectionId;
    });
    const checkDestination = async () => ({
      ...(await okDestination()),
      connector: 'teams',
      scopes,
    });
    const rule = await seedRule({
      destinationConnectionId: teams,
      destinationChannelId: channel,
      checkDestination,
    });
    const rules = await dbx.db.tenant(ws, (tx) => listRoutingRules(tx));
    expect(rules.readiness.find((r) => r.connectionId === teams)).toMatchObject({
      canPost: true,
      canDm: true,
      auth: 'oauth2',
    });
    expect(rules.rules[0]?.state).toBe('active');
    await expect(
      dbx.db.tenant(ws, (tx) =>
        updateRoutingRule(tx, {
          rule: rule.id,
          destinationConnectionId: destination,
          enabled: false,
        }),
      ),
    ).rejects.toThrow(/Slack/);
    await expect(
      seedRule({
        destinationConnectionId: teams,
        destinationChannelId: `teams-dm:${user}:19:fake@unq.gbl.spaces`,
        enabled: false,
      }),
    ).rejects.toThrow(/person/);
    const activity = await seedActivity();
    const result = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activity));
    const deliveryId = result.created[0]?.deliveryId;
    if (!deliveryId) throw new Error('missing Teams delivery');
    const poster = new RecordedSlack();
    poster.failures.push(new MessageDeliveryError('teams_reconnect', 'Consent expired', false));
    expect(await deliver(dbx.db, ws, deliveryId, { poster, connectionId: teams })).toMatchObject({
      status: 'noop',
    });
    const held = await dbx.db.tenant(ws, (tx) => listDeliveries(tx));
    expect(held.deliveries[0]).toMatchObject({
      status: 'pending',
      attempts: 0,
      error: expect.stringContaining('Microsoft Teams'),
    });
    await dbx.db.tenant(ws, (tx) => connectionActivated(tx, teams, { grantedScopes: scopes }));
    expect(await deliver(dbx.db, ws, deliveryId, { poster, connectionId: teams })).toMatchObject({
      status: 'sent',
    });
    expect(poster.posts[0]?.channelId).toBe(channel);
    const move = () =>
      dbx.db.tenant(ws, (tx) =>
        updateRoutingRule(tx, { rule: rule.id, destinationUserId: user, checkDestination }),
      );
    await expect(move()).rejects.toBeInstanceOf(RoutingDestinationNotTeamError);
    await dbx.db.tenant(ws, (tx) => tagMember(tx, { memberId, tag: TEAM_TAG }));
    const dm = await move();
    const following = await dbx.db.tenant(ws, (tx) =>
      createRoutingRule(tx, {
        name: 'Teams follow',
        filter: { member: memberId },
        destinationConnectionId: teams,
        destinationUserEmail: 'staff@example.test',
        checkDestination,
      }),
    );
    expect(following.destination).toMatchObject({ kind: 'user', userId: user });
    expect(dm.destination).toMatchObject({ kind: 'user', userId: user });
    expect(await dbx.db.tenant(ws, (tx) => teamSlackUserIds(tx, teams, [user]))).toEqual(
      new Set([user]),
    );
    await dbx.db.tenant(ws, (tx) => untagMember(tx, { memberId, tag: TEAM_TAG }));
    await expect(
      sendRoutingTest(dm, {
        run: (fn) => dbx.db.tenant(ws, fn),
        posterFor: async () => ({ poster }),
      }),
    ).rejects.toBeInstanceOf(RoutingDestinationNotTeamError);
    expect(poster.opens).toEqual([]);
  });

  describe('rules', () => {
    it.each([false, true])(
      'keeps tag and activity-tag matches through rename (legacy=%s)',
      async (legacy) => {
        const tag = await dbx.db.tenant(ws, async (tx) => {
          const tag = await createTag(tx, {
            name: 'Champion',
            entityTypes: ['member', 'activity'],
          });
          await tagMember(tx, { memberId, tag: tag.id });
          return tag;
        });
        const rule = await seedRule({
          filter: { tags: ['Champion'], activity_tags: ['Champion'] },
        });
        if (legacy)
          await dbx.db.tenant(ws, (tx) =>
            tx
              .update(schema.routingRules)
              .set({ filter: { tags: ['Champion'], activity_tags: ['Champion'], not_team: true } })
              .where(eq(schema.routingRules.id, rule.id)),
          );
        const evaluate = async () => {
          const activityId = await seedActivity();
          return dbx.db.tenant(ws, async (tx) => {
            await tx
              .insert(schema.activityTags)
              .values({ activityEventId: activityId, tagId: tag.id });
            return evaluateActivity(tx, activityId);
          });
        };
        expect((await evaluate()).created).toHaveLength(1);
        await dbx.db.tenant(ws, (tx) => updateTag(tx, { tag: tag.id, name: 'Advocate' }));
        expect((await evaluate()).created).toHaveLength(1);
        expect((await dbx.db.tenant(ws, (tx) => getRoutingRule(tx, rule.id))).filter).toMatchObject(
          { tags: [tag.id], activity_tags: [tag.id] },
        );
      },
    );

    it('round-trips a rule through create, list, get, update and delete', async () => {
      const created = await seedRule({ name: 'Issues to #support', eventTypes: ['issue_opened'] });
      expect(created.enabled).toBe(true);
      expect(created.filter.not_team).toBe(true);
      expect(created.destination.kind).toBe('channel');
      expect(
        created.destination.kind === 'channel' ? created.destination.channelName : undefined,
      ).toBe('support');

      // Addressable by name as well as by id, as tags and segments are.
      const byName = await dbx.db.tenant(ws, (tx) => getRoutingRule(tx, 'issues to #support'));
      expect(byName.id).toBe(created.id);

      const updated = await dbx.db.tenant(ws, (tx) =>
        updateRoutingRule(tx, {
          rule: created.id,
          filter: { repo_names: ['acme/widgets'], not_team: false },
        }),
      );
      expect(updated.filter.repo_names).toEqual(['acme/widgets']);
      expect(updated.filter.not_team).toBe(false);

      const deleted = await dbx.db.tenant(ws, (tx) => deleteRoutingRule(tx, { rule: created.id }));
      expect(deleted.id).toBe(created.id);
      expect(await dbx.db.tenant(ws, (tx) => deleteRoutingRule(tx, { rule: created.id }))).toEqual(
        deleted,
      );
      for (const patch of [
        { name: 'Changed' },
        { enabled: true },
        { filter: { not_team: false } },
      ]) {
        await expect(
          dbx.db.tenant(ws, (tx) => updateRoutingRule(tx, { rule: created.id, ...patch })),
        ).rejects.toThrow('archived');
      }
      await expect(dbx.db.tenant(ws, (tx) => claimRoutingTest(tx, created.id))).rejects.toThrow(
        'archived',
      );
      expect((await dbx.db.tenant(ws, (tx) => getRoutingRule(tx, created.id))).state).toBe(
        'archived',
      );
      const live = await dbx.db.tenant(ws, (tx) => listRoutingRules(tx));
      expect(live.rules.map((r) => r.id)).not.toContain(created.id);
      // Soft: the row is still there, so the deliveries it made still resolve.
      const all = await dbx.db.tenant(ws, (tx) => listRoutingRules(tx, { includeDeleted: true }));
      expect(all.rules.map((r) => r.id)).toContain(created.id);
    });

    it('addresses the live rule by name when a deleted one shares it', async () => {
      const old = await seedRule({ name: 'Champions to #support' });
      await dbx.db.tenant(ws, (tx) => deleteRoutingRule(tx, { rule: old.id }));
      const live = await seedRule({ name: 'Champions to #support' });
      // Any write to the live row (an edit, a `routing test` stamping
      // `last_test_at`) moves its tuple behind the archived one in the heap.
      await dbx.db.tenant(ws, (tx) => updateRoutingRule(tx, { rule: live.id, template: null }));

      const shown = await dbx.db.tenant(ws, (tx) => getRoutingRule(tx, 'champions to #support'));
      expect(shown.id).toBe(live.id);
      const disabled = await dbx.db.tenant(ws, (tx) =>
        updateRoutingRule(tx, { rule: 'Champions to #support', enabled: false }),
      );
      expect(disabled.id).toBe(live.id);
      expect(disabled.enabled).toBe(false);
      const deleted = await dbx.db.tenant(ws, (tx) =>
        deleteRoutingRule(tx, { rule: 'Champions to #support' }),
      );
      expect(deleted.id).toBe(live.id);
    });

    it('refuses to enable a rule whose destination lacks chat:write, naming the scope', async () => {
      const attempt = dbx.db.tenant(ws, (tx) =>
        createRoutingRule(tx, {
          name: 'no scope',
          source: 'github',
          destinationConnectionId: destination,
          destinationChannelId: 'C1',
          checkDestination: async () => ({
            connector: 'slack',
            scopes: ['users:read'],
            hasChatWrite: false,
            joinChannels: false,
          }),
        }),
      );
      await expect(attempt).rejects.toBeInstanceOf(RoutingScopeError);
      await expect(attempt).rejects.toThrow(/chat:write/);
      // …and the message says what to do about it, not just what is wrong.
      await expect(attempt).rejects.toThrow(/reinstall/);
      await expect(attempt).rejects.toThrow(/--disabled/);
    });

    it('names a missing bot token as the cause, not a missing scope', async () => {
      const attempt = dbx.db.tenant(ws, (tx) =>
        createRoutingRule(tx, {
          name: 'no token',
          source: 'github',
          destinationConnectionId: destination,
          destinationChannelId: 'C1',
          checkDestination: async () => ({
            connector: 'slack',
            scopes: [],
            hasChatWrite: false,
            joinChannels: false,
            tokenMissing: true,
            detail: 'No bot token is stored on connection x',
          }),
        }),
      );
      await expect(attempt).rejects.toBeInstanceOf(RoutingTokenMissingError);
      await expect(attempt).rejects.toThrow(/has no Slack bot token stored/);
      await expect(attempt).rejects.toThrow(/--disabled/);
      await expect(attempt).rejects.toThrow(`ocmgr connection connect ${destination}`);
      // Not the scope page: there is no token to have scopes.
      await expect(attempt).rejects.not.toThrow(/chat:write|reinstall/);
      await expect(attempt.catch(classifyError)).resolves.toMatchObject({
        code: 'USAGE',
        kind: 'routing_destination',
      });
    });

    it('lets the same rule be saved disabled, and checks the scope when it is switched on', async () => {
      const rule = await dbx.db.tenant(ws, (tx) =>
        createRoutingRule(tx, {
          name: 'later',
          source: 'github',
          destinationConnectionId: destination,
          destinationChannelId: 'C1',
          enabled: false,
          checkDestination: async () => {
            throw new Error('must not be asked for a disabled rule');
          },
        }),
      );
      expect(rule.enabled).toBe(false);
      await expect(
        dbx.db.tenant(ws, (tx) =>
          updateRoutingRule(tx, {
            rule: rule.id,
            enabled: true,
            checkDestination: async () => ({
              connector: 'slack',
              scopes: [],
              hasChatWrite: false,
              joinChannels: false,
            }),
          }),
        ),
      ).rejects.toBeInstanceOf(RoutingScopeError);
    });

    it('refuses a destination that is not a Slack Web API connection', async () => {
      await expect(
        dbx.db.tenant(ws, (tx) =>
          createRoutingRule(tx, {
            name: 'wrong kind',
            source: 'github',
            destinationConnectionId: sourceConnection,
            destinationChannelId: 'C1',
            checkDestination: okDestination,
          }),
        ),
      ).rejects.toBeInstanceOf(RoutingDestinationError);
      await expect(
        dbx.db.tenant(ws, (tx) =>
          createRoutingRule(tx, {
            name: 'the zip',
            source: 'github',
            destinationConnectionId: destination,
            destinationChannelId: 'C1',
            checkDestination: async () => ({
              connector: 'slack-export',
              scopes: [],
              hasChatWrite: false,
              joinChannels: false,
            }),
          }),
        ),
      ).rejects.toThrow(/export/);
    });
  });

  describe('evaluate', () => {
    it('creates one delivery per matching rule and none for the rest', async () => {
      await seedRule({ name: 'issues', eventTypes: ['issue_opened'] });
      await seedRule({ name: 'stars', eventTypes: ['star'] });
      await seedRule({ name: 'off', enabled: false });
      const activityId = await seedActivity();
      const result = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      expect(result.matched).toHaveLength(1);
      expect(result.created).toHaveLength(1);
      const listed = await dbx.db.tenant(ws, (tx) =>
        listDeliveries(tx, { activityIds: [activityId] }),
      );
      expect(listed.deliveries).toHaveLength(1);
      expect(listed.deliveries[0]?.ruleName).toBe('issues');
      expect(listed.deliveries[0]?.status).toBe('pending');
      // `routing deliveries --rule` takes a name as every other rule command does.
      const byName = await dbx.db.tenant(ws, (tx) => listDeliveries(tx, { ruleId: 'Issues' }));
      expect(byName.deliveries.map((d) => d.id)).toEqual(listed.deliveries.map((d) => d.id));
      await expect(
        dbx.db.tenant(ws, (tx) => listDeliveries(tx, { ruleId: 'no such rule' })),
      ).rejects.toBeInstanceOf(RoutingRuleNotFoundError);
    });

    it('is idempotent: the same webhook three times is one delivery', async () => {
      await seedRule();
      const activityId = await seedActivity();
      const first = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      const second = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      const third = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      expect(first.created).toHaveLength(1);
      expect(second.created).toHaveLength(0);
      expect(third.created).toHaveLength(0);
      expect(second.existing).toBe(1);
      const listed = await dbx.db.tenant(ws, (tx) =>
        listDeliveries(tx, { activityIds: [activityId] }),
      );
      expect(listed.total).toBe(1);
    });

    it('leaves the team out, because not_team is on unless a rule says otherwise', async () => {
      await dbx.db.tenant(ws, async (tx) => {
        await setWorkspaceSettings(tx, { teamDomains: ['acme.io'] });
        await tx.insert(schema.observations).values({
          identityId,
          field: 'email',
          value: 'ada@acme.io',
          valueNorm: 'ada@acme.io',
          verified: true,
          observedAt: new Date(),
          ingestRunId: await seedIngestRun(tx, sourceConnection),
        });
      });
      await seedRule({ name: 'community only' });
      const activityId = await seedActivity();
      const result = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      expect(result.matched).toHaveLength(0);

      // The same rule, with the default turned off, does want them.
      await seedRule({ name: 'everybody', filter: { not_team: false } });
      const second = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      expect(second.matched).toHaveLength(1);
    });

    it('recognises a first-time contributor by the member’s earlier activity', async () => {
      await seedRule({ name: 'newcomers', filter: { first_time_contributor: true } });
      const first = await seedActivity({ externalId: 'first' });
      expect((await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, first))).matched).toHaveLength(
        1,
      );

      // A second event by the same person, later: not their first any more.
      const second = await dbx.db.tenant(ws, async (tx) => {
        const [row] = await tx
          .insert(schema.activityEvents)
          .values({
            connectionId: sourceConnection,
            externalId: 'second',
            identityId,
            type: 'issue_opened',
            occurredAt: new Date('2026-09-09T09:30:00.000Z'),
            payload: { repo: 'acme/widgets' },
          })
          .returning({ id: schema.activityEvents.id });
        if (row === undefined) throw new Error('no activity');
        return row.id;
      });
      expect((await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, second))).matched).toHaveLength(
        0,
      );
    });

    it('announces a first post, not a badge earned before it', async () => {
      await seedRule({ name: 'newcomers', filter: { first_time_contributor: true } });
      const badge = await seedActivity({
        type: 'badge_granted',
        occurredAt: new Date('2026-09-07T09:30:00.000Z'),
      });
      const post = await seedActivity({ externalId: 'first' });
      expect((await dbx.db.tenant(ws, (tx) => routingCandidate(tx, badge)))?.firstOnSource).toBe(
        false,
      );
      expect((await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, post))).matched).toHaveLength(1);
    });

    it.each(['rule', 'connection'])(
      'applies the five-minute grace to the microsecond for the %s',
      async (anchor) => {
        const rule = await seedRule();
        const start = '2026-09-08T10:00:00.891462Z';
        await dbx.db.tenant(ws, (tx) =>
          tx.execute(
            anchor === 'rule'
              ? sql`update routing_rules set created_at = ${start}::timestamptz where id = ${rule.id}::uuid`
              : sql`update connections set created_at = ${start}::timestamptz where id = ${sourceConnection}::uuid`,
          ),
        );
        for (const fractional of ['891461', '891462', '891463']) {
          const occurredAt = `2026-09-08T09:55:00.${fractional}Z`;
          const id = await seedActivity({ occurredAt });
          const result = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, id));
          const eligible = fractional !== '891461';
          expect(result.matched, occurredAt).toEqual(eligible ? [rule.id] : []);
          expect(result.created, occurredAt).toHaveLength(eligible ? 1 : 0);
        }
      },
    );

    it('does not announce what happened before the rule existed', async () => {
      /*
       * The flood this prevents: routing switched on against a community with
       * years of history, then a first ingest of every one of those events. A
       * rule that matched them would put thousands of cards in somebody else's
       * Slack, and there is no undo for that.
       */
      const activityId = await seedActivity(); // occurred 2026-09-08
      await seedRule({ name: 'too late', now: new Date('2026-09-09T00:00:00.000Z') });
      const late = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      expect(late.matched).toHaveLength(0);
      expect(late.created).toHaveLength(0);

      // The same rule, written before the event, does want it.
      await seedRule({ name: 'in time', now: new Date('2026-09-07T00:00:00.000Z') });
      const inTime = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      expect(inTime.matched).toHaveLength(1);
    });

    it('routes an event that happened within the grace before its rule was written', async () => {
      /*
       * `occurred_at` is Slack's clock, or GitHub's; `created_at` is ours. Two
       * minutes of disagreement between them must not eat the first minutes of
       * a new rule — the minutes somebody is watching the channel to see
       * whether it worked, and during which a dropped event is indistinguishable
       * from a filter that does not match.
       */
      const activityId = await seedActivity({ occurredAt: new Date('2026-09-08T09:30:00.000Z') });
      await seedRule({ name: 'two minutes late', now: new Date('2026-09-08T09:32:00.000Z') });
      const result = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      expect(result.matched).toHaveLength(1);
      expect(result.created).toHaveLength(1);
    });

    it('does not route an event that predates its rule by more than the grace', async () => {
      const activityId = await seedActivity({ occurredAt: new Date('2026-09-08T09:30:00.000Z') });
      await seedRule({ name: 'six minutes late', now: new Date('2026-09-08T09:36:00.000Z') });
      expect(
        (await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId))).matched,
      ).toHaveLength(0);
    });

    it('routes a webhook that arrived late for an event that happened after its rule', async () => {
      /*
       * The outage case, and the reason the anchor is `occurred_at` rather
       * than "when we heard about it": the event happened while the rule was
       * live, so it is news whenever it finally lands.
       */
      await seedRule({ name: 'live since Sunday', now: new Date('2026-09-06T00:00:00.000Z') });
      const activityId = await seedActivity({ occurredAt: new Date('2026-09-08T09:30:00.000Z') });
      const result = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      expect(result.created).toHaveLength(1);
    });

    it('does not announce the back catalogue of a source connected after the rule', async () => {
      /*
       * The same flood, entered by the other door: a rule written last month,
       * a GitHub org connected today, and a backfill carrying every issue it
       * has ever had. The slice of that history which postdates the rule is
       * still history, and nobody connecting a source expects their channel to
       * fill with it.
       */
      await seedRule({ name: 'written a month ago', now: new Date('2026-08-01T00:00:00.000Z') });
      const fresh = await dbx.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
      const old = await seedActivity({
        connectionId: fresh,
        occurredAt: new Date('2026-08-15T09:30:00.000Z'),
      });
      expect((await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, old))).matched).toHaveLength(0);

      // …and what happens *after* it was connected is exactly what it is for.
      const live = await seedActivity({ connectionId: fresh, occurredAt: new Date() });
      expect((await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, live))).created).toHaveLength(1);
    });

    it('offers activity nothing has considered yet, for a worker that was down', async () => {
      const activityId = await seedActivity();
      expect(await dbx.db.tenant(ws, (tx) => unroutedActivityIds(tx))).toContain(activityId);
      await seedRule();
      await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      expect(await dbx.db.tenant(ws, (tx) => unroutedActivityIds(tx))).not.toContain(activityId);
    });
  });

  describe('deliver', () => {
    const deliveryFor = async (): Promise<string> => {
      await seedRule();
      const activityId = await seedActivity();
      const result = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      const created = result.created[0];
      if (created === undefined) throw new Error('no delivery created');
      return created.deliveryId;
    };

    it('posts the card, records the ts, and does nothing on a second call', async () => {
      const deliveryId = await deliveryFor();
      const slack = new RecordedSlack();
      const first = await deliver(dbx.db, ws, deliveryId, {
        connectionId: destination,
        poster: slack,
        publicUrl: 'https://cf.example',
      });
      expect(first.status).toBe('sent');
      expect(slack.posts).toHaveLength(1);
      expect(slack.posts[0]?.channelId).toBe('C0SUPPORT');
      expect(JSON.stringify(slack.posts[0]?.blocks)).toContain('Ada Lovelace');
      expect(JSON.stringify(slack.posts[0]?.blocks)).toContain('https://cf.example/members/');

      // The replay: a retried job, or a duplicate webhook that raced through.
      const second = await deliver(dbx.db, ws, deliveryId, {
        connectionId: destination,
        poster: slack,
      });
      expect(second.status).toBe('noop');
      expect(slack.posts).toHaveLength(1);

      const listed = await dbx.db.tenant(ws, (tx) => listDeliveries(tx));
      expect(listed.deliveries[0]?.status).toBe('sent');
      expect(listed.deliveries[0]?.slackTs).toMatch(/^171000000\./);
    });

    it('shows the accounts other than the one that acted', async () => {
      await dbx.db.tenant(ws, async (tx) => {
        await tx.insert(schema.identities).values({
          connectionId: sourceConnection,
          sourceKind: 'github',
          externalId: 'ada-work',
          memberId,
        });
        const slackConn = await seedConnection(tx, 'slack');
        const [i] = await tx
          .insert(schema.identities)
          .values({
            connectionId: slackConn,
            sourceKind: 'slack',
            externalId: 'U0ADA',
            memberId,
          })
          .returning({ id: schema.identities.id });
        if (i === undefined) throw new Error('no identity');
        await tx.insert(schema.observations).values({
          identityId: i.id,
          field: 'handle',
          value: 'ada',
          valueNorm: 'ada',
          verified: false,
          observedAt: new Date(),
          ingestRunId: await seedIngestRun(tx, slackConn),
        });
      });
      const deliveryId = await deliveryFor();
      const { subject } = await dbx.db.tenant(ws, (tx) => loadDeliverySubject(tx, deliveryId));
      // Only the acting account is excluded, even when a sibling uses the same connector.
      expect(subject.member.name).toBe('Ada Lovelace');
      expect(subject.member.identities).toHaveLength(2);
      expect(subject.member.identities).toEqual(
        expect.arrayContaining([
          { source: 'github', handle: 'ada-work' },
          { source: 'slack', handle: 'ada' },
        ]),
      );
      await dbx.db.tenant(ws, async (tx) => {
        await tx
          .update(schema.memberProfiles)
          .set({ attrs: {} })
          .where(eq(schema.memberProfiles.memberId, memberId));
        // An actor without a handle should never be credited to the other account.
        expect((await loadDeliverySubject(tx, deliveryId)).subject.member.name).toBe('Somebody');
        await tx.insert(schema.observations).values({
          identityId,
          field: 'handle',
          value: 'ada-home',
          valueNorm: 'ada-home',
          observedAt: new Date(),
          ingestRunId: await seedIngestRun(tx, sourceConnection),
        });
        expect((await loadDeliverySubject(tx, deliveryId)).subject.member.name).toBe('ada-home');
      });
    });

    it('does not list the acting account again when a second connection read it', async () => {
      await dbx.db.tenant(ws, async (tx) => {
        const copyConnection = await seedConnection(tx, 'github');
        const [acting] = await tx
          .select({ externalId: schema.identities.externalId })
          .from(schema.identities)
          .where(eq(schema.identities.id, identityId));
        if (!acting) throw new Error('missing acting account');
        const [copy] = await tx
          .insert(schema.identities)
          .values({
            connectionId: copyConnection,
            sourceKind: 'github',
            externalId: acting.externalId,
            memberId,
          })
          .returning({ id: schema.identities.id });
        if (!copy) throw new Error('missing copy');
        await tx.insert(schema.observations).values({
          identityId: copy.id,
          field: 'handle',
          value: 'ada-copy',
          valueNorm: 'ada-copy',
          observedAt: new Date(),
          ingestRunId: await seedIngestRun(tx, copyConnection),
        });
      });
      const deliveryId = await deliveryFor();
      await dbx.db.tenant(ws, async (tx) => {
        const { subject } = await loadDeliverySubject(tx, deliveryId);
        expect(subject.member.identities).toEqual([]);
        expect(subject.member.moreIdentities).toBeUndefined();
        // It is the same account, so its handle names the actor.
        await tx
          .update(schema.memberProfiles)
          .set({ attrs: {} })
          .where(eq(schema.memberProfiles.memberId, memberId));
        expect((await loadDeliverySubject(tx, deliveryId)).subject.member.name).toBe('ada-copy');
      });
    });

    it('never puts an email address on the card', async () => {
      await dbx.db.tenant(ws, async (tx) => {
        await tx
          .update(schema.memberProfiles)
          .set({ attrs: { name: 'Ada Lovelace', email: 'ada@lattice.com', company: 'Lattice' } })
          .where(eq(schema.memberProfiles.memberId, memberId));
      });
      const deliveryId = await deliveryFor();
      const slack = new RecordedSlack();
      await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack });
      const posted = JSON.stringify(slack.posts[0]);
      expect(posted).toContain('Lattice');
      expect(posted).not.toContain('ada@lattice.com');
    });

    it('holds lost chat:write without stopping ingest, then releases only recent cards', async () => {
      const deliveryId = await deliveryFor();
      await dbx.db.tenant(ws, (tx) =>
        tx
          .update(schema.connections)
          .set({
            lastVerifyDetail: {
              ok: true,
              message: 'Verified',
              details: { chatWrite: true, imWrite: true, teamId: 'TEXAMPLE' },
            },
          })
          .where(eq(schema.connections.kind, 'slack')),
      );
      const slack = new RecordedSlack();
      slack.failures.push(
        new MessageDeliveryError(
          'missing_scope',
          'Slack chat.postMessage failed: missing_scope',
          false,
        ),
      );
      const outcome = await deliver(dbx.db, ws, deliveryId, {
        connectionId: destination,
        poster: slack,
      });
      expect(outcome.status).toBe('noop');
      const readiness = (await dbx.db.tenant(ws, (tx) => listRoutingRules(tx))).readiness;
      expect(readiness.some((r) => !r.canPost && r.lostAt?.chatWrite)).toBe(true);
      const listed = await dbx.db.tenant(ws, (tx) => listDeliveries(tx));
      expect(listed.deliveries[0]?.status).toBe('pending');
      expect(listed.deliveries[0]?.error).toBe(ROUTING_RECONNECT_ERROR);
      expect(listed.deliveries[0]?.attempts).toBe(0);
      expect(
        await dbx.db.tenant(ws, (tx) =>
          tx
            .select({ status: schema.connections.status })
            .from(schema.connections)
            .where(eq(schema.connections.id, destination)),
        ),
      ).toEqual([{ status: 'active' }]);
      // Repeated jobs hold without another Slack attempt.
      const again = await deliver(dbx.db, ws, deliveryId, {
        connectionId: destination,
        poster: slack,
      });
      expect(again.status).toBe('noop');
      expect(slack.posts).toHaveLength(0);
      const staleActivity = await seedActivity();
      const stale = (await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, staleActivity)))
        .created[0];
      if (!stale) throw new Error('missing delivery');
      await deliver(dbx.db, ws, stale.deliveryId, { connectionId: destination, poster: slack });
      await dbx.db.tenant(ws, async (tx) => {
        await tx
          .update(schema.deliveries)
          .set({ createdAt: new Date('2020-01-01') })
          .where(eq(schema.deliveries.id, stale.deliveryId));
        const result = await connectionActivated(tx, destination, {
          grantedScopes: ['chat:write', 'im:write'],
        });
        expect(result.routes).toEqual({ released: 1, skipped: 1 });
      });
      const [verified] = await dbx.db.tenant(ws, (tx) =>
        tx
          .select({ detail: schema.connections.lastVerifyDetail })
          .from(schema.connections)
          .where(eq(schema.connections.id, destination)),
      );
      expect(verified?.detail).toMatchObject({
        ok: true,
        message: 'Verified',
        details: { teamId: 'TEXAMPLE', chatWrite: true },
      });
      const after = await dbx.db.tenant(ws, (tx) => listDeliveries(tx));
      expect(after.deliveries.find((d) => d.id === stale.deliveryId)?.error).toMatch(
        /^held_too_long:/,
      );
      expect(
        (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack }))
          .status,
      ).toBe('sent');
      expect(slack.posts).toHaveLength(1);
    });

    it.each(['activation', 'verification'])(
      'ignores an in-flight scope failure after %s restores permission',
      async (restoration) => {
        const deliveryId = await deliveryFor();
        let started!: () => void;
        let finish!: () => void;
        const entered = new Promise<void>((resolve) => {
          started = resolve;
        });
        const blocked = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const slack = new RecordedSlack();
        slack.post = async () => {
          started();
          await blocked;
          throw new MessageDeliveryError('missing_scope', 'missing scope', false);
        };
        const posting = deliver(dbx.db, ws, deliveryId, {
          connectionId: destination,
          poster: slack,
        });
        await entered;
        try {
          if (restoration === 'activation')
            await dbx.db.tenant(ws, (tx) =>
              connectionActivated(tx, destination, { grantedScopes: ['chat:write', 'im:write'] }),
            );
          else {
            const connector = {
              name: 'slack',
              source: 'slack',
              setup: { inputs: [], humanSteps: [], verify: { description: 'Check scopes' } },
              configSchema: z.object({}),
              cursorSchema: z.unknown(),
              verify: async () => ({
                ok: true,
                message: 'Verified',
                details: { chatWrite: true, imWrite: true },
              }),
            } as unknown as Connector;
            await verifyConnection((fn) => dbx.db.tenant(ws, fn), destination, {
              connectorFor: () => connector,
              credentialsFor: () => ({}),
              publicUrl: 'https://ocmgr.test',
            });
          }
        } finally {
          finish();
        }
        const outcome = await posting;
        expect(
          (await dbx.db.tenant(ws, (tx) => listRoutingRules(tx))).readiness.find(
            (r) => r.connectionId === destination,
          )?.canPost,
        ).toBe(true);
        expect(outcome.status).toBe('retry_after');
        const healthy = new RecordedSlack();
        expect(
          (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: healthy }))
            .status,
        ).toBe('sent');
        expect(healthy.posts).toHaveLength(1);
      },
    );

    it('fences credentials loaded before a re-grant but claimed afterward, and queues a fresh attempt', async () => {
      const deliveryId = await deliveryFor();
      let started!: () => void;
      let finish!: () => void;
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const oldPoster = new RecordedSlack();
      oldPoster.failures.push(new MessageDeliveryError('missing_scope', 'missing scope', false));
      const healthy = new RecordedSlack();
      let first = true;
      const jobs = routingJobs({
        posterFor: async () => {
          if (!first) return { poster: healthy };
          first = false;
          started();
          await blocked;
          return { poster: oldPoster };
        },
        pacer: fakePacer().pacer,
      });
      const enqueue = vi.fn(async () => 'retry');
      const ctx = { db: dbx.db, now: () => new Date(), log: vi.fn(), enqueue } as never;
      const payload = { workspaceId: ws, deliveryId };
      const posting = jobs.deliver.run(payload, ctx);
      await entered;
      try {
        await dbx.db.tenant(ws, (tx) =>
          connectionActivated(tx, destination, { grantedScopes: ['chat:write', 'im:write'] }),
        );
      } finally {
        finish();
      }
      await posting;
      expect(enqueue).toHaveBeenCalledWith(jobs.deliver, payload, { startAfter: 1 });
      expect((await dbx.db.tenant(ws, (tx) => listDeliveries(tx))).deliveries[0]).toMatchObject({
        status: 'pending',
        attempts: 0,
        error: ROUTING_RELEASED,
      });
      await jobs.deliver.run(payload, ctx);
      expect(healthy.posts).toHaveLength(1);
      expect(
        (await dbx.db.tenant(ws, (tx) => listRoutingRules(tx))).readiness.find(
          (r) => r.connectionId === destination,
        )?.canPost,
      ).toBe(true);
    });

    it('holds on verified scope loss and releases when token verification restores it', async () => {
      const deliveryId = await deliveryFor();
      let chatWrite = false;
      const connector = {
        name: 'slack',
        source: 'slack',
        setup: { inputs: [], humanSteps: [], verify: { description: 'Check scopes' } },
        configSchema: z.object({}),
        cursorSchema: z.unknown(),
        verify: async () => ({ ok: true, message: 'Verified', details: { chatWrite } }),
      } as unknown as Connector;
      const run = <T>(fn: Parameters<typeof dbx.db.tenant<T>>[1]) => dbx.db.tenant(ws, fn);
      const runtime = {
        connectorFor: () => connector,
        credentialsFor: () => ({}),
        publicUrl: 'https://ocmgr.test',
      };
      await verifyConnection(run, destination, runtime);
      const slack = new RecordedSlack();
      expect(
        (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack }))
          .status,
      ).toBe('noop');
      expect(slack.posts).toHaveLength(0);
      chatWrite = true;
      await verifyConnection(run, destination, runtime, { dryRun: true });
      expect(
        (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack }))
          .status,
      ).toBe('noop');
      await verifyConnection(run, destination, runtime);
      expect((await dbx.db.tenant(ws, (tx) => listDeliveries(tx))).deliveries[0]?.error).toBe(
        ROUTING_RELEASED,
      );
      expect(
        (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack }))
          .status,
      ).toBe('sent');
    });

    it.each([undefined, 'channels:join'])(
      'keeps posting readiness after a channel join loses its scope (needed=%s)',
      async (needed) => {
        const unjoined = await seedRule({ destinationChannelId: 'CUNJOINED' });
        const working = await seedRule({ destinationChannelId: 'CJOINED' });
        await dbx.db.tenant(ws, (tx) =>
          tx
            .update(schema.connections)
            .set({
              lastVerifyDetail: { ok: true, details: { chatWrite: true, imWrite: true } },
            })
            .where(eq(schema.connections.id, destination)),
        );
        const activity = await seedActivity();
        const { created } = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activity));
        const calls: string[] = [];
        const poster = createSlackPoster({
          token: 'xoxb-test',
          joinChannels: true,
          pacing: 0,
          maxRetries: 0,
          fetch: async (input, init) => {
            const method = String(input).split('/').pop() ?? '';
            calls.push(method);
            const channel = new URLSearchParams(String(init?.body)).get('channel');
            const body =
              method === 'conversations.join'
                ? { ok: false, error: 'missing_scope', needed }
                : channel === 'CUNJOINED'
                  ? { ok: false, error: 'not_in_channel' }
                  : { ok: true, channel, ts: '1710000000.000100' };
            return new Response(JSON.stringify(body), {
              headers: { 'content-type': 'application/json' },
            });
          },
        });
        const failed = created.find((d) => d.ruleId === unjoined.id);
        const good = created.find((d) => d.ruleId === working.id);
        if (!failed || !good) throw new Error('Missing deliveries');
        expect(
          (await deliver(dbx.db, ws, failed.deliveryId, { connectionId: destination, poster }))
            .status,
        ).toBe('skipped');
        expect(
          (await deliver(dbx.db, ws, good.deliveryId, { connectionId: destination, poster }))
            .status,
        ).toBe('sent');
        const list = await dbx.db.tenant(ws, (tx) => listRoutingRules(tx));
        expect(list.readiness[0]).toMatchObject({ canPost: true, canDm: true });
        expect(list.readiness[0]?.lostAt).toBeUndefined();
        expect(list.rules.find((r) => r.id === working.id)?.state).toBe('active');
        expect(calls).toEqual(['chat.postMessage', 'conversations.join', 'chat.postMessage']);
      },
    );

    it('honours Retry-After without spending an attempt on the wait', async () => {
      const deliveryId = await deliveryFor();
      const slack = new RecordedSlack();
      slack.failures.push(new MessageDeliveryError('ratelimited', 'slow down', true, 42));
      let clock = new Date();
      const now = () => clock;
      const first = await deliver(dbx.db, ws, deliveryId, {
        connectionId: destination,
        poster: slack,
        now,
      });
      expect(first).toMatchObject({ status: 'retry_after', seconds: 42 });
      clock = new Date(clock.getTime() + 42_000);
      const second = await deliver(dbx.db, ws, deliveryId, {
        connectionId: destination,
        poster: slack,
        now,
      });
      expect(second.status).toBe('sent');
      expect(slack.posts).toHaveLength(1);
    });

    const deliveredEvents = (deliveryId: string) =>
      dbx.db.tenant(ws, async (tx) =>
        (
          await tx
            .select({ payload: schema.outboundEvents.payload })
            .from(schema.outboundEvents)
            .where(eq(schema.outboundEvents.topic, 'routing.delivered'))
        )
          .map((r) => r.payload as Record<string, unknown>)
          .filter((p) => p.delivery_id === deliveryId),
      );

    it('announces a delivery a rate limit ran out of attempts, once', async () => {
      const deliveryId = await deliveryFor();
      const slack = new RecordedSlack();
      let clock = new Date();
      const now = () => clock;
      for (let i = 0; i < MAX_DELIVERY_ATTEMPTS; i += 1) {
        slack.failures.push(new MessageDeliveryError('ratelimited', 'slow down', true, 30));
        expect(
          (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack, now }))
            .status,
        ).toBe('retry_after');
        clock = new Date(clock.getTime() + 30_000);
      }
      // Every attempt was a Retry-After, so no write was terminal until the
      // claim found the budget spent — and that one is announced.
      expect(await deliveredEvents(deliveryId)).toEqual([]);
      expect(
        (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack, now }))
          .status,
      ).toBe('noop');
      expect(
        (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack, now }))
          .status,
      ).toBe('noop');
      expect(await deliveredEvents(deliveryId)).toEqual([
        expect.objectContaining({ delivery_id: deliveryId, status: 'failed' }),
      ]);
      expect(slack.posts).toHaveLength(0);
    });

    it('gives up after the attempt budget, and records why', async () => {
      const deliveryId = await deliveryFor();
      const slack = new RecordedSlack();
      for (let i = 0; i < MAX_DELIVERY_ATTEMPTS + 2; i += 1) {
        slack.failures.push(
          new MessageDeliveryError('http_500', 'Slack is unwell: xoxb-provider-echo', true),
        );
      }
      for (let i = 0; i < MAX_DELIVERY_ATTEMPTS; i += 1) {
        const outcome = await deliver(dbx.db, ws, deliveryId, {
          connectionId: destination,
          poster: slack,
        });
        expect(outcome.status).toBe('failed');
      }
      const listed = await dbx.db.tenant(ws, (tx) => listDeliveries(tx));
      expect(listed.deliveries[0]?.attempts).toBe(MAX_DELIVERY_ATTEMPTS);
      expect(listed.deliveries[0]?.status).toBe('failed');
      // The rule's own row carries the reason, which is what the screen shows.
      const rules = await dbx.db.tenant(ws, (tx) => listRoutingRules(tx));
      // A provider's code, never its words.
      expect(rules.rules[0]?.lastFailure?.reason).toBe('http_500: the provider request failed');
      expect(JSON.stringify(listed)).not.toContain('xoxb-provider-echo');
      expect(rules.rules[0]?.deliveries.failed).toBe(1);
      // One more call finds the budget spent and does not call Slack again.
      const after = await deliver(dbx.db, ws, deliveryId, {
        connectionId: destination,
        poster: slack,
      });
      expect(after.status).toBe('noop');
      expect(slack.posts).toHaveLength(0);
    });

    it('does not post for a rule that was switched off while it waited', async () => {
      /*
       * The delivery is created, the queue is a minute deep or the channel was
       * rate limited, and in that gap somebody switches the rule off. Switching
       * a rule off means "stop posting"; a card arriving afterwards is the
       * product ignoring an instruction it was given.
       */
      const rule = await seedRule({ name: 'second thoughts' });
      const activityId = await seedActivity();
      const evaluated = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      const deliveryId = evaluated.created[0]?.deliveryId;
      if (deliveryId === undefined) throw new Error('no delivery created');

      await dbx.db.tenant(ws, (tx) => updateRoutingRule(tx, { rule: rule.id, enabled: false }));
      const slack = new RecordedSlack();
      const outcome = await deliver(dbx.db, ws, deliveryId, {
        connectionId: destination,
        poster: slack,
      });
      expect(outcome.status).toBe('noop');
      expect(slack.posts).toHaveLength(0);
      const listed = await dbx.db.tenant(ws, (tx) => listDeliveries(tx));
      expect(listed.deliveries[0]?.status).toBe('skipped');
      expect(listed.deliveries[0]?.error).toMatch(/switched off or archived/);
      // And the attempt counter was not spent proving a switch is still off.
      expect(listed.deliveries[0]?.attempts).toBe(0);
      // A skip is terminal, so it is announced like every other one (ADR 0017).
      expect(await deliveredEvents(deliveryId)).toEqual([
        expect.objectContaining({ delivery_id: deliveryId, status: 'skipped' }),
      ]);
    });

    it('does not post for a rule that was archived while it waited', async () => {
      const rule = await seedRule({ name: 'archived' });
      const activityId = await seedActivity();
      const evaluated = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      const deliveryId = evaluated.created[0]?.deliveryId;
      if (deliveryId === undefined) throw new Error('no delivery created');
      await dbx.db.tenant(ws, (tx) => deleteRoutingRule(tx, { rule: rule.id }));
      const slack = new RecordedSlack();
      expect(
        (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack }))
          .status,
      ).toBe('noop');
      expect(slack.posts).toHaveLength(0);
    });

    it('does not finish a failed delivery again when its rule is switched off afterwards', async () => {
      // The job throws on the last `failed` so pg-boss retries it; a rule
      // switched off before that retry must not turn `failed` into `skipped`
      // and announce the one card twice.
      const rule = await seedRule({ name: 'gave up, then off' });
      const activityId = await seedActivity();
      const evaluated = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      const deliveryId = evaluated.created[0]?.deliveryId;
      if (deliveryId === undefined) throw new Error('no delivery created');
      const slack = new RecordedSlack();
      for (let i = 0; i < MAX_DELIVERY_ATTEMPTS; i += 1) {
        slack.failures.push(new MessageDeliveryError('http_500', 'Slack is unwell', true));
        expect(
          (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack }))
            .status,
        ).toBe('failed');
      }
      await dbx.db.tenant(ws, (tx) => updateRoutingRule(tx, { rule: rule.id, enabled: false }));
      expect(
        (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack }))
          .status,
      ).toBe('noop');
      const listed = await dbx.db.tenant(ws, (tx) => listDeliveries(tx));
      expect(listed.deliveries[0]?.status).toBe('failed');
      expect(await deliveredEvents(deliveryId)).toEqual([
        expect.objectContaining({ delivery_id: deliveryId, status: 'failed' }),
      ]);
    });

    it('announces a delivery skipped before any attempt, once', async () => {
      const deliveryId = await deliveryFor();
      // `route.deliver`'s skip when no poster can be built for the connection.
      await dbx.db.tenant(ws, (tx) => skipDelivery(tx, deliveryId, 'no token for this connection'));
      await dbx.db.tenant(ws, (tx) => skipDelivery(tx, deliveryId, 'no token for this connection'));
      expect(await deliveredEvents(deliveryId)).toEqual([
        expect.objectContaining({
          delivery_id: deliveryId,
          member_id: memberId,
          status: 'skipped',
        }),
      ]);
    });

    it('says nothing naming an erased member, whichever skip finishes the card', async () => {
      const rule = await seedRule({ name: 'erased and off' });
      const activityId = await seedActivity();
      const evaluated = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      const deliveryId = evaluated.created[0]?.deliveryId;
      if (deliveryId === undefined) throw new Error('no delivery created');
      const second = await seedActivity({ externalId: 'issue-second' });
      const other = (await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, second))).created[0]
        ?.deliveryId;
      if (other === undefined) throw new Error('no second delivery created');
      await redactMember(dbx.db, ws, { memberId, reason: 'routing erasure test' });
      await dbx.db.tenant(ws, (tx) => updateRoutingRule(tx, { rule: rule.id, enabled: false }));
      const slack = new RecordedSlack();
      expect(
        (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack }))
          .status,
      ).toBe('noop');
      await dbx.db.tenant(ws, (tx) => skipDelivery(tx, other, 'no token for this connection'));
      expect(await deliveredEvents(deliveryId)).toEqual([]);
      expect(await deliveredEvents(other)).toEqual([]);
      expect(slack.posts).toHaveLength(0);
    });

    it('lets only one of two workers claim the same delivery', async () => {
      /*
       * pg-boss can hand one delivery to two handlers — a job that outlives
       * `expireInSeconds` is retried while the first attempt is still in
       * flight. Both read the same attempt count; the compare-and-swap is what
       * makes exactly one of them the claimant, and it is asserted here
       * directly rather than by racing two `deliver` calls, because a race that
       * happens to serialise is a test that passes for the wrong reason.
       *
       * `expectedAttempts: 0` twice is precisely the losing worker's stale read.
       */
      const deliveryId = await deliveryFor();
      const now = new Date();
      const [first, second] = await dbx.db.tenant(ws, async (tx) => [
        await claimDeliveryAttempt(tx, deliveryId, 0, now),
        await claimDeliveryAttempt(tx, deliveryId, 0, now),
      ]);
      expect(first).toBe(true);
      expect(second).toBe(false);
      const listed = await dbx.db.tenant(ws, (tx) => listDeliveries(tx));
      expect(listed.deliveries[0]?.attempts).toBe(1);
    });

    it('withholds a claimed card if its subject is erased before dispatch', async () => {
      const deliveryId = await deliveryFor();
      const slack = new RecordedSlack();
      const pacer = fakePacer().pacer;
      vi.spyOn(pacer, 'pace').mockImplementationOnce(async () => {
        await redactMember(dbx.db, ws, { memberId, reason: 'erasure before dispatch' });
      });
      expect(
        (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack, pacer }))
          .status,
      ).toBe('skipped');
      expect(slack.posts).toEqual([]);
      expect(await deliveredEvents(deliveryId)).toEqual([]);
    });

    it('preserves the active poster receipt when erasure and a duplicate worker overlap', async () => {
      const deliveryId = await deliveryFor();
      let began!: () => void;
      const started = new Promise<void>((resolve) => {
        began = resolve;
      });
      let finish!: () => void;
      const released = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const poster: MessagePoster = {
        post: async () => {
          began();
          await released;
          return { channelId: 'C0SUPPORT', ts: 'posted-before-erasure' };
        },
        update: async () => {},
      };
      const first = deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster });
      await started;
      try {
        await redactMember(dbx.db, ws, { memberId, reason: 'erased while post in flight' });
        const second = await deliver(dbx.db, ws, deliveryId, {
          connectionId: destination,
          poster: new RecordedSlack(),
        });
        expect(second.status).toBe('noop');
      } finally {
        finish();
        await first;
      }
      const [row] = await dbx.db.tenant(ws, (tx) =>
        tx.select().from(schema.deliveries).where(eq(schema.deliveries.id, deliveryId)),
      );
      expect(row).toMatchObject({
        status: 'sent',
        slackTs: 'posted-before-erasure',
        leasedUntil: null,
      });
      expect(await deliveredEvents(deliveryId)).toEqual([]);
    });

    it('holds the claim for as long as the post takes, not just the instant of it', async () => {
      /*
       * A second job can arrive while the first worker is still talking to
       * Slack. The row says `pending` and its attempt count is consistent, so
       * a compare-and-swap alone would succeed and post the same card again.
       * The lease makes the claim last as long as the call.
       */
      const deliveryId = await deliveryFor();
      const now = new Date();
      expect(await dbx.db.tenant(ws, (tx) => claimDeliveryAttempt(tx, deliveryId, 0, now))).toBe(
        true,
      );
      // A second worker, a second later, reading the *current* count. Without
      // the lease this is the duplicate message.
      const later = new Date(now.getTime() + 1000);
      expect(await dbx.db.tenant(ws, (tx) => claimDeliveryAttempt(tx, deliveryId, 1, later))).toBe(
        false,
      );
      // Once the lease has expired — a worker that died mid-post — the retry
      // may have it, or a delivery would be stranded until somebody noticed.
      const afterLease = new Date(now.getTime() + (DELIVERY_LEASE_SECONDS + 1) * 1000);
      expect(
        await dbx.db.tenant(ws, (tx) => claimDeliveryAttempt(tx, deliveryId, 1, afterLease)),
      ).toBe(true);
    });

    it('leaves a card mid-post to its poster, whichever skip a second job reaches', async () => {
      /*
       * The rule-off skip in `deliver`, `skipDelivery` and `holdForReconnect`
       * must respect the lease. Otherwise a second job could mark a card
       * `skipped` while the first posts it, and the pending-only guard would
       * drop `record({status: 'sent', slackTs})`. Without `slack_ts`, relabel
       * could never edit that card.
       */
      const rule = await seedRule({ name: 'mid-post' });
      const activityId = await seedActivity();
      const evaluated = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      const deliveryId = evaluated.created[0]?.deliveryId;
      if (deliveryId === undefined) throw new Error('no delivery created');
      // The first worker has it and is talking to Slack.
      expect(
        await dbx.db.tenant(ws, (tx) => claimDeliveryAttempt(tx, deliveryId, 0, new Date())),
      ).toBe(true);
      // A second job that could build no poster.
      await dbx.db.tenant(ws, (tx) => skipDelivery(tx, deliveryId, 'no token for this connection'));
      // A second job that found the connection needing reauth.
      await dbx.db.tenant(ws, (tx) =>
        tx
          .update(schema.connections)
          .set({ status: 'needs_reauth' })
          .where(eq(schema.connections.id, destination)),
      );
      try {
        await dbx.db.tenant(ws, (tx) => holdForReconnect(tx, deliveryId, destination, new Date()));
      } finally {
        await dbx.db.tenant(ws, (tx) =>
          tx
            .update(schema.connections)
            .set({ status: 'active' })
            .where(eq(schema.connections.id, destination)),
        );
      }
      // A second job that found the rule switched off.
      await dbx.db.tenant(ws, (tx) => updateRoutingRule(tx, { rule: rule.id, enabled: false }));
      const slack = new RecordedSlack();
      expect(
        (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack }))
          .status,
      ).toBe('noop');
      expect(slack.posts).toHaveLength(0);
      const [row] = await dbx.db.tenant(ws, (tx) =>
        tx.select().from(schema.deliveries).where(eq(schema.deliveries.id, deliveryId)),
      );
      expect(row).toMatchObject({ status: 'pending', error: null, attempts: 1 });
      expect(row?.leasedUntil).not.toBeNull();
      expect(await deliveredEvents(deliveryId)).toEqual([]);
    });

    it('does not announce a member erased while the card waited, or after', async () => {
      const deliveryId = await deliveryFor();
      await redactMember(dbx.db, ws, { memberId, reason: 'routing erasure test' });
      const slack = new RecordedSlack();
      expect(
        (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack }))
          .status,
      ).toBe('noop');
      expect(slack.posts).toHaveLength(0);
      const listed = await dbx.db.tenant(ws, (tx) => listDeliveries(tx));
      expect(listed.deliveries[0]).toMatchObject({
        status: 'skipped',
        error: expect.stringContaining('erased'),
      });
      // An evaluation queued before the erasure, or the recovery path
      // re-offering the activity, makes no delivery about them either.
      const later = await seedActivity({ externalId: 'issue-after-erasure' });
      const evaluated = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, later));
      expect(evaluated.created).toEqual([]);
    });

    it('does not let a worker that read the row mid-post claim it once it is sent', async () => {
      /*
       * The second worker read `pending` with the count already bumped while
       * the first was talking to Slack; by its update the first has recorded
       * `sent` and released the lease. The count still matches and no lease
       * stands — only the status says the card is already in the channel.
       */
      const deliveryId = await deliveryFor();
      const now = new Date();
      expect(await dbx.db.tenant(ws, (tx) => claimDeliveryAttempt(tx, deliveryId, 0, now))).toBe(
        true,
      );
      await dbx.db.tenant(ws, (tx) =>
        tx
          .update(schema.deliveries)
          .set({ status: 'sent', slackTs: '1.0', leasedUntil: null })
          .where(eq(schema.deliveries.id, deliveryId)),
      );
      expect(await dbx.db.tenant(ws, (tx) => claimDeliveryAttempt(tx, deliveryId, 1, now))).toBe(
        false,
      );
    });

    it('releases the lease when Slack asks for a wait, so the retry can claim', async () => {
      const deliveryId = await deliveryFor();
      const slack = new RecordedSlack();
      slack.failures.push(new MessageDeliveryError('ratelimited', 'slow down', true, 30));
      const clock = new Date();
      const outcome = await deliver(dbx.db, ws, deliveryId, {
        connectionId: destination,
        poster: slack,
        now: () => clock,
      });
      expect(outcome.status).toBe('retry_after');
      // The job comes back in thirty seconds; a lease still standing then would
      // refuse the very claim the re-send arranged.
      expect(
        await dbx.db.tenant(ws, (tx) =>
          claimDeliveryAttempt(tx, deliveryId, 1, new Date(clock.getTime() + 30_000)),
        ),
      ).toBe(true);
    });

    it('lets a rule be tested once a minute, and says how long the wait is', async () => {
      /*
       * The only thing in ocmgr that posts into somebody's channel on
       * demand, with nothing to wait for — so it is the only one an agent in a
       * retry loop can turn into thirty messages. The claim is taken before
       * anything reaches Slack, so a caller that is refused costs the channel
       * nothing.
       */
      const rule = await seedRule({ name: 'testable' });
      const at = new Date('2026-09-09T09:00:00.000Z');
      await dbx.db.tenant(ws, (tx) => claimRoutingTest(tx, rule.id, at));
      await expect(
        dbx.db.tenant(ws, (tx) => claimRoutingTest(tx, rule.id, new Date(at.getTime() + 20_000))),
      ).rejects.toMatchObject({ name: 'RoutingTestCooldownError', retryAfterSeconds: 40 });
      // …and a minute later it is somebody's to take again.
      await dbx.db.tenant(ws, (tx) =>
        claimRoutingTest(tx, rule.id, new Date(at.getTime() + 61_000)),
      );
    });

    it('waits out a second between two posts to the same channel', async () => {
      const { pacer, waits } = fakePacer();
      const slack = new RecordedSlack();
      const one = await deliveryFor();
      await deliver(dbx.db, ws, one, { connectionId: destination, poster: slack, pacer });
      const two = await deliveryFor();
      await deliver(dbx.db, ws, two, { connectionId: destination, poster: slack, pacer });
      expect(slack.posts).toHaveLength(2);
      // The first post waits for nothing; the second waits out the interval.
      expect(waits).toEqual([1000]);
    });
  });

  /**
   * A destination that is a person rather than a room.
   *
   * The two arms differ in three places and only three: the scope that has to
   * be granted, the fact that the conversation has to be *opened* before
   * anything can be posted into it, and the vocabulary of failures that opening
   * can produce. Everything downstream — the card, the lease, the exactly-once
   * constraint, the relabel — is the same code, and these tests are the ones
   * that say so.
   */
  describe('a destination that cannot authenticate (batch two, M1)', () => {
    const deliveryAt = async (createdAt?: Date): Promise<string> => {
      const activityId = await seedActivity();
      const result = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      const created = result.created[0];
      if (created === undefined) throw new Error('no delivery created');
      if (createdAt !== undefined)
        await dbx.db.tenant(ws, (tx) =>
          tx
            .update(schema.deliveries)
            .set({ createdAt })
            .where(eq(schema.deliveries.id, created.deliveryId)),
        );
      return created.deliveryId;
    };
    const row = async (id: string) =>
      (
        await dbx.db.tenant(ws, (tx) =>
          tx.select().from(schema.deliveries).where(eq(schema.deliveries.id, id)),
        )
      )[0];

    it('uses the posting receipt after a rule moves and withholds cards with no proven connection', async () => {
      const rule = await seedRule();
      const sent = await deliveryAt();
      const legacy = await deliveryAt();
      const pending = await deliveryAt();
      const unbound = await deliveryAt();
      const original = new RecordedSlack();
      const replacement = new RecordedSlack();
      for (const deliveryId of [sent, legacy])
        expect(
          (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: original }))
            .status,
        ).toBe('sent');
      const other = await dbx.db.tenant(ws, async (tx) => {
        // An old worker can record Slack’s timestamp even for a row a new evaluator created.
        await tx
          .update(schema.deliveries)
          .set({ postedConnectionId: null })
          .where(eq(schema.deliveries.id, legacy));
        await tx
          .update(schema.deliveries)
          .set({ destinationConnectionId: null })
          .where(eq(schema.deliveries.id, unbound));
        const other = await seedConnection(tx, 'slack');
        await updateRoutingRule(tx, {
          rule: rule.id,
          destinationConnectionId: other,
          destinationChannelId: 'CNEW',
          destinationChannelName: 'new',
          template: 'Replacement channel headline',
          checkDestination: okDestination,
        });
        return other;
      });
      const posterFor = vi.fn(async (_ws: string, id: string) => ({
        poster: id === destination ? original : replacement,
      }));
      const jobs = routingJobs({ posterFor, pacer: fakePacer().pacer } as never);
      const ctx = { db: dbx.db, now: () => new Date(), log: vi.fn(), enqueue: vi.fn() } as never;
      await jobs.relabel.run({ workspaceId: ws, memberId }, ctx);
      expect(posterFor.mock.calls.map(([, id]) => id)).toEqual([destination]);
      expect(original.updates).toHaveLength(1);
      expect(JSON.stringify(original.updates[0]?.post)).not.toContain(
        'Replacement channel headline',
      );
      expect(original.updates[0]?.ref.ts).toBe((await row(sent))?.slackTs);
      expect(replacement.updates).toEqual([]);
      posterFor.mockClear();
      for (const deliveryId of [pending, unbound]) {
        await jobs.deliver.run({ workspaceId: ws, deliveryId }, ctx);
        expect(await row(deliveryId)).toMatchObject({ status: 'skipped', attempts: 0 });
      }
      expect(posterFor).not.toHaveBeenCalled();
      const fresh = await deliveryAt();
      expect(
        await deliver(dbx.db, ws, fresh, { connectionId: destination, poster: original }),
      ).toMatchObject({ status: 'retry_after', attempts: 0 });
      await jobs.deliver.run({ workspaceId: ws, deliveryId: fresh }, ctx);
      expect(replacement.posts[0]?.channelId).toBe('CNEW');
      const listed = (await dbx.db.tenant(ws, (tx) => listDeliveries(tx))).deliveries;
      expect(listed.find((d) => d.id === sent)).toMatchObject({
        postedConnectionId: destination,
        channelId: 'C0SUPPORT',
      });
      expect(listed.find((d) => d.id === sent)?.channelName).toBeUndefined();
      expect(listed.find((d) => d.id === legacy)?.postedConnectionId).toBeUndefined();
      expect(listed.find((d) => d.id === fresh)).toMatchObject({
        postedConnectionId: other,
        channelId: 'CNEW',
        channelName: 'new',
      });
    });

    it('defers Slack card edits while hosting is paused and resumes after payment', async () => {
      await seedRule();
      const deliveryId = await deliveryAt();
      const slack = new RecordedSlack();
      await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack });
      await pauseHosting(dbx);
      const posterFor = vi.fn(async () => ({ poster: slack }));
      const jobs = routingJobs({ hosted: true, posterFor, pacer: fakePacer().pacer });
      const enqueue = vi.fn(async () => 'retry');
      const ctx = { db: dbx.db, now: () => new Date(), log: vi.fn(), enqueue } as never;
      const payload = { workspaceId: ws, memberId };
      await jobs.relabel.run(payload, ctx);
      expect(posterFor).not.toHaveBeenCalled();
      expect(enqueue).toHaveBeenCalledWith(jobs.relabel, payload, { startAfter: 900 });
      expect(slack.updates).toHaveLength(0);
      await setHosting(dbx, null);
      await jobs.relabel.run(payload, ctx);
      expect(slack.updates).toHaveLength(1);
    });

    it.each(['OAuth provider failure', 'configuration conflict'])(
      'holds a relabel on %s and edits it on retry',
      async (reason) => {
        await seedRule();
        const deliveryId = await deliveryAt();
        const slack = new RecordedSlack();
        await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack });
        let unavailable = true;
        const jobs = routingJobs({
          posterFor: async () => {
            if (unavailable)
              throw reason === 'configuration conflict'
                ? new ConnectionConfigChangedError()
                : new OAuthClientError('provider');
            return { poster: slack };
          },
          pacer: fakePacer().pacer,
        } as never);
        const enqueue = vi.fn(async () => 'retry');
        const ctx = { db: dbx.db, now: () => new Date(), log: vi.fn(), enqueue } as never;
        const payload = { workspaceId: ws, memberId };
        await jobs.relabel.run(payload, ctx);
        expect(enqueue).toHaveBeenCalledWith(jobs.relabel, payload, { startAfter: 60 });
        expect(slack.updates).toHaveLength(0);
        unavailable = false;
        await jobs.relabel.run(payload, ctx);
        expect(slack.updates).toHaveLength(1);
      },
    );
    it('holds the card instead of dead-lettering, and posts a fresh one on reconnect while skipping a stale one', async () => {
      await seedRule();
      const fresh = await deliveryAt();
      const stale = await deliveryAt(new Date(Date.now() - 3 * 86_400_000));
      await dbx.db.tenant(ws, (tx) =>
        tx
          .update(schema.connections)
          .set({ status: 'needs_reauth' })
          .where(eq(schema.connections.id, destination)),
      );
      const slack = new RecordedSlack();
      // The real posterFor throws for a needs_reauth OAuth connection.
      const posterFor = vi.fn(async () => {
        throw new OAuthClientError('invalid_grant');
      });
      const enqueued: { deliveryId: string }[] = [];
      const jobs = routingJobs({ posterFor, pacer: new ChannelPacer() } as never);
      const ctx = {
        db: dbx.db,
        now: () => new Date(),
        log: () => {},
        jobId: 'route-test',
        enqueue: async (_job: unknown, payload: { deliveryId: string }) => {
          enqueued.push(payload);
          return null;
        },
      } as never;
      for (const id of [fresh, stale])
        await expect(
          jobs.deliver.run({ workspaceId: ws, deliveryId: id }, ctx),
        ).resolves.toBeUndefined();
      expect(posterFor).not.toHaveBeenCalled();
      for (const id of [fresh, stale])
        expect(await row(id)).toMatchObject({
          status: 'pending',
          attempts: 0,
          error: ROUTING_RECONNECT_ERROR,
        });
      // A grant that fails after the status read holds the card too.
      await dbx.db.tenant(ws, (tx) =>
        tx
          .update(schema.connections)
          .set({ status: 'active' })
          .where(eq(schema.connections.id, destination)),
      );
      const racing = await deliveryAt();
      posterFor.mockImplementationOnce(async () => {
        await dbx.db.tenant(ws, (tx) =>
          tx
            .update(schema.connections)
            .set({ status: 'needs_reauth' })
            .where(eq(schema.connections.id, destination)),
        );
        throw new OAuthClientError('invalid_grant');
      });
      await jobs.deliver.run({ workspaceId: ws, deliveryId: racing }, ctx);
      expect(await row(racing)).toMatchObject({
        status: 'pending',
        error: ROUTING_RECONNECT_ERROR,
      });

      // Reconnected: the recent cards go on the next sweep, the stale one is skipped.
      await dbx.db.tenant(ws, async (tx) => {
        await tx
          .update(schema.connections)
          .set({ status: 'active' })
          .where(eq(schema.connections.id, destination));
        await connectionActivated(tx, destination);
      });
      expect(await row(stale)).toMatchObject({
        status: 'skipped',
        error: expect.stringMatching(/^held_too_long: not posted: it waited \d+ hours/),
      });
      await jobs.segmentSweep.run({ workspaceId: ws }, ctx);
      expect(enqueued.map((p) => p.deliveryId).sort()).toEqual([fresh, racing].sort());
      const posting = routingJobs({
        posterFor: async () => ({ poster: slack }),
        pacer: new ChannelPacer(),
      } as never);
      for (const id of [fresh, racing])
        await posting.deliver.run({ workspaceId: ws, deliveryId: id }, ctx);
      expect(slack.posts).toHaveLength(2);
      expect(await row(fresh)).toMatchObject({ status: 'sent' });
    });

    /*
     * A pending card can lose its job to a crash between commit and enqueue,
     * or a poster that dead-letters on something other than OAuth. The sweep
     * re-offers it once it has been quiet past any live job's backoff,
     * touches it so the next minute does not offer it again, skips one more
     * than a day old, leaves held/leased/fresh cards alone, and recovers
     * exhausted pending cards so their final settlement cannot be lost.
     */
    it('re-offers stranded cards once, and leaves every other pending card alone', async () => {
      await seedRule();
      const quiet = new Date(Date.now() - 2 * 3_600_000);
      const stranded = await deliveryAt();
      const old = await deliveryAt(new Date(Date.now() - 2 * 86_400_000));
      const fresh = await deliveryAt();
      const held = await deliveryAt();
      const leased = await deliveryAt();
      const exhausted = await deliveryAt();
      await dbx.db.tenant(ws, async (tx) => {
        const set = (id: string, values: Partial<typeof schema.deliveries.$inferInsert>) =>
          tx
            .update(schema.deliveries)
            .set({ updatedAt: quiet, ...values })
            .where(eq(schema.deliveries.id, id));
        await set(stranded, {});
        await set(old, {});
        await set(held, { error: ROUTING_RECONNECT_ERROR });
        await set(leased, { leasedUntil: new Date(Date.now() + 60_000) });
        await set(exhausted, { attempts: 6 });
      });
      const enqueued: string[] = [];
      const ctx = {
        db: dbx.db,
        now: () => new Date(),
        log: () => {},
        jobId: 'route-test',
        enqueue: async (_job: unknown, payload: { deliveryId: string }) => {
          enqueued.push(payload.deliveryId);
          return null;
        },
      } as never;
      const jobs = routingJobs({
        posterFor: async () => ({ skip: 'unused' }),
        pacer: new ChannelPacer(),
      } as never);
      await jobs.segmentSweep.run({ workspaceId: ws }, ctx);
      expect(enqueued).toContain(stranded);
      expect(enqueued).toContain(exhausted);
      for (const id of [old, fresh, held, leased]) expect(enqueued).not.toContain(id);
      expect(await row(old)).toMatchObject({
        status: 'skipped',
        error: expect.stringMatching(/^not posted: nothing delivered it within a day/),
      });
      for (const id of [fresh, held, leased, exhausted])
        expect((await row(id))?.status).toBe('pending');
      // Offered once: the touch keeps the next minute's sweep from offering it again.
      await jobs.segmentSweep.run({ workspaceId: ws }, ctx);
      expect(enqueued.filter((id) => id === stranded)).toHaveLength(1);
    });

    it('bounds stale cleanup as well as re-offers', async () => {
      await seedRule();
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) ids.push(await deliveryAt(new Date(Date.now() - 2 * 86_400_000)));
      await dbx.db.tenant(ws, async (tx) => {
        await tx
          .update(schema.deliveries)
          .set({ updatedAt: new Date(Date.now() - 2 * 3_600_000) })
          .where(inArray(schema.deliveries.id, ids));
        expect(await strandedDeliveries(tx, new Date(), 1)).toEqual([]);
      });
      const statuses = [];
      for (const id of ids) statuses.push((await row(id))?.status);
      expect(statuses.filter((status) => status === 'skipped')).toHaveLength(1);
      expect(statuses.filter((status) => status === 'pending')).toHaveLength(2);
    });

    it('never re-offers erased members, including cards naming their merged predecessor', async () => {
      await seedRule();
      const activityCard = await deliveryAt();
      const mergedCard = await deliveryAt();
      await dbx.db.tenant(ws, async (tx) => {
        const [merged] = await tx
          .insert(schema.members)
          .values({ status: 'tombstone', mergedInto: memberId })
          .returning();
        await tx
          .update(schema.deliveries)
          .set({ memberId: merged?.id as string })
          .where(eq(schema.deliveries.id, mergedCard));
        await tx.insert(schema.auditEvents).values({
          actorType: 'system',
          action: 'member.redacted',
          subjects: { memberId, identityIds: [] },
        });
        await tx
          .update(schema.deliveries)
          .set({ updatedAt: new Date(Date.now() - 2 * 3_600_000) })
          .where(inArray(schema.deliveries.id, [activityCard, mergedCard]));
        expect(await strandedDeliveries(tx, new Date())).toEqual([]);
      });
      for (const id of [activityCard, mergedCard])
        expect(await row(id)).toMatchObject({
          status: 'skipped',
          error: expect.stringContaining('erased'),
        });
      const events = await dbx.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.outboundEvents)
          .where(eq(schema.outboundEvents.topic, 'routing.delivered')),
      );
      expect(events).toEqual([]);
    });

    it('rolls a re-offer back when its enqueue fails, so the next sweep finds it', async () => {
      await seedRule();
      const stranded = await deliveryAt();
      const quiet = new Date(Date.now() - 2 * 3_600_000);
      await dbx.db.tenant(ws, (tx) =>
        tx
          .update(schema.deliveries)
          .set({ updatedAt: quiet })
          .where(eq(schema.deliveries.id, stranded)),
      );
      const jobs = routingJobs({
        posterFor: async () => ({ skip: 'unused' }),
        pacer: new ChannelPacer(),
      } as never);
      const failing = {
        db: dbx.db,
        now: () => new Date(),
        log: () => {},
        jobId: 'route-test',
        enqueue: async () => {
          throw new Error('queue unavailable');
        },
      } as never;
      await expect(jobs.segmentSweep.run({ workspaceId: ws }, failing)).rejects.toThrow(
        'queue unavailable',
      );
      expect((await row(stranded))?.updatedAt.getTime()).toBe(quiet.getTime());
      const enqueued: string[] = [];
      await jobs.segmentSweep.run({ workspaceId: ws }, {
        db: dbx.db,
        now: () => new Date(),
        log: () => {},
        jobId: 'route-test',
        enqueue: async (_job: unknown, payload: { deliveryId: string }) => {
          enqueued.push(payload.deliveryId);
          return null;
        },
      } as never);
      expect(enqueued).toContain(stranded);
    });

    /**
     * Held cards follow their rule and are checked again when enqueued.
     * A switched-off rule needs no enabled-rule sweep to settle its cards;
     * a rule moved to another connection must not strand them on the old one;
     * and a released card that has grown stale must be skipped.
     * Every one of these skips is announced as `routing.delivered`.
     */
    it('skips held cards whose rule stopped, releases those whose rule moved, and re-checks age at enqueue', async () => {
      const stopping = await seedRule({ name: 'to switch off' });
      const moving = await seedRule({ name: 'to move' });
      const activityId = await seedActivity();
      const { created } = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      const cardOf = (rule: string) => created.find((c) => c.ruleId === rule)?.deliveryId as string;
      await dbx.db.tenant(ws, (tx) =>
        tx
          .update(schema.connections)
          .set({ status: 'needs_reauth' })
          .where(eq(schema.connections.id, destination)),
      );
      const enqueued: { deliveryId: string }[] = [];
      const ctx = {
        db: dbx.db,
        now: () => new Date(),
        log: () => {},
        jobId: 'route-test',
        enqueue: async (_job: unknown, payload: { deliveryId: string }) => {
          enqueued.push(payload);
          return null;
        },
      } as never;
      const jobs = routingJobs({
        posterFor: async () => {
          throw new OAuthClientError('invalid_grant');
        },
        pacer: new ChannelPacer(),
      } as never);
      for (const rule of [stopping.id, moving.id])
        await jobs.deliver.run({ workspaceId: ws, deliveryId: cardOf(rule) }, ctx);
      for (const rule of [stopping.id, moving.id])
        expect(await row(cardOf(rule))).toMatchObject({ error: ROUTING_RECONNECT_ERROR });

      const other = await dbx.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));
      await dbx.db.tenant(ws, async (tx) => {
        await updateRoutingRule(tx, { rule: stopping.id, enabled: false });
        await updateRoutingRule(tx, {
          rule: moving.id,
          destinationConnectionId: other,
          destinationChannelId: 'CMOVED',
          checkDestination: okDestination,
        });
      });
      expect(await row(cardOf(stopping.id))).toMatchObject({
        status: 'skipped',
        error: expect.stringMatching(/^not posted: its rule was switched off/),
      });
      expect(await row(cardOf(moving.id))).toMatchObject({
        status: 'pending',
        destinationConnectionId: other,
        channelId: 'CMOVED',
        destinationUserId: null,
        error: ROUTING_RELEASED,
      });

      // A released card that has grown stale by the time the sweep runs.
      const late = await deliveryAt(new Date(Date.now() - 3 * 86_400_000));
      await dbx.db.tenant(ws, (tx) =>
        tx
          .update(schema.deliveries)
          .set({ error: ROUTING_RELEASED })
          .where(eq(schema.deliveries.id, late)),
      );
      await jobs.segmentSweep.run({ workspaceId: ws }, ctx);
      expect(enqueued.map((p) => p.deliveryId)).toEqual([cardOf(moving.id)]);
      expect(await row(late)).toMatchObject({
        status: 'skipped',
        error: expect.stringMatching(/^held_too_long: not posted: it waited \d+ hours/),
      });
      const announced = await dbx.db.tenant(ws, (tx) =>
        tx
          .select({ data: schema.outboundEvents.payload })
          .from(schema.outboundEvents)
          .where(eq(schema.outboundEvents.topic, 'routing.delivered')),
      );
      expect(
        announced
          .map((e) => e.data as { delivery_id?: string; status?: string })
          .filter((d) => d.status === 'skipped')
          .map((d) => d.delivery_id)
          .sort(),
      ).toEqual([cardOf(stopping.id), late].sort());
    });

    /**
     * Switching a rule off must not skip a released card mid-post: the post
     * would then record `sent` over the skip and announce the card twice.
     */
    it('does not skip a released card that is mid-post, and announces it once', async () => {
      const rule = await seedRule();
      const deliveryId = await deliveryAt();
      await dbx.db.tenant(ws, (tx) =>
        tx
          .update(schema.deliveries)
          .set({ error: ROUTING_RELEASED })
          .where(eq(schema.deliveries.id, deliveryId)),
      );
      const slack = new RecordedSlack();
      const post = slack.post.bind(slack);
      slack.post = async (message) => {
        await dbx.db.tenant(ws, (tx) => updateRoutingRule(tx, { rule: rule.id, enabled: false }));
        return post(message);
      };
      expect(
        (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack }))
          .status,
      ).toBe('sent');
      expect(await row(deliveryId)).toMatchObject({ status: 'sent', error: null });
      const announced = await dbx.db.tenant(ws, (tx) =>
        tx
          .select({ data: schema.outboundEvents.payload })
          .from(schema.outboundEvents)
          .where(eq(schema.outboundEvents.topic, 'routing.delivered')),
      );
      expect(announced.map((e) => (e.data as { status?: string }).status)).toEqual(['sent']);
    });

    it('announces a card skipped as stale at reconnect, and never for an erased member', async () => {
      await seedRule();
      const stale = await deliveryAt(new Date(Date.now() - 3 * 86_400_000));
      const erasedCard = await deliveryAt(new Date(Date.now() - 3 * 86_400_000));
      // A member merged into the erased one: its id is not on the erasure's
      // audit row, and must not reach an event either.
      const mergedCard = await deliveryAt(new Date(Date.now() - 3 * 86_400_000));
      await dbx.db.tenant(ws, async (tx) => {
        await tx
          .update(schema.deliveries)
          .set({ error: ROUTING_RECONNECT_ERROR })
          .where(inArray(schema.deliveries.id, [stale, erasedCard, mergedCard]));
        const [other] = await tx.insert(schema.members).values({}).returning();
        const [merged] = await tx
          .insert(schema.members)
          .values({ status: 'tombstone', mergedInto: other?.id as string })
          .returning();
        await tx
          .update(schema.deliveries)
          .set({ memberId: other?.id as string })
          .where(eq(schema.deliveries.id, erasedCard));
        await tx
          .update(schema.deliveries)
          .set({ memberId: merged?.id as string })
          .where(eq(schema.deliveries.id, mergedCard));
        await tx.insert(schema.auditEvents).values({
          actorType: 'system',
          action: 'member.redacted',
          subjects: { memberId: other?.id as string, identityIds: [] },
        });
        await connectionActivated(tx, destination);
      });
      for (const id of [stale, erasedCard, mergedCard])
        expect(await row(id)).toMatchObject({ status: 'skipped' });
      const announced = await dbx.db.tenant(ws, (tx) =>
        tx
          .select({ data: schema.outboundEvents.payload })
          .from(schema.outboundEvents)
          .where(eq(schema.outboundEvents.topic, 'routing.delivered')),
      );
      expect(announced.map((e) => (e.data as { delivery_id?: string }).delivery_id)).toEqual([
        stale,
      ]);
    });

    /*
     * `route.segment_sweep` enqueues inside its transaction: a failure rolls
     * the delivery rows back and the next minute makes them again. Enqueuing
     * after commit would strand the card, because a transition that already
     * has a delivery is not selected again.
     */
    it('makes no segment card when its enqueue fails, and makes it on the next sweep', async () => {
      const { eventId } = await dbx.db.tenant(ws, async (tx) => {
        const seg = await createSegment(tx, { name: `Stranded ${Math.random()}` });
        await tx.insert(schema.routingRules).values({
          name: 'segment rule, enqueue fails',
          eventTypes: ['segment.entered'],
          filter: {},
          segmentId: seg.id,
          destinationConnectionId: destination,
          destinationKind: 'channel',
          destinationChannelId: 'C0123',
          enabled: true,
        });
        const transition = await recordEvent(tx, {
          topic: 'segment.member_entered',
          data: {
            segment_id: seg.id,
            segment_name: seg.name,
            member_id: memberId,
            kind: 'explicit',
          },
        });
        return { eventId: transition.id };
      });
      const cards = () =>
        dbx.db.tenant(ws, (tx) =>
          tx.select().from(schema.deliveries).where(eq(schema.deliveries.eventId, eventId)),
        );
      const jobs = routingJobs({
        posterFor: async () => ({ skip: 'unused' }),
        pacer: new ChannelPacer(),
      } as never);
      const base = { db: dbx.db, now: () => new Date(), log: () => {}, jobId: 'route-test' };
      await expect(
        jobs.segmentSweep.run({ workspaceId: ws }, {
          ...base,
          enqueue: async () => {
            throw new Error('queue unavailable');
          },
        } as never),
      ).rejects.toThrow('queue unavailable');
      expect(await cards()).toHaveLength(0);
      const enqueued: string[] = [];
      await jobs.segmentSweep.run({ workspaceId: ws }, {
        ...base,
        enqueue: async (_job: unknown, payload: { deliveryId: string }) => {
          enqueued.push(payload.deliveryId);
          return null;
        },
      } as never);
      const [card] = await cards();
      expect(card).toBeDefined();
      expect(enqueued).toContain(card?.id);
    });

    /**
     * A skipped segment card must identify its transition separately from
     * `event_id`, which the outbound envelope overwrites with its own id.
     */
    it('announces the segment transition a held segment card was about when it is skipped', async () => {
      const out = await dbx.db.tenant(ws, async (tx) => {
        const seg = await createSegment(tx, { name: 'Champions' });
        const [rule] = await tx
          .insert(schema.routingRules)
          .values({
            name: 'segment rule',
            eventTypes: ['segment.entered'],
            filter: {},
            segmentId: seg.id,
            destinationConnectionId: destination,
            destinationKind: 'channel',
            destinationChannelId: 'C0123',
            enabled: true,
          })
          .returning({ id: schema.routingRules.id });
        const transition = await recordEvent(tx, {
          topic: 'segment.member_entered',
          data: {
            segment_id: seg.id,
            segment_name: 'Champions',
            member_id: memberId,
            kind: 'explicit',
          },
        });
        const [card] = await tx
          .insert(schema.deliveries)
          .values({
            ruleId: rule?.id as string,
            eventId: transition.id,
            memberId,
            segmentId: seg.id,
            transition: 'entered',
            channelId: 'C0123',
            error: ROUTING_RECONNECT_ERROR,
          })
          .returning({ id: schema.deliveries.id });
        await settleHeldForRule(tx, rule?.id as string, 'stopped', new Date());
        const announced = await tx
          .select({ data: schema.outboundEvents.payload })
          .from(schema.outboundEvents)
          .where(eq(schema.outboundEvents.topic, 'routing.delivered'));
        return { announced, transition: transition.id, card: card?.id };
      });
      expect(out.announced).toHaveLength(1);
      expect(out.announced[0]?.data).toMatchObject({
        delivery_id: out.card,
        status: 'skipped',
        segment_event_id: out.transition,
      });
    });
  });

  describe('destinations that are people', () => {
    /**
     * A Slack account on the destination connection, attached to its own member.
     *
     * `team` applies the reserved tag, which is one of the two ways somebody
     * counts as the customer's own staff; `email` writes the observation that
     * is the other, when the address is on a listed domain and verified.
     */
    const seedSlackPerson = async (
      userId: string,
      opts: { team?: boolean; email?: string; verified?: boolean } = {},
    ): Promise<string> =>
      dbx.db.tenant(ws, async (tx) => {
        const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
        if (m === undefined) throw new Error('no member');
        const [i] = await tx
          .insert(schema.identities)
          .values({
            connectionId: destination,
            sourceKind: 'slack',
            externalId: userId,
            memberId: m.id,
          })
          .returning({ id: schema.identities.id });
        if (i === undefined) throw new Error('no identity');
        if (opts.email !== undefined) {
          const runId = await seedIngestRun(tx, destination);
          await tx.insert(schema.observations).values({
            identityId: i.id,
            ingestRunId: runId,
            field: 'email',
            value: opts.email,
            valueNorm: opts.email.toLowerCase(),
            verified: opts.verified ?? true,
            observedAt: new Date('2026-01-01T00:00:00.000Z'),
          });
        }
        if (opts.team === true) await tagMember(tx, { memberId: m.id, tag: TEAM_TAG });
        return m.id;
      });

    /**
     * The two people the rest of this block direct-messages are staff.
     *
     * Every test below that expects a DM to *work* needs that to be true, and
     * saying so once here is the difference between a suite that documents the
     * restriction and one that happens not to trip over it.
     */
    beforeEach(async () => {
      await seedSlackPerson('U0ADA', { team: true, email: 'ada@example.com' });
      await seedSlackPerson('U0BOB', { team: true });
    });

    const seedUserRule = async (over: Record<string, unknown> = {}) =>
      dbx.db.tenant(ws, (tx) =>
        createRoutingRule(tx, {
          name: `dm-${Math.random()}`,
          source: 'github',
          destinationConnectionId: destination,
          destinationUserId: 'U0ADA',
          destinationUserName: 'ada',
          checkDestination: okDestination,
          now: new Date('2020-01-01T00:00:00.000Z'),
          ...over,
        }),
      );

    const dmDeliveryFor = async (over: Record<string, unknown> = {}): Promise<string> => {
      await seedUserRule(over);
      const activityId = await seedActivity();
      const result = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      const created = result.created[0];
      if (created === undefined) throw new Error('no delivery created');
      return created.deliveryId;
    };

    it('resolves a personal follow by staff email on this connection and keeps unknown addresses private', async () => {
      const follow = (email: string) =>
        dbx.db.tenant(ws, (tx) =>
          createRoutingRule(tx, {
            name: 'Member notifications',
            filter: { member: memberId },
            destinationConnectionId: destination,
            destinationUserEmail: email,
            checkDestination: okDestination,
            now: new Date('2020-01-01'),
          }),
        );
      await expect(follow('missing@example.com')).rejects.toThrow(/^No matching staff account/);
      const rule = await follow('ADA@example.com');
      expect(rule.destination).toMatchObject({ kind: 'user', userId: 'U0ADA' });
      const activity = await seedActivity();
      const result = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activity));
      const delivery = result.created[0];
      if (!delivery) throw Error('missing follow delivery');
      const poster = new RecordedSlack();
      await expect(
        deliver(dbx.db, ws, delivery.deliveryId, { poster, connectionId: destination }),
      ).resolves.toMatchObject({ status: 'sent' });
      expect(poster.posts).toHaveLength(1);
      expect(JSON.stringify(poster.posts)).not.toContain('ada@example.com');
    });
    it('watches one member across sources and retains the team-only DM gate', async () => {
      const create = (user: string) =>
        dbx.db.tenant(ws, (tx) =>
          createRoutingRule(tx, {
            name: 'Watch Ada',
            filter: { member: memberId },
            destinationConnectionId: destination,
            destinationUserId: user,
            checkDestination: okDestination,
            now: new Date('2020-01-01'),
          }),
        );
      const rule = await create('U0ADA');
      expect(rule.source).toBeUndefined();
      expect(rule.member).toEqual({ id: memberId, name: 'Ada Lovelace' });
      const activity = await seedActivity();
      expect((await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activity))).matched).toContain(
        rule.id,
      );
      await seedSlackPerson('U0CARL');
      await expect(create('U0CARL')).rejects.toBeInstanceOf(RoutingDestinationNotTeamError);
    });

    it('resolves every member watch in one walk, however many there are', async () => {
      // `route.evaluate` runs once per activity row. Reading the member table
      // once per watch would cost two queries per followed person per event.
      const others = await dbx.db.tenant(ws, async (tx) =>
        (
          await tx
            .insert(schema.members)
            .values(Array.from({ length: 6 }, () => ({})))
            .returning({ id: schema.members.id })
        ).map((m) => m.id),
      );
      const watch = (member: string) =>
        dbx.db.tenant(ws, (tx) =>
          createRoutingRule(tx, {
            name: `Watch ${member}`,
            filter: { member },
            destinationConnectionId: destination,
            destinationUserId: 'U0ADA',
            checkDestination: okDestination,
            now: new Date('2020-01-01'),
          }),
        );
      const selectsFor = async (): Promise<number> => {
        const activity = await seedActivity();
        return dbx.db.tenant(ws, async (tx) => {
          const spy = vi.spyOn(tx, 'select');
          await evaluateActivity(tx, activity);
          const n = spy.mock.calls.length;
          spy.mockRestore();
          return n;
        });
      };
      await watch(others[0] as string);
      const one = await selectsFor();
      for (const member of others.slice(1)) await watch(member);
      expect(await selectsFor()).toBe(one);
    });

    it('keeps notifying about a watched member after it is merged into another', async () => {
      // The rule is made about B; B is then merged away into Ada, and Ada's
      // next contribution is B's too. The rule stored B's id, so the
      // evaluator has to follow the tombstone rather than compare ids.
      const watched = await dbx.db.tenant(ws, async (tx) => {
        const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
        if (m === undefined) throw new Error('no member');
        return m.id;
      });
      const rule = await dbx.db.tenant(ws, (tx) =>
        createRoutingRule(tx, {
          name: 'Watch B',
          filter: { member: watched },
          destinationConnectionId: destination,
          destinationUserId: 'U0ADA',
          checkDestination: okDestination,
          now: new Date('2020-01-01'),
        }),
      );
      expect(rule.member?.id).toBe(watched);
      const before = await seedActivity();
      expect((await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, before))).matched).not.toContain(
        rule.id,
      );
      await dbx.db.tenant(ws, (tx) =>
        tx
          .update(schema.members)
          .set({ status: 'tombstone', mergedInto: memberId })
          .where(eq(schema.members.id, watched)),
      );
      const after = await seedActivity();
      expect((await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, after))).matched).toContain(
        rule.id,
      );
      // The rule's row names the person it follows, not the tombstone's empty
      // profile. The id stays the one it was made about.
      expect(rule.member?.name).toBeUndefined();
      const listed = await dbx.db.tenant(ws, (tx) => listRoutingRules(tx));
      expect(listed.rules.find((r) => r.id === rule.id)?.member).toEqual({
        id: watched,
        name: 'Ada Lovelace',
      });
    });

    it('stores both shapes of destination and reads them back', async () => {
      const channelRule = await seedRule({ destinationChannelName: 'support' });
      expect(channelRule.destination.kind).toBe('channel');

      const userRule = await seedUserRule();
      expect(userRule.destination).toMatchObject({
        kind: 'user',
        userId: 'U0ADA',
        userName: 'ada',
      });
      // No conversation has been opened, so there is no channel to report yet.
      expect(
        userRule.destination.kind === 'user' ? userRule.destination.channelId : 'unexpected',
      ).toBeUndefined();

      const listed = await dbx.db.tenant(ws, (tx) => listRoutingRules(tx));
      expect(listed.rules.map((r) => r.destination.kind).sort()).toEqual(['channel', 'user']);
    });

    it('refuses a channel and a person in one rule, and a user id that is not one', async () => {
      await expect(seedUserRule({ destinationChannelId: 'C0SUPPORT' })).rejects.toThrow(/not both/);
      await expect(seedUserRule({ destinationUserId: 'ada@example.com' })).rejects.toThrow(
        /not a Slack user id/,
      );
    });

    it('refuses a person when the token cannot open a conversation', async () => {
      const attempt = seedUserRule({
        checkDestination: async () => ({
          connector: 'slack',
          scopes: ['chat:write'],
          hasChatWrite: true,
          hasImWrite: false,
          joinChannels: false,
        }),
      });
      await expect(attempt).rejects.toBeInstanceOf(RoutingScopeError);
      // The scope that is missing, not the one that happens to be checked first.
      await expect(attempt).rejects.toThrow(/im:write/);
      await expect(attempt).rejects.toThrow(/reinstall/);
      // …and the same token is fine for a channel, which is the whole reason
      // the two are asked for separately.
      await expect(
        seedRule({
          checkDestination: async () => ({
            connector: 'slack',
            scopes: ['chat:write'],
            hasChatWrite: true,
            hasImWrite: false,
            joinChannels: false,
          }),
        }),
      ).resolves.toMatchObject({ enabled: true });
    });

    it('opens the conversation, posts the card into it, and records where it went', async () => {
      const deliveryId = await dmDeliveryFor();
      const slack = new RecordedSlack();
      const sent = await deliver(dbx.db, ws, deliveryId, {
        connectionId: destination,
        poster: slack,
      });
      expect(sent.status).toBe('sent');
      expect(slack.opens).toEqual(['U0ADA']);
      expect(slack.posts[0]?.channelId).toBe('D0ADA');
      // The card is the card: a DM is a destination, not a different message.
      expect(JSON.stringify(slack.posts[0]?.blocks)).toContain('Ada Lovelace');

      const listed = await dbx.db.tenant(ws, (tx) => listDeliveries(tx));
      expect(listed.deliveries[0]).toMatchObject({
        status: 'sent',
        channelId: 'D0ADA',
        userId: 'U0ADA',
      });
    });

    it('opens a conversation once per person, however many cards it carries', async () => {
      const rule = await seedUserRule();
      const slack = new RecordedSlack();
      for (const externalId of ['issue-1', 'issue-2']) {
        const activityId = await seedActivity({ externalId });
        const result = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
        const created = result.created.find((c) => c.ruleId === rule.id);
        if (created === undefined) throw new Error('no delivery created');
        await deliver(dbx.db, ws, created.deliveryId, { connectionId: destination, poster: slack });
      }
      expect(slack.posts).toHaveLength(2);
      // Slack hands out the same `D…` for ever, so asking twice is a round trip
      // spent to learn something already written down.
      expect(slack.opens).toEqual(['U0ADA']);
    });

    it('skips a person it can never reach, with the vendor’s own reason', async () => {
      const deliveryId = await dmDeliveryFor();
      const slack = new RecordedSlack();
      slack.openFailure = new MessageDeliveryError(
        'cannot_dm_bot',
        'Slack conversations.open failed: cannot_dm_bot',
        false,
      );
      const outcome = await deliver(dbx.db, ws, deliveryId, {
        connectionId: destination,
        poster: slack,
      });
      expect(outcome.status).toBe('skipped');
      expect(outcome).toMatchObject({ reason: expect.stringContaining('cannot_dm_bot') });
      expect(slack.posts).toHaveLength(0);
      const listed = await dbx.db.tenant(ws, (tx) => listDeliveries(tx));
      expect(listed.deliveries[0]?.error).toContain('cannot_dm_bot');
    });

    it('retries a delayed im:write failure after re-grant instead of skipping the DM', async () => {
      const deliveryId = await dmDeliveryFor();
      let started!: () => void;
      let finish!: () => void;
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const slack = new RecordedSlack();
      slack.openDirectMessage = async () => {
        started();
        await blocked;
        throw new MessageDeliveryError('missing_scope', 'missing scope', false);
      };
      const posting = deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack });
      await entered;
      try {
        await dbx.db.tenant(ws, (tx) =>
          connectionActivated(tx, destination, { grantedScopes: ['chat:write', 'im:write'] }),
        );
      } finally {
        finish();
      }
      expect((await posting).status).toBe('retry_after');
      expect(
        (await dbx.db.tenant(ws, (tx) => listRoutingRules(tx))).readiness.find(
          (r) => r.connectionId === destination,
        )?.canDm,
      ).toBe(true);
      const healthy = new RecordedSlack();
      expect(
        (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: healthy }))
          .status,
      ).toBe('sent');
      expect(healthy.opens).toEqual(['U0ADA']);
      expect(healthy.posts).toHaveLength(1);
    });

    it('keeps im:write loss a DM skip while channel rules still post', async () => {
      const deliveryId = await dmDeliveryFor();
      await dbx.db.tenant(ws, (tx) =>
        tx
          .update(schema.connections)
          .set({
            lastVerifyDetail: { details: { chatWrite: true, imWrite: true } },
          })
          .where(eq(schema.connections.id, destination)),
      );
      const slack = new RecordedSlack();
      slack.openFailure = new MessageDeliveryError('missing_scope', 'missing scope', false);
      expect(
        (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack }))
          .status,
      ).toBe('skipped');
      const list = await dbx.db.tenant(ws, (tx) => listRoutingRules(tx));
      expect(list.readiness[0]).toMatchObject({ canPost: true, canDm: false });
      const channelRule = await seedRule();
      const activity = await seedActivity();
      const channel = (
        await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activity))
      ).created.find((d) => d.ruleId === channelRule.id);
      if (!channel) throw new Error('missing channel delivery');
      expect(
        (
          await deliver(dbx.db, ws, channel.deliveryId, {
            connectionId: destination,
            poster: slack,
          })
        ).status,
      ).toBe('sent');
    });

    it('skips a poster that cannot open conversations at all, naming the scope', async () => {
      const deliveryId = await dmDeliveryFor();
      // A poster with no `openDirectMessage`: an install whose app never
      // granted `im:write`, which is a condition no retry improves.
      const slack = new RecordedSlack();
      const withoutDm: MessagePoster = {
        post: (post) => slack.post(post),
        update: (ref, post) => slack.update(ref, post),
      };
      const outcome = await deliver(dbx.db, ws, deliveryId, {
        connectionId: destination,
        poster: withoutDm,
      });
      expect(outcome).toMatchObject({
        status: 'skipped',
        reason: expect.stringContaining('im:write'),
      });
      expect(slack.posts).toHaveLength(0);
    });

    it('sends a test card to a person with no rule, once a minute', async () => {
      const slack = new RecordedSlack();
      const wire = {
        run: <T>(fn: Parameters<typeof dbx.db.tenant<T>>[1]) => dbx.db.tenant(ws, fn),
        posterFor: async () => ({ poster: slack }),
      };
      const at = new Date('2026-09-09T09:00:00.000Z');
      await dbx.db.tenant(ws, (tx) => claimUserTest(tx, destination, 'U0ADA', at));
      const result = await sendUserTest({ connectionId: destination, userId: 'U0ADA' }, wire);
      expect(result).toMatchObject({ sent: true, channelId: 'D0ADA', userId: 'U0ADA' });
      expect(result.ruleId).toBeUndefined();

      // The cooldown is per person, because that is what a flood lands in.
      await expect(
        dbx.db.tenant(ws, (tx) =>
          claimUserTest(tx, destination, 'U0ADA', new Date(at.getTime() + 20_000)),
        ),
      ).rejects.toMatchObject({ name: 'RoutingTestCooldownError', retryAfterSeconds: 40 });
      // …and somebody else is nobody's business but their own.
      await dbx.db.tenant(ws, (tx) =>
        claimUserTest(tx, destination, 'U0BOB', new Date(at.getTime() + 20_000)),
      );

      // The conversation the test opened is the one a delivery will use.
      const deliveryId = await dmDeliveryFor();
      await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack });
      expect(slack.opens).toEqual(['U0ADA']);
    });

    it('tests a rule that names a person by sending to that person', async () => {
      const rule = await seedUserRule({
        name: 'to ada',
        destinationUserName: 'Recipient name',
        filter: { first_time_contributor: true },
      });
      const slack = new RecordedSlack();
      const result = await sendRoutingTest(rule, {
        run: <T>(fn: Parameters<typeof dbx.db.tenant<T>>[1]) => dbx.db.tenant(ws, fn),
        posterFor: async () => ({ poster: slack }),
      });
      expect(result).toMatchObject({ ruleId: rule.id, sent: true, channelId: 'D0ADA' });
      expect(slack.posts[0]?.text).toContain('First contribution');
      expect(JSON.stringify(slack.posts[0]?.blocks)).not.toContain('Recipient name');
      expect(slack.posts[0]?.channelId).toBe('D0ADA');
    });

    it('resolves an address to a Slack id through the graph, not through Slack', async () => {
      await expect(
        dbx.db.tenant(ws, (tx) => slackUserIdForEmail(tx, destination, 'ADA@example.com')),
      ).resolves.toBe('U0ADA');
      // An address nothing has ingested does not resolve, and the caller says
      // so rather than inventing an id.
      await expect(
        dbx.db.tenant(ws, (tx) => slackUserIdForEmail(tx, destination, 'nobody@example.com')),
      ).resolves.toBeUndefined();
    });

    /**
     * The restriction that decides what this feature *is*.
     *
     * A card in a channel is a room the customer's colleagues chose to be in.
     * A direct message is a notification on somebody's phone about themselves,
     * from an app they never installed. So a rule direct-messages the
     * customer's own staff and nobody else, and these are the tests that hold
     * the line — at rule creation, when a rule is moved, at delivery, on the
     * ad-hoc test, and in the address lookup that could otherwise be used as a
     * people-search.
     */
    describe('only the team can be direct-messaged', () => {
      it('refuses a rule pointed at somebody in the community', async () => {
        await seedSlackPerson('U0CARL');
        const attempt = seedUserRule({ destinationUserId: 'U0CARL' });
        await expect(attempt).rejects.toBeInstanceOf(RoutingDestinationNotTeamError);
        await expect(attempt).rejects.toThrow(/not on your team/);
        // The message names both ways out, because a workspace that has not
        // listed its domains and one that has a contractor on gmail need
        // different halves of the same sentence.
        await expect(attempt).rejects.toThrow(/team domains/);
        await expect(attempt).rejects.toThrow(/team tag/);
      });

      it('refuses a rule pointed at a Slack id nothing has ingested', async () => {
        const attempt = seedUserRule({ destinationUserId: 'U0GHOST' });
        await expect(attempt).rejects.toMatchObject({
          name: 'RoutingDestinationNotTeamError',
          known: false,
        });
        // A different sentence from "they are in your community": one says to
        // ingest, the other says to change who counts as staff.
        await expect(attempt).rejects.toThrow(/missing from the synced roster/);
      });

      it('refuses even when the rule is saved disabled', async () => {
        await seedSlackPerson('U0CARL');
        // A disabled rule is one toggle from delivering. Letting it be saved
        // and refusing on the toggle is how somebody finds out at the worst
        // possible moment.
        await expect(
          seedUserRule({ destinationUserId: 'U0CARL', enabled: false }),
        ).rejects.toBeInstanceOf(RoutingDestinationNotTeamError);
      });

      it('allows a person whose verified address is on a team domain', async () => {
        await dbx.db.tenant(ws, (tx) => setWorkspaceSettings(tx, { teamDomains: ['acme.io'] }));
        await seedSlackPerson('U0DEV', { email: 'dev@acme.io' });
        const rule = await seedUserRule({ destinationUserId: 'U0DEV' });
        expect(rule.destination).toMatchObject({ kind: 'user', userId: 'U0DEV' });

        // Merely *observed* is not enough: anybody can type your domain into a
        // profile field, and `team.ts` requires the source to have asserted it.
        await seedSlackPerson('U0FAKE', { email: 'imposter@acme.io', verified: false });
        await expect(seedUserRule({ destinationUserId: 'U0FAKE' })).rejects.toBeInstanceOf(
          RoutingDestinationNotTeamError,
        );
      });

      it('refuses moving an existing rule onto somebody in the community', async () => {
        await seedSlackPerson('U0CARL');
        const rule = await seedRule({ destinationChannelName: 'support' });
        await expect(
          dbx.db.tenant(ws, (tx) =>
            updateRoutingRule(tx, {
              rule: rule.id,
              destinationUserId: 'U0CARL',
              checkDestination: okDestination,
            }),
          ),
        ).rejects.toBeInstanceOf(RoutingDestinationNotTeamError);
        // …and the rule is untouched: still a channel, still pointed at #support.
        const after = await dbx.db.tenant(ws, (tx) => getRoutingRule(tx, rule.id));
        expect(after.destination.kind).toBe('channel');
      });

      it('stops delivering when the destination leaves the team', async () => {
        // The reason the gate is not only at rule creation: a team is a live
        // fact, and a rule written when somebody was staff must stop when they
        // are not — the same way it stops when the token loses a scope.
        const deliveryId = await dmDeliveryFor();
        await dbx.db.tenant(ws, async (tx) => {
          const [i] = await tx
            .select({ memberId: schema.identities.memberId })
            .from(schema.identities)
            .where(eq(schema.identities.externalId, 'U0ADA'))
            .limit(1);
          if (i === undefined) throw new Error('no identity');
          await untagMember(tx, { memberId: i.memberId, tag: TEAM_TAG });
        });
        const slack = new RecordedSlack();
        const outcome = await deliver(dbx.db, ws, deliveryId, {
          connectionId: destination,
          poster: slack,
        });
        expect(outcome).toMatchObject({
          status: 'skipped',
          reason: expect.stringContaining('not on your team'),
        });
        expect(slack.posts).toHaveLength(0);
        expect(slack.opens).toHaveLength(0);
      });

      /*
       * The recovery sweep applies the team-only DM gate before it re-offers
       * a stranded card, rather than handing a DM to somebody no longer on the
       * team back to the queue.
       */
      it('skips a stranded DM to somebody who has left the team instead of re-offering it', async () => {
        const deliveryId = await dmDeliveryFor();
        await dbx.db.tenant(ws, async (tx) => {
          const [i] = await tx
            .select({ memberId: schema.identities.memberId })
            .from(schema.identities)
            .where(eq(schema.identities.externalId, 'U0ADA'))
            .limit(1);
          if (i === undefined) throw new Error('no identity');
          await untagMember(tx, { memberId: i.memberId, tag: TEAM_TAG });
          await tx
            .update(schema.deliveries)
            .set({ updatedAt: new Date(Date.now() - 2 * 3_600_000) })
            .where(eq(schema.deliveries.id, deliveryId));
        });
        const offered = await dbx.db.tenant(ws, (tx) => strandedDeliveries(tx, new Date()));
        expect(offered).not.toContain(deliveryId);
        const [after] = await dbx.db.tenant(ws, (tx) =>
          tx.select().from(schema.deliveries).where(eq(schema.deliveries.id, deliveryId)),
        );
        expect(after).toMatchObject({
          status: 'skipped',
          error: expect.stringContaining('no longer on your team'),
        });
      });

      it('asks again on a retry whose conversation an earlier attempt opened', async () => {
        // The first attempt opens the DM and is told to wait; the `D…` is
        // written onto the row, so the retry never reaches
        // `directMessageChannel`. The person leaves the team in between.
        const deliveryId = await dmDeliveryFor();
        const slack = new RecordedSlack();
        let clock = new Date();
        const now = () => clock;
        slack.failures.push(new MessageDeliveryError('ratelimited', 'slow down', true, 30));
        expect(
          (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack, now }))
            .status,
        ).toBe('retry_after');
        expect(slack.opens).toEqual(['U0ADA']);
        await dbx.db.tenant(ws, async (tx) => {
          const [i] = await tx
            .select({ memberId: schema.identities.memberId })
            .from(schema.identities)
            .where(eq(schema.identities.externalId, 'U0ADA'))
            .limit(1);
          if (i === undefined) throw new Error('no identity');
          await untagMember(tx, { memberId: i.memberId, tag: TEAM_TAG });
        });
        clock = new Date(clock.getTime() + 30_000);
        const outcome = await deliver(dbx.db, ws, deliveryId, {
          connectionId: destination,
          poster: slack,
          now,
        });
        expect(outcome).toMatchObject({
          status: 'skipped',
          reason: expect.stringContaining('not on your team'),
        });
        expect(slack.posts).toHaveLength(0);
      });

      it('refuses a person passed off as a channel, on every path', async () => {
        await seedSlackPerson('U0CARL');
        // `chat.postMessage` delivers a `U…` or `D…` channel into that
        // person's direct messages, with nothing beyond `chat:write`.
        for (const channel of ['U0CARL', 'W0CARL', 'D0CARL', '@carl']) {
          await expect(seedRule({ destinationChannelId: channel })).rejects.toThrow(
            /not a channel/,
          );
        }
        const rule = await seedRule({ destinationChannelName: 'support' });
        await expect(
          dbx.db.tenant(ws, (tx) =>
            updateRoutingRule(tx, { rule: rule.id, destinationChannelId: 'U0CARL' }),
          ),
        ).rejects.toThrow(/not a channel/);

        // A rule saved before the refusal existed is skipped, not posted.
        await dbx.db.tenant(ws, (tx) =>
          tx
            .update(schema.routingRules)
            .set({ destinationChannelId: 'U0CARL' })
            .where(eq(schema.routingRules.id, rule.id)),
        );
        const activityId = await seedActivity({ externalId: 'issue-carl' });
        const evaluated = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
        const created = evaluated.created.find((c) => c.ruleId === rule.id);
        if (created === undefined) throw new Error('no delivery created');
        const slack = new RecordedSlack();
        const outcome = await deliver(dbx.db, ws, created.deliveryId, {
          connectionId: destination,
          poster: slack,
        });
        expect(outcome).toMatchObject({
          status: 'skipped',
          reason: expect.stringContaining('channel_is_a_person'),
        });
        expect(slack.posts).toHaveLength(0);
      });

      it('does not test a legacy channel rule that names a person', async () => {
        // A rule saved before `destinationFrom` refused a `U…` as a channel: its
        // test is still a message in that person's DMs, past the team gate.
        await seedSlackPerson('U0CARL');
        const rule = await seedRule({ destinationChannelName: 'support' });
        await dbx.db.tenant(ws, (tx) =>
          tx
            .update(schema.routingRules)
            .set({ destinationChannelId: 'U0CARL' })
            .where(eq(schema.routingRules.id, rule.id)),
        );
        const legacy = await dbx.db.tenant(ws, (tx) => getRoutingRule(tx, rule.id));
        const slack = new RecordedSlack();
        const result = await sendRoutingTest(legacy, {
          run: <T>(fn: Parameters<typeof dbx.db.tenant<T>>[1]) => dbx.db.tenant(ws, fn),
          posterFor: async () => ({ poster: slack }),
        });
        expect(result).toMatchObject({
          sent: false,
          reason: expect.stringContaining('channel_is_a_person'),
        });
        expect(slack.posts).toHaveLength(0);
      });

      it('does not edit a card in the DMs of somebody who has left the team', async () => {
        // The relabel re-renders a card with what the graph learned since; in
        // a former teammate's DMs that is a new delivery to a non-team person.
        const deliveryId = await dmDeliveryFor();
        const slack = new RecordedSlack();
        expect(
          (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack }))
            .status,
        ).toBe('sent');
        const relabel = () =>
          refreshDeliveriesForMember(dbx.db, ws, memberId, {
            connectionId: destination,
            poster: slack,
            run: <T>(fn: Parameters<typeof dbx.db.tenant<T>>[1]) => dbx.db.tenant(ws, fn),
          });
        expect(await relabel()).toEqual({ edited: 1, failed: 0 });
        await dbx.db.tenant(ws, async (tx) => {
          const [i] = await tx
            .select({ memberId: schema.identities.memberId })
            .from(schema.identities)
            .where(eq(schema.identities.externalId, 'U0ADA'))
            .limit(1);
          if (i === undefined) throw new Error('no identity');
          await untagMember(tx, { memberId: i.memberId, tag: TEAM_TAG });
        });
        expect(await relabel()).toEqual({ edited: 0, failed: 0 });
        expect(slack.updates).toHaveLength(1);
      });

      /**
       * A legacy channel rule's card in a `D…` has no `destination_user_id`.
       * Relabel must still apply the team gate before editing a person's DMs.
       */
      it("does not edit a card a legacy channel rule posted into somebody's DMs", async () => {
        await seedRule();
        const activityId = await seedActivity({ externalId: 'issue-legacy-dm' });
        const { created } = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
        const deliveryId = created[0]?.deliveryId as string;
        const slack = new RecordedSlack();
        expect(
          (await deliver(dbx.db, ws, deliveryId, { connectionId: destination, poster: slack }))
            .status,
        ).toBe('sent');
        const relabel = () =>
          refreshDeliveriesForMember(dbx.db, ws, memberId, {
            connectionId: destination,
            poster: slack,
            run: <T>(fn: Parameters<typeof dbx.db.tenant<T>>[1]) => dbx.db.tenant(ws, fn),
          });
        expect(await relabel()).toEqual({ edited: 1, failed: 0 });
        await dbx.db.tenant(ws, (tx) =>
          tx
            .update(schema.deliveries)
            .set({ channelId: 'D0LEGACY' })
            .where(eq(schema.deliveries.id, deliveryId)),
        );
        expect(await relabel()).toEqual({ edited: 0, failed: 0 });
        expect(slack.updates).toHaveLength(1);
      });

      /**
       * A held DM card carrying a `D…` from an earlier attempt must pass the
       * team gate on release. Gating only when opening a conversation would
       * message somebody who left the team while waiting for a reconnect.
       */
      it('applies the team gate to a held DM card released with a cached channel', async () => {
        const deliveryId = await dmDeliveryFor();
        await dbx.db.tenant(ws, async (tx) => {
          await tx
            .update(schema.deliveries)
            .set({ channelId: 'D0CACHED', error: ROUTING_RECONNECT_ERROR })
            .where(eq(schema.deliveries.id, deliveryId));
          const [i] = await tx
            .select({ memberId: schema.identities.memberId })
            .from(schema.identities)
            .where(eq(schema.identities.externalId, 'U0ADA'))
            .limit(1);
          if (i === undefined) throw new Error('no identity');
          await untagMember(tx, { memberId: i.memberId, tag: TEAM_TAG });
          await connectionActivated(tx, destination);
        });
        const slack = new RecordedSlack();
        const outcome = await deliver(dbx.db, ws, deliveryId, {
          connectionId: destination,
          poster: slack,
        });
        expect(outcome).toMatchObject({
          status: 'skipped',
          reason: expect.stringContaining('not on your team'),
        });
        expect(slack.posts).toHaveLength(0);
      });

      it('refuses an ad-hoc test to a community member, spending nothing', async () => {
        await seedSlackPerson('U0CARL');
        const at = new Date('2026-09-09T09:00:00.000Z');
        await expect(
          dbx.db.tenant(ws, (tx) => claimUserTest(tx, destination, 'U0CARL', at)),
        ).rejects.toBeInstanceOf(RoutingDestinationNotTeamError);
        // No row, and so no cooldown burned on a request that was never going
        // to be allowed — and nothing written down about somebody we will not
        // be messaging.
        const rows = await dbx.db.tenant(ws, (tx) =>
          tx
            .select({ id: schema.dmChannels.id })
            .from(schema.dmChannels)
            .where(eq(schema.dmChannels.userId, 'U0CARL')),
        );
        expect(rows).toHaveLength(0);
      });

      it('answers for a whole picker in one query', async () => {
        await seedSlackPerson('U0CARL');
        await seedSlackPerson('U0DEE', { team: true });
        await expect(
          dbx.db.tenant(ws, (tx) =>
            teamSlackUserIds(tx, destination, ['U0ADA', 'U0CARL', 'U0DEE', 'U0GHOST']),
          ),
        ).resolves.toEqual(new Set(['U0ADA', 'U0DEE']));
        // The empty case does not reach the database at all.
        await expect(
          dbx.db.tenant(ws, (tx) => teamSlackUserIds(tx, destination, [])),
        ).resolves.toEqual(new Set());
      });

      it('offers the picker only people a rule could be pointed at', async () => {
        await seedSlackPerson('U0CARL');
        const connector = {
          name: 'slack',
          configSchema: z.object({}).passthrough(),
          discover: async () => ({
            users: [
              { id: 'U0ADA', name: 'ada' },
              { id: 'U0CARL', name: 'carl' },
            ],
            channels: [{ id: 'C0SUPPORT', name: 'support', isMember: true }],
          }),
        } as unknown as Parameters<typeof runDiscover>[1];
        const result = await runDiscover(
          { id: destination, kind: 'slack', config: {} },
          connector,
          {},
          {
            canDirectMessage: (ids) =>
              dbx.db.tenant(ws, (tx) => teamSlackUserIds(tx, destination, ids)),
          },
        );
        // Dropped, not greyed out: two thousand community members behind a
        // "no" turns a settings screen into a directory.
        expect(result.targets.filter((t) => t.kind === 'user').map((t) => t.id)).toEqual(['U0ADA']);
        // …and the omission is stated rather than silent.
        expect(result.details).toMatchObject({ usersWithheld: 1 });
        // Channels are untouched by any of this.
        expect(result.targets.some((t) => t.kind === 'channel' && t.id === 'C0SUPPORT')).toBe(true);
      });

      it('will not resolve a community member’s address to a Slack id', async () => {
        await seedSlackPerson('U0CARL', { email: 'carl@example.com' });
        // `undefined`, exactly as an unknown address gets: the caller says "no
        // team member has that address" and does not confirm that the person
        // is in the graph at all.
        await expect(
          dbx.db.tenant(ws, (tx) => slackUserIdForEmail(tx, destination, 'carl@example.com')),
        ).resolves.toBeUndefined();
      });
    });

    it('records who direct-messaged whom, since nothing else does', async () => {
      // A rule's delivery leaves a `deliveries` row and a rule test names a
      // rule somebody created. This names neither, so the audit row is the
      // only answer to "who sent that, and when".
      const slack = new RecordedSlack();
      const at = new Date('2026-09-09T09:00:00.000Z');
      const wire = {
        run: <T>(fn: Parameters<typeof dbx.db.tenant<T>>[1]) => dbx.db.tenant(ws, fn),
        posterFor: async () => ({ poster: slack }),
        actor: { type: 'user' as const, id: 'ada@acme.io' },
        now: () => at,
      };
      await dbx.db.tenant(ws, (tx) => claimUserTest(tx, destination, 'U0ADA', at));
      await sendUserTest({ connectionId: destination, userId: 'U0ADA' }, wire);

      const rows = await dbx.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'routing.test_sent')),
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actorType: 'user',
        actorId: 'ada@acme.io',
        subjects: { connectionId: destination, slackUserId: 'U0ADA', channelId: 'D0ADA' },
      });
    });

    it('writes no audit row for a message that never went', async () => {
      const slack = new RecordedSlack();
      slack.openFailure = new MessageDeliveryError(
        'cannot_dm_bot',
        'Slack conversations.open failed: cannot_dm_bot xoxb-provider-echo',
        false,
      );
      const at = new Date('2026-09-09T09:00:00.000Z');
      await dbx.db.tenant(ws, (tx) => claimUserTest(tx, destination, 'U0ADA', at));
      const result = await sendUserTest(
        { connectionId: destination, userId: 'U0ADA' },
        {
          run: <T>(fn: Parameters<typeof dbx.db.tenant<T>>[1]) => dbx.db.tenant(ws, fn),
          posterFor: async () => ({ poster: slack }),
        },
      );
      expect(result.sent).toBe(false);
      // The provider's code, never its words.
      expect(result.reason).toBe('cannot_dm_bot: the provider refused the request');
      // An audit trail of messages nobody received is worse than none.
      const rows = await dbx.db.tenant(ws, (tx) =>
        tx
          .select({ id: schema.auditEvents.id })
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'routing.test_sent')),
      );
      expect(rows).toHaveLength(0);
    });

    it('reopens a conversation Slack no longer recognises, once', async () => {
      /*
       * A cached `D…` that has stopped resolving — an app reinstalled against
       * a different team, a migrated workspace. `channel_not_found` is
       * permanent for a channel and must stay so, but for a DM it also means
       * "the cache is stale", and treating it as terminal leaves the bad row
       * in place to poison every later delivery to that person.
       */
      const first = await dmDeliveryFor();
      const slack = new RecordedSlack();
      await deliver(dbx.db, ws, first, { connectionId: destination, poster: slack });
      expect(slack.opens).toEqual(['U0ADA']);

      const activityId = await seedActivity({ externalId: 'issue-2' });
      const evaluated = await dbx.db.tenant(ws, (tx) => evaluateActivity(tx, activityId));
      const next = evaluated.created[0];
      if (next === undefined) throw new Error('no delivery created');
      slack.failures.push(
        new MessageDeliveryError('channel_not_found', 'channel_not_found', false),
      );
      const outcome = await deliver(dbx.db, ws, next.deliveryId, {
        connectionId: destination,
        poster: slack,
      });
      expect(outcome.status).toBe('sent');
      // Forgotten, reopened, posted — one extra `conversations.open`, not six
      // attempts ending in a rule nobody can fix.
      expect(slack.opens).toEqual(['U0ADA', 'U0ADA']);
      expect(slack.posts).toHaveLength(2);
    });

    it('does not reopen when the conversation was opened this attempt', async () => {
      // A `channel_not_found` on a `D…` Slack handed us a moment ago is not a
      // stale cache, and retrying the open would be a second call to learn the
      // same thing.
      const deliveryId = await dmDeliveryFor();
      const slack = new RecordedSlack();
      slack.failures.push(
        new MessageDeliveryError('channel_not_found', 'channel_not_found', false),
      );
      const outcome = await deliver(dbx.db, ws, deliveryId, {
        connectionId: destination,
        poster: slack,
      });
      expect(outcome.status).toBe('skipped');
      expect(slack.opens).toEqual(['U0ADA']);
      expect(slack.posts).toHaveLength(0);
    });
  });
});
