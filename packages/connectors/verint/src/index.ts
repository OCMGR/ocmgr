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
  ConnectorRequestError,
  type IdentityFragment,
  stripTrailingCharacters,
  verificationFailure,
} from '@ocmgr/core';
import { policyFetch } from '@ocmgr/egress';
import { z } from 'zod';

const id = z.string().regex(/^[1-9]\d*$/);
const pageIndex = z.number().int().min(0).max(10_000_000);
export const VerintConfig = z
  .object({
    connector: z.literal('verint').optional(),
    baseUrl: z
      .string()
      .url()
      .refine((value) => {
        const u = new URL(value);
        return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash;
      }, 'Use an HTTPS community root without credentials, query or fragment')
      .transform((value) => stripTrailingCharacters(new URL(value).toString(), '/')),
    version: z.literal('13'),
    pageSize: z.number().int().min(1).max(100).default(100),
    includeHidden: z.boolean().default(false),
    // `connectorPollingEnabled` in core gates the scheduled run by reading
    // `config.enabled` against `polling.defaultEnabled` (false here).
    enabled: z.boolean().optional(),
    unqualifiedDateOffset: z
      .string()
      .regex(/^[+-](?:0\d|1[0-3]):[0-5]\d$|^[+-]14:00$/)
      .optional(),
  })
  .strict();
export type VerintConfig = z.infer<typeof VerintConfig>;
// Strict for the same reason the cursor itself is: `ocmgr ingest --cursor '<json>'`
// is a documented entry point, and a misspelled key inside one of these would
// fall back to a default and silently rewalk.
const Forum = z.object({ id, groupId: id.optional() }).strict();
const Thread = z.object({ id, author: id.optional() }).strict();
/** Reply authors a cursor carries: more than one page, so a reply can name a parent a page back. */
const REPLY_AUTHOR_CACHE = 500;
export const VerintCursor = z
  .object({
    scope: z.string(),
    stream: z.enum(['users', 'forums', 'threads', 'replies']),
    page: pageIndex,
    forums: z.array(Forum).max(100).default([]),
    nextForumPage: pageIndex.nullable().default(null),
    threads: z.array(Thread).max(100).default([]),
    nextThreadPage: pageIndex.nullable().default(null),
    previousIds: z.array(id).max(100).default([]),
    forumIds: z.array(id).max(100).default([]),
    threadIds: z.array(id).max(100).default([]),
    // The cap has to *exceed* the largest page, or at `pageSize: 100` the
    // bounded author cache holds only the page just processed and every reply
    // nested more than one page back warns about falling outside it.
    replyAuthors: z
      .array(z.object({ id, author: id }).strict())
      .max(REPLY_AUTHOR_CACHE)
      .default([]),
  })
  .strict();
export type VerintCursor = z.infer<typeof VerintCursor>;
type Ctx = ConnectorContext<VerintConfig>;
type Row = Record<string, unknown>;
const object = (v: unknown): Row =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {};
const externalId = (v: unknown): string | undefined => {
  const value = typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : v;
  const parsed = id.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};
const text = (v: unknown, max = 500) =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined;
/**
 * A URL the source supplied, or `undefined`. HTTPS only, to match the rule
 * `baseUrl` is held to. These URLs are stored rather than fetched.
 */
function url(v: unknown): string | undefined {
  try {
    const u = new URL(String(v));
    if (u.protocol === 'https:' && !u.username && !u.password) return u.href;
  } catch {
    /* absent or invalid */
  }
}
const UNZONED =
  'Verint returned a timestamp without a timezone and no unqualifiedDateOffset is configured; those records were skipped. Validate the source timezone with the operator and set unqualifiedDateOffset, then re-run to pick them up.';
/**
 * One timestamp, or `undefined` when Verint did not write one this connector can
 * place on a timeline.
 *
 * Throwing on an unzoned timestamp would strand its page and every page behind
 * it: the cursor only advances on a page that returns. No time is invented;
 * `report` tells the operator that `unqualifiedDateOffset` is needed.
 */
function date(ctx: Ctx, value: unknown, report?: (warning: string) => void): string | undefined {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?$/.test(value)
  )
    return;
  let input = value;
  if (!/(Z|[+-]\d\d:\d\d)$/.test(input)) {
    if (!ctx.config.unqualifiedDateOffset) {
      report?.(UNZONED);
      return;
    }
    input += ctx.config.unqualifiedDateOffset;
  }
  return z.iso.datetime({ offset: true }).safeParse(input).success
    ? new Date(input).toISOString()
    : undefined;
}
function profile(ctx: Ctx, row: Row): IdentityFragment[] {
  const actor = externalId(row.Id);
  if (!actor) return [];
  const out: IdentityFragment[] = [];
  const add = (field: IdentityFragment['field'], value: string | undefined) => {
    if (value)
      out.push({
        source: 'verint',
        connectionId: ctx.connectionId,
        ingestRunId: ctx.ingestRunId,
        externalId: actor,
        field,
        value,
        verified: false,
        observedAt: ctx.now(),
      });
  };
  add('handle', text(row.Username));
  add('name', text(row.DisplayName));
  add('profile_url', url(row.ProfileUrl));
  add('avatar_url', url(row.AvatarUrl));
  add('url', url(row.WebUrl));
  // Approval is an account status, not evidence of email ownership.
  for (const email of new Set([text(row.PrivateEmail, 320), text(row.PublicEmail, 320)]))
    if (email && z.email().safeParse(email).success) add('email', email);
  add('joined_at', date(ctx, row.JoinDate));
  return out;
}
function activity(
  ctx: Ctx,
  actor: string,
  kind: string,
  recordId: string,
  at: string,
  ref: string | undefined,
  payload: Row,
): ActivityEvent {
  return {
    source: 'verint',
    connectionId: ctx.connectionId,
    ingestRunId: ctx.ingestRunId,
    identityExternalId: actor,
    type: kind,
    externalId: recordId,
    occurredAt: at,
    ...(ref ? { ref } : {}),
    payload,
  };
}
const coverage = {
  versionContract: 'Verint Community 13.x REST v2; operator-declared, not live version detection',
  streams: ['users', 'forums', 'threads', 'replies'],
  polling: 'Opt-in daily full reconciliation, including replies to old threads',
  limitations: [
    'Permission-filtered visibility; private groups require the API user to have access',
    'Group metadata comes from forums; group memberships are not imported',
    'No blogs, wikis, ideas, reactions, SSO, deletion events or native webhooks',
    'Offset pages are not a stable snapshot; export count reconciliation is required',
    'Accepted-answer flags are snapshots, not timestamped acceptance events',
    'Nested reply targets outside the bounded author cache are not inferred',
  ],
};
export interface VerintOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}
export function createVerintConnector(
  options: VerintOptions = {},
): Connector<VerintConfig, VerintCursor> {
  // `request` can issue up to three HTTP calls after two in-process retry
  // sleeps. The count belongs to one `backfill` call: a closure-wide counter on
  // the module singleton would include earlier pages, runs and connections.
  async function request(
    ctx: Ctx,
    path: string,
    page: number,
    extra: Record<string, string> = {},
    counter?: { requests: number },
  ) {
    const { apiKey, apiUsername } = ctx.credentials;
    if (!apiKey || !apiUsername)
      throw new Error('Store Verint apiKey and apiUsername in the connection vault');
    const target = new URL(`${ctx.config.baseUrl}/api.ashx/v2/${path}.json`);
    for (const [k, v] of Object.entries({
      PageIndex: String(page),
      PageSize: String(ctx.config.pageSize),
      ...extra,
    }))
      target.searchParams.set(k, v);
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      if (counter) counter.requests += 1;
      try {
        response = await (options.fetch ?? policyFetch)(target, {
          headers: {
            accept: 'application/json',
            'Rest-User-Token': Buffer.from(`${apiKey}:${apiUsername}`, 'utf8').toString('base64'),
          },
          redirect: 'error',
          signal: requestSignal(ctx.signal, 30_000),
        });
      } catch (error) {
        // An abort is the caller's decision and propagates as one; a timeout, a
        // DNS failure and a blocked redirect are different things to an
        // operator, so the cause is named without exposing the vendor's body.
        if (error instanceof Error && error.name === 'AbortError') throw error;
        const reason =
          error instanceof Error && error.name === 'TimeoutError'
            ? 'timeout'
            : error instanceof Error && /redirect/i.test(error.message)
              ? 'redirect'
              : 'network';
        const cause = {
          timeout: 'timed out after 30s',
          redirect: 'the source answered with a redirect',
          network: 'could not reach the host',
        }[reason];
        throw new ConnectorRequestError(
          reason,
          `Verint request failed (${cause}); check the community root and connectivity`,
        );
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
        throw new ConnectorRequestError(
          response.status,
          `Verint API returned HTTP ${response.status}; verify API access and content permissions`,
        );
      }
      const doc = await readBounded(
        response,
        {
          maxBytes: 4 * 1024 * 1024,
          emptyMessage: 'Verint returned an empty response',
          invalidMessage: 'Verint returned invalid or oversized JSON; reduce pageSize if necessary',
        },
        (body) => z.record(z.string(), z.unknown()).parse(JSON.parse(body)),
      );
      if (doc.Errors !== undefined && (!Array.isArray(doc.Errors) || doc.Errors.length))
        throw new Error('Verint API reported an error; verify account permissions');
      return doc;
    }
  }
  /**
   * Set by the page-size check and drained into the page's warnings a few lines
   * later, so the clamp is reported once per page rather than swallowed.
   */
  const clampNoticed = new Set<string>();
  function collection(ctx: Ctx, doc: Row, key: string, page: number, previousIds: string[] = []) {
    const parsed = z
      .object({
        PageIndex: pageIndex,
        PageSize: z.number().int().min(1).max(100),
        TotalCount: z.number().int().nonnegative(),
      })
      .safeParse(doc);
    if (!parsed.success || parsed.data.PageIndex !== page || !Array.isArray(doc[key]))
      throw new Error('Verint returned inconsistent pagination metadata');
    // Servers may clamp page size below the configured value. A *larger* echo
    // is a contract break — the server returned more than it was asked for.
    // Every offset below uses the size the server is actually paging by,
    // because that is what the offsets mean.
    if (parsed.data.PageSize > ctx.config.pageSize)
      throw new Error(
        `Verint returned a page size of ${parsed.data.PageSize}, larger than the ${ctx.config.pageSize} requested`,
      );
    const pageSize = parsed.data.PageSize;
    if (pageSize < ctx.config.pageSize)
      clampNoticed.add(
        `Verint clamped the page size to ${pageSize} (${ctx.config.pageSize} requested); the walk continues at the server's size.`,
      );
    const returned = (doc[key] as unknown[]).map(object);
    // A record with no usable ID — `Id: 0` is Verint's system/placeholder
    // account, and `AccountStatus: 'All'` is what this connector asks for — is
    // skipped and counted. Duplicates and overlap are pagination faults.
    const rows = returned.filter((row) => externalId(row.Id));
    const ids = rows.map((row) => externalId(row.Id) as string);
    if (
      returned.length > pageSize ||
      new Set(ids).size !== ids.length ||
      ids.some((value) => previousIds.includes(value))
    )
      throw new Error(
        'Verint returned invalid or overlapping record IDs; restart and reconcile source counts',
      );
    const next = (page + 1) * pageSize < parsed.data.TotalCount ? page + 1 : null;
    const expected = Math.min(pageSize, Math.max(0, parsed.data.TotalCount - page * pageSize));
    const warnings: string[] = [...clampNoticed];
    clampNoticed.clear();
    // More rows than the total allows is a contract break. Fewer can mean
    // records were deleted between requests or filtered without updating the
    // total, so warn and continue rather than stranding the connection.
    if (returned.length > expected)
      throw new Error('Verint pagination row count contradicts the reported total');
    if (returned.length < expected)
      warnings.push(
        `Verint returned ${returned.length} of the ${expected} records its total implies for this page; records were deleted during the walk, or the source filters rows it still counts. Reconcile source counts before accepting completeness.`,
      );
    if (Array.isArray(doc.Warnings) && doc.Warnings.length)
      warnings.push(
        'Verint reported provider warnings; validate source permissions and reconcile coverage',
      );
    if (page > 0 && rows.length === 0 && parsed.data.TotalCount <= page * pageSize)
      warnings.push(
        'Verint total shrank during offset pagination; reconcile source counts before accepting completeness',
      );
    return {
      rows,
      ids,
      next,
      total: parsed.data.TotalCount,
      // What the source sent, not what survived: a page that reports fewer
      // records than it was given hides its own losses.
      received: returned.length,
      skipped: returned.length - rows.length,
      warnings,
    };
  }
  const scope = (ctx: Ctx) =>
    JSON.stringify([
      ctx.config.baseUrl,
      ctx.config.version,
      ctx.config.pageSize,
      ctx.config.includeHidden,
      ctx.config.unqualifiedDateOffset,
    ]);
  const userQuery = (ctx: Ctx) => ({
    AccountStatus: 'All',
    IncludeHidden: String(ctx.config.includeHidden),
    SortBy: 'JoinedDate',
    SortOrder: 'Ascending',
  });
  const forumQuery = { SortBy: 'DateCreated', SortOrder: 'Ascending' };
  return {
    name: 'verint',
    source: 'verint',
    durableState: true,
    polling: {
      intervalMinutes: 1440,
      defaultEnabled: false,
      // Daily full reconciliation: offset pages from the beginning every cycle.
      walk: 'reconciliation',
    },
    identityScopeKeys: ['baseUrl', 'version'],
    configSchema: VerintConfig,
    cursorSchema: VerintCursor,
    setup: {
      auth: { kind: 'secret' },
      inputs: [
        { name: 'baseUrl', label: 'HTTPS community root', kind: 'url', required: true },
        {
          name: 'version',
          label: 'Supported Community version: 13',
          kind: 'string',
          required: true,
        },
        { name: 'apiKey', label: 'API key', kind: 'secret', required: true },
        { name: 'apiUsername', label: 'API key owner username', kind: 'secret', required: true },
        { name: 'pageSize', label: 'Records per page (1–100)', kind: 'json', required: false },
        {
          name: 'includeHidden',
          label: 'Include hidden accounts (including service accounts)',
          kind: 'boolean',
          required: false,
        },
        {
          name: 'enabled',
          label: 'Enable daily full reconciliation',
          kind: 'boolean',
          required: false,
        },
        {
          name: 'unqualifiedDateOffset',
          label: 'Validated offset for timestamps without a zone (e.g. +00:00)',
          kind: 'string',
          required: false,
        },
      ],
      humanSteps: [
        {
          human_url: 'https://community.telligent.com/community/13/a/developer-training/c/rest-api',
          what_to_say:
            'Confirm Community 13.x. Create a dedicated API user with API key access and read access to all intended users, forums, threads and replies, including private groups. Enter its key in API key and its username in API key owner username. Verify and import before enabling daily reconciliation, and compare the counts with a provider export. If timestamps have no zone, confirm their actual timezone before setting the validated offset under Advanced settings.',
        },
      ],
      verify: {
        description:
          'Check users and forum listing access using the declared Community 13 REST contract; report permission-dependent coverage and timestamp configuration.',
      },
    },
    async verify(ctx) {
      try {
        const users = collection(ctx, await request(ctx, 'users', 0, userQuery(ctx)), 'Users', 0);
        const forums = collection(ctx, await request(ctx, 'forums', 0, forumQuery), 'Forums', 0);
        // Inspect representative dates without importing records or silently guessing timezone.
        let unzoned: boolean | undefined;
        for (const row of users.rows) {
          const joined = date(ctx, row.JoinDate, () => {
            unzoned = true;
          });
          if (joined) unzoned ??= false;
        }
        return {
          ok: true,
          message: `Verint user and forum lists are accessible; tenant version and full history coverage still require operator validation${unzoned ? '. Some sampled member join dates have no time zone. An import skips threads, replies and joins without a time zone until unqualifiedDateOffset is set' : ''}`,
          details: {
            coverage,
            userCount: users.total,
            forumCount: forums.total,
            hiddenAccountsIncluded: ctx.config.includeHidden,
            ...(unzoned !== undefined ? { timestampsNeedOffset: unzoned } : {}),
            emailVisible: users.rows.some((row) => Boolean(row.PrivateEmail || row.PublicEmail)),
          },
        };
      } catch (error) {
        return {
          ok: false,
          message: verificationFailure('verint', error),
          details: {},
        };
      }
    },
    async discover(ctx) {
      const page = collection(ctx, await request(ctx, 'forums', 0, forumQuery), 'Forums', 0);
      return {
        forums: page.rows.map((row) => ({
          id: externalId(row.Id),
          name: text(row.Name),
          url: url(row.Url),
          groupId: externalId(object(row.Group).Id),
          groupName: text(object(row.Group).Name),
        })),
        total: page.total,
        truncated: page.next !== null,
        coverage,
      };
    },
    async backfill(ctx, input): Promise<BackfillPage<VerintCursor>> {
      const key = scope(ctx);
      const c = input
        ? VerintCursor.parse(input)
        : VerintCursor.parse({ scope: key, stream: 'users', page: 0 });
      if (c.scope !== key)
        throw new ConnectorCheckpointError(
          'Verint source scope changed; explicitly restart with a null cursor',
        );
      const counter = { requests: 0 };
      const f = c.forums[0];
      const t = c.threads[0];
      if ((c.stream === 'threads' || c.stream === 'replies') && !f)
        throw new Error('Verint cursor is missing its forum');
      if (c.stream === 'replies' && !t) throw new Error('Verint cursor is missing its thread');
      const path =
        c.stream === 'threads'
          ? `forums/${f?.id}/threads`
          : c.stream === 'replies'
            ? `forums/${f?.id}/threads/${t?.id}/replies`
            : c.stream;
      const query =
        c.stream === 'users'
          ? userQuery(ctx)
          : c.stream === 'forums'
            ? forumQuery
            : c.stream === 'threads'
              ? {
                  SortBy: 'FirstPost',
                  // Not a typo beside the others' `Ascending`: List Forum Thread
                  // documents `asc`/`desc`, while the user, forum and reply
                  // lists document `Ascending`/`Descending`.
                  SortOrder: 'asc',
                  ForumThreadQueryType: 'All',
                  IncludeDiscussions: 'true',
                  IncludeQuestions: 'true',
                }
              : {
                  SortBy: 'PostDate',
                  SortOrder: 'Ascending',
                  IncludeDiscussionThreads: 'true',
                  IncludeQuestionThreads: 'true',
                };
      const names = { users: 'Users', forums: 'Forums', threads: 'Threads', replies: 'Replies' };
      const page = collection(
        ctx,
        await request(ctx, path, c.page, query, counter),
        names[c.stream],
        c.page,
        c.previousIds,
      );
      const fragments: IdentityFragment[] = [];
      const activities: ActivityEvent[] = [];
      const warnings = [...page.warnings];
      let skipped = page.skipped;
      if (page.skipped)
        warnings.push(
          `Verint returned ${page.skipped} ${c.stream} record(s) with no usable ID; they were skipped rather than failing the collection.`,
        );
      // One sentence however many rows an unzoned timestamp cost.
      const reportDate = (warning: string) => {
        if (!warnings.includes(warning)) warnings.push(warning);
      };
      const threads: z.infer<typeof Thread>[] = [];
      const authors = new Map(c.replyAuthors.map((row) => [row.id, row.author]));
      // Check scope before populating the author cache so rows from another
      // forum or thread cannot supply reply targets.
      const inScope = (row: Row): boolean =>
        externalId(row.ForumId) === f?.id && externalId(row.ThreadId) === t?.id;
      if (c.stream === 'replies')
        for (const row of page.rows) {
          if (!inScope(row)) continue;
          const actor = externalId(object(row.Author).Id);
          if (actor && row.IsAnonymous !== true && row.IsDeleted !== true && row.Approved !== false)
            authors.set(String(row.Id), actor);
        }
      for (const row of page.rows) {
        const rid = String(row.Id);
        if (c.stream === 'users') {
          fragments.push(...profile(ctx, row));
          const at = date(ctx, row.JoinDate, reportDate);
          if (at)
            activities.push(
              activity(
                ctx,
                rid,
                'member_joined',
                `user:${rid}:joined`,
                at,
                url(row.ProfileUrl),
                {},
              ),
            );
          continue;
        }
        if (c.stream === 'forums') continue;
        if (
          externalId(row.ForumId) !== f?.id ||
          (c.stream === 'replies' && externalId(row.ThreadId) !== t?.id)
        )
          throw new Error('Verint returned content from a different forum or thread');
        if (row.IsDeleted === true || row.Approved === false) {
          skipped++;
          continue;
        }
        const author = object(row.Author);
        const actor = row.IsAnonymous === true ? undefined : externalId(author.Id);
        if (c.stream === 'threads') threads.push({ id: rid, ...(actor ? { author: actor } : {}) });
        if (!actor) {
          skipped++;
          continue;
        }
        fragments.push(...profile(ctx, author));
        const at = date(ctx, row.Date, reportDate);
        if (!at) {
          skipped++;
          continue;
        }
        const payload: Row = { forum_id: f?.id, ...(f?.groupId ? { group_id: f.groupId } : {}) };
        if (c.stream === 'threads') {
          activities.push({
            ...activity(ctx, actor, 'discussion_created', `thread:${rid}`, at, url(row.Url), {
              ...payload,
              thread_id: rid,
              thread_type: text(row.ThreadType),
            }),
            ...transientHtmlBody(row.Body),
          });
          continue;
        }
        const parent = externalId(row.ParentId);
        const target = parent ? authors.get(parent) : t?.author;
        if (parent && !target)
          warnings.push(
            'A nested reply parent author was outside the bounded cache; its parent record link is preserved without inferring a target identity',
          );
        activities.push({
          ...activity(ctx, actor, 'reply_created', `reply:${rid}`, at, url(row.Url), {
            ...payload,
            thread_id: t?.id,
            reply_id: rid,
            parentExternalId: parent ? `reply:${parent}` : `thread:${t?.id}`,
            ...(target && target !== actor ? { targetIdentityExternalId: target } : {}),
            is_answer: row.IsAnswer === true,
            is_suggested_answer: row.IsSuggestedAnswer === true,
          }),
          ...transientHtmlBody(row.Body),
        });
      }
      const begin = (stream: VerintCursor['stream'], extra: Row = {}) =>
        VerintCursor.parse({ scope: key, stream, page: 0, ...extra });
      const nextForum = (): VerintCursor | null =>
        c.forums.length > 1
          ? begin('threads', {
              forums: c.forums.slice(1),
              nextForumPage: c.nextForumPage,
              forumIds: c.forumIds,
            })
          : c.nextForumPage !== null
            ? begin('forums', { page: c.nextForumPage, previousIds: c.forumIds })
            : null;
      const nextThread = (): VerintCursor | null =>
        c.threads.length > 1
          ? begin('replies', {
              forums: c.forums,
              nextForumPage: c.nextForumPage,
              forumIds: c.forumIds,
              threads: c.threads.slice(1),
              nextThreadPage: c.nextThreadPage,
              threadIds: c.threadIds,
            })
          : c.nextThreadPage !== null
            ? begin('threads', {
                forums: c.forums,
                nextForumPage: c.nextForumPage,
                forumIds: c.forumIds,
                page: c.nextThreadPage,
                previousIds: c.threadIds,
              })
            : nextForum();
      let next: VerintCursor | null;
      if (c.stream === 'users')
        next =
          page.next !== null ? { ...c, page: page.next, previousIds: page.ids } : begin('forums');
      else if (c.stream === 'forums')
        next = page.rows.length
          ? begin('threads', {
              forums: page.rows.map((row) => ({
                id: String(row.Id),
                groupId: externalId(object(row.Group).Id),
              })),
              nextForumPage: page.next,
              forumIds: page.ids,
            })
          : page.next !== null
            ? { ...c, page: page.next, previousIds: page.ids }
            : null;
      else if (c.stream === 'threads')
        next = threads.length
          ? begin('replies', {
              forums: c.forums,
              nextForumPage: c.nextForumPage,
              forumIds: c.forumIds,
              threads,
              nextThreadPage: page.next,
              threadIds: page.ids,
            })
          : page.next !== null
            ? { ...c, page: page.next, previousIds: page.ids }
            : nextForum();
      else
        next =
          page.next !== null
            ? {
                ...c,
                page: page.next,
                previousIds: page.ids,
                replyAuthors: [...authors]
                  .slice(-REPLY_AUTHOR_CACHE)
                  .map(([id, author]) => ({ id, author })),
              }
            : nextThread();
      if (skipped)
        warnings.push(
          'Records without a valid author/date or marked deleted/unapproved did not create activity',
        );
      return {
        fragments,
        activities,
        nextCursor: next,
        stats: { requests: counter.requests, records: page.received, skipped },
        warnings: [...new Set(warnings)],
        ...(next === null
          ? { pieceStore: { ...ctx.pieceStore, 'verint:lastCompletedAt': ctx.now() } }
          : {}),
      };
    },
  };
}
export const verintConnector = createVerintConnector();
