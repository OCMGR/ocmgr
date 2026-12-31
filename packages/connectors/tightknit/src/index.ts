import { ApiError } from '@ocmgr/connector-http';
import { type BackfillPage, type ConnectorContext, compareInstants } from '@ocmgr/core';
import { z } from 'zod';
import { type ClientOptions, TightknitClient } from './client.js';
import { Feed, Post, parsePost, postFact } from './parse.js';

export * from './client.js';
export * from './parse.js';
export const TightknitCursor = z.object({
  phase: z.enum(['feeds', 'posts']).default('feeds'),
  feedPage: z.number().int().nonnegative().default(0),
  feeds: z.array(Feed).default([]),
  feedIndex: z.number().int().nonnegative().default(0),
  moreFeeds: z.boolean().default(false),
  page: z.number().int().nonnegative().default(0),
  highWater: z.string().nullable().default(null),
  previous: z.string().nullable().default(null),
  /**
   * Every in-scope feed this pass has listed so far. When the pass ends, a
   * watermark for any other feed (archived, deleted, or its channel no longer
   * read) is pruned, keeping the piece store bounded. A cursor without this
   * field starts empty; the cost is one full walk of a feed whose mark that
   * prunes.
   */
  seen: z.array(z.string()).default([]),
  /**
   * A walk: read every feed whole, ignoring the marks. A poll stops at each
   * feed's mark, and reads a feed with no mark only from
   * `baseline`; a post the poll left behind is reachable only by a walk that
   * does not stop at the mark the poll then set.
   */
  ignoreMarks: z.boolean().default(false),
  /**
   * A poll's start for a feed it has no mark for (ISO): newly selected, or the
   * companion newly switched on. Posts created before it are history, which a
   * walk reads; a poll would label them live (ADR 0037's amendments).
   */
  baseline: z.string().nullable().default(null),
  /** The first live poll’s cutoff, retained separately from the moving watermark. */
  floor: z.string().nullable().default(null),
});
export type TightknitCursor = z.infer<typeof TightknitCursor>;
const InterruptedFeed = TightknitCursor.pick({
  page: true,
  highWater: true,
  previous: true,
  floor: true,
});
type InterruptedFeed = z.infer<typeof InterruptedFeed>;
/** Where a pass starts a feed: its mark, the poll baseline, or nowhere for a walk. */
function startFor(
  c: TightknitCursor,
  marks: Record<string, string>,
  floors: Record<string, string>,
  interrupted: Record<string, InterruptedFeed>,
  feedId: string,
) {
  const fresh = { page: 0, highWater: null };
  if (c.ignoreMarks) return { ...fresh, previous: null, floor: null };
  // A 404 ends a pass without completing its coverage. Resume the original
  // cutoff even if the returning feed falls before the poll's baseline.
  const floor = c.baseline === null ? null : (floors[feedId] ?? null);
  const pending = interrupted[feedId];
  if (pending) return { ...pending, floor: pending.floor ?? floor };
  const mark = marks[feedId];
  // A watermark only decides when to stop paging. Older posts can share a
  // page with new ones. Only feeds first seen on a live poll have a floor.
  if (mark !== undefined) return { ...fresh, previous: mark, floor };
  return { ...fresh, previous: c.baseline, floor: c.baseline };
}
const Envelope = z.object({
  records: z.array(z.unknown()),
  has_next: z.boolean(),
  total_records: z.number().int().nonnegative(),
});
const STATE_KEY = 'tightknit:watermarks';
const FLOORS_KEY = 'tightknit:floors';
const INTERRUPTED_KEY = 'tightknit:interrupted';
/** At the end of a whole pass, drop the marks of feeds it did not list. */
function pruneMarks(
  marks: Record<string, string>,
  floors: Record<string, string>,
  seen: readonly string[],
): void {
  const keep = new Set(seen);
  for (const entries of [marks, floors])
    for (const id of Object.keys(entries)) if (!keep.has(id)) delete entries[id];
}
export function createTightknitStream(options: ClientOptions = {}) {
  const client = (ctx: ConnectorContext<unknown>) =>
    new TightknitClient(ctx.credentials.tightknitApiKey ?? '', {
      ...options,
      deferRateLimits: ctx.deferRateLimits ?? false,
    });
  return {
    async verify(ctx: ConnectorContext<unknown>) {
      if (!ctx.credentials.tightknitApiKey) return { ok: false, feeds: 0, permissions: [] };
      try {
        const me = z
          .object({ permissions: z.array(z.string()) })
          .parse(await client(ctx).get('/api_key/me', {}, ctx.signal));
        const feeds = Envelope.parse(
          await client(ctx).get(
            '/feeds',
            { page: 0, per_page: 1, is_archived: 'false' },
            ctx.signal,
          ),
        );
        return { ok: true, feeds: feeds.total_records, permissions: me.permissions };
      } catch {
        return { ok: false, feeds: 0, permissions: [] };
      }
    },
    /**
     * `channels` is the Slack connection's own reading scope for this run:
     * public, unarchived and selected. A feed mirrors one Slack channel, so a
     * feed outside that scope (a private channel, or one the operator left out)
     * is never read, and its posts cannot reach the graph through this door.
     */
    async backfill(
      ctx: ConnectorContext<unknown>,
      cursor: TightknitCursor | null,
      channels: readonly { id: string }[],
      channelStillSelected?: (id: string) => Promise<boolean>,
    ): Promise<BackfillPage<TightknitCursor>> {
      const allowed = new Set(channels.map((channel) => channel.id));
      const c = cursor ?? TightknitCursor.parse({});
      const marks = z.record(z.string(), z.string()).parse(ctx.pieceStore?.[STATE_KEY] ?? {});
      const floors = z.record(z.string(), z.string()).parse(ctx.pieceStore?.[FLOORS_KEY] ?? {});
      // Keep incomplete walks until recovered, including across passes where
      // the feed is absent from enumeration. These hold only pagination state.
      const interrupted = z
        .record(z.string(), InterruptedFeed)
        .parse(ctx.pieceStore?.[INTERRUPTED_KEY] ?? {});
      const out: BackfillPage<TightknitCursor> = {
        fragments: [],
        activities: [],
        nextCursor: null,
        stats: { skipped: 0 },
        threads: [],
        pieceStore: {
          ...ctx.pieceStore,
          [STATE_KEY]: marks,
          [FLOORS_KEY]: floors,
          [INTERRUPTED_KEY]: interrupted,
        },
      };
      if (!ctx.credentials.tightknitApiKey) return out;
      const listFeeds = async () =>
        Envelope.parse(
          await client(ctx).get(
            '/feeds',
            { page: c.feedPage, per_page: 50, is_archived: 'false' },
            ctx.signal,
          ),
        );
      // The cursor can carry yesterday's Slack list. Apply current visibility
      // to the feed metadata that leaves this page as well as its posts.
      const channelAccess = new Map<string, boolean>();
      const canRead = async (feed: Feed) => {
        const id = feed.slack_channel_id;
        if (!id || feed.is_archived || feed.slack_channel_is_private === true || !allowed.has(id))
          return false;
        if (channelStillSelected && !channelAccess.has(id))
          channelAccess.set(id, await channelStillSelected(id));
        return channelAccess.get(id) !== false;
      };
      if (c.phase === 'feeds') {
        const page = await listFeeds();
        const feeds: Feed[] = [];
        for (const row of page.records) {
          const feed = Feed.parse(row);
          if (await canRead(feed)) feeds.push(feed);
        }
        if (page.has_next && page.records.length === 0)
          throw new Error('Tightknit returned a non-advancing feed page.');
        const seen = [...c.seen, ...feeds.map((f) => f.id)];
        out.nextCursor = feeds.length
          ? {
              ...c,
              phase: 'posts',
              feeds,
              feedIndex: 0,
              moreFeeds: page.has_next,
              ...startFor(c, marks, floors, interrupted, feeds[0]?.id ?? ''),
              seen,
            }
          : page.has_next
            ? { ...c, feedPage: c.feedPage + 1, seen }
            : null;
        if (!out.nextCursor) pruneMarks(marks, floors, seen);
        return out;
      }
      const saved = c.feeds[c.feedIndex];
      if (!saved) throw new Error('Invalid Tightknit cursor: missing feed.');
      // The post endpoint is keyed by feed alone. Re-read the bounded listing
      // page to bind that feed to its live Slack channel before reading posts.
      const current = (await listFeeds()).records.map((row) => Feed.parse(row));
      const feed = current.find((row) => row.id === saved.id);
      const nextFeed = () => {
        const next = c.feeds[c.feedIndex + 1];
        if (next)
          out.nextCursor = {
            ...c,
            feedIndex: c.feedIndex + 1,
            ...startFor(c, marks, floors, interrupted, next.id),
          };
        else if (c.moreFeeds)
          out.nextCursor = TightknitCursor.parse({
            feedPage: c.feedPage + 1,
            seen: c.seen,
            ignoreMarks: c.ignoreMarks,
            baseline: c.baseline,
          });
        else pruneMarks(marks, floors, c.seen);
      };
      if (!feed || !(await canRead(feed))) {
        nextFeed();
        out.stats.skippedFeeds = 1;
        return out;
      }
      let page: z.infer<typeof Envelope>;
      let missing = false;
      try {
        page = Envelope.parse(
          await client(ctx).get(
            `/feeds/${encodeURIComponent(feed.id)}/posts`,
            { page: c.page, per_page: 50, sort: 'newest' },
            ctx.signal,
          ),
        );
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 404) throw error;
        // This feed disappeared after enumeration; finish it without blocking
        // the other feeds, and retain only a count, never the provider body.
        page = { records: [], has_next: false, total_records: 0 };
        missing = true;
        interrupted[feed.id] = InterruptedFeed.parse(c);
        out.stats.missingFeeds = 1;
        out.warnings = ['1 Tightknit feed unavailable (404); continuing the walk.'];
      }
      if (page.has_next && page.records.length === 0)
        throw new Error('Tightknit returned a non-advancing post page.');
      const posts: Post[] = [];
      let malformed = 0;
      for (const raw of page.records) {
        const parsed = Post.safeParse(raw);
        if (parsed.success) posts.push(parsed.data);
        else malformed++;
      }
      if (malformed) {
        out.stats.malformedPosts = malformed;
        out.warnings = [...(out.warnings ?? []), `${malformed} malformed Tightknit post skipped.`];
      }
      // Every author, not only the site posts' that need one for an activity:
      // the lookup is also how the Slack connection reads an author it has not
      // read yet, so a Slack-authored post's thread fact resolves its root
      // account and erasure can find it.
      const authorIds = [
        ...new Set(posts.flatMap((p) => (p.author.slack_user_id ? [p.author.slack_user_id] : []))),
      ];
      const known = ctx.knownIdentityExternalIds
        ? await ctx.knownIdentityExternalIds(authorIds)
        : new Set<string>();
      let highWater = c.highWater;
      let skipped = 0;
      // Where an incremental walk may stop. The v0 contract does not say
      // which timestamp `sort=newest` orders by: a post carries
      // created_at, content_created_at and latest_activity_at, and a Slack
      // message Tightknit imports late has an old content_created_at but a new
      // created_at. So the walk never stops at the first post older than the
      // mark. It stops after a whole page on which every post is older than
      // the mark by each timestamp that could be the sort key. Each of the
      // three is at or after content_created_at, so whichever one the sort
      // uses, every later page is older still and cannot hold a post created
      // after the mark. A timestamp the page itself shows out of order is not
      // the sort key and does not count: otherwise an old post with a reply
      // since the mark, on every page, would keep the walk going to the end of
      // the feed on every run. content_created_at always counts, which can
      // only make the walk read further. The cost is a page or two of overlap
      // per feed per run; posts re-read in that overlap are deduplicated by
      // their external id (`msg:<channel>:<ts>`) at insert.
      const mark = c.previous ? Date.parse(c.previous) : null;
      const inOrder = (field: 'created_at' | 'latest_activity_at') => {
        let previous = Number.POSITIVE_INFINITY;
        for (const post of posts) {
          const at = post[field];
          if (!at) continue;
          const t = Date.parse(at);
          if (t > previous) return false;
          previous = t;
        }
        return true;
      };
      const keys = [
        'content_created_at' as const,
        ...(['created_at', 'latest_activity_at'] as const).filter(inOrder),
      ];
      const latest = (post: Post) =>
        Math.max(...keys.flatMap((k) => (post[k] ? [Date.parse(post[k] as string)] : [])));
      const reached =
        malformed === 0 &&
        mark !== null &&
        posts.length > 0 &&
        posts.every((p) => latest(p) < mark);
      for (const post of posts) {
        if (!highWater || Date.parse(post.content_created_at) > Date.parse(highWater))
          highWater = post.content_created_at;
        // Every post read describes its thread, whoever wrote it.
        const fact = postFact(ctx, feed, post);
        if (fact) out.threads?.push(fact);
        // A Slack-authored post is already Slack's own row: no activity here.
        if (post.source === 'slack') continue;
        // Before a new feed's baseline: history, left to a walk.
        if (c.floor !== null && compareInstants(post.content_created_at, c.floor) < 0) continue;
        const activity = parsePost(ctx, feed, post, known);
        if (activity) out.activities.push(activity);
        else skipped++;
      }
      out.stats.skipped = skipped + malformed;
      if (skipped)
        out.warnings = [
          ...(out.warnings ?? []),
          `${skipped} Tightknit site posts skipped: no usable Slack message or existing Slack author identity.`,
        ];
      if (page.has_next && !reached) out.nextCursor = { ...c, page: c.page + 1, highWater };
      else {
        // Posts older than the mark are read too, so a pass that finds
        // nothing newer must not pull the mark back to them. A feed read from
        // a baseline is marked at least there, so the next poll stops early.
        const reachedTo =
          c.floor !== null && (!highWater || Date.parse(c.floor) > Date.parse(highWater))
            ? c.floor
            : highWater;
        const prior = marks[feed.id];
        if (!missing) {
          if (reachedTo && (!prior || Date.parse(reachedTo) > Date.parse(prior)))
            marks[feed.id] = reachedTo;
          if (c.floor !== null) floors[feed.id] = c.floor;
          delete interrupted[feed.id];
        }
        nextFeed();
      }
      return out;
    },
  };
}
