import { isDeepStrictEqual } from 'node:util';
import type {
  ActivityEvent,
  BackfillPage,
  Connector,
  ConnectorContext,
  ConnectorSetup,
  IdentityFragment,
} from '@ocmgr/core';
import { compareInstants, sameInstanceValue, verificationFailure } from '@ocmgr/core';
import { z } from 'zod';
import { GradualApiError, GradualClient, type GradualOptions } from './client.js';
import {
  FEEDS,
  type Feed,
  GradualConfig,
  GradualCursor,
  GradualState,
  STATE_KEY,
} from './config.js';
import { GRADUAL_EVENTS, parseGradualEvent, UNVERIFIED_EVENTS } from './events.js';
import { forumActor, forumPage } from './forum.js';
import {
  accountId,
  activity,
  profile,
  type Row,
  resourceDisplayName,
  string,
  time,
} from './parse.js';
import { verifyGradualWebhook } from './webhook.js';

export * from './client.js';
export * from './config.js';
export * from './events.js';
export * from './webhook.js';

const RawRow = z.record(z.string(), z.unknown());
const FeedPage = z.object({
  results: z.array(RawRow).max(100),
  hasMore: z.boolean(),
  nextCursor: z.string().min(1).nullish(),
  serverTimestamp: z.iso.datetime({ offset: true }),
  size: z.number().int().nonnegative(),
});
export const gradualSetup: ConnectorSetup = {
  auth: { kind: 'secret' },
  inputs: [
    {
      name: 'baseUrl',
      label: 'Community URL',
      kind: 'url',
      required: true,
      description: 'Your HTTPS Gradual community root; scopes user identities.',
    },
    {
      name: 'clientId',
      label: 'Client ID',
      kind: 'secret',
      required: true,
      env: 'GRADUAL_CLIENT_ID',
    },
    {
      name: 'clientSecret',
      label: 'Client secret',
      kind: 'secret',
      required: true,
      env: 'GRADUAL_CLIENT_SECRET',
    },
    {
      name: 'webhookSecret',
      label: 'Webhook signing secret',
      kind: 'secret',
      required: false,
      env: 'GRADUAL_WEBHOOK_SECRET',
    },
    {
      name: 'forum',
      label: 'Collect forum replies',
      kind: 'json',
      required: false,
      description:
        'Defaults to true. Page all published forum posts and comments each poll, resolving authors through the source user lookup; consumes additional API quota.',
    },
    {
      name: 'pageSize',
      label: 'Page size',
      kind: 'json',
      required: false,
      description: '1–100; defaults to 50.',
    },
    {
      name: 'startTime',
      label: 'History starting timestamp',
      kind: 'string',
      required: false,
      description: 'Omit for all available records. Applies only before a checkpoint exists.',
    },
    {
      name: 'webhookEventMappings',
      label: 'Validated additional webhook mappings',
      kind: 'json',
      required: false,
      description:
        'Only for the six events whose wire schemas are absent from public documentation. Set vendorType, activity, timestampField and resourceField after validating a tenant delivery.',
    },
  ],
  humanSteps: [
    {
      human_url: 'https://developers.gradual.com/publicApi/10-Getting-Started/',
      what_to_say:
        'Request Gradual Public API credentials from Gradual, then enter them in Client ID and Client secret. There is no sign-in step: the client secret is used as it is.',
    },
    {
      human_url: '<base>/dashboard',
      what_to_say:
        'In Integrations → Outbound Webhooks, set the destination to <ocmgr>/webhooks/gradual/<connectionId>, select the supported events, and enter its signing secret in Webhook signing secret. Capture representative deliveries for the activation and five forum actions before configuring their mappings.',
    },
  ],
  verify: {
    description:
      'Probe all four incremental feeds and report missing credentials, permissions, webhook configuration and the parity validation gate.',
  },
};
const coverage = {
  documentedWebhookTypes: Object.keys(GRADUAL_EVENTS),
  awaitingProviderValidation: UNVERIFIED_EVENTS,
  contentConsumption:
    'Common Room mentions content consumption, but no public actor-level event schema establishes it.',
  historicalLimit:
    'Change feeds contain current rows and timestamped facts, not every intermediate lifecycle event. Course progress alone does not re-emit enrollment rows.',
};
/**
 * The stored checkpoints, which name the community they were read from.
 *
 * A community is compared as `updateConnection` compares it. The engine lets a
 * connection's `baseUrl` be respelled — `https://www.acme.community` for
 * `https://acme.community` — because that is one instance. An exact comparison
 * here would reject later polls for a change the engine accepts.
 */
function state(ctx: ConnectorContext<GradualConfig>): GradualState {
  const saved = ctx.pieceStore?.[STATE_KEY];
  if (saved === undefined) return { community: ctx.config.baseUrl, feeds: {} };
  const parsed = GradualState.parse(saved);
  if (!sameInstanceValue('gradual', 'baseUrl', parsed.community, ctx.config.baseUrl))
    throw new Error(
      'Gradual community changed; create a new connection to keep its identities and checkpoints separate',
    );
  return parsed;
}
/**
 * `ctx` with `baseUrl` pinned to the spelling the stored checkpoints were
 * first written under. Every account id carries the community's host
 * (`accountId`), so a respelled `baseUrl` — a `www.` added or dropped, which
 * the engine treats as the same community — would otherwise re-key every
 * member and activity, duplicating accounts and re-read activities.
 */
function pinCommunity(ctx: ConnectorContext<GradualConfig>): ConnectorContext<GradualConfig> {
  const saved = GradualState.safeParse(ctx.pieceStore?.[STATE_KEY]).data;
  if (
    !saved ||
    saved.community === ctx.config.baseUrl ||
    !sameInstanceValue('gradual', 'baseUrl', saved.community, ctx.config.baseUrl)
  )
    return ctx;
  return { ...ctx, config: { ...ctx.config, baseUrl: saved.community } };
}
export function createGradualConnector(
  options: GradualOptions = {},
): Connector<GradualConfig, GradualCursor> {
  return {
    name: 'gradual',
    source: 'gradual',
    durableState: true,
    polling: {
      intervalMinutes: 15,
      defaultEnabled: true,
      // Each feed resumes from its own change-feed checkpoint.
      walk: 'incremental',
    },
    identityScopeKeys: ['baseUrl'],
    // `prepareConnectionWebhook` gates the webhook-URL endpoint on the pair
    // `verifyWebhook && webhookSecretKey` (`packages/engine/src/hookdeck.ts`),
    // so both are required to provide the destination URL in the setup step.
    webhookSecretKey: 'webhookSecret',
    setup: gradualSetup,
    configSchema: GradualConfig,
    cursorSchema: GradualCursor,
    async verify(ctx) {
      const api = new GradualClient({ ...ctx, deferRateLimits: false }, options);
      const feeds: Record<string, boolean> = {};
      let failure: GradualApiError | undefined;
      for (const feed of FEEDS) {
        try {
          FeedPage.parse(await api.get(`incremental/${feed}`, { pageSize: '1' }));
          feeds[feed] = true;
        } catch (error) {
          if (!(error instanceof GradualApiError)) throw error;
          failure ??= error;
          feeds[feed] = false;
        }
      }
      let forum: Record<string, unknown> = { enabled: false };
      if (ctx.config.forum) {
        try {
          const sample = z
            .object({ results: z.array(RawRow) })
            .parse(
              await api.get('forum/comments', { pageNum: '1', pageSize: '1', status: 'published' }),
            );
          const email = sample.results[0]?.commenter;
          const actorEmail =
            email && typeof email === 'object' && 'email' in email ? email.email : undefined;
          const actor = actorEmail === undefined ? null : await forumActor(api, actorEmail);
          forum = {
            enabled: true,
            reachable: true,
            authorLink: actor ? 'validated' : 'no-resolvable-sample',
          };
        } catch (error) {
          if (!(error instanceof GradualApiError)) throw error;
          failure ??= error;
          forum = { enabled: true, reachable: false };
        }
      }
      const ok = Object.values(feeds).every(Boolean) && forum.reachable !== false;
      return {
        ok,
        message: ok
          ? 'Gradual API feeds are reachable. Full coverage was not checked.'
          : verificationFailure('gradual', failure),
        details: {
          feeds,
          forum,
          webhookConfigured: Boolean(ctx.credentials.webhookSecret),
          coverage,
        },
      };
    },
    async discover(ctx) {
      const api = new GradualClient({ ...ctx, deferRateLimits: false }, options);
      const spaces = z.array(z.object({ name: z.string() })).parse(await api.get('spaces'));
      return { spaces, feeds: FEEDS, coverage };
    },
    async backfill(context, input): Promise<BackfillPage<GradualCursor>> {
      const saved = state(context);
      const ctx = pinCommunity(context);
      const cursor = input ? GradualCursor.parse(input) : { feed: 'users' as const };
      if ('forum' in cursor) {
        if (!ctx.config.forum)
          return { fragments: [], activities: [], nextCursor: null, stats: {} };
        const api = new GradualClient(ctx, options);
        const page = await forumPage(ctx, api, cursor);
        return {
          ...page,
          pieceStore: {
            ...ctx.pieceStore,
            [STATE_KEY]: saved,
            'gradual:nextRequestAt': api.checkpoint(),
          },
        };
      }
      const checkpoint = saved.feeds[cursor.feed];
      let resume = cursor.cursor ?? checkpoint?.cursor;
      // A response watermark is not proof that all older pages have been consumed.
      // Keep the cycle's original lower bound until the entire feed has drained.
      // Recovery stays inside the connection’s configured start time.
      const checkpointStart = checkpoint
        ? !cursor.cursor || cursor.cursor === checkpoint.cursor
          ? checkpoint.recoveryStartTime
          : undefined
        : cursor.cursor
          ? undefined
          : ctx.config.startTime;
      const recoveryStartTime =
        ctx.config.startTime &&
        (!checkpointStart || Date.parse(checkpointStart) < Date.parse(ctx.config.startTime))
          ? ctx.config.startTime
          : checkpointStart;
      const query: Record<string, string> = { pageSize: String(ctx.config.pageSize) };
      if (resume) query.cursor = resume;
      else if (recoveryStartTime) query.startTime = recoveryStartTime;
      const api = new GradualClient(ctx, options);
      let raw: unknown;
      try {
        raw = await api.get(`incremental/${cursor.feed}`, query);
      } catch (error) {
        if (!(error instanceof GradualApiError) || !error.cursorInvalid || !resume) throw error;
        delete query.cursor;
        if (recoveryStartTime) query.startTime = recoveryStartTime;
        else delete query.startTime;
        resume = undefined;
        raw = await api.get(`incremental/${cursor.feed}`, query);
      }
      const page = FeedPage.parse(raw);
      // Validate the raw page before collapsing identical rows. A row can
      // change between reads. Keep the newest version, including tombstones.
      if (
        page.size !== page.results.length ||
        page.results.length > ctx.config.pageSize ||
        (page.hasMore && (!page.nextCursor || page.nextCursor === resume))
      )
        throw new Error('Gradual returned an inconsistent or non-advancing change-feed page');
      // A final page may omit `nextCursor`; the saved `resume` cursor is the
      // fallback below. A missing next cursor is a stall only with `hasMore`.
      const fragments: IdentityFragment[] = [];
      const activities: ActivityEvent[] = [];
      let tombstones = 0;
      // Rows Gradual keeps returning that this connector cannot use: an
      // anonymised-but-live attendee, a row whose two immutable IDs disagree
      // after an account merge, an event with no canonical URL. Count and
      // report these because throwing would strand this and subsequent feeds:
      // the cursor only advances on a page that returns.
      let skipped = 0;
      const reasons = new Set<string>();
      const drop = (reason: string) => {
        skipped++;
        reasons.add(reason);
      };
      const eventUrls = new Map<string, string>();
      // An event whose details cannot yield a URL, remembered so the attendees
      // behind it are not each re-fetched only to be dropped again.
      const unusableEvents = new Set<string>();
      const latest = new Map<string, { row: Row; updated: string }>();
      for (const row of page.results) {
        const id = string(row, 'id');
        const updated = time(row, 'updatedAt')?.occurredAt;
        if (!id || !updated || typeof row.removed !== 'boolean') {
          drop('Gradual change row is missing its envelope');
          continue;
        }
        const previous = latest.get(id);
        if (previous) {
          const order = compareInstants(updated, previous.updated);
          if (order === 0 && !isDeepStrictEqual(previous.row, row))
            throw new Error('Gradual returned conflicting versions at the same update time');
          if (order <= 0) continue;
        }
        latest.set(id, { row, updated });
      }
      let invalidTimes = 0;
      for (const { row, updated } of latest.values()) {
        if (ctx.config.startTime && compareInstants(updated, ctx.config.startTime) < 0) {
          skipped++;
          continue;
        }
        const alias =
          cursor.feed === 'users'
            ? 'userId'
            : cursor.feed === 'event-attendees'
              ? 'attendeeId'
              : undefined;
        if (alias && string(row, alias) && string(row, alias) !== string(row, 'id')) {
          drop('Gradual change row has conflicting immutable identifiers');
          continue;
        }
        if (row.removed) {
          tombstones++;
          continue;
        }
        if (cursor.feed === 'event-attendees') {
          const eventId = string(row, 'eventId');
          if (!eventId) {
            drop('Gradual attendee lacks eventId');
            continue;
          }
          if (unusableEvents.has(eventId)) {
            skipped++;
            continue;
          }
          if (!eventUrls.has(eventId)) {
            let details: unknown;
            try {
              details = await api.get(`events/${encodeURIComponent(eventId)}`);
            } catch (error) {
              // An event deleted, unpublished or hidden since its attendees were
              // recorded answers 403/404/410 for good. Throwing would strand
              // this feed and the two behind it on every retry; a 5xx or a
              // rate limit throws and retries.
              if (!(error instanceof GradualApiError && [403, 404, 410].includes(error.status)))
                throw error;
              unusableEvents.add(eventId);
              drop('Gradual no longer serves the event this attendee belongs to');
              continue;
            }
            const event = RawRow.parse(details);
            // A different event back from a URL naming one is a contract break,
            // not a stranded row, and it must stop the run.
            if (string(event, 'eventId') && string(event, 'eventId') !== eventId)
              throw new Error('Gradual returned details for a different event');
            const url = string(event, 'eventUrl');
            if (!url) {
              unusableEvents.add(eventId);
              drop('Gradual event lacks canonical eventUrl needed for webhook dedupe');
              continue;
            }
            eventUrls.set(eventId, url);
          }
          row.eventUrl = eventUrls.get(eventId);
        }
        const parsed = parseFeedRow(ctx, cursor.feed, row);
        if (!parsed) {
          drop('Gradual resource lacks the immutable userId or resource ID it is keyed by');
          continue;
        }
        invalidTimes += parsed.invalidTimes;
        fragments.push(...parsed.fragments);
        activities.push(...parsed.activities);
      }
      saved.feeds[cursor.feed] = {
        ...(page.nextCursor ? { cursor: page.nextCursor } : resume ? { cursor: resume } : {}),
        serverTimestamp: page.serverTimestamp,
        ...(page.hasMore
          ? recoveryStartTime
            ? { recoveryStartTime }
            : {}
          : {
              recoveryStartTime: new Date(Date.parse(page.serverTimestamp) - 120_000).toISOString(),
            }),
      };
      const nextFeed = FEEDS[FEEDS.indexOf(cursor.feed) + 1];
      return {
        fragments,
        activities,
        nextCursor:
          page.hasMore && page.nextCursor
            ? { feed: cursor.feed, cursor: page.nextCursor }
            : nextFeed
              ? { feed: nextFeed }
              : ctx.config.forum
                ? { forum: 'posts', pageNum: 1 }
                : null,
        pieceStore: {
          ...ctx.pieceStore,
          [STATE_KEY]: saved,
          'gradual:nextRequestAt': api.checkpoint(),
        },
        stats: {
          rows: page.results.length,
          tombstones,
          ...(invalidTimes ? { invalidTimes } : {}),
          ...(skipped ? { skipped } : {}),
        },
        warnings: [
          coverage.historicalLimit,
          ...(tombstones
            ? [
                'Gradual deletion tombstones were counted; prior observations remain append-only. Tombstones without actor details do not create activity.',
              ]
            : []),
          ...(skipped
            ? [`Gradual returned ${skipped} unusable row(s), skipped: ${[...reasons].join('; ')}.`]
            : []),
        ],
      };
    },
    verifyWebhook: verifyGradualWebhook,
    async handleWebhook(ctx, req) {
      if (!ctx.webhookVerified) verifyGradualWebhook(ctx, req);
      let raw: unknown;
      try {
        raw = JSON.parse(req.rawBody);
      } catch {
        throw new Error('Gradual webhook contains invalid JSON');
      }
      // A webhook can be the first (or only) ingestion for this connection.
      // Persist its original community spelling just as a feed page does;
      // an allowed www. edit must not change the host embedded in source IDs.
      const saved = state(ctx);
      return {
        ...parseGradualEvent(pinCommunity(ctx), RawRow.parse(raw)),
        pieceStore: { ...ctx.pieceStore, [STATE_KEY]: saved },
      };
    },
  };
}
/**
 * One change-feed row, or `null` when it names no actor or no resource.
 *
 * An anonymised-but-live attendee can lack an actor. Returning `null` keeps
 * that row from stranding the `event-attendees` feed and subsequent feeds.
 */
export function parseFeedRow(ctx: ConnectorContext<GradualConfig>, feed: Feed, row: Row) {
  const userId = string(row, 'userId');
  if (!userId) return null;
  const activities: ActivityEvent[] = [];
  let invalidTimes = 0;
  const push = (type: string, dateField: string, resource: string) => {
    const at = time(row, dateField);
    if (at) activities.push(activity(ctx, type, userId, at, resource, row));
    else if (row[dateField] != null) invalidTimes++;
  };
  if (feed === 'users') {
    push('user_signed_up', 'signUpAt', '');
    push('user_onboarded', 'onboardingAt', '');
    // lastLoginAt is not the first login. Do not manufacture the corresponding webhook event.
  } else if (feed === 'event-attendees') {
    const resource = string(row, 'eventUrl');
    if (!resource) return null;
    push('event_registered', 'registeredAt', resource);
    push('event_attended', 'joinedAt', resource);
    push('event_checked_in', 'checkedInAt', resource);
    push('event_registration_cancelled', 'cancelledAt', resource);
  } else if (feed === 'course-enrollments') {
    const resource = string(row, 'courseId');
    if (!resource) return null;
    push('course_enrolled', 'enrolledAt', resource);
    push('course_completed', 'completedAt', resource);
    push('course_enrollment_terminated', 'terminatedAt', `${resource}:${string(row, 'id')}`);
  } else {
    const resource = string(row, 'certificateId');
    if (!resource) return null;
    push('certificate_issued', 'issuedAt', resource);
    push('certificate_revoked', 'revokedAt', resource);
  }
  const normalized =
    feed === 'users'
      ? row
      : {
          userId,
          updatedAt: row.updatedAt,
          userEmail: row.attendeeEmail ?? row.enrolleeEmail ?? row.recipientEmail,
          displayName: resourceDisplayName(row),
        };
  const fragments = profile(ctx, normalized);
  // A sparse resource still establishes its source account, without inventing a display name or URL.
  if (fragments.length === 0)
    fragments.push({
      source: 'gradual',
      connectionId: ctx.connectionId,
      externalId: accountId(ctx, userId),
      field: 'handle',
      value: userId,
      verified: false,
      observedAt: time(row, 'updatedAt')?.occurredAt ?? ctx.now(),
      ingestRunId: ctx.ingestRunId,
    });
  return { fragments, activities, invalidTimes };
}
export const gradualConnector = createGradualConnector();
