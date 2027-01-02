import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import {
  readBounded,
  requestSignal,
  retryAfter,
  retryDecision,
  transientHtmlBody,
} from '@ocmgr/connector-http';
import {
  type ActivityEvent,
  type BackfillPage,
  type Connector,
  ConnectorCheckpointError,
  type ConnectorContext,
  ConnectorRateLimitError,
  ConnectorSetupError,
  flarumSetupMessage,
  FLARUM_SETUP_MESSAGES as guidance,
  type IdentityFragment,
  providerText,
  providerTimestamp,
  stripTrailingCharacters,
  FLARUM_SUPPORTED_BETA as testedBeta,
  transientBody,
} from '@ocmgr/core';
import { policyFetch } from '@ocmgr/egress';
import { z } from 'zod';

const id = z.string().regex(/^[1-9]\d*$/);
const FlarumFamily = z.enum(['1.8', '2.x']);
// Preserve legacy values verbatim. Both identity scope and saved cursors include the version.
const FlarumVersion = z.enum([...FlarumFamily.options, '2.0', '2.1']);

function parseRelease(
  raw: unknown,
): { version: z.infer<typeof FlarumFamily>; reported: string } | undefined {
  if (raw == null) return;
  if (typeof raw !== 'string' || raw.length > 500) throw new Error(guidance.unsupported);
  const value = raw.trim();
  if (!value) return;

  // Strip only valid build metadata. Never include provider-defined text in verification details.
  const reported = value.replace(/\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/, '');
  if (/^1\.8\.(?:0|[1-9]\d*)$/.test(reported)) return { version: '1.8', reported };
  if (/^2\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:beta|rc)\.(?:0|[1-9]\d*))?$/.test(reported))
    return { version: '2.x', reported };
  throw new Error(guidance.unsupported);
}

export const FlarumConfig = z
  .object({
    connector: z.literal('flarum').optional(),
    baseUrl: z
      .string()
      .url()
      .refine((value) => {
        if (!URL.canParse(value)) return false;
        const url = new URL(value);
        return (
          url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
        );
      }, 'Use an HTTPS forum root without credentials, query or fragment')
      .transform((value) => stripTrailingCharacters(new URL(value).toString(), '/')),
    version: FlarumVersion,
    userId: id,
    authMode: z.enum(['api-key', 'access-token']).default('api-key'),
    pageSize: z.number().int().min(1).max(50).default(50),
    // Core's `connectorPollingEnabled` gates the scheduled run by reading
    // `config.enabled` against `polling.defaultEnabled` (false here).
    // The setup label — daily full reconciliation — matches
    // `polling: { intervalMinutes: 1440 }`.
    enabled: z.boolean().default(false),
  })
  .strict();
export type FlarumConfig = z.infer<typeof FlarumConfig>;
// Strict for the same reason the cursor itself is: `ocmgr ingest --cursor '<json>'`
// is a documented entry point, and a misspelled key inside a parent would fall
// back to a default and silently rewalk.
const Parent = z
  .object({ id, author: id.optional(), title: z.string().max(500).optional() })
  .strict()
  // Accept older checkpoints. A resumed walk needs only the discussion id.
  .transform(({ id }) => ({ id }));
export const FlarumCursor = z
  .object({
    scope: z.string(),
    stream: z.enum(['users', 'discussions', 'posts']),
    offset: z.number().int().nonnegative().max(1_000_000_000),
    parents: z.array(Parent).max(100).default([]),
    discussionOffset: z.number().int().nonnegative().max(1_000_000_000).nullable().default(null),
    previousPage: z.string().optional(),
    discussionPage: z.string().optional(),
    previousIds: z.array(id).max(100).default([]),
    previousBoundaryAt: z.string().optional(),
    discussionIds: z.array(id).max(100).default([]),
    discussionBoundaryAt: z.string().optional(),
    /**
     * The discussion list is read through an always-true `filter[created]`.
     * With no active filter, flarum/tags (bundled, on by default) drops every
     * discussion in a tag marked "hide from All Discussions" from the list —
     * and with them all of their replies — whatever the actor may see. Carried
     * on the cursor, because a walk begun on the unfiltered (shorter) list
     * must finish on it: the offsets of the two lists do not line up.
     */
    allDiscussions: z.literal(true).optional(),
  })
  // Strict: `ocmgr ingest --cursor '<json>'` is a documented entry point, and a
  // misspelled key there would silently fall back to a default and rewalk.
  .strict();
export type FlarumCursor = z.infer<typeof FlarumCursor>;
const Resource = z.object({
  type: z.string(),
  id: z.string(),
  attributes: z.record(z.string(), z.unknown()).default({}),
  relationships: z.record(z.string(), z.object({ data: z.unknown().optional() })).default({}),
});
type Resource = z.infer<typeof Resource>;
const Document = z.object({
  data: z.union([Resource, z.array(Resource)]),
  included: z.array(Resource).default([]),
  // Flarum 2.0 serialises an empty PHP links array as [], including an empty
  // forum's discussion list. Accept only that empty form, not arbitrary arrays.
  links: z
    .union([
      z.object({ next: z.string().nullable().optional() }),
      z.tuple([]).transform(() => ({}) as { next?: string | null }),
    ])
    .default({}),
});
type Doc = z.infer<typeof Document>;
type Ctx = ConnectorContext<FlarumConfig>;
type RequestCtx = Pick<Ctx, 'credentials' | 'signal' | 'deferRateLimits' | 'now'> & {
  config: Pick<FlarumConfig, 'baseUrl' | 'authMode'> & { userId?: string | undefined };
};
export interface FlarumOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}
const timestamp = (value: unknown) => providerTimestamp(value, 'iso');
const text = (v: unknown, max = 500) => providerText(v, max);
function related(row: Resource, name: string, type: string): string | undefined {
  const value = row.relationships[name]?.data;
  const parsed = z.object({ type: z.literal(type), id }).safeParse(value);
  return parsed.success ? parsed.data.id : undefined;
}
/**
 * FoF Byobu private discussions are Flarum's personal messages. Byobu hides
 * them from listings through a mutator that returns early when any filter is
 * active. The filtered walk sends `filter[created]` (to include hidden-tag
 * discussions), so every private discussion the API user can see comes back.
 * The connector decides for itself: flagged private, or addressed to any user or
 * group, and it is never a parent — its subject, its replies and their bodies
 * are not read.
 */
function isPrivateDiscussion(row: Resource): boolean {
  if (row.attributes.isPrivateDiscussion === true) return true;
  return ['recipientUsers', 'recipientGroups'].some((name) => {
    const data = row.relationships[name]?.data;
    return Array.isArray(data) ? data.length > 0 : data !== undefined && data !== null;
  });
}
/** Flarum 2.0.2 can serialise isHidden as null while hiddenAt is populated. */
function isHidden(row: Resource): boolean {
  return row.attributes.isHidden === true || row.attributes.hiddenAt != null;
}
function excludedDiscussion(row: Resource): boolean {
  return isHidden(row) || row.attributes.isApproved === false || isPrivateDiscussion(row);
}

class FlarumHttpError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
  ) {
    super(`Flarum API returned HTTP ${status}; verify account permissions`);
  }
}
function setupFailure(error: unknown): string {
  if (error instanceof ConnectorRateLimitError) return guidance.unavailable;
  if (error instanceof FlarumHttpError) {
    if (error.status === 401) return guidance.unauthorized;
    if (error.status === 403) return error.path === 'users' ? guidance.users : guidance.forbidden;
    if (error.status === 404) return guidance.notFound;
    if (error.status >= 500) return guidance.unavailable;
  }
  return (error instanceof Error && flarumSetupMessage(error.message)) || guidance.unknown;
}

/**
 * A URL the source supplied, or `undefined`. HTTPS only, to match the rule
 * `baseUrl` is held to, even though these URLs are stored rather than fetched.
 */
function publicUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const u = new URL(value);
    if (u.protocol === 'https:' && !u.username && !u.password) return u.href;
  } catch {
    /* invalid URL */
  }
}
function profile(ctx: Ctx, row: Resource): IdentityFragment[] {
  if (row.type !== 'users' || !id.safeParse(row.id).success) return [];
  const a = row.attributes;
  const out: IdentityFragment[] = [];
  const add = (field: IdentityFragment['field'], value: string | undefined, verified = false) => {
    if (value)
      out.push({
        source: 'flarum',
        connectionId: ctx.connectionId,
        externalId: row.id,
        field,
        value,
        verified,
        observedAt: ctx.now(),
        ingestRunId: ctx.ingestRunId,
      });
  };
  add('handle', text(a.username));
  add('name', text(a.displayName));
  add('profile_url', `${ctx.config.baseUrl}/u/${encodeURIComponent(text(a.slug) ?? row.id)}`);
  add('avatar_url', publicUrl(a.avatarUrl));
  // 1.8's UserSerializer and 2.0's UserResource disclose both only to credential editors or self.
  //
  // Format-checked before it is emitted: `text()` only trims and truncates,
  // and `isEmailConfirmed` makes this a *verified*
  // observation — the grade ADR 0006's deterministic rule links on. A forum
  // carrying deletion placeholders (`deleted-17@localhost`) or a literal `n/a`
  // from an operator script would otherwise merge every member holding one.
  const email = text(a.email, 320);
  if (email !== undefined && z.email().safeParse(email).success)
    add('email', email, a.isEmailConfirmed === true);
  return out;
}
function event(
  ctx: Ctx,
  actor: string,
  type: string,
  externalId: string,
  at: string,
  url: string,
  payload: Record<string, unknown>,
  parent?: string,
  parentActor?: string,
  post?: Resource,
): ActivityEvent {
  const plain = transientBody(post?.attributes.content);
  // When rendering fails, contentHtml holds Flarum's own error message.
  const html = post?.attributes.renderFailed === true ? undefined : post?.attributes.contentHtml;
  return {
    ...(plain.body ? plain : transientHtmlBody(html)),
    source: 'flarum',
    connectionId: ctx.connectionId,
    ingestRunId: ctx.ingestRunId,
    identityExternalId: actor,
    type,
    externalId,
    occurredAt: at,
    ref: url,
    payload: {
      ...payload,
      ...(parent ? { parentExternalId: parent } : {}),
      ...(parentActor && parentActor !== actor ? { targetIdentityExternalId: parentActor } : {}),
    },
  };
}
const coverage = {
  supportedVersion: `Flarum 1.8 and 2.x core JSON:API, including numbered 2.x betas and release candidates. Source checked at v1.8.10 and v2.0.2. Tested on v${testedBeta}.`,
  members: 'All visible users, including quiet accounts; requires searchUsers permission',
  activity: 'Timestamped joins, discussions and all visible comment pages',
  polling: 'Opt-in daily full reconciliation; no complete incremental change feed',
  limitations: [
    'Extension reactions, badges and SSO are not mapped',
    'No core outbound webhook contract',
    'Hidden/deleted content and non-comment system posts do not create contributions',
    'Offset pagination is not a consistent provider snapshot',
    'Discussion createdAt sorting has no unique tiebreaker; equal timestamps require export reconciliation',
  ],
  acceptance: 'Requires tenant version, permission and history-count reconciliation',
};
/** What a `fetch` rejection actually was, without echoing anything the vendor sent. */
export function transportCause(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') return guidance.timeout;
    if (/redirect/i.test(error.message)) return guidance.redirect;
  }
  return guidance.unreachable;
}

export function createFlarumConnector(
  options: FlarumOptions = {},
): Connector<FlarumConfig, FlarumCursor> {
  // `request` can issue up to three HTTP calls after two in-process retry
  // sleeps, so request-budget accounting must count each attempt. The count
  // belongs to one `backfill` call: a closure-wide counter on the module
  // singleton would include earlier pages, runs and connections in the stats.
  const request = async (
    ctx: RequestCtx,
    path: string,
    params: Record<string, string> = {},
    counter?: { requests: number },
  ): Promise<Doc> => {
    const token = ctx.credentials.token;
    if (!token || !/^[A-Za-z0-9._-]+$/.test(token)) throw new Error(guidance.token);
    const url = new URL(`${ctx.config.baseUrl}/api${path ? `/${path}` : ''}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      if (counter) counter.requests += 1;
      try {
        response = await (options.fetch ?? policyFetch)(url, {
          headers: {
            accept: 'application/vnd.api+json',
            authorization: `Token ${token}${ctx.config.authMode === 'api-key' && ctx.config.userId ? `; userId=${ctx.config.userId}` : ''}`,
          },
          redirect: 'error',
          signal: requestSignal(ctx.signal, 30_000),
        });
      } catch (error) {
        // An abort is the caller's decision and propagates as one; a timeout, a
        // DNS failure and a blocked redirect are different things to an
        // operator, so the cause is named and the vendor's body still is not.
        if (error instanceof Error && error.name === 'AbortError') throw error;
        throw new Error(transportCause(error));
      }
      if (response.status === 429 || response.status === 503) {
        const delay = retryAfter(response.headers.get('retry-after'), {
          numeric: 'decimal',
          missing: 60,
          invalid: 60,
          min: 1,
          max: 86400,
          now: () => Date.parse(ctx.now()),
        });
        void response.body?.cancel().catch(() => undefined);
        if (
          retryDecision(response.status, attempt, delay, {
            statuses: [429, 503],
            maxRetries: 2,
            maxInlineSeconds: 30,
            defer: ctx.deferRateLimits === true,
            exhausted: 'defer',
          }) === 'defer'
        )
          throw new ConnectorRateLimitError(delay);
        // Up to 30s, twice: a cancelled run must not hold its slot that long.
        await (options.sleep ?? ((ms, signal) => wait(ms, undefined, { signal })))(
          delay * 1000,
          ctx.signal,
        );
        continue;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new FlarumHttpError(response.status, path);
      }
      return await readBounded(
        response,
        {
          maxBytes: 4 * 1024 * 1024,
          emptyMessage: guidance.response,
          invalidMessage: guidance.response,
        },
        (body) => Document.parse(JSON.parse(body)),
      );
    }
  };
  function forumMetadata(
    config: { baseUrl: string; version?: FlarumConfig['version'] | undefined },
    forum: Doc,
  ) {
    if (Array.isArray(forum.data) || forum.data.type !== 'forums')
      throw new Error(guidance.response);
    const actor = related(forum.data, 'actor', 'users');
    if (!actor) throw new Error(guidance.anonymous);
    const { version, reported } = parseRelease(forum.data.attributes.version) ?? {};
    const configured =
      config.version === '2.0' || config.version === '2.1' ? '2.x' : config.version;
    if (configured && version && configured !== version) throw new Error(guidance.mismatch);
    if (stripTrailingCharacters(text(forum.data.attributes.baseUrl) ?? '', '/') !== config.baseUrl)
      throw new Error(guidance.root);
    return { actor, reported, version };
  }
  function validateForum(ctx: Ctx, forum: Doc) {
    const { actor, reported, version } = forumMetadata(ctx.config, forum);
    if (actor !== ctx.config.userId) throw new Error(guidance.actor);
    // Even a syntactically valid release could reflect a numeric token.
    const token = ctx.credentials.token;
    return token && reported?.includes(token) ? version : reported;
  }
  const scope = (ctx: Ctx) =>
    JSON.stringify([
      ctx.config.baseUrl,
      ctx.config.version,
      ctx.config.userId,
      ctx.config.pageSize,
    ]);
  const nextOffset = (ctx: Ctx, doc: Doc, path: string, current: number, rows: Resource[]) => {
    if (!doc.links.next) return null;
    const expected = `${ctx.config.baseUrl}/api/${path}`;
    let url: URL;
    try {
      url = new URL(doc.links.next, expected);
    } catch {
      throw new Error('Invalid Flarum pagination link');
    }
    if (url.origin + url.pathname !== expected || url.username || url.password || url.hash)
      throw new Error('Flarum pagination left the source endpoint');
    const raw = url.searchParams.get('page[offset]') ?? '';
    const offset = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (
      !rows.length ||
      !Number.isSafeInteger(offset) ||
      offset !== current + ctx.config.pageSize ||
      offset > 1_000_000_000
    )
      throw new Error('Flarum pagination did not advance');
    return offset;
  };
  return {
    name: 'flarum',
    source: 'flarum',
    durableState: true,
    polling: {
      intervalMinutes: 1440,
      defaultEnabled: false,
      // Daily full reconciliation: no complete incremental change feed.
      walk: 'reconciliation',
    },
    identityScopeKeys: ['baseUrl', 'version'],
    configSchema: FlarumConfig,
    cursorSchema: FlarumCursor,
    async resolveSetup(config, credentials) {
      // Preserve explicit declarations and token-type defaults. Verification
      // checks them. Discovery never changes a saved connection's scope.
      const parsed = FlarumConfig.partial({ version: true, userId: true }).safeParse(config);
      if (!parsed.success) {
        const field = parsed.error.issues[0]?.path[0];
        if (field === 'baseUrl') throw new ConnectorSetupError(guidance.url);
        if (field === 'userId') throw new ConnectorSetupError(guidance.userId);
        throw parsed.error;
      }
      if (config.version !== undefined && config.userId !== undefined) return config;
      const input = parsed.data;
      const authMode =
        config.authMode === undefined && input.userId === undefined
          ? 'access-token'
          : input.authMode;
      try {
        const forum = await request(
          {
            config: { ...input, authMode },
            credentials,
            now: () => new Date().toISOString(),
            deferRateLimits: true,
          },
          '',
          { include: 'actor' },
        );
        const metadata = forumMetadata(input, forum);
        if (input.userId && input.userId !== metadata.actor) throw new Error(guidance.actor);
        // A discovered ID goes into ordinary config, outside the credential vault.
        if (!input.userId && credentials.token && metadata.actor.includes(credentials.token))
          throw new Error(guidance.response);
        const version = input.version ?? metadata.version;
        if (!version) throw new Error(guidance.hidden);
        return FlarumConfig.parse({ ...input, authMode, userId: metadata.actor, version });
      } catch (error) {
        throw new ConnectorSetupError(setupFailure(error));
      }
    },
    setup: {
      auth: { kind: 'secret' },
      inputs: [
        {
          name: 'baseUrl',
          label: 'HTTPS forum root',
          kind: 'url',
          required: true,
          description:
            'Supports Flarum 1.8 and 2.x. If the forum hides its version, select it in advanced settings.',
        },
        {
          name: 'version',
          label: 'Flarum version',
          kind: 'string',
          required: false,
          options: FlarumFamily.options,
          description: 'Leave blank for automatic detection.',
        },
        {
          name: 'userId',
          label: 'Dedicated API user ID',
          kind: 'string',
          required: false,
          description:
            'Found from the authenticated token. Required manually only for API keys that need an explicit user.',
        },
        { name: 'token', label: 'Bound API key or access token', kind: 'secret', required: true },
        {
          name: 'authMode',
          label: 'Token type',
          kind: 'string',
          required: false,
          options: ['api-key', 'access-token'],
          description:
            'Account-settings tokens use access-token. Choose api-key for an operator-provisioned API key and enter the dedicated user ID if needed.',
        },
        { name: 'pageSize', label: 'Records per request (1–50)', kind: 'json', required: false },
        {
          name: 'enabled',
          label: 'Enable daily full reconciliation',
          kind: 'boolean',
          required: false,
        },
      ],
      humanSteps: [
        {
          human_url: 'https://docs.flarum.org/rest-api/',
          what_to_say:
            'Enter the HTTPS forum root and a token for a dedicated account permitted to search users and read the intended discussions. Datum discovers the authenticated user and version family (1.8 or 2.x). Account-settings tokens need no user ID. For an operator-provisioned API key, select api-key and supply the user ID if required. Declare the version only if the server hides it. Store the token in Datum’s vault.',
        },
      ],
      verify: {
        description:
          'Check the authenticated actor, exposed server version, source URL and user-list access; report private email visibility.',
      },
    },
    async logo(ctx) {
      const doc = await request(ctx, '');
      if (Array.isArray(doc.data)) return null;
      // The square favicon; `logoUrl` is the wide header wordmark.
      const url = text(doc.data.attributes.faviconUrl);
      return url ? { url } : null;
    },
    async verify(ctx) {
      try {
        const forum = await request(ctx, '', { include: 'actor' });
        const reported = validateForum(ctx, forum);
        const users = await request(ctx, 'users', {
          'page[limit]': '10',
          sort: 'joinedAt,username',
        });
        if (!Array.isArray(users.data)) throw new Error(guidance.response);
        const others = users.data.filter(
          (row) => row.type === 'users' && row.id !== ctx.config.userId,
        );
        return {
          ok: true,
          message: 'Flarum user list is readable. Private content was not checked.',
          details: {
            version:
              reported ??
              `operator-declared ${ctx.config.version}; server did not disclose version`,
            emailAccess: others.length
              ? others.some((row) => typeof row.attributes.email === 'string')
              : null,
            coverage,
          },
        };
      } catch (error) {
        return {
          ok: false,
          message: setupFailure(error),
          details: {},
        };
      }
    },
    async discover(ctx) {
      const doc = await request(ctx, '');
      if (Array.isArray(doc.data)) throw new Error('Flarum forum metadata missing');
      return {
        title: text(doc.data.attributes.title),
        streams: ['users', 'discussions', 'posts'],
        coverage,
      };
    },
    async backfill(ctx, input): Promise<BackfillPage<FlarumCursor>> {
      const key = scope(ctx);
      const cursor = input
        ? FlarumCursor.parse(input)
        : FlarumCursor.parse({ scope: key, stream: 'users', offset: 0 });
      if (cursor.scope !== key)
        throw new ConnectorCheckpointError(
          'Flarum page scope changed; explicitly restart with a null cursor.',
        );
      const counter = { requests: 0 };
      if (cursor.stream === 'users' && cursor.offset === 0)
        validateForum(ctx, await request(ctx, '', { include: 'actor' }, counter));
      let parent: Resource | undefined;
      const warnings: string[] = [];
      if (cursor.stream === 'posts') {
        const saved = cursor.parents[0];
        if (!saved) throw new Error('Flarum post cursor is missing its discussion');
        // Cursor parents can predate a privacy change or come from --cursor.
        // Fetch the full discussion serializer without its default post include.
        try {
          const { data } = await request(
            ctx,
            `discussions/${saved.id}`,
            { include: 'user' },
            counter,
          );
          if (Array.isArray(data) || data.type !== 'discussions' || data.id !== saved.id)
            throw new Error('Flarum returned a different discussion');
          if (!excludedDiscussion(data)) parent = data;
        } catch (error) {
          if (!(error instanceof FlarumHttpError) || ![403, 404, 410].includes(error.status))
            throw error;
          warnings.push(
            'Flarum no longer permits reading this discussion. Its replies were skipped.',
          );
        }
      }
      const query: Record<string, string> = {
        'page[limit]': String(ctx.config.pageSize),
        'page[offset]': String(cursor.offset),
        sort:
          cursor.stream === 'users'
            ? 'joinedAt,username'
            : cursor.stream === 'discussions'
              ? 'createdAt'
              : 'number',
      };
      if (cursor.stream !== 'users')
        query.include = cursor.stream === 'posts' ? 'user,discussion' : 'user,firstPost';
      if (parent && cursor.stream === 'posts') query['filter[discussion]'] = parent.id;
      if (cursor.stream === 'discussions' && cursor.allDiscussions)
        query['filter[created]'] = '1970-01-01..9999-12-31';
      const empty: Doc = { data: [], included: [], links: {} };
      let doc =
        cursor.stream === 'posts' && !parent
          ? empty
          : await request(ctx, cursor.stream, query, counter);
      if (
        parent &&
        doc.included.some(
          (row) => row.type === 'discussions' && row.id === parent?.id && excludedDiscussion(row),
        )
      )
        doc = empty;
      if (!Array.isArray(doc.data) || doc.data.length > ctx.config.pageSize)
        throw new Error('Unexpected Flarum resource collection');
      // A row of an extension-provided subtype, or with an ID core's own format
      // does not describe, is one row's problem. Throwing would discard the
      // valid rows beside it and prevent the cursor from advancing, so each
      // resumed walk would replay the same page.
      const returned = doc.data;
      const rows = returned.filter(
        (row) => row.type === cursor.stream && id.safeParse(row.id).success,
      );
      let skipped = returned.length - rows.length;
      /** Left out on purpose, so not a loss worth a warning. */
      let excluded = 0;
      const hash = createHash('sha256')
        .update(JSON.stringify(rows.map((row) => row.id)))
        .digest('hex');
      if (rows.length && hash === cursor.previousPage)
        throw new Error('Flarum repeated a page at a new offset');
      const ids = rows.map((row) => row.id);
      if (new Set(ids).size !== ids.length)
        throw new Error('Flarum returned duplicate resource IDs within a page');
      if (ids.some((id) => cursor.previousIds.includes(id)))
        throw new ConnectorCheckpointError(
          'Flarum pagination overlaps the previous page; source ordering changed. Explicitly restart with a null cursor and reconcile counts against an export.',
        );
      const boundaryAt =
        cursor.stream === 'discussions' ? timestamp(rows.at(-1)?.attributes.createdAt) : undefined;
      if (
        cursor.stream === 'discussions' &&
        cursor.previousBoundaryAt &&
        timestamp(rows[0]?.attributes.createdAt) === cursor.previousBoundaryAt
      )
        warnings.push(
          'Flarum discussion timestamps tie across a page boundary. Core has no unique discussion sort key, so reconcile discussion and reply counts against a provider export before accepting completeness.',
        );
      // `returned`, not `rows`: the offset the source paginates by counts the
      // records it sent, so a page whose rows were all unusable still advances
      // rather than stalling on the emptiness it left behind.
      const offset = nextOffset(ctx, doc, cursor.stream, cursor.offset, returned);
      const fragments = cursor.stream === 'users' ? rows.flatMap((row) => profile(ctx, row)) : [];
      const visibleAuthors = new Set<string>();
      const activities: ActivityEvent[] = [];
      const parents: z.infer<typeof Parent>[] = [];
      const parentTitle = text(parent?.attributes.title);
      for (const row of rows) {
        const a = row.attributes;
        if (cursor.stream === 'users') {
          const at = timestamp(a.joinTime);
          if (at)
            activities.push(
              event(
                ctx,
                row.id,
                'member_joined',
                `user:${row.id}:joined`,
                at,
                // The profile route takes the user's slug (the username, on the
                // default driver), as `profile()` builds it; `/u/{id}` is a 404.
                `${ctx.config.baseUrl}/u/${encodeURIComponent(text(a.slug) ?? row.id)}`,
                {},
              ),
            );
          continue;
        }
        const actor = related(row, 'user', 'users');
        const at = timestamp(a.createdAt);
        if (cursor.stream === 'discussions') {
          if (excludedDiscussion(row)) {
            excluded++;
            continue;
          }
          const title = text(a.title);
          const firstPost = doc.included.find(
            (p) => p.type === 'posts' && p.id === related(row, 'firstPost', 'posts'),
          );
          const opening =
            firstPost && !isHidden(firstPost) && firstPost.attributes.isApproved !== false
              ? firstPost
              : undefined;
          parents.push({ id: row.id });
          if (actor && at) {
            visibleAuthors.add(actor);
            activities.push(
              event(
                ctx,
                actor,
                'discussion_created',
                `discussion:${row.id}`,
                at,
                `${ctx.config.baseUrl}/d/${row.id}`,
                { discussion_id: row.id, ...(title ? { title } : {}) },
                undefined,
                undefined,
                opening,
              ),
            );
          } else skipped++;
          continue;
        }
        // A first post is the discussion's own opening, read on the discussions stream.
        if (isHidden(row) || a.isApproved === false || a.number === 1) {
          excluded++;
          continue;
        }
        if (!parent || !actor || !at || a.contentType !== 'comment') {
          skipped++;
          continue;
        }
        // An absent or invalid relationship leaves the post unattributable,
        // so it is skipped and counted. A post naming a different discussion
        // is a scope failure and stops the run.
        const relation = related(row, 'discussion', 'discussions');
        if (relation === undefined) {
          skipped++;
          continue;
        }
        if (relation !== parent.id)
          throw new Error('Flarum returned a post from a different discussion');
        const number =
          typeof a.number === 'number' && Number.isSafeInteger(a.number) && a.number > 1
            ? a.number
            : undefined;
        if (number === undefined) {
          skipped++;
          continue;
        }
        visibleAuthors.add(actor);
        activities.push(
          event(
            ctx,
            actor,
            'post_created',
            `post:${row.id}`,
            at,
            `${ctx.config.baseUrl}/d/${parent.id}/${number}`,
            {
              discussion_id: parent.id,
              post_id: row.id,
              ...(parentTitle ? { title: parentTitle } : {}),
            },
            `discussion:${parent.id}`,
            related(parent, 'user', 'users'),
            row,
          ),
        );
      }
      for (const included of doc.included)
        if (included.type === 'users' && visibleAuthors.has(included.id))
          fragments.push(...profile(ctx, included));
      let next: FlarumCursor | null;
      const begin = (stream: FlarumCursor['stream'], extra = {}) =>
        FlarumCursor.parse({ scope: key, stream, offset: 0, ...extra });
      if (cursor.stream === 'users')
        next =
          offset === null
            ? begin('discussions', { allDiscussions: true })
            : {
                ...cursor,
                offset,
                previousPage: hash,
                previousIds: ids,
                previousBoundaryAt: boundaryAt,
              };
      else if (cursor.stream === 'discussions')
        next = parents.length
          ? begin('posts', {
              parents,
              discussionOffset: offset,
              discussionPage: hash,
              discussionIds: ids,
              discussionBoundaryAt: boundaryAt,
              ...(cursor.allDiscussions ? { allDiscussions: true } : {}),
            })
          : offset === null
            ? null
            : {
                ...cursor,
                offset,
                previousPage: hash,
                previousIds: ids,
                previousBoundaryAt: boundaryAt,
              };
      else
        next =
          offset !== null
            ? {
                ...cursor,
                offset,
                previousPage: hash,
                previousIds: ids,
                previousBoundaryAt: boundaryAt,
              }
            : cursor.parents.length > 1
              ? begin('posts', {
                  parents: cursor.parents.slice(1),
                  discussionOffset: cursor.discussionOffset,
                  discussionPage: cursor.discussionPage,
                  discussionIds: cursor.discussionIds,
                  discussionBoundaryAt: cursor.discussionBoundaryAt,
                  ...(cursor.allDiscussions ? { allDiscussions: true } : {}),
                })
              : cursor.discussionOffset === null
                ? null
                : begin('discussions', {
                    offset: cursor.discussionOffset,
                    previousPage: cursor.discussionPage,
                    previousIds: cursor.discussionIds,
                    previousBoundaryAt: cursor.discussionBoundaryAt,
                    ...(cursor.allDiscussions ? { allDiscussions: true } : {}),
                  });
      if (skipped)
        warnings.push(
          `Flarum returned ${skipped} ${cursor.stream} record(s) this connector could not use — an extension subtype, an unreadable ID, or a missing relationship — and they were skipped.`,
        );
      return {
        fragments,
        activities,
        nextCursor: next,
        warnings,
        stats: {
          // What the source returned, not what survived: a page that reports
          // fewer records than it was sent hides its own losses.
          records: returned.length,
          skipped,
          excluded,
          requests: counter.requests,
        },
        pieceStore: {
          ...ctx.pieceStore,
          ...(next === null ? { 'flarum:lastCompletedAt': ctx.now() } : {}),
        },
      };
    },
  };
}
export const flarumConnector = createFlarumConnector();
