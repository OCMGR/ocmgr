/** Native API v2 reader. Schemas are from Vanilla's published OpenAPI reference. */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { transientHtmlBody } from '@ocmgr/connector-http';
import {
  type ActivityEvent,
  type BackfillPage,
  type Connector,
  ConnectorCheckpointError,
  type ConnectorContext,
  ConnectorRateLimitError,
  ConnectorRequestError,
  connectionTrustsEmailVerification,
  filterInstant,
  type IdentityFragment,
  preciseIsoTimestamp,
  stripTrailingCharacters,
  verificationFailure,
  type WebhookRequest,
} from '@ocmgr/core';
import { policyFetch, ResponseBodyLimitError, readTextBounded } from '@ocmgr/egress';
import { z } from 'zod';

export const VanillaConfig = z
  .object({
    connector: z.literal('vanilla').optional(),
    baseUrl: z
      .url()
      .refine((value) => {
        const u = new URL(value);
        return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash;
      }, 'Use an HTTPS community URL without credentials, query or fragment')
      .transform((value) => stripTrailingCharacters(new URL(value).toString(), '/')),
    pageSize: z.number().int().min(1).max(100).default(100),
    enabled: z.boolean().default(true),
    reactions: z.boolean().default(true),
    fullSyncHours: z.number().int().min(1).max(168).default(24),
    /**
     * Whether `emailConfirmed: true` may stand as a verified address. Off by
     * default because Vanilla's `User.Confirmed` column defaults to 1 and is
     * only set to 0 at registration when the forum requires email
     * confirmation (`Garden.Registration.ConfirmEmail`) — so on a forum that
     * does not, every self-typed address reads as confirmed, and a verified
     * email is what the matcher's deterministic tier merges on. Turn it on only
     * for a forum that has required confirmation for as long as its members
     * have been registering.
     */
    trustEmailConfirmed: z.boolean().default(false),
  })
  // Strict for the same reason as every other native connector: a misspelled
  // key (`pagesize`) would otherwise be stripped in silence and the connection
  // would run on the default the operator thought they had changed.
  .strict();
export type VanillaConfig = z.infer<typeof VanillaConfig>;
// `.strip()` because the scope key is derived by `omit`, and the config it is
// handed still carries the omitted keys.
// `trustEmailConfirmed` decides what a fragment claims, not which pages are
// read, so changing it must not strand a cursor mid-walk.
const Scope = VanillaConfig.omit({
  connector: true,
  enabled: true,
  trustEmailConfirmed: true,
}).strip();
const scopeKey = (ctx: Ctx) => JSON.stringify(Scope.parse(ctx.config));
const Stream = z.enum(['users', 'discussions', 'comments']);
const RecordRef = z.object({
  stream: z.enum(['discussions', 'comments']),
  id: z.number().int().positive(),
  author: z.number().int().nonnegative(),
  discussionId: z.string().optional(),
  ref: z.string().optional(),
});
export const VanillaCursor = z
  .object({
    version: z.literal(1),
    scope: z.string(),
    reactionIds: z.array(z.string()).max(100).default([]),
    stream: Stream,
    mode: z.enum(['created', 'updated']),
    after: z.number().int().nonnegative(),
    /** Which page past `after` to read, when the ones before it listed nothing. */
    page: z.number().int().positive().optional(),
    until: z.iso.datetime(),
    since: z.iso.datetime().optional(),
    reactions: z.array(RecordRef).max(100).default([]),
    reactionPage: z.number().int().positive().default(1),
    /**
     * Whether a reactions request has succeeded in this walk, which proves the
     * Reactions add-on is installed: a 404 after that is about one record (it
     * was deleted, or moved out of reach, after its page was read), not about
     * the tenant.
     */
    reactionsServed: z.boolean().optional(),
    exhausted: z.boolean().default(false),
  })
  // Strict: `ocmgr ingest --cursor '<json>'` is a documented entry point, and a
  // misspelled key there would silently fall back to a default and rewalk.
  .strict();
export type VanillaCursor = z.infer<typeof VanillaCursor>;
type Ctx = ConnectorContext<VanillaConfig>;
const Id = z.number().int().nonnegative();
const DateValue = z
  .string()
  .refine((v) => filterInstant(v) !== undefined, 'Invalid provider timestamp');
// Keep millisecond spelling for existing reaction keys and zoneless joined_at
// observations. Activity timestamps themselves retain the source precision.
function providerInstant(at: string) {
  const instant = filterInstant(at);
  if (!instant) throw new Error('Invalid provider timestamp');
  return instant.at.toISOString();
}
// The exact joined_at spelling is part of the observation's dedupe key.
const hasZone = /Z\b|\b(?:UTC?|GMT|[ECMP][SD]T)\b|(?:\s|:\d\d(?:\.\d+)?)[+-]\d/i;
const fragmentDate = (at: string) => (hasZone.test(at) ? at : providerInstant(at));
const User = z.object({
  userID: Id,
  name: z.string().optional(),
  email: z.string().nullable().optional(),
  emailConfirmed: z.boolean().optional(),
  url: z.string().optional(),
  photoUrl: z.string().nullable().optional(),
  // A bad join date cannot establish a join, but the account can still be read.
  dateInserted: DateValue.optional().catch(undefined),
  dateUpdated: DateValue.nullable().optional(),
});
const Post = z.object({
  body: z.string().nullish(),
  discussionID: Id.optional(),
  commentID: Id.optional(),
  insertUserID: Id,
  insertUser: User.optional(),
  dateInserted: DateValue,
  dateUpdated: DateValue.nullable().optional(),
  categoryID: Id.optional(),
  parentCommentID: Id.optional(),
  parentRecordID: Id.optional(),
  parentRecordType: z.string().optional(),
  type: z.string().optional(),
  url: z.string().optional(),
});
const Reaction = z.object({
  recordID: Id,
  recordType: z.string(),
  userID: Id,
  tagID: Id,
  dateInserted: DateValue,
  user: User.optional(),
});
const ids = { users: 'userID', discussions: 'discussionID', comments: 'commentID' } as const;
const streams = ['users', 'discussions', 'comments'] as const;

// Bound provider payloads even when Content-Length is absent or misleading.
async function readJson(response: Response): Promise<unknown> {
  if (!response.body) throw new ConnectorRequestError('response', 'Vanilla returned invalid JSON');
  let text: string;
  try {
    text = await readTextBounded(response, { maxBytes: 8 * 1024 * 1024 });
  } catch (error) {
    if (error instanceof ResponseBodyLimitError)
      throw new Error('Vanilla response exceeds 8 MiB; reduce pageSize and restart.');
    throw new ConnectorRequestError('network', 'Vanilla response stream failed');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ConnectorRequestError('response', 'Vanilla returned invalid JSON');
  }
}
function parseWebhook(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new Error('Vanilla webhook returned invalid JSON');
  }
}

/**
 * Statuses that mean "this tenant does not have the Reactions add-on", as
 * opposed to "this request failed". A missing add-on is a permanent property of
 * the install, so retrying it forever is the one thing that must not happen.
 */
const REACTIONS_UNAVAILABLE = new Set([403, 404, 501]);
/** `page:i?` on `GET /{discussions,comments}/{id}/reactions` has `maximum: 100`. */
const REACTION_PAGE_LIMIT = 100;
// Allow long stretches of hidden rows, but bound a source that always promises more.
const EMPTY_PAGE_LIMIT = 1_000;

export class VanillaApiError extends Error {
  constructor(readonly status: number) {
    super(`Vanilla API request failed (${status}); verify access and enabled add-ons.`);
  }
}
export interface VanillaOptions {
  fetch?: typeof fetch;
  now?: () => number;
}
function safeUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const u = new URL(value);
    return ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password
      ? u.toString()
      : undefined;
  } catch {
    return undefined;
  }
}
/**
 * The tolerant reader for one identity row.
 *
 * Returns `null` — never throws — for a row Vanilla will keep returning and
 * this connector will never be able to use: a GDPR-erased account whose `name`
 * comes back `null`, a purged author, a `dateUpdated` the provider writes in a
 * format its own OpenAPI reference does not describe. Throwing on one would
 * strand its page *and every page after it*, because the cursor only advances
 * on a page that returns.
 * Callers count a `null` into `stats.skipped` and carry a warning instead.
 *
 * `userID <= 0` is different and stays an empty array: it is Vanilla's guest
 * and system pseudo-user, a row with nothing to say rather than a broken one.
 */
function userFragments(ctx: Ctx, input: unknown): IdentityFragment[] | null {
  const parsed = User.safeParse(input);
  if (!parsed.success) return null;
  const user = parsed.data;
  if (user.userID <= 0) return [];
  const observedAt = user.dateUpdated ? fragmentDate(user.dateUpdated) : ctx.now();
  const values: [IdentityFragment['field'], string | null | undefined, boolean?][] = [
    // `name` is Vanilla's *login*, and there is no display name beside it in
    // the v2 user resource. Emitting it as both `handle` and `name` would assert
    // a display name the source never supplies and give the scorer two
    // agreeing signals where the source gives one fact.
    ['handle', user.name],
    // One rule with the engine's loader, which re-applies it to sightings
    // recorded before an operator withdraws trust.
    [
      'email',
      user.email,
      connectionTrustsEmailVerification('vanilla', ctx.config) && user.emailConfirmed === true,
    ],
    ['profile_url', safeUrl(user.url) ?? `${ctx.config.baseUrl}/profile/${user.userID}`],
    ['avatar_url', safeUrl(user.photoUrl ?? undefined)],
    ['joined_at', user.dateInserted && fragmentDate(user.dateInserted)],
  ];
  return values.flatMap(([field, value, verified]) =>
    value
      ? [
          {
            source: 'vanilla' as const,
            connectionId: ctx.connectionId,
            externalId: String(user.userID),
            field,
            value,
            verified: verified ?? false,
            observedAt,
            ingestRunId: ctx.ingestRunId,
          },
        ]
      : [],
  );
}
function event(
  ctx: Ctx,
  externalId: string,
  actor: number,
  type: string,
  at: string,
  payload: Record<string, unknown>,
  ref?: string,
  body?: string | null,
): ActivityEvent {
  return {
    source: 'vanilla',
    connectionId: ctx.connectionId,
    externalId,
    identityExternalId: String(actor),
    type,
    occurredAt: preciseIsoTimestamp(at),
    ...transientHtmlBody(body),
    payload,
    ...(safeUrl(ref) ? { ref: safeUrl(ref) } : {}),
    ingestRunId: ctx.ingestRunId,
  };
}
/** The expanded-author guard, kept separate so the webhook path can still refuse. */
export function expandedAuthorMatches(post: z.infer<typeof Post>): boolean {
  return !post.insertUser || post.insertUser.userID === post.insertUserID;
}
function postPage(ctx: Ctx, stream: 'discussions' | 'comments', rows: unknown[]) {
  const fragments: IdentityFragment[] = [],
    activities: ActivityEvent[] = [],
    records: z.infer<typeof RecordRef>[] = [];
  let skipped = 0;
  for (const input of rows) {
    const parsed = Post.safeParse(input);
    // An erased author, a record with no ID, an expanded `insertUser` the
    // provider left behind pointing at a purged account: one row's problem, and
    // it must not take the other 99 on the page — or the pages behind it.
    if (!parsed.success) {
      skipped++;
      continue;
    }
    const post = parsed.data,
      id = post[ids[stream]];
    if (!id || !expandedAuthorMatches(post)) {
      skipped++;
      continue;
    }
    if (post.insertUser) {
      const author = userFragments(ctx, post.insertUser);
      if (author === null) skipped++;
      else fragments.push(...author);
    }
    if (post.insertUserID <= 0) continue;
    const record = stream === 'discussions' ? 'discussion' : 'comment';
    const ref = safeUrl(post.url) ?? `${ctx.config.baseUrl}/${record}/${id}`;
    const discussionId =
      stream === 'discussions'
        ? String(id)
        : post.discussionID
          ? String(post.discussionID)
          : post.parentRecordType?.toLowerCase() === 'discussion' && post.parentRecordID
            ? String(post.parentRecordID)
            : undefined;
    const payload = {
      recordId: String(id),
      ...(discussionId ? { discussionId } : {}),
      ...(post.categoryID === undefined ? {} : { categoryId: String(post.categoryID) }),
      ...(post.discussionID && stream === 'comments'
        ? { parentExternalId: `discussion:${post.discussionID}` }
        : {}),
      ...(stream === 'comments' && post.parentRecordID && post.parentRecordType
        ? { parentExternalId: `${post.parentRecordType.toLowerCase()}:${post.parentRecordID}` }
        : {}),
      ...(post.parentCommentID ? { parentExternalId: `comment:${post.parentCommentID}` } : {}),
      ...(post.type ? { contentType: post.type } : {}),
    };
    activities.push(
      event(
        ctx,
        `${record}:${id}`,
        post.insertUserID,
        `vanilla.${record}.created`,
        post.dateInserted,
        payload,
        ref,
        post.body,
      ),
    );
    records.push({
      stream,
      id,
      author: post.insertUserID,
      ref,
      ...(discussionId ? { discussionId } : {}),
    });
  }
  return { fragments, activities, records, skipped };
}
export function verifyVanillaWebhook(ctx: Ctx, req: WebhookRequest): void {
  if (req.method !== 'POST') throw new Error('Vanilla webhook requires POST');
  const secret = ctx.credentials.webhookSecret;
  const signature =
    Object.entries(req.headers).find(([key]) => key.toLowerCase() === 'x-vanilla-signature')?.[1] ??
    '';
  if (!secret || !/^sha1=[a-f0-9]{40}$/i.test(signature))
    throw new Error('Invalid Vanilla signature');
  const expected = createHmac('sha1', secret).update(req.rawBody).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(5), 'hex')))
    throw new Error('Invalid Vanilla signature');
}

/**
 * The signature authenticates the body, never X-Vanilla-Event.
 *
 * One subject per delivery. A comment may carry its parent discussion — flat
 * (`commentID` beside `discussionID`) or nested (a `comment` object beside a
 * `discussion` object) — and the comment is then the subject,
 * provided the comment itself names that discussion as its parent. Any other
 * pair (a user and a post, two unrelated posts) is ambiguous and refused.
 *
 * The nested shape is inferred rather than captured: Vanilla's webhook
 * article documents events, headers and signing but no body, and no real
 * delivery has been recorded here. `test/fixtures/webhook-comment-with-discussion.json`
 * pins the shape this accepts.
 */
function webhookRecord(body: Record<string, unknown>): {
  type: 'user' | 'discussion' | 'comment';
  id: number;
} {
  const candidates: { type: 'user' | 'discussion' | 'comment'; id: number }[] = [];
  let commentParent: number | undefined;
  for (const type of ['user', 'discussion', 'comment'] as const) {
    if (Object.hasOwn(body, type)) {
      const record = z.record(z.string(), z.unknown()).parse(body[type]);
      candidates.push({ type, id: Id.parse(record[`${type}ID`]) });
      // A parent is only a parent when it is an id. A nested comment whose
      // discussionID fails `Id` validation names none and remains a single
      // subject; beside a discussion it is two subjects.
      if (type === 'comment') {
        const parent = Id.safeParse(record.discussionID);
        if (parent.success) commentParent = parent.data;
      }
    }
    // A flat comment may include discussionID as its parent (the API Post
    // schema above has both). It is not a second subject in that shape.
    if (
      type === 'discussion' &&
      Object.hasOwn(body, 'commentID') &&
      Object.hasOwn(body, 'discussionID')
    ) {
      Id.parse(body.discussionID);
      continue;
    }
    if (Object.hasOwn(body, `${type}ID`))
      candidates.push({ type, id: Id.parse(body[`${type}ID`]) });
  }
  // A nested comment with its nested parent discussion: the comment is the subject.
  if (
    candidates.length === 2 &&
    candidates[0]?.type === 'discussion' &&
    candidates[1]?.type === 'comment' &&
    commentParent !== undefined &&
    commentParent === candidates[0].id
  )
    return candidates[1];
  if (candidates.length !== 1)
    throw new Error('Vanilla webhook must identify exactly one signed source record');
  return candidates[0] as { type: 'user' | 'discussion' | 'comment'; id: number };
}

/**
 * Canonical hydration statuses that mean the record is gone: 404, and 410
 * Gone. A 401 or 403 is a credential or permission problem —
 * a token that lost access, not a deleted record — and stays a retryable
 * failure, as does anything else.
 */
const ABSENT_STATUSES = new Set([404, 410]);

export function createVanillaConnector(
  options: VanillaOptions = {},
): Connector<VanillaConfig, VanillaCursor> {
  const fetcher = options.fetch ?? policyFetch;
  const clock = options.now ?? Date.now;
  const get = async (ctx: Ctx, path: string, params: Record<string, string> = {}) =>
    (await read(ctx, path, params)).body;
  /**
   * One page of a list, and whether another follows. Vanilla removes the rows
   * this token may not see after it has cut the page, so a page can be short or
   * empty with more behind it. The `next` link says so, not the row count
   * (https://success.vanillaforums.com/kb/articles/40). A full page with no
   * link, as a proxy that drops the header would return, is followed too.
   */
  async function getPage(ctx: Ctx, path: string, params: Record<string, string>) {
    const { body, headers } = await read(ctx, path, params);
    const rows = z.array(z.record(z.string(), z.unknown())).parse(body);
    const more =
      rows.length >= Number(params.limit) ||
      headers.has('paging-next') ||
      /;\s*rel="?next\b/i.test(headers.get('link') ?? '');
    return { rows, more };
  }
  async function read(ctx: Ctx, path: string, params: Record<string, string>) {
    if (!ctx.credentials.apiToken) throw new Error('Vanilla requires apiToken');
    const url = new URL(`${ctx.config.baseUrl}/api/v2/${path}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const response = await fetcher(url, {
      headers: { authorization: `Bearer ${ctx.credentials.apiToken}`, accept: 'application/json' },
      redirect: 'error',
      signal: ctx.signal
        ? AbortSignal.any([ctx.signal, AbortSignal.timeout(30000)])
        : AbortSignal.timeout(30000),
    });
    if (response.status === 429 || response.status === 503) {
      const raw = response.headers.get('retry-after'),
        numeric = Number(raw);
      const seconds =
        raw && Number.isFinite(numeric)
          ? numeric
          : raw
            ? Math.ceil((Date.parse(raw) - clock()) / 1000)
            : 60;
      void response.body?.cancel().catch(() => undefined);
      throw new ConnectorRateLimitError(
        Math.min(86400, Math.max(1, Number.isFinite(seconds) ? seconds : 60)),
        response.status === 503,
      );
    }
    if (!response.ok) throw new VanillaApiError(response.status);
    return { body: await readJson(response), headers: response.headers };
  }
  return {
    name: 'vanilla',
    source: 'vanilla',
    durableState: true,
    polling: {
      intervalMinutes: 15,
      defaultEnabled: true,
      // A cycle reads since its last checkpoint; the periodic full sync
      // (`fullSyncHours`) re-reads everything and is labelled a poll.
      walk: 'incremental',
    },
    // Scope keys must exist in Vanilla's config for the identity guard to work.
    identityScopeKeys: ['baseUrl'],
    // `prepareConnectionWebhook` gates the webhook-URL endpoint on the pair
    // `verifyWebhook && webhookSecretKey` (`packages/engine/src/hookdeck.ts`),
    // so omitting the secret key would return `status: 'unsupported'` when
    // an operator requests the destination URL required by setup.
    webhookSecretKey: 'webhookSecret',
    configSchema: VanillaConfig,
    cursorSchema: VanillaCursor,
    setup: {
      inputs: [
        { name: 'baseUrl', label: 'Community URL', kind: 'url', required: true },
        {
          name: 'apiToken',
          label: 'Personal access token',
          kind: 'secret',
          required: true,
          env: 'VANILLA_API_TOKEN',
        },
        {
          name: 'webhookSecret',
          label: 'Webhook secret',
          kind: 'secret',
          required: false,
          env: 'VANILLA_WEBHOOK_SECRET',
        },
        {
          name: 'trustEmailConfirmed',
          label: 'Treat confirmed emails as verified',
          kind: 'boolean',
          required: false,
          description:
            'Off by default. Vanilla marks every address confirmed unless the forum requires email confirmation at registration; enable only if it always has.',
        },
      ],
      humanSteps: [
        {
          human_url: '<base>/profile/tokens',
          what_to_say:
            'Create a dedicated service-account personal access token with permission to read users, discussions, comments and reactions. Enter it in Personal access token.',
        },
        {
          human_url: '<base>/settings/webhooks',
          what_to_say:
            'Enable the Webhooks add-on with Vanilla Support. Set the delivery URL to <ocmgr>/webhooks/vanilla/<connectionId>, subscribe to user, discussion and comment events, and enter the signing secret in Webhook secret. Added/updated records are hydrated from the API; deletion notifications are logged without erasing existing graph history. Private and internal profile fields are unnecessary.',
        },
      ],
      verify: {
        description: 'Checks the token and read access to users, discussions and comments.',
      },
    },
    async verify(ctx) {
      try {
        await get(ctx, 'users/me');
        for (const stream of streams) await get(ctx, stream, { limit: '1' });
      } catch (error) {
        if (error instanceof ConnectorRateLimitError && ctx.deferRateLimits) throw error;
        return { ok: false, message: verificationFailure('vanilla', error), details: {} };
      }
      return {
        ok: true,
        message: 'Vanilla token and core read access verified.',
        details: {
          capabilities: ['users', 'discussions', 'comments'],
          parityValidated: false,
          trustEmailConfirmed: ctx.config.trustEmailConfirmed,
          warnings: [
            'Reaction history requires the Reactions add-on. Deleted records cannot be reconstructed by polling.',
          ],
        },
      };
    },
    async discover(ctx) {
      const categories: { id: string; name: string }[] = [];
      for (let page = 1; page <= 100; page++) {
        const listed = await getPage(ctx, 'categories', {
          outputFormat: 'flat',
          page: String(page),
          limit: '100',
        });
        const rows = z.array(z.object({ categoryID: Id, name: z.string() })).parse(listed.rows);
        categories.push(...rows.map((row) => ({ id: String(row.categoryID), name: row.name })));
        if (!listed.more)
          return { targets: categories.map((row) => ({ ...row, kind: 'category' })) };
      }
      throw new Error('Vanilla category discovery exceeded 10000 records');
    },
    async backfill(ctx, rawCursor) {
      const saved = z.iso
        .datetime()
        .safeParse(
          ctx.pieceStore?.['vanilla:scope'] === scopeKey(ctx)
            ? ctx.pieceStore?.['vanilla:since']
            : undefined,
        );
      const lastFull = z.iso.datetime().safeParse(ctx.pieceStore?.['vanilla:lastFull']);
      const fullDue =
        !lastFull.success ||
        Date.parse(ctx.now()) - Date.parse(lastFull.data) >= ctx.config.fullSyncHours * 3600000;
      // Re-parsed rather than trusted, as bevy does: `backfill.ts` parses first
      // in-engine, but this is also a directly callable function and a cursor
      // that arrives another way must not be believed.
      const cursor = rawCursor
        ? VanillaCursor.parse(rawCursor)
        : VanillaCursor.parse({
            version: 1,
            scope: scopeKey(ctx),
            stream: 'users',
            mode: 'created',
            after: 0,
            until: ctx.now(),
            ...(saved.success && !fullDue
              ? { since: new Date(Date.parse(saved.data) - 300000).toISOString() }
              : {}),
          });
      if (cursor.scope !== scopeKey(ctx))
        throw new ConnectorCheckpointError(
          'Vanilla cursor configuration changed; restart with a null cursor.',
        );
      const page: BackfillPage<VanillaCursor> = {
        fragments: [],
        activities: [],
        nextCursor: null,
        stats: {},
      };
      // Rows Vanilla returned that this connector cannot use: an erased account,
      // an author purged out from under a post, a timestamp in a shape the
      // provider's own reference does not describe. Counted and reported rather
      // than thrown, so a short import is visible in the run log
      // instead of looking complete — and so it does not park the cursor.
      let skipped = 0;
      const next = { ...cursor };
      if (cursor.reactions.length && !ctx.config.reactions)
        throw new ConnectorCheckpointError(
          'Vanilla checkpoint selects disabled reactions; restart with a null cursor.',
        );
      if (cursor.reactions.length) {
        const target = cursor.reactions[0];
        if (!target) throw new Error('Missing reaction target');
        let raw: Record<string, unknown>[];
        let more: boolean;
        try {
          // No `type`: it filters to one reaction's URL code, and an empty
          // one is kept as `''` by Vanilla's schema (a string field is never
          // coerced to null), so `ReactionModel::getRecordReactions` would
          // match no reaction type and silently return `[]` for every record.
          ({ rows: raw, more } = await getPage(ctx, `${target.stream}/${target.id}/reactions`, {
            page: String(cursor.reactionPage),
            limit: String(ctx.config.pageSize),
          }));
        } catch (error) {
          // A tenant with no Reactions add-on — the case `verify()` itself warns
          // about — answers every one of these with a 404, and `config.reactions`
          // defaults to `true`. Throwing would park the cursor on a reaction
          // queue that every retry 404s, permanently blocking the comments
          // stream behind it. Drop the queue with a warning to keep walking.
          if (!(error instanceof VanillaApiError) || !REACTIONS_UNAVAILABLE.has(error.status))
            throw error;
          // The add-on has answered before, so this refusal is about the one
          // record — a spam discussion a moderator deleted between its page
          // and this request is the ordinary case. Dropping the whole queue
          // would lose up to 99 other records' reactions until the next full
          // sync and wrongly blame a missing add-on.
          if (cursor.reactionsServed || cursor.reactionPage > 1) {
            page.warnings = [
              `Vanilla returned ${error.status} for the reactions of ${target.stream.slice(0, -1)} ${target.id}; it was deleted or is no longer visible, so it was skipped.`,
            ];
            page.stats.skippedReactionTargets = 1;
            return {
              ...page,
              nextCursor: {
                ...cursor,
                reactions: cursor.reactions.slice(1),
                reactionPage: 1,
                reactionIds: [],
              },
            };
          }
          page.warnings = [
            `Vanilla returned ${error.status} for reactions; the Reactions add-on looks unavailable on this tenant, so ${cursor.reactions.length} queued record(s) were skipped and the walk continued. Set reactions: false on the connection to stop asking.`,
          ];
          page.stats.skippedReactionTargets = cursor.reactions.length;
          return {
            ...page,
            nextCursor: { ...cursor, reactions: [], reactionPage: 1, reactionIds: [] },
          };
        }
        // Row by row, not `z.array(Reaction).parse`: one unreadable reaction
        // would otherwise discard the page and park the checkpoint on it.
        const rows = raw.flatMap((row) => Reaction.safeParse(row).data ?? []);
        skipped += raw.length - rows.length;
        page.stats.records = raw.length;
        const reactionKey = (r: z.infer<typeof Reaction>) =>
          `${r.recordType.toLowerCase()}:${r.recordID}:${r.userID}:${r.tagID}`;
        // Older checkpoints kept the spelling returned by the provider.
        const previousIds = new Set(cursor.reactionIds.map((id) => id.toLowerCase()));
        const reactionIds = rows.map(reactionKey);
        // `getRecordReactions` pages `UserTag` by `DateInserted desc` with an
        // offset, so a reaction added between two page requests pushes the
        // previous page's last row onto this one — and the shift persists, so
        // refusing it would fail every retry and park the walk on this record
        // and every discussion behind it. Drop rows read on the previous page.
        // On a record whose reactions filled the last page exactly,
        // the next page is *only* shifted rows: that is still a live insert, not
        // a source ignoring `page`, which would repeat the whole previous page.
        const overlap = reactionIds.filter((id) => previousIds.has(id));
        if (
          raw.length > ctx.config.pageSize ||
          new Set(reactionIds).size !== reactionIds.length ||
          (overlap.length > 0 &&
            overlap.length === reactionIds.length &&
            reactionIds.length === cursor.reactionIds.length)
        )
          throw new Error(
            'Vanilla reaction pagination overlapped; restart with a null cursor and reconcile changing reaction history.',
          );
        next.reactionIds = reactionIds;
        next.reactionsServed = true;
        if (overlap.length)
          page.warnings = [
            `Vanilla moved ${overlap.length} reaction(s) on ${target.stream.slice(0, -1)} ${target.id} onto this page from the previous one (newest-first order changed during the walk); they were not read twice.`,
          ];
        for (const reaction of rows.filter((r) => !previousIds.has(reactionKey(r)))) {
          // Vanilla echoes the stored `UserTag.RecordType`, which is
          // `Discussion` or `Comment`; its own reaction events lower-case it.
          // Compare without case to avoid rejecting the matching target
          // and parking the walk on it.
          if (
            reaction.recordID !== target.id ||
            reaction.recordType.toLowerCase() !==
              (target.stream === 'discussions' ? 'discussion' : 'comment')
          )
            throw new Error('Vanilla reaction returned a different target');
          if (reaction.user && reaction.user.userID !== reaction.userID)
            throw new Error('Vanilla reaction returned a different actor');
          if (reaction.user) {
            const actor = userFragments(ctx, reaction.user);
            if (actor === null) skipped++;
            else page.fragments.push(...actor);
          }
          if (reaction.userID <= 0) continue;
          const record = target.stream === 'discussions' ? 'discussion' : 'comment';
          // Reactions have no id. Normalise the time so spelling changes don't duplicate them.
          const prefix = `reaction:${record}:${target.id}:${reaction.userID}:${reaction.tagID}:`;
          const reactedAt = providerInstant(reaction.dateInserted);
          const activity = event(
            ctx,
            prefix + reactedAt,
            reaction.userID,
            'vanilla.reaction.added',
            reaction.dateInserted,
            {
              parentExternalId: `${record}:${target.id}`,
              ...(target.discussionId ? { discussionId: target.discussionId } : {}),
              reactionTypeId: String(reaction.tagID),
              ...(reaction.userID !== target.author
                ? { targetIdentityExternalId: String(target.author) }
                : {}),
            },
            target.ref,
          );
          // Earlier walks read zoneless dates in the worker's local zone.
          // Date never read some valid offsets (such as +00), so those have no legacy alias.
          if (Number.isFinite(Date.parse(reaction.dateInserted))) {
            const previous = new Date(reaction.dateInserted).toISOString();
            if (previous !== reactedAt) activity.previousExternalIds = [prefix + previous];
          }
          page.activities.push(activity);
        }
        // `raw`, not `rows`: a skipped reaction must not make a full page look
        // short and silently abandon the rest of this record's reactions.
        // The reactions endpoints refuse `page` above 100, so a record with
        // more reactions than 100 full pages cannot be read further; it is
        // said out loud and the walk moves on instead of failing the run on
        // a 4xx every retry repeats.
        const capped = more && cursor.reactionPage >= REACTION_PAGE_LIMIT;
        if (capped)
          page.warnings = [
            ...(page.warnings ?? []),
            `Vanilla serves at most ${REACTION_PAGE_LIMIT} pages of reactions per record; ${target.stream.slice(0, -1)} ${target.id} has more, and only the newest were read.`,
          ];
        if (more && !capped) next.reactionPage++;
        else {
          next.reactions = cursor.reactions.slice(1);
          next.reactionPage = 1;
          next.reactionIds = [];
        }
      } else if (!cursor.exhausted) {
        const key = ids[cursor.stream];
        const params: Record<string, string> = {
          limit: String(ctx.config.pageSize),
          sort: key,
          [key]: `>${cursor.after}`,
        };
        const dateKey = cursor.mode === 'created' ? 'dateInserted' : 'dateUpdated';
        params[dateKey] = cursor.since ? `[${cursor.since},${cursor.until}]` : `<=${cursor.until}`;
        if (cursor.stream !== 'users') params.expand = 'insertUser';
        if (cursor.stream === 'discussions') params.pinOrder = 'mixed';
        if (cursor.page) params.page = String(cursor.page);
        const { rows, more } = await getPage(ctx, cursor.stream, params);
        if (rows.length > ctx.config.pageSize)
          throw new Error('Vanilla response exceeded the requested page size');
        page.stats.records = rows.length;
        let last = cursor.after;
        let ordered = 0;
        for (const row of rows) {
          // The keyset key itself. A row without a usable one cannot advance the
          // cursor, so it is skipped here as well as by the parsers below; the
          // increasing-ID check stays a throw, because out-of-order pages are a
          // pagination fault that skipping a row would hide.
          const id = Id.safeParse(row[key]);
          if (!id.success) continue;
          if (id.data <= last) throw new Error('Vanilla did not return increasing primary IDs');
          last = id.data;
          ordered++;
        }
        // A full page of rows that all lack the sort key cannot move `after`,
        // and silently returning the same cursor would replay it forever. Say so.
        if (!ordered && rows.length >= ctx.config.pageSize)
          throw new Error(
            `Vanilla returned a full ${cursor.stream} page with no usable ${key}; the cursor cannot advance. Restart with a null cursor and reconcile with the provider.`,
          );
        if (cursor.stream === 'users') {
          for (const row of rows) {
            const parsed = User.safeParse(row);
            const fragments = userFragments(ctx, row);
            if (!parsed.success || fragments === null) {
              skipped++;
              continue;
            }
            page.fragments.push(...fragments);
            const user = parsed.data;
            if (row.dateInserted != null && !user.dateInserted)
              page.stats.invalidJoinDates = (page.stats.invalidJoinDates ?? 0) + 1;
            if (user.userID > 0 && user.dateInserted)
              page.activities.push(
                event(
                  ctx,
                  `user:${user.userID}:joined`,
                  user.userID,
                  'vanilla.member.joined',
                  user.dateInserted,
                  {},
                ),
              );
          }
        } else {
          const mapped = postPage(ctx, cursor.stream, rows);
          page.fragments.push(...mapped.fragments);
          page.activities.push(...mapped.activities);
          skipped += mapped.skipped;
          if (ctx.config.reactions) next.reactions = mapped.records;
        }
        // A page that listed nothing leaves `after` where it was, so the one
        // behind it is asked for by number.
        delete next.page;
        if (more && !ordered) {
          if ((cursor.page ?? 1) >= EMPTY_PAGE_LIMIT)
            throw new Error(
              `Vanilla returned ${EMPTY_PAGE_LIMIT} ${cursor.stream} pages without advancing ${key}.`,
            );
          next.page = (cursor.page ?? 1) + 1;
        }
        next.after = last;
        next.exhausted = !more;
      }
      if (skipped) {
        page.stats.skipped = skipped;
        page.warnings = [
          ...(page.warnings ?? []),
          `Vanilla returned ${skipped} record(s) with no usable identity or timestamp; they were skipped.`,
        ];
      }
      if (next.exhausted && !next.reactions.length) {
        if (next.since && next.mode === 'created') {
          next.mode = 'updated';
          next.after = 0;
          next.exhausted = false;
        } else {
          const following = streams[streams.indexOf(next.stream) + 1];
          if (following) {
            next.stream = following;
            next.mode = 'created';
            next.after = 0;
            next.exhausted = false;
          } else {
            page.pieceStore = {
              ...ctx.pieceStore,
              'vanilla:since': cursor.until,
              'vanilla:scope': cursor.scope,
              ...(!cursor.since ? { 'vanilla:lastFull': cursor.until } : {}),
            };
            return page;
          }
        }
      }
      page.nextCursor = next;
      return page;
    },
    verifyWebhook: verifyVanillaWebhook,
    async handleWebhook(ctx, req) {
      if (!ctx.webhookVerified) verifyVanillaWebhook(ctx, req);
      const body = z.record(z.string(), z.unknown()).parse(parseWebhook(req.rawBody));
      const { type, id } = webhookRecord(body);
      const providerEventId = createHash('sha256').update(req.rawBody).digest('hex');
      // A forged delete header must not suppress a real update. The current
      // authenticated API record decides whether anything remains to hydrate.
      const stream = type === 'user' ? 'users' : type === 'discussion' ? 'discussions' : 'comments';
      let canonical: unknown;
      try {
        canonical = await get(
          ctx,
          `${stream}/${id}`,
          type === 'user' ? {} : { expand: 'insertUser' },
        );
      } catch (error) {
        if (!(error instanceof VanillaApiError) || !ABSENT_STATUSES.has(error.status)) throw error;
        ctx.log?.('Vanilla source record is absent; retained existing graph history.', {
          recordType: type,
          recordId: id,
          warning: 'source_record_absent',
        });
        return { fragments: [], activities: [], providerEventId };
      }
      // Hydrate current API records, never infer a webhook's actor or timestamp.
      if (type === 'user') {
        const user = User.parse(canonical);
        if (user.userID !== id) throw new Error('Vanilla user hydration returned a different ID');
        return {
          // A single named record, not a page: the delivery is retryable on its
          // own and nothing is stranded behind it, so an unreadable hydration
          // stays an error rather than an empty success.
          fragments: userFragments(ctx, user) ?? [],
          activities: [],
          providerEventId,
        };
      }
      if (type === 'discussion' || type === 'comment') {
        const stream = type === 'discussion' ? 'discussions' : 'comments';
        const post = Post.parse(canonical);
        if (post[ids[stream]] !== id)
          throw new Error('Vanilla post hydration returned a different ID');
        // One delivery, one record: a canonical hydration whose expanded author
        // contradicts its own `insertUserID` is a provider fault worth refusing,
        // where the same row inside a backfill page is merely skipped.
        if (!expandedAuthorMatches(post))
          throw new Error('Vanilla expanded author ID does not match the post');
        const mapped = postPage(ctx, stream, [post]);
        return { fragments: mapped.fragments, activities: mapped.activities, providerEventId };
      }
      throw new Error('Unsupported Vanilla webhook event; keep receipt for review and replay.');
    },
  };
}
export const vanillaConnector = createVanillaConnector();
