import { createHash, timingSafeEqual } from 'node:crypto';
import type {
  BackfillPage,
  Connector,
  ConnectorContext,
  ConnectorSetup,
  WebhookRequest,
} from '@ocmgr/core';
import {
  ConnectorCheckpointError,
  ConnectorRateLimitError,
  verificationFailure,
} from '@ocmgr/core';
import { z } from 'zod';
import { BevyApiError, BevyClient, type BevyClientOptions } from './client.js';
import { BevyConfig, BevyCursor } from './config.js';
import { empty, id, object, parseRow, parseWebhook, requiredId, rowSchema, text } from './parse.js';

export * from './client.js';
export * from './config.js';
export * from './parse.js';

type Ctx = ConnectorContext<BevyConfig>;
export const bevySetup: ConnectorSetup = {
  auth: { kind: 'secret' },
  inputs: [
    { name: 'baseUrl', label: 'Bevy community HTTPS origin', kind: 'url', required: true },
    { name: 'apiKey', label: 'HQ administrator API key', kind: 'secret', required: true },
    {
      name: 'resourcePaths',
      label: 'Tenant API resource paths',
      kind: 'json',
      required: true,
      description:
        'Confirm chapters, chapterMembers ({chapterId}), events and attendees ({eventId}) against the tenant OpenAPI. The public reference does not currently publish this contract.',
    },
    { name: 'apiVersion', label: 'API Accept version', kind: 'string', required: false },
    { name: 'pageSize', label: 'Records per page', kind: 'json', required: false },
    {
      name: 'webhookHeader',
      label: 'Webhooks Secret Key (header name)',
      kind: 'string',
      required: false,
    },
    { name: 'webhookSecret', label: 'Webhooks Secret', kind: 'secret', required: false },
    {
      name: 'enabled',
      label: 'Enable recurring sync after tenant contract validation',
      kind: 'boolean',
      required: false,
    },
    { name: 'idp', label: 'Shared identity-provider scope', kind: 'string', required: false },
  ],
  humanSteps: [
    {
      human_url: 'https://help.bevy.com/hc/en-us/articles/20800961964695-Using-Public-Bevy-APIs',
      what_to_say:
        'An HQ administrator copies their API key from the API Key tab of their Bevy account profile. Enter it in HQ administrator API key.',
    },
    {
      human_url: 'https://help.bevy.com/hc/en-us/articles/21156148264215-Bevy-API-Reference',
      what_to_say:
        'Obtain the tenant OpenAPI reference and confirm complete, paginated user/chapter/member/team/event/attendee reads, including past events, cancelled registrations and former members. Enter the paths from that reference in Tenant API resource paths. Bevy must confirm these reads before the source is relied on; entering paths does not prove the history is complete.',
    },
    {
      human_url: 'https://help.bevy.com/hc/en-us/articles/1500001777062-Configure-webhooks',
      what_to_say:
        'In Admin Settings → General → Webhooks, set the Datum HTTPS webhook URL, set Webhooks Secret Key to the header name in Webhooks Secret Key (header name) (default x-bevy-secret), set Webhooks Secret to the value in Webhooks Secret, and enable user, attendee, event, chapter, chapter-member and event-people updates.',
    },
  ],
  verify: {
    description:
      'Check paginated administrator user and chapter reads; report the unresolved tenant history and API contract gates.',
  },
};

function cursor(stream: BevyCursor['stream'], page = 1): BevyCursor {
  return {
    version: 1,
    previousIds: [],
    stream,
    page,
    parentPage: 1,
    parents: [],
    parentIndex: 0,
    nextParentPage: null,
    count: null,
    parentCount: null,
    rereading: false,
  };
}
/**
 * Fail malformed pagination visibly rather than quietly declaring history
 * complete — but distinguish a broken *contract* from a broken *row*.
 *
 * A page that ends early, jumps a page, contradicts its own continuation or
 * repeats an ID is a pagination fault and throws: skipping would hide it.
 * A single row with no usable ID is dropped and counted. Throwing for it would
 * strand the page and, because the parent list is a mandatory node in a chapter
 * or event walk, every chapter, event and attendee behind it.
 */
export function readPage(
  value: unknown,
  current: number,
  size: number,
): {
  rows: Record<string, unknown>[];
  ids: string[];
  next: number | null;
  count?: number;
  skipped: number;
  warnings: string[];
} {
  const data = z
    .object({
      results: z.array(rowSchema).max(100),
      count: z.number().int().nonnegative().optional(),
      pagination: z
        .object({ next_page: z.number().int().positive().nullable().optional() })
        .optional(),
    })
    .parse(value);
  let next: number | null;
  if (data.pagination && 'next_page' in data.pagination) next = data.pagination.next_page ?? null;
  else if (data.count !== undefined) next = current * size < data.count ? current + 1 : null;
  else throw new Error('Bevy response has no count or next_page pagination contract.');
  if (next !== null && next !== current + 1)
    throw new Error('Bevy pagination did not advance by one page.');
  if (data.count !== undefined && data.count > current * size && next === null)
    throw new Error('Bevy pagination ended before the reported count.');
  if (data.count !== undefined && next !== null && current * size >= data.count)
    throw new Error('Bevy continuation contradicts the reported count.');
  if (data.results.length > size || (next !== null && data.results.length === 0))
    throw new Error('Bevy pagination has an invalid page size or an empty continuation page.');
  const warnings: string[] = [];
  const expected =
    data.count === undefined
      ? undefined
      : Math.min(size, Math.max(0, data.count - (current - 1) * size));
  if (expected !== undefined && data.results.length > expected)
    throw new Error('Bevy page length contradicts the reported count.');
  // A page *shorter* than the count implies is ordinary: a tenant that filters a
  // suspended member out of `results` while still counting it returns 99 rows
  // against 100. Warn and continue, since refusing this benign drift would
  // prevent the connection from advancing.
  if (expected !== undefined && data.results.length < expected)
    warnings.push(
      `Bevy returned ${data.results.length} of the ${expected} records its count implies for this page; the source may be filtering rows it still counts.`,
    );
  const rows = data.results.filter((row) => id(row.id) !== undefined);
  const ids = rows.map((row) => requiredId(row.id));
  if (new Set(ids).size !== ids.length) throw new Error('Bevy page contains duplicate record IDs.');
  return {
    rows,
    ids,
    next,
    ...(data.count === undefined ? {} : { count: data.count }),
    skipped: data.results.length - rows.length,
    warnings,
  };
}
function verifyWebhook(ctx: Ctx, req: WebhookRequest): void {
  const secret = ctx.credentials.webhookSecret;
  if (!secret) throw new Error('Bevy webhookSecret is not configured.');
  if (req.method.toUpperCase() !== 'POST') throw new Error('Bevy webhook requires POST.');
  const found = Object.entries(req.headers).find(
    ([name]) => name.toLowerCase() === ctx.config.webhookHeader.toLowerCase(),
  )?.[1];
  if (!found) throw new Error('Invalid Bevy webhook secret header.');
  const expected = createHash('sha256').update(secret).digest();
  const actual = createHash('sha256').update(found).digest();
  if (!timingSafeEqual(expected, actual)) throw new Error('Invalid Bevy webhook secret header.');
}

const coverageWarning =
  'Bevy API paths, former chapter members, complete activity history and 15-minute freshness require tenant validation; this adapter does not yet establish Common Room parity.';
export function createBevyConnector(
  options: BevyClientOptions = {},
): Connector<BevyConfig, BevyCursor> {
  function client(ctx: Ctx): BevyClient {
    return new BevyClient(
      ctx.config,
      ctx.credentials.apiKey ?? '',
      options,
      ctx.signal,
      ctx.deferRateLimits,
    );
  }
  return {
    name: 'bevy',
    source: 'bevy',
    durableState: true,
    polling: {
      intervalMinutes: 15,
      defaultEnabled: false,
      // Every cycle re-walks every stream from page 1;
      // `bevy:lastComplete` is not a lower bound.
      walk: 'reconciliation',
    },
    identityScopeKeys: ['baseUrl', 'idp', 'resourcePaths'],
    // `prepareConnectionWebhook` gates the webhook-URL endpoint on the pair
    // `verifyWebhook && webhookSecretKey` (`packages/engine/src/hookdeck.ts`),
    // so without this an operator following the setup instructions would get
    // `status: 'unsupported'` when requesting a destination URL.
    webhookSecretKey: 'webhookSecret',
    setup: bevySetup,
    configSchema: BevyConfig,
    cursorSchema: BevyCursor,
    async verify(ctx) {
      try {
        const api = client(ctx);
        const users = readPage(
          await api.get(ctx.config.resourcePaths.users, 1),
          1,
          ctx.config.pageSize,
        );
        const chapters = readPage(
          await api.get(ctx.config.resourcePaths.chapters, 1),
          1,
          ctx.config.pageSize,
        );
        return {
          ok: true,
          message: 'Bevy user and chapter reads succeeded; production coverage remains unverified.',
          details: {
            users: users.rows.length,
            chapters: chapters.rows.length,
            apiVersion: ctx.config.apiVersion,
            coverageVerified: false,
            warnings: [coverageWarning],
          },
        };
      } catch (error) {
        // A rate limit is the vendor saying "not now", not "these credentials
        // are wrong", and reporting it as the second sends an operator to
        // rotate a valid key.
        if (error instanceof ConnectorRateLimitError) throw error;
        return {
          ok: false,
          message: verificationFailure('bevy', error),
          details: {},
        };
      }
    },
    async discover(ctx) {
      const api = client(ctx);
      const chapters: { id: string; name: string; url?: string }[] = [];
      let page: number | null = 1;
      while (page !== null) {
        if (api.requests >= 100)
          throw new Error(
            'Bevy chapter discovery exceeds 100 pages; use paginated ingestion for a complete walk.',
          );
        const result = readPage(
          await api.get(ctx.config.resourcePaths.chapters, page),
          page,
          ctx.config.pageSize,
        );
        for (const row of result.rows) {
          const url = text(row.url);
          chapters.push({
            id: requiredId(row.id),
            name: text(row.title) ?? requiredId(row.id),
            ...(url ? { url } : {}),
          });
        }
        page = result.next;
      }
      return { chapters, warnings: [coverageWarning] };
    },
    async backfill(ctx, input): Promise<BackfillPage<BevyCursor>> {
      const scope = JSON.stringify([
        ctx.config.baseUrl,
        ctx.config.apiVersion,
        ctx.config.pageSize,
        ctx.config.idp,
        ctx.config.resourcePaths,
        // A different ordering is a different walk: a cursor saved under one
        // means nothing under the other.
        ctx.config.ordering,
      ]);
      const current = input ? BevyCursor.parse(input) : { ...cursor('users'), scope };
      if (current.scope !== scope)
        throw new ConnectorCheckpointError(
          'Bevy cursor scope is missing or changed; explicitly restart with a null cursor.',
        );
      const store = { ...ctx.pieceStore };
      const today = ctx.now().slice(0, 10);
      const budget = object(store['bevy:budget']);
      const used =
        budget.day === today && typeof budget.requests === 'number' ? budget.requests : 0;
      if (used >= 9000)
        throw new ConnectorRateLimitError(
          Math.max(
            1,
            Math.ceil((Date.parse(`${today}T00:00:00Z`) + 86400000 - Date.parse(ctx.now())) / 1000),
          ),
        );
      const api = client(ctx);
      let path = ctx.config.resourcePaths[current.stream];
      const parent = current.parents[current.parentIndex];
      const childStream = ['chapterMembers', 'chapterTeam', 'attendees'].includes(current.stream);
      if (childStream) {
        if (!parent || id(parent) !== parent)
          throw new Error('Bevy child cursor has no valid parent ID.');
        path = path
          .replace('{chapterId}', encodeURIComponent(parent))
          .replace('{eventId}', encodeURIComponent(parent));
      }
      /**
       * The cursor that leaves this parent behind entirely: the next parent,
       * then the next page of parents, then the next stream. It mirrors the
       * tail of the ordinary advance below, which only ever runs on a page that
       * came back.
       */
      const skipParent = (): BevyCursor | null => {
        if (current.parentIndex + 1 < current.parents.length)
          return {
            ...current,
            stream: current.stream === 'attendees' ? 'attendees' : 'chapterMembers',
            parentIndex: current.parentIndex + 1,
            page: 1,
            previousIds: [],
            count: null,
            rereading: false,
          };
        if (current.nextParentPage)
          return {
            ...cursor(
              current.stream === 'attendees' ? 'events' : 'chapters',
              current.nextParentPage,
            ),
            previousIds: current.parents,
            count: current.parentCount,
          };
        return current.stream === 'attendees' ? null : cursor('events');
      };
      let page: ReturnType<typeof readPage>;
      try {
        page = readPage(await api.get(path, current.page), current.page, ctx.config.pageSize);
      } catch (error) {
        // A page past the end. Django REST Framework's page-number paginator
        // answers an out-of-range `page` with 404 "Invalid page", and a
        // deletion between two requests is enough to make the page `next`
        // promised out of range (101 users, page size 100, one deleted).
        // Re-read the page before to find the end without retrying an absent
        // page forever or dropping the rest of a live parent.
        if (error instanceof BevyApiError && error.status === 404 && current.page > 1) {
          store['bevy:budget'] = { day: today, requests: used + api.requests };
          return {
            fragments: [],
            activities: [],
            nextCursor: {
              ...current,
              page: current.page - 1,
              previousIds: [],
              rereading: true,
              count: null,
              scope,
            },
            pieceStore: store,
            stats: { requests: api.requests },
            warnings: [
              coverageWarning,
              `Bevy no longer has page ${current.page} of ${current.stream}; records were deleted during the walk, so the page before is re-read.`,
            ],
          };
        }
        // An archived or private chapter answers 403/404 for every one of its
        // children. Skip the parent explicitly so the walk can reach later
        // chapters, events and attendees without a returned child page.
        // A parent *list* failing is fatal: there is nothing to skip to.
        if (!childStream || !(error instanceof BevyApiError) || ![403, 404].includes(error.status))
          throw error;
        const next = skipParent();
        if (next) next.scope = scope;
        store['bevy:budget'] = { day: today, requests: used + api.requests };
        if (next === null) store['bevy:lastComplete'] = ctx.now();
        return {
          fragments: [],
          activities: [],
          nextCursor: next,
          pieceStore: store,
          stats: { requests: api.requests, skippedParents: 1 },
          warnings: [
            coverageWarning,
            `Bevy returned ${error.status} for ${current.stream} of ${parent}; that parent is archived, private or deleted, so it was skipped and the walk continued.`,
          ],
        };
      }
      const ids = page.ids;
      // Skipped while re-reading a page the list shifted records onto: the
      // duplicates are what recovery is made of, not a fault.
      if (!current.rereading && ids.some((id) => current.previousIds.includes(id)))
        throw new Error(
          'Bevy pagination overlaps the previous page; restart and reconcile source counts.',
        );
      const out = empty();
      out.warnings.push(...page.warnings);
      out.skipped += page.skipped;
      if (page.skipped)
        out.warnings.push(
          `Bevy returned ${page.skipped} ${current.stream} record(s) with no valid immutable ID; they were skipped.`,
        );
      // Asking for an ordering is not the same as getting one: Django REST
      // Framework ignores `ordering` on a view that has not enabled it, in
      // silence. Ascending IDs are the thing actually relied on, so check them.
      const numeric = ids.map(Number);
      if (
        ctx.config.ordering === 'id' &&
        numeric.every(Number.isFinite) &&
        numeric.some((value, index) => index > 0 && value <= (numeric[index - 1] ?? 0))
      )
        out.warnings.push(
          'Bevy ignored the requested ascending ID ordering; a record created or deleted during this walk can be returned twice or not at all.',
        );
      for (const row of page.rows) {
        if (parent) {
          const kind = current.stream === 'attendees' ? 'event' : 'chapter';
          for (const supplied of [row[`${kind}_id`], object(row[kind]).id])
            if (supplied !== undefined && supplied !== null && requiredId(supplied) !== parent)
              throw new Error('Bevy child record belongs to a different parent.');
        }
        parseRow(
          ctx,
          current.stream,
          {
            ...row,
            ...(current.stream === 'chapterMembers' || current.stream === 'chapterTeam'
              ? { chapter_id: parent }
              : {}),
            ...(current.stream === 'attendees' ? { event_id: parent } : {}),
          },
          out,
        );
      }
      // Continuing within this stream; a change of stream starts a new baseline.
      const carry = { count: page.count ?? null, rereading: false };
      const fresh = { count: null, rereading: false };
      let next: BevyCursor | null = null;
      if (current.stream === 'users')
        next = page.next
          ? { ...current, ...carry, page: page.next, previousIds: ids }
          : cursor('chapters');
      else if (current.stream === 'chapters' || current.stream === 'events') {
        if (ids.length)
          next = {
            ...cursor(current.stream === 'chapters' ? 'chapterMembers' : 'attendees'),
            parents: ids,
            parentPage: current.page,
            nextParentPage: page.next,
            parentCount: page.count ?? null,
          };
        else if (page.next) next = { ...current, ...carry, page: page.next, previousIds: ids };
        else next = current.stream === 'chapters' ? cursor('events') : null;
      } else if (page.next) next = { ...current, ...carry, page: page.next, previousIds: ids };
      else if (current.stream === 'chapterMembers')
        next = { ...current, stream: 'chapterTeam', page: 1, previousIds: [], ...fresh };
      else if (current.parentIndex + 1 < current.parents.length)
        next = {
          ...current,
          stream: current.stream === 'chapterTeam' ? 'chapterMembers' : 'attendees',
          parentIndex: current.parentIndex + 1,
          page: 1,
          previousIds: [],
          ...fresh,
        };
      else if (current.nextParentPage)
        next = {
          ...cursor(
            current.stream === 'chapterTeam' ? 'chapters' : 'events',
            current.nextParentPage,
          ),
          previousIds: current.parents,
          // The parent list's own total, kept across the child walk that
          // separated its two pages, so a deletion there is still detectable.
          count: current.parentCount,
        };
      else next = current.stream === 'chapterTeam' ? cursor('events') : null;
      // A total that fell since the previous page of this stream means records
      // were deleted underneath the walk. Offset pagination then moved every
      // later row backwards by that many positions — including rows not yet
      // returned, which have slid onto pages already read and would never be
      // returned at all. `previousIds` cannot see that: it detects overlap, and
      // this is a gap. Walk back far enough to cover the shift.
      // Re-reading costs requests and nothing else, because activities dedupe
      // on `externalId` and fragments are append-only observations.
      const shrank =
        current.count !== null && page.count !== undefined ? current.count - page.count : 0;
      if (shrank > 0 && !current.rereading && current.page > 1) {
        const back = Math.min(current.page - 1, Math.ceil(shrank / ctx.config.pageSize));
        next = {
          ...current,
          page: current.page - back,
          previousIds: [],
          rereading: true,
          count: page.count ?? null,
        };
        out.warnings.push(
          `Bevy reported ${shrank} fewer ${current.stream} record(s) than on the previous page; re-reading ${back} page(s) so records the deletion shifted across a page boundary are not skipped.`,
        );
      }
      if (next) next.scope = scope;
      store['bevy:budget'] = { day: today, requests: used + api.requests };
      if (next === null) store['bevy:lastComplete'] = ctx.now();
      const { skipped, ...parsed } = out;
      return {
        ...parsed,
        nextCursor: next,
        pieceStore: store,
        stats: {
          requests: api.requests,
          records: page.rows.length + page.skipped,
          ...(skipped ? { skipped } : {}),
        },
        warnings: [...new Set([coverageWarning, ...out.warnings])],
      };
    },
    verifyWebhook,
    async handleWebhook(ctx, req) {
      if (!ctx.webhookVerified) verifyWebhook(ctx, req);
      let raw: unknown;
      try {
        raw = JSON.parse(req.rawBody);
      } catch {
        throw new Error('Bevy webhook contains invalid JSON.');
      }
      const out = parseWebhook(ctx, raw);
      for (const warning of out.warnings) ctx.log?.(warning);
      return {
        fragments: out.fragments,
        activities: out.activities,
        labels: out.labels,
        // Two deliveries with the same body under different Bevy event names
        // are two events; hashing the body alone would make them one.
        providerEventId: createHash('sha256')
          .update(
            Object.entries(req.headers).find(
              ([key]) => key.toLowerCase() === 'x-bevy-event',
            )?.[1] ?? '',
          )
          .update('\0')
          .update(req.rawBody)
          .digest('hex'),
      };
    },
  };
}
export const bevyConnector = createBevyConnector();
