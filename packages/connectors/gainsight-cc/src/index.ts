/** Regional Gainsight Customer Communities User and Community APIs. */
import { createHash, timingSafeEqual } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { transientHtmlBody } from '@ocmgr/connector-http';
import {
  type ActivityEvent,
  type BackfillPage,
  type Connector,
  ConnectorCheckpointError,
  type ConnectorContext,
  ConnectorRateLimitError,
  ConnectorRequestError,
  filterInstant,
  GAINSIGHT_BADGE_EVENT,
  gainsightWebhookReferences,
  gainsightContentHidden as hidden,
  type IdentityFragment,
  preciseIsoTimestamp,
  ssoReference,
  stripTrailingCharacters,
  verificationFailure,
  type WebhookRequest,
} from '@ocmgr/core';
import { policyFetch, ResponseBodyLimitError, readTextBounded } from '@ocmgr/egress';
import { z } from 'zod';

const Id = z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()]).transform(String);
const Timestamp = z
  .string()
  .refine((v) => filterInstant(v) !== undefined, 'Invalid provider timestamp');
// A bad topic date must not strand its replies or hide another valid date.
const TopicTime = Timestamp.optional().catch(undefined);
const Kind = z.enum(['conversation', 'question', 'article', 'idea', 'productUpdate']);
type Kind = z.infer<typeof Kind>;
const paths: Record<Kind, string> = {
  conversation: 'conversations',
  question: 'questions',
  article: 'articles',
  idea: 'ideas',
  productUpdate: 'productUpdates',
};
export const GainsightCcConfig = z
  .object({
    connector: z.literal('gainsight-cc').optional(),
    baseUrl: z
      .url()
      .refine((v) => {
        const u = new URL(v);
        return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash;
      }, 'Use an HTTPS community URL without credentials, query or fragment')
      .transform((v) => stripTrailingCharacters(new URL(v).toString(), '/')),
    region: z.enum(['eu-west-1', 'us-west-2']).default('eu-west-1'),
    moderatorId: Id.optional(),
    idp: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9._-]+$/)
      .optional(),
    pageSize: z.number().int().min(1).max(100).default(100),
    enabled: z.boolean().default(true),
  })
  .strict();
export type GainsightCcConfig = z.infer<typeof GainsightCcConfig>;
type Ctx = ConnectorContext<GainsightCcConfig>;
const Scope = GainsightCcConfig.omit({ connector: true, enabled: true }).strip();
const scopeKey = (ctx: Ctx) => JSON.stringify(Scope.parse(ctx.config));
// Strict for the same reason the cursor itself is, a few lines below:
// `ocmgr ingest --cursor '<json>'` is a documented entry point and a misspelled
// key inside one of these could fall back to a default and silently rewalk.
const TopicRef = z.object({ id: Id, publicId: Id, kind: Kind }).strict();
const Range = z.object({ from: z.iso.date(), to: z.iso.date() }).strict();
export const GainsightCcCursor = z
  .object({
    version: z.literal(1),
    scope: z.string(),
    previousIds: z.array(z.string()).max(100).default([]),
    replyIds: z.array(z.string()).max(100).default([]),
    stream: z.enum(['users', 'topics', 'ideas', 'productUpdates']),
    page: z.number().int().positive(),
    until: Timestamp,
    since: z.iso.date().optional(),
    ranges: z.array(Range).min(1).max(32),
    pending: z.array(TopicRef).max(100),
    replyPage: z.number().int().positive().default(1),
    exhausted: z.boolean().default(false),
  })
  // Strict: `ocmgr ingest --cursor '<json>'` is a documented entry point, and a
  // misspelled key there would silently fall back to a default and rewalk.
  .strict();
export type GainsightCcCursor = z.infer<typeof GainsightCcCursor>;
const User = z.object({
  userid: Id,
  username: z.string().optional(),
  /*
   * A display name, when the payload carries one. The username is the community
   * handle and nothing else; a person's name comes only from a field that says
   * it is one, in either spelling the API uses.
   */
  displayName: z.string().nullish(),
  display_name: z.string().nullish(),
  email: z.string().nullable().optional(),
  avatar: z.string().nullable().optional(),
  joindate: z.number().int().nonnegative().optional(),
  insided_sso_customeruid: z.string().nullable().optional(),
});
const Author = z.object({ id: Id, username: z.string().optional(), avatar: z.string().optional() });
const Topic = z.object({
  content: z.string().nullish(),
  id: Id,
  publicId: Id,
  author: Author,
  contentType: Kind.optional(),
  createdAt: TopicTime,
  startedAt: TopicTime,
  askedAt: TopicTime,
  submittedAt: TopicTime,
  categoryId: Id.optional(),
  answer: Id.nullable().optional(),
  seoCommunityUrl: z.string().optional(),
  status: z.string().optional(),
  visibility: z.string().optional(),
  trashed: z.boolean().optional(),
  spam: z.boolean().optional(),
  pendingApproval: z.boolean().optional(),
});
const Reply = z.object({
  content: z.string().nullish(),
  id: Id,
  publicReplyId: Id,
  author: Author,
  repliedAt: Timestamp,
  visibility: z.string().optional(),
  trashed: z.boolean().optional(),
  spam: z.boolean().optional(),
  pendingApproval: z.boolean().optional(),
  permalink: z.string().optional(),
});
/**
 * `checkPage` for a list Gainsight serves newest first. `/v2/topics` documents
 * that every `sort` "will be descending" — `createdAt` included — so a topic
 * created, or (in an incremental cycle) a topic that gains activity, between
 * two page requests pushes the previous page's last row onto this one. That
 * shift persists, so throwing on it would fail every retry and block the walk.
 * Repeated rows have already been read and are dropped. A page that *repeats*
 * the previous one is refused: that is a source ignoring `page`. A shorter
 * page made only of shifted rows is allowed: it follows a full final page
 * when a new row is inserted ahead of it.
 */
function overlapWithPrevious(ids: string[], previous: string[], limit: number): Set<string> {
  if (ids.length > limit || new Set(ids).size !== ids.length) checkPage(ids, previous, limit);
  const overlap = new Set(ids.filter((id) => previous.includes(id)));
  if (ids.length && overlap.size === ids.length && ids.length === previous.length)
    checkPage(ids, previous, limit);
  return overlap;
}
// The listing can repeat a user or topic. Never choose between conflicting
// versions without a reliable order, and never let a repeat hide an oversized page.
function distinctRows<T>(rows: T[], key: (row: T) => string, limit: number): T[] {
  if (rows.length > limit) throw new Error('Gainsight exceeded its page size');
  const byId = new Map<string, T>();
  for (const row of rows) {
    const id = key(row);
    if (byId.has(id) && !isDeepStrictEqual(byId.get(id), row))
      throw new Error('Gainsight returned conflicting records with the same ID');
    byId.set(id, row);
  }
  return [...byId.values()];
}
const shiftedRows = (count: number, stream: string) =>
  `Gainsight moved ${count} ${stream} record(s) onto this page from the previous one (its lists are newest first and changed during the walk); they were not read twice. Records removed during the walk can be missed until the next cycle.`;
function checkPage(ids: string[], previous: string[], limit: number): void {
  if (
    ids.length > limit ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => previous.includes(id))
  )
    throw new Error(
      'Gainsight pagination overlapped or exceeded its page size; restart the import and reconcile with a vendor export if the list is changing.',
    );
}
const communityList = z.object({ result: z.array(z.unknown()) });
// Loose on purpose: one row is validated at a time below, because
// `z.array(User)` is all-or-nothing and a single anonymised account
// (`userid: null`) would otherwise discard the page it arrives on.
const userList = z.object({ users: z.array(z.unknown()) });
/**
 * The offset window every one of these list surfaces shares.
 *
 * `topics` proves it never hits the window by splitting a date range until each
 * half fits, and refuses outright when one day holds more than the cap. `ideas`,
 * `productUpdates` and `/user` have no date filter to split, so the only honest
 * thing to do on reaching it is say the import is short — rather than report a
 * capped page as the end of the stream.
 */
const OFFSET_CAP = 10_000;
/**
 * Whether the page *after* `page` would run past the window — the rule the
 * `topics` guard applies before it asks (`page * pageSize > 10,000`). Asking
 * whether this page reached it agrees only when `pageSize` divides 10,000: at
 * 99, page 101 ends at offset 9,998, and page 102 crosses the window and must
 * not be requested.
 */
const atOffsetCap = (ctx: Ctx, page: number) => (page + 1) * ctx.config.pageSize > OFFSET_CAP;
const truncated = (stream: string) =>
  `Gainsight CC stopped reading ${stream} at the ${OFFSET_CAP}-record offset limit; this stream is incomplete and records beyond it were not imported. Obtain a vendor export to reconcile.`;
const strandedUsers =
  'Gainsight CC returned user record(s) with no usable ID; they were skipped rather than failing the page.';
const strandedReplies =
  'Gainsight CC returned repl(ies) with no usable author or timestamp — a hard-deleted account leaves these behind; they were skipped rather than failing the page.';
const strandedTopics =
  'Gainsight CC returned topic(s) with none of the four documented creation timestamps, or of an unknown content type; no activity was invented for them.';
const own = (ctx: Ctx) => ({
  source: 'gainsight-cc' as const,
  connectionId: ctx.connectionId,
  ingestRunId: ctx.ingestRunId,
});
/**
 * A URL the vendor supplied, or `undefined`.
 *
 * With `base`, the origin is checked as well as the scheme. Without that check,
 * a permalink field the tenant or an integration controls could point a card
 * and a golden record anywhere. `base` is the community root when supplied;
 * without it, absolute HTTP(S) URLs on other origins are allowed for avatars.
 */
function safeUrl(value: string | undefined, base?: string): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    const u = new URL(value, base);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return undefined;
    if (base !== undefined && u.origin !== new URL(base).origin) return undefined;
    return u.toString();
  } catch {
    return undefined;
  }
}
/** `safeUrl` pinned to the connection's own community root. */
const communityUrl = (ctx: Ctx, value: string | undefined): string | undefined =>
  safeUrl(value, ctx.config.baseUrl);
function profile(ctx: Ctx, user: z.infer<typeof User>): IdentityFragment[] {
  if (user.userid === '0') return [];
  const values: [IdentityFragment['field'], string | undefined | null][] = [
    ['handle', user.username],
    ['name', user.displayName?.trim() || user.display_name?.trim()],
    ['email', user.email],
    ['profile_url', `${ctx.config.baseUrl}/members/${user.userid}`],
    ['avatar_url', safeUrl(user.avatar ?? undefined)],
    ['joined_at', user.joindate ? new Date(user.joindate * 1000).toISOString() : undefined],
    [
      'xref',
      user.insided_sso_customeruid
        ? ssoReference(
            'insided',
            user.insided_sso_customeruid,
            ctx.config.idp ?? new URL(ctx.config.baseUrl).hostname,
          )
        : undefined,
    ],
  ];
  // The User API exposes email, but no documented verification bit. SSO IDs are
  // scoped to an explicitly shared identity provider or to this community.
  return values.flatMap(([field, value]) =>
    value
      ? [
          {
            ...own(ctx),
            externalId: user.userid,
            field,
            value,
            verified: false,
            observedAt: ctx.now(),
          },
        ]
      : [],
  );
}
function authorProfile(ctx: Ctx, author: z.infer<typeof Author>): IdentityFragment[] {
  return profile(ctx, { userid: author.id, username: author.username, avatar: author.avatar });
}
function activity(
  ctx: Ctx,
  id: string,
  actor: string,
  type: string,
  at: string,
  payload: Record<string, unknown>,
  ref?: string,
  body?: string | null,
): ActivityEvent {
  return {
    ...own(ctx),
    externalId: id,
    identityExternalId: actor,
    type: `gainsight-cc.${type}`,
    // A timestamp with no zone is UTC, whatever zone this process runs in.
    occurredAt: preciseIsoTimestamp(at),
    ...transientHtmlBody(body),
    payload,
    ...(ref ? { ref } : {}),
  };
}
function topicActivity(ctx: Ctx, topic: z.infer<typeof Topic>, kind: Kind): ActivityEvent | null {
  if (hidden(topic) || topic.author.id === '0') return null;
  const at = topic.createdAt ?? topic.startedAt ?? topic.askedAt ?? topic.submittedAt;
  // Without a creation timestamp, no activity is invented; replies are still
  // read. Throwing here would block `pending`, since only a returned page
  // advances the cursor.
  if (!at) return null;
  return activity(
    ctx,
    `topic:${topic.publicId}`,
    topic.author.id,
    `${kind}.created`,
    at,
    {
      publicId: topic.publicId,
      privateId: topic.id,
      contentType: kind,
      ...(topic.categoryId ? { categoryId: topic.categoryId } : {}),
    },
    safeUrl(topic.seoCommunityUrl, ctx.config.baseUrl) ??
      `${ctx.config.baseUrl}/${paths[kind]}/${topic.id}`,
    topic.content,
  );
}

/**
 * A badge a user was given. The community gives it, so it is not a contribution
 * (`NON_CONTRIBUTION_TYPES`), and it has the type every source's badges share.
 *
 * Gainsight sends no award ID and no time. It is keyed on the user and the
 * badge, so a repeated callback is the same row, and dated by its receipt.
 */
function badgeActivity(ctx: Ctx, userId: string, badgeId: string, name?: string): ActivityEvent {
  return {
    ...own(ctx),
    externalId: `badge:${userId}:${badgeId}`,
    identityExternalId: userId,
    type: 'badge_granted',
    occurredAt: ctx.now(),
    payload: { badgeId, ...(name ? { title: name } : {}), datedBy: 'received' },
  };
}

// Bound provider payloads even when Content-Length is absent or misleading.
async function readJson(response: Response): Promise<unknown> {
  if (!response.body)
    throw new ConnectorRequestError('response', 'Gainsight CC returned invalid JSON');
  let text: string;
  try {
    text = await readTextBounded(response, { maxBytes: 8 * 1024 * 1024 });
  } catch (error) {
    if (error instanceof ResponseBodyLimitError)
      throw new Error('Gainsight CC response exceeds 8 MiB; reduce pageSize and restart.');
    throw new ConnectorRequestError('network', 'Gainsight CC response stream failed');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ConnectorRequestError('response', 'Gainsight CC returned invalid JSON');
  }
}
function parseWebhook(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new Error('Gainsight CC webhook returned invalid JSON');
  }
}

export class GainsightCcApiError extends Error {
  constructor(
    readonly status: number,
    readonly tokenGrant = false,
  ) {
    super(
      `Gainsight CC API request failed (${status}); check regional credentials and permissions.`,
    );
  }
}
async function visibleWebhookRecord<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (
      error instanceof GainsightCcApiError &&
      !error.tokenGrant &&
      [404, 410].includes(error.status)
    )
      return null;
    throw error;
  }
}
/** How many times a 5xx from the vendor edge is retried before the page fails. */
const MAX_SERVER_RETRIES = 2;

export function verifyGainsightCcWebhook(ctx: Ctx, req: WebhookRequest): void {
  if (req.method !== 'POST') throw new Error('Gainsight CC webhook requires POST');
  const username = ctx.credentials.webhookUsername,
    secret = ctx.credentials.webhookSecret;
  const supplied =
    Object.entries(req.headers).find(([k]) => k.toLowerCase() === 'authorization')?.[1] ?? '';
  if (!username || !secret || username.includes(':'))
    throw new Error('Gainsight CC webhook requires webhookUsername and webhookSecret');
  const expected = `Basic ${Buffer.from(`${username}:${secret}`).toString('base64')}`;
  // Hash both sides to make comparison independent of secret length.
  if (
    !timingSafeEqual(
      createHash('sha256').update(expected).digest(),
      createHash('sha256').update(supplied).digest(),
    )
  )
    throw new Error('Invalid Gainsight CC webhook authentication');
}

export function createGainsightCcConnector(
  options: {
    fetch?: typeof fetch;
    now?: () => number;
    /** Injected by the tests so a backoff is not a wall-clock wait. */
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  } = {},
): Connector<GainsightCcConfig, GainsightCcCursor> {
  const fetcher = options.fetch ?? policyFetch;
  const clock = options.now ?? Date.now;
  const sleep =
    options.sleep ?? ((ms: number, signal?: AbortSignal) => wait(ms, undefined, { signal }));
  const tokens = new Map<string, { token: string; expires: number }>();
  async function request(
    ctx: Ctx,
    path: string,
    params: Record<string, string> = {},
  ): Promise<unknown> {
    const origin = `https://api2-${ctx.config.region}.insided.com`;
    const clientId = ctx.credentials.clientId,
      clientSecret = ctx.credentials.clientSecret;
    if (!clientId || !clientSecret)
      throw new Error('Gainsight CC requires clientId and clientSecret');
    const scope = path.startsWith('/user') ? '' : 'read';
    const key = createHash('sha256')
      .update(`${ctx.connectionId}\0${origin}\0${clientId}\0${clientSecret}\0${scope}`)
      .digest('hex');
    const checked = async (response: Response, tokenGrant = false): Promise<unknown> => {
      if (response.status === 429) {
        const retry = response.headers.get('retry-after') ?? '60';
        const numeric = Number(retry);
        const delay = Number.isFinite(numeric)
          ? numeric
          : Math.ceil((Date.parse(retry) - clock()) / 1000);
        void response.body?.cancel().catch(() => undefined);
        throw new ConnectorRateLimitError(
          Math.min(86400, Math.max(1, Number.isFinite(delay) ? delay : 60)),
        );
      }
      if (!response.ok) throw new GainsightCcApiError(response.status, tokenGrant);
      return readJson(response);
    };
    // Independent budgets let a stale token refresh and a transient vendor
    // failure retry with backoff without consuming each other's attempts.
    let authRetries = 0;
    let serverRetries = 0;
    for (;;) {
      ctx.signal?.throwIfAborted();
      let token = tokens.get(key);
      if (!token || token.expires <= clock() + 60_000) {
        const body = new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: clientId,
          client_secret: clientSecret,
          ...(scope ? { scope } : {}),
        });
        const response = await fetcher(`${origin}/oauth2/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body,
          redirect: 'error',
          signal: ctx.signal
            ? AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)])
            : AbortSignal.timeout(30_000),
        });
        const parsed = z
          .object({
            access_token: z.string().min(1),
            expires_in: z.number().positive().default(7200),
          })
          .parse(await checked(response, true));
        token = {
          token: parsed.access_token,
          expires: clock() + parsed.expires_in * 1000,
        };
        if (tokens.size >= 256) tokens.clear();
        tokens.set(key, token);
      }
      const url = new URL(path, origin);
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      const response = await fetcher(url, {
        headers: { authorization: `Bearer ${token.token}`, accept: 'application/json' },
        redirect: 'error',
        signal: ctx.signal
          ? AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)])
          : AbortSignal.timeout(30_000),
      });
      if (response.status === 401 && authRetries === 0) {
        void response.body?.cancel().catch(() => undefined);
        tokens.delete(key);
        authRetries++;
        continue;
      }
      if (response.status >= 500 && serverRetries < MAX_SERVER_RETRIES) {
        void response.body?.cancel().catch(() => undefined);
        serverRetries++;
        // Long vendor waits belong to the queue, not an occupied HTTP worker —
        // the rule bevy's client states.
        const seconds = 2 ** serverRetries;
        if (seconds > 60) throw new ConnectorRateLimitError(seconds);
        await sleep(seconds * 1000, ctx.signal);
        continue;
      }
      return checked(response);
    }
  }
  const moderator = (ctx: Ctx): Record<string, string> =>
    ctx.config.moderatorId ? { moderatorId: ctx.config.moderatorId } : {};
  const list = async (ctx: Ctx, path: string, page: number, params: Record<string, string> = {}) =>
    communityList.parse(
      await request(ctx, path, {
        page: String(page),
        pageSize: String(ctx.config.pageSize),
        ...params,
      }),
    ).result;
  const detail = async (ctx: Ctx, kind: Kind, id: string, params = moderator(ctx)) => {
    const raw = await request(ctx, `/v2/${paths[kind]}/${id}`, params);
    // Single-resource responses use a result envelope.
    const topic = Topic.parse(z.object({ result: z.unknown() }).parse(raw).result);
    if (topic.id !== id) throw new Error('Gainsight topic hydration returned a different ID');
    return topic;
  };
  function finish(
    ctx: Ctx,
    cur: GainsightCcCursor,
    fragments: IdentityFragment[],
    activities: ActivityEvent[],
    next: GainsightCcCursor | null,
    /** Rows this page could not use, and the sentence explaining why. */
    dropped: { skipped: number; warnings: string[] } = { skipped: 0, warnings: [] },
  ): BackfillPage<GainsightCcCursor> {
    return {
      fragments,
      activities,
      nextCursor: next,
      stats: {
        profiles: fragments.filter((f) => f.field === 'profile_url').length,
        activities: activities.length,
        ...(dropped.skipped ? { skipped: dropped.skipped } : {}),
      },
      ...(next === null
        ? {
            pieceStore: {
              ...ctx.pieceStore,
              'gainsightCc:lastCompletedAt': cur.until,
              'gainsightCc:scope': cur.scope,
            },
          }
        : {}),
      warnings: [
        'Gainsight CC email verification is not asserted by its User API.',
        ...(ctx.config.moderatorId
          ? []
          : ['Gainsight CC has no moderatorId; private content access is not verified.']),
        ...new Set(dropped.warnings),
      ],
    };
  }
  function advance(cur: GainsightCcCursor): GainsightCcCursor | null {
    const streams = ['users', 'topics', 'ideas', 'productUpdates'] as const;
    const stream = streams[streams.indexOf(cur.stream) + 1];
    return stream
      ? { ...cur, stream, page: 1, exhausted: false, previousIds: [], replyIds: [] }
      : null;
  }
  return {
    name: 'gainsight-cc',
    source: 'gainsight-cc',
    runKind: 'backfill',
    durableState: true,
    polling: {
      intervalMinutes: 15,
      defaultEnabled: true,
      // A cycle reads from the day before its last completed walk.
      walk: 'incremental',
    },
    identityScopeKeys: ['baseUrl', 'region', 'idp'],
    // `prepareConnectionWebhook` gates the webhook-URL endpoint on the pair
    // `verifyWebhook && webhookSecretKey` (`packages/engine/src/hookdeck.ts`),
    // so both must be declared for an operator to obtain a destination URL.
    webhookSecretKey: 'webhookSecret',
    configSchema: GainsightCcConfig,
    cursorSchema: GainsightCcCursor,
    setup: {
      auth: { kind: 'secret' },
      inputs: [
        { name: 'baseUrl', label: 'Community URL', kind: 'url', required: true },
        {
          name: 'region',
          label: 'API region',
          kind: 'string',
          required: false,
          description: 'eu-west-1 or us-west-2; defaults to eu-west-1.',
        },
        { name: 'clientId', label: 'API client ID', kind: 'secret', required: true },
        { name: 'clientSecret', label: 'API client secret', kind: 'secret', required: true },
        { name: 'moderatorId', label: 'Moderator user ID', kind: 'string', required: false },
        {
          name: 'webhookUsername',
          label: 'Webhook Basic Auth username',
          kind: 'secret',
          required: false,
        },
        {
          name: 'webhookSecret',
          label: 'Webhook Basic Auth password',
          kind: 'secret',
          required: false,
        },
      ],
      humanSteps: [
        {
          human_url: 'https://api2-eu-west-1.insided.com/docs/',
          what_to_say:
            'Create credentials in Control → Integrations → API. Choose your regional API. Subscribe each supported event using its own callback URL with ?event=question.Replied (replace the event name) and this connection’s Webhook Basic Auth username and password as the subscription username and password. For badges, subscribe Yip.UserBadgeEarned. Gainsight sends only badges earned after that, without the date they were earned.',
        },
      ],
      verify: {
        description:
          'Verify separate User and Community OAuth scopes, user list access and unified topic access.',
      },
    },
    async verify(ctx) {
      try {
        const users = userList
          .parse(await request(ctx, '/user', { page: '1', pageSize: '2', _returnIterable: 'true' }))
          // Row by row here too: a probe that throws on one anonymised account
          // reports a nonsense diagnosis about the credentials.
          .users.flatMap((row) => User.safeParse(row).data ?? []);
        await list(ctx, '/v2/topics', 1);
        return {
          ok: true,
          message:
            'Gainsight CC User and Community APIs are reachable. History and private content were not checked.',
          details: {
            region: ctx.config.region,
            emailSeenOnProbe: users.length ? users.some((u) => !!u.email) : null,
            moderatorConfigured: !!ctx.config.moderatorId,
            parityValidated: false,
          },
        };
      } catch (err) {
        // A rate limit is the vendor saying "not now", not "these credentials
        // are wrong", and reporting it as the second sends an operator to
        // rotate a valid key.
        if (err instanceof ConnectorRateLimitError) throw err;
        return {
          ok: false,
          message: verificationFailure('gainsight-cc', err),
          details: {},
        };
      }
    },
    async discover(ctx) {
      const categories: unknown[] = [];
      for (let page = 1; page <= 100; page++) {
        const rows = await list(
          ctx,
          '/v2/categories',
          page,
          ctx.config.moderatorId ? { authorId: ctx.config.moderatorId } : {},
        );
        categories.push(
          ...rows.map((r) => z.object({ id: Id, name: z.string().optional() }).parse(r)),
        );
        if (rows.length < ctx.config.pageSize)
          return { categories, contentTypes: Kind.options, region: ctx.config.region };
      }
      throw new Error(
        'Gainsight category discovery exceeded 100 pages; narrow or inspect the tenant before continuing.',
      );
    },
    async backfill(ctx, cursor) {
      const saved = ctx.pieceStore?.['gainsightCc:lastCompletedAt'];
      const since =
        ctx.pieceStore?.['gainsightCc:scope'] === scopeKey(ctx) &&
        typeof saved === 'string' &&
        Number.isFinite(Date.parse(saved))
          ? new Date(Date.parse(saved) - 86400_000).toISOString().slice(0, 10)
          : undefined;
      // `backfill.ts` parses first in-engine, but this function is also directly
      // callable, so it must enforce the cursor's strictness on entry.
      const cur = cursor
        ? GainsightCcCursor.parse(cursor)
        : GainsightCcCursor.parse({
            version: 1,
            scope: scopeKey(ctx),
            stream: 'users',
            page: 1,
            until: ctx.now(),
            since,
            ranges: [{ from: since ?? '1970-01-01', to: ctx.now().slice(0, 10) }],
            pending: [],
          });
      if (cur.scope !== scopeKey(ctx))
        throw new ConnectorCheckpointError(
          'Gainsight cursor configuration changed; restart with a null cursor.',
        );
      const ref = cur.pending[0];
      if (ref) {
        let topic: Awaited<ReturnType<typeof detail>>;
        try {
          topic = await detail(ctx, ref.kind, ref.id);
        } catch (error) {
          // A topic deleted between the list page and this hydration answers
          // 403/404/410 for good. Retrying it at the head of `pending` would
          // prevent the backfill reaching the topics behind it.
          // Anything else — a 500, a rate limit, a transport fault — must keep
          // the checkpoint where it is and retry, because a bad afternoon at
          // the vendor must not erase a discussion.
          if (!(error instanceof GainsightCcApiError && [403, 404, 410].includes(error.status)))
            throw error;
          return finish(
            ctx,
            cur,
            [],
            [],
            { ...cur, pending: cur.pending.slice(1), replyPage: 1, replyIds: [] },
            {
              skipped: 1,
              warnings: [
                'Gainsight CC no longer serves a topic this import had queued; it was skipped rather than retried forever.',
              ],
            },
          );
        }
        if (topic.publicId !== ref.publicId)
          throw new Error('Gainsight topic hydration returned a different public ID');
        if (hidden(topic))
          return finish(ctx, cur, [], [], {
            ...cur,
            pending: cur.pending.slice(1),
            replyPage: 1,
            replyIds: [],
          });
        const rows = await list(ctx, `/v2/${paths[ref.kind]}/${ref.id}/replies`, cur.replyPage, {
          ...moderator(ctx),
          sort: 'oldestFirst',
        });
        // Validate row by row: a reply with a hard-deleted author has
        // `author: null`. Throwing would block this topic at `cur.pending[0]`
        // and prevent the backfill reaching the topics behind it.
        const replies = rows.flatMap((raw) => Reply.safeParse(raw).data ?? []);
        const dropped = {
          skipped: rows.length - replies.length,
          warnings: rows.length === replies.length ? [] : [strandedReplies],
        };
        const replyIds = replies.map((reply) => reply.publicReplyId);
        checkPage(replyIds, cur.replyIds, ctx.config.pageSize);
        // The parent topic belongs to the *first* page of its replies and to no
        // other. Emitting it per reply page would inflate `stats.profiles`
        // despite idempotent writes: a 450-reply question at `pageSize: 100`
        // would count its author five times.
        const firstReplyPage = cur.replyPage === 1;
        const fragments = firstReplyPage ? authorProfile(ctx, topic.author) : [];
        const activities: ActivityEvent[] = [];
        if (firstReplyPage) {
          const created = topicActivity(ctx, topic, ref.kind);
          if (created) activities.push(created);
          else if (!hidden(topic) && topic.author.id !== '0') {
            dropped.skipped++;
            dropped.warnings.push(strandedTopics);
          }
        }
        for (const reply of replies) {
          if (hidden(reply)) continue;
          fragments.push(...authorProfile(ctx, reply.author));
          if (reply.author.id === '0') continue;
          const payload = {
            contentType: ref.kind,
            publicId: reply.publicReplyId,
            privateId: reply.id,
            parentExternalId: `topic:${topic.publicId}`,
            parentAuthorExternalId: topic.author.id,
            nonSelfReply: reply.author.id !== topic.author.id,
            isAnswer: topic.answer === reply.id,
          };
          const url =
            communityUrl(ctx, reply.permalink) ??
            `${ctx.config.baseUrl}/${paths[ref.kind]}/${ref.id}/replies/${reply.id}`;
          activities.push(
            activity(
              ctx,
              `reply:${reply.publicReplyId}`,
              reply.author.id,
              'reply.created',
              reply.repliedAt,
              payload,
              url,
              reply.content,
            ),
          );
          // A best answer is an additional distinction, not a replacement for a reply.
          if (topic.answer === reply.id)
            activities.push(
              activity(
                ctx,
                `answer:${reply.publicReplyId}`,
                reply.author.id,
                'answer.created',
                reply.repliedAt,
                { ...payload, acceptanceTimeUnknown: true },
                url,
              ),
            );
        }
        // `rows`, not `replies`: a skipped reply must not make a full page look
        // short and abandon the rest of this topic's replies.
        const next =
          rows.length >= ctx.config.pageSize
            ? { ...cur, replyPage: cur.replyPage + 1, replyIds }
            : { ...cur, pending: cur.pending.slice(1), replyPage: 1, replyIds: [] };
        return finish(ctx, cur, fragments, activities, next, dropped);
      }
      if (cur.exhausted) return finish(ctx, cur, [], [], advance(cur));
      if (cur.stream === 'users') {
        const raw = userList.parse(
          await request(ctx, '/user', {
            page: String(cur.page),
            pageSize: String(ctx.config.pageSize),
            _returnIterable: 'true',
          }),
        ).users;
        // Validate accounts individually so an anonymised account
        // (`userid: null`) cannot block the users page and every stream after it.
        const parsed = raw.flatMap((row) => User.safeParse(row).data ?? []);
        const unique = distinctRows(parsed, (u) => u.userid, ctx.config.pageSize);
        const previousIds = unique.map((u) => u.userid);
        const shifted = overlapWithPrevious(previousIds, cur.previousIds, ctx.config.pageSize);
        const rows = unique.filter((u) => !shifted.has(u.userid));
        const ended = raw.length < ctx.config.pageSize;
        const dropped = {
          skipped: raw.length - parsed.length,
          warnings: [
            ...(raw.length === parsed.length ? [] : [strandedUsers]),
            ...(shifted.size ? [shiftedRows(shifted.size, 'users')] : []),
          ],
        };
        // `/user` has no documented sort or date filter, so nothing can prove a
        // truncated window apart from noticing we reached it.
        // A full page at the cap can also leave accounts unread, so warn
        // regardless of page length before advancing to the next stream.
        if (atOffsetCap(ctx, cur.page)) dropped.warnings.push(truncated('users'));
        return finish(
          ctx,
          cur,
          rows.flatMap((u) => profile(ctx, u)),
          [],
          ended || atOffsetCap(ctx, cur.page)
            ? advance(cur)
            : { ...cur, page: cur.page + 1, previousIds },
          dropped,
        );
      }
      if (cur.stream === 'topics' && cur.page * ctx.config.pageSize > 10_000) {
        const range = cur.ranges[0];
        if (!range) throw new Error('Gainsight cursor has no date range');
        const start = Date.parse(range.from),
          end = Date.parse(range.to);
        if (start >= end)
          throw new Error(
            'Gainsight has at least 10,000 matching topics in one day; API date filters cannot prove complete history. Obtain a vendor export.',
          );
        const midpoint = start + Math.floor((end - start) / 86400_000 / 2) * 86400_000;
        return finish(ctx, cur, [], [], {
          ...cur,
          page: 1,
          previousIds: [],
          ranges: [
            { from: range.from, to: new Date(midpoint).toISOString().slice(0, 10) },
            { from: new Date(midpoint + 86400_000).toISOString().slice(0, 10), to: range.to },
            ...cur.ranges.slice(1),
          ],
        });
      }
      const params: Record<string, string> = {};
      if (cur.stream === 'topics') {
        const range = cur.ranges[0];
        if (!range) throw new Error('Gainsight cursor has no date range');
        const field = cur.since ? 'lastActivityAt' : 'createdAt';
        params[`${field}[from]`] = range.from;
        params[`${field}[to]`] = range.to;
      }
      // Every one of these three is an offset walk, so every one of them needs a
      // stable order: paged without a sort key while the tenant is live, a row
      // inserted ahead of the offset pushes another across a page boundary and
      // it is never returned. `checkPage` detects overlap and is structurally
      // unable to detect a skip. `/v2/topics` sorts *descending*
      // whatever the key, so `createdAt` is the immutable key rather than an
      // append-only order: an insertion lands ahead of the offset and arrives
      // as overlap, which `overlapWithPrevious` drops instead of wedging on.
      params.sort = 'createdAt';
      const rows = await list(ctx, `/v2/${cur.stream}`, cur.page, params);
      // A row of an unknown `contentType` — a type the tenant added, or one this
      // adapter has not mapped — must not block the whole page and prevent
      // the cursor advancing.
      const listed = rows.flatMap((raw) => {
        const row = z
          .object({ id: Id, publicId: Id, contentType: Kind.optional() })
          .safeParse(raw).data;
        if (!row) return [];
        // Built field by field rather than spread: `row` carries `contentType`,
        // and `TopicRef` is strict, so a spread would drop every row.
        return (
          TopicRef.safeParse({
            id: row.id,
            publicId: row.publicId,
            kind:
              cur.stream === 'ideas'
                ? 'idea'
                : cur.stream === 'productUpdates'
                  ? 'productUpdate'
                  : row.contentType,
          }).data ?? []
        );
      });
      const unique = distinctRows(listed, (row) => row.publicId, ctx.config.pageSize);
      const previousIds = unique.map((row) => row.publicId);
      const shifted = overlapWithPrevious(previousIds, cur.previousIds, ctx.config.pageSize);
      const pending = unique.filter((row) => !shifted.has(row.publicId));
      const ended = rows.length < ctx.config.pageSize;
      const moreRanges = cur.stream === 'topics' && ended && cur.ranges.length > 1;
      const dropped = {
        skipped: rows.length - listed.length,
        warnings: [
          ...(rows.length === listed.length ? [] : [strandedTopics]),
          ...(shifted.size ? [shiftedRows(shifted.size, cur.stream)] : []),
        ],
      };
      // `ideas` and `productUpdates` hit the same offset window as `topics` with
      // no date range to split. Warn at the cap because a short page there
      // does not prove the stream is complete.
      const capped = cur.stream !== 'topics' && atOffsetCap(ctx, cur.page);
      if (capped) dropped.warnings.push(truncated(cur.stream));
      return finish(
        ctx,
        cur,
        [],
        [],
        {
          ...cur,
          pending,
          previousIds: moreRanges ? [] : previousIds,
          page: moreRanges ? 1 : cur.page + 1,
          ranges: moreRanges ? cur.ranges.slice(1) : cur.ranges,
          exhausted: (ended || capped) && !moreRanges,
        },
        dropped,
      );
    },
    verifyWebhook: verifyGainsightCcWebhook,
    async handleWebhook(ctx, req) {
      if (!ctx.webhookVerified) verifyGainsightCcWebhook(ctx, req);
      const eventName = new URL(req.url, ctx.config.baseUrl).searchParams.get('event');
      if (!eventName)
        throw new Error('Gainsight webhook callback URL requires its subscribed ?event= name');
      const data = gainsightWebhookReferences(eventName, parseWebhook(req.rawBody));
      if (!data) throw new Error(`Unsupported Gainsight CC webhook event: ${eventName}`);
      if (data.withheld === true) return { fragments: [], activities: [] };
      if (
        eventName === 'IdentityAccess.UserRegistered' ||
        eventName === 'integration.UserProfileUpdated'
      ) {
        const userId = Id.parse(data.userId);
        const raw = await request(ctx, `/user/${userId}`);
        const user = User.parse(raw);
        if (user.userid !== userId)
          throw new Error('Gainsight user hydration returned a different ID');
        return { fragments: profile(ctx, user), activities: [] };
      }
      if (eventName === GAINSIGHT_BADGE_EVENT) {
        const userId = Id.parse(data.userId);
        const badgeId = Id.parse(data.newBadgeId);
        if (userId === '0') return { fragments: [], activities: [] };
        const raw = await visibleWebhookRecord(() => request(ctx, `/user/${userId}`));
        if (!raw) return { fragments: [], activities: [] };
        const user = User.parse(raw);
        if (user.userid !== userId)
          throw new Error('Gainsight user hydration returned a different ID');
        const name = typeof data.newBadgeName === 'string' ? data.newBadgeName : undefined;
        return {
          fragments: profile(ctx, user),
          activities: [badgeActivity(ctx, userId, badgeId, name)],
        };
      }
      const [kindName, action] = eventName.split('.');
      const kind = Kind.parse(kindName);
      const answer = eventName === 'question.Answered';
      const relatedReply = action === 'Replied' || answer;
      const topicId = Id.parse(data[`${kind}Id`] ?? (relatedReply ? undefined : data.id));
      const publicTopicId = relatedReply ? Id.parse(data.publicId) : data.publicId;
      // Callback processing uses the visible-by-default endpoints, even on a
      // connection configured to use moderator reads for reconciliation.
      const topic = await visibleWebhookRecord(() => detail(ctx, kind, topicId, {}));
      if (!topic || hidden(topic)) return { fragments: [], activities: [] };
      if (
        (publicTopicId !== undefined && publicTopicId !== topic.publicId) ||
        (topic.contentType !== undefined && topic.contentType !== kind)
      )
        throw new Error('Gainsight topic hydration returned conflicting identity IDs');
      if (action !== 'Replied' && !answer) {
        const created = topicActivity(ctx, topic, kind);
        return {
          fragments: authorProfile(ctx, topic.author),
          activities: created ? [created] : [],
        };
      }
      const replyId = Id.parse(answer ? data.replyId : data.id);
      const publicId = Id.parse(answer ? data.replyPublicId : data.publicReplyId);
      const authorId = Id.parse(answer ? data.replyAuthorId : data.authorId);
      // Both IDs in a nested detail path are private, per-topic provider IDs.
      const raw = await visibleWebhookRecord(() =>
        request(ctx, `/v2/${paths[kind]}/${topicId}/replies/${replyId}`),
      );
      if (!raw) return { fragments: [], activities: [] };
      // Question detail wraps the reply in result. The other four official
      // single-reply endpoints return the reply directly.
      const reply = Reply.parse(
        kind === 'question' ? z.object({ result: z.unknown() }).parse(raw).result : raw,
      );
      if (reply.id !== replyId || reply.publicReplyId !== publicId || reply.author.id !== authorId)
        throw new Error('Gainsight reply hydration returned conflicting identity IDs');
      if (hidden(reply) || reply.author.id === '0') return { fragments: [], activities: [] };
      const url =
        communityUrl(ctx, reply.permalink) ??
        `${ctx.config.baseUrl}/${paths[kind]}/${topicId}/replies/${reply.id}`;
      if (!answer) {
        return {
          fragments: authorProfile(ctx, reply.author),
          activities: [
            activity(
              ctx,
              `reply:${reply.publicReplyId}`,
              reply.author.id,
              'reply.created',
              reply.repliedAt,
              {
                contentType: kind,
                publicId: reply.publicReplyId,
                privateId: reply.id,
                parentExternalId: `topic:${topic.publicId}`,
                parentAuthorExternalId: topic.author.id,
                nonSelfReply: reply.author.id !== topic.author.id,
              },
              url,
              reply.content,
            ),
          ],
        };
      }
      const answeredAt = Timestamp.parse(data.answeredAt);
      const payload = {
        parentExternalId: `topic:${topic.publicId}`,
        replyExternalId: `reply:${reply.publicReplyId}`,
        markedAsAnswerBy: Id.parse(data.markedAsAnswerBy),
      };
      return {
        fragments: authorProfile(ctx, reply.author),
        activities: [
          activity(
            ctx,
            `answer:${reply.publicReplyId}`,
            reply.author.id,
            'answer.created',
            reply.repliedAt,
            payload,
            url,
          ),
          activity(
            ctx,
            `answer-accepted:${reply.publicReplyId}:${answeredAt}`,
            reply.author.id,
            'answer.accepted',
            answeredAt,
            payload,
            url,
          ),
        ],
      };
    },
  };
}
export const gainsightCcConnector = createGainsightCcConnector();
