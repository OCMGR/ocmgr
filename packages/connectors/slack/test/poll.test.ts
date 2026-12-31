/**
 * Slack polls: after the first walk, a null cursor is an incremental poll
 * that reads only what can have moved.
 */
import { type ConnectorContext, ConnectorRateLimitError } from '@ocmgr/core';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeTightknit } from '../../tightknit/test/fake-tightknit.js';
import {
  baselineTs,
  createSlackApiConnector,
  SLACK_POLL_STATE,
  SlackApiConfig,
  SlackApiCursor,
  SlackPollState,
} from '../src/index.js';
import { type FakeOptions, fakeSlack } from './fake-slack.js';

const T0 = Date.parse('2026-10-05T08:00:00Z');
const at = (hours: number) => new Date(T0 + hours * 3_600_000).toISOString();

type Tightknit = Awaited<ReturnType<typeof fakeTightknit>>;
let tightknit: Tightknit | null = null;
afterEach(async () => {
  await tightknit?.close();
  tightknit = null;
});

async function harness(
  config: Record<string, unknown>,
  options: FakeOptions & {
    tightknitPageSize?: number;
    deferRateLimits?: boolean;
    /** When the connection's last completed ingest began, as runBackfill reads it. */
    lastCompletedIngestAt?: string;
    /** Whether the engine records the run as a poll; absent, as outside the engine. */
    pollRun?: boolean;
  } = {},
) {
  const slack = fakeSlack(options);
  const parsed = SlackApiConfig.parse({ pacing: 0, enabled: true, ...config });
  if (parsed.tightknit.enabled) {
    tightknit = await fakeTightknit({ pageSize: options.tightknitPageSize ?? 50 });
    // The fixture feed mirrors #general, which this fake workspace has.
    Object.assign(tightknit.feeds[0] ?? {}, { slack_channel_id: 'C0GENERAL' });
  }
  const tk = tightknit;
  const connector = createSlackApiConnector({
    fetch: (input, init) =>
      String(input).startsWith('https://api.tightknit.ai') && tk
        ? tk.fetch(input, init)
        : slack.fetch(input, init),
    sleep: async () => {},
  });
  let now = at(0);
  let store: Record<string, unknown> = {};
  const live: Array<{ types: readonly string[]; since: string }> = [];
  let eventsLive = false;
  let deliveries: Record<string, string> = {};
  const deliveriesAsked: string[] = [];
  const ctx = (): ConnectorContext<SlackApiConfig> => ({
    connectionId: 'c',
    ingestRunId: `run-${now}`,
    config: parsed,
    credentials: { token: 'fake', ...(parsed.tightknit.enabled ? { tightknitApiKey: 'k' } : {}) },
    now: () => now,
    pieceStore: store,
    deferRateLimits: options.deferRateLimits ?? false,
    ...(options.lastCompletedIngestAt === undefined
      ? {}
      : { lastCompletedIngestAt: options.lastCompletedIngestAt }),
    ...(options.pollRun === undefined ? {} : { pollRun: options.pollRun }),
    knownIdentityExternalIds: async () => new Set(['U1']),
    liveActivitySince: async (types, since) => {
      live.push({ types, since });
      return eventsLive;
    },
    liveDeliveriesByChannel: async (_types, since) => {
      deliveriesAsked.push(since);
      return deliveries;
    },
  });
  /** One chain from `start` to the end, as a scheduled run or an ingest does it. */
  const run = async (start: SlackApiCursor | null = null) => {
    const slackBefore = slack.calls.length;
    const tkBefore = tk?.requests.length ?? 0;
    let cursor = start;
    const activities = [];
    const fragments = [];
    const threads = [];
    let pages = 0;
    let finalStats: Record<string, number>;
    do {
      const page = await connector.backfill(ctx(), cursor);
      pages += 1;
      finalStats = page.stats;
      activities.push(...page.activities);
      fragments.push(...page.fragments);
      threads.push(...(page.threads ?? []));
      store = page.pieceStore ?? store;
      cursor = page.nextCursor;
    } while (cursor !== null);
    return {
      pages,
      finalStats,
      activities,
      fragments,
      threads,
      slack: slack.calls.slice(slackBefore),
      slackParams: slack.params.slice(slackBefore),
      tightknit: (tk?.requests ?? []).slice(tkBefore).map((u) => u.pathname),
    };
  };
  return {
    slack,
    connector,
    ctx,
    run,
    live,
    setNow: (iso: string) => {
      now = iso;
    },
    setEventsLive: (value: boolean) => {
      eventsLive = value;
    },
    /** The newest Events API delivery per channel, as the engine would read it. */
    setDeliveries: (value: Record<string, string>) => {
      deliveries = value;
    },
    deliveriesAsked,
    state: () => SlackPollState.parse(store[SLACK_POLL_STATE] ?? {}),
    store: () => store,
    setStore: (next: Record<string, unknown>) => {
      store = next;
    },
  };
}

describe('Slack polling', () => {
  it('declares an opt-in incremental poll every 30 minutes', () => {
    const connector = createSlackApiConnector();
    expect(connector.polling).toEqual({
      intervalMinutes: 30,
      defaultEnabled: false,
      walk: 'incremental',
    });
    expect(SlackApiConfig.parse({}).enabled).toBe(false);
    expect(connector.setup.inputs.map((i) => i.name)).toContain('enabled');
  });

  it('walks everything first, then a poll with Tightknit on reads only Tightknit and the due channels', async () => {
    const h = await harness({ history: true, tightknit: { enabled: true } });
    const walk = await h.run();
    expect(walk.slack).toContain('users.list');
    expect(walk.slack).toContain('conversations.members');
    expect(walk.slack.filter((m) => m === 'conversations.history')).toHaveLength(2);
    // The walk reads every message; it does not ask for "after" anything.
    expect(walk.slackParams.some((p) => p.oldest !== undefined)).toBe(false);
    expect(h.state()).toMatchObject({
      walkedAt: at(0),
      refreshedAt: at(0),
      history: { C0GENERAL: '1767236400.000300' },
    });

    h.setNow(at(0.5));
    const poll = await h.run();
    // New roots plus one older-root discovery page per channel.
    expect(poll.slack).toEqual([
      ...Array(4).fill(['conversations.info', 'conversations.history']).flat(),
      'conversations.info',
      'conversations.info',
      'auth.test',
    ]);
    // #random had no message to mark it: it is read from the walk's start.
    expect(
      poll.slackParams
        .filter((_, index) => poll.slack[index] === 'conversations.history')
        .map((p) => [p.channel, p.oldest]),
    ).toEqual([
      ['C0GENERAL', '1767236400.000300'],
      ['C0GENERAL', undefined],
      ['C0RANDOM', baselineTs({ since: at(0) })],
      ['C0RANDOM', undefined],
    ]);
    expect(poll.tightknit).toEqual([
      '/admin/v0/feeds',
      '/admin/v0/feeds',
      '/admin/v0/feeds/feed-1/posts',
    ]);
    expect(poll.fragments).toEqual([]);

    // A new message after the mark is read, and moves the mark.
    h.slack.history.C0GENERAL?.unshift({
      type: 'message',
      user: 'U2BOB',
      text: 'later',
      ts: '1767240000.000400',
    });
    h.setNow(at(1));
    const next = await h.run();
    expect(next.activities.map((a) => a.externalId)).toContain('msg:C0GENERAL:1767240000.000400');
    expect(next.activities.some((a) => a.externalId === 'msg:C0GENERAL:1767229200.000100')).toBe(
      false,
    );
    expect(h.state().history.C0GENERAL).toBe('1767240000.000400');
  });

  it('measures an idle poll: four history requests per channel, plus companion discovery and feed checks', async () => {
    const h = await harness({ history: true, tightknit: { enabled: true } });
    await h.run();
    h.setNow(at(0.5));
    const idle = await h.run();
    expect(idle.activities.filter((a) => a.type === 'message')).toHaveLength(1);
    // Two selected channels; one unarchived feed in scope.
    expect(idle.slack).toHaveLength(11); // Includes channel and workspace validation for cached companion actors.
    expect(idle.tightknit).toHaveLength(3);
    // Without history only companion channel and account verification calls Slack.
    const quiet = await harness({ tightknit: { enabled: true } });
    await quiet.run();
    quiet.setNow(at(0.5));
    const bare = await quiet.run();
    expect(bare.slack).toEqual(['conversations.info', 'conversations.info', 'auth.test']);
    expect(bare.tightknit).toHaveLength(3);
    // And with neither, a poll is one empty page and nothing leaves.
    const nothing = await harness({});
    await nothing.run();
    nothing.setNow(at(0.5));
    expect(await nothing.run()).toMatchObject({ pages: 1, slack: [], tightknit: [] });
  });

  it('marks both idle and roster-only polls that leave selected channels to events', async () => {
    const h = await harness({ history: true });
    h.setEventsLive(true);
    expect((await h.run()).finalStats.historySkipped).toBeUndefined();
    h.setNow(at(1));
    expect(await h.run()).toMatchObject({ slack: [], finalStats: { historySkipped: 1 } });
    h.setNow(at(25));
    const roster = await h.run();
    expect(roster.slack).toContain('users.list');
    expect(roster.slack).not.toContain('conversations.history');
    expect(roster.finalStats.historySkipped).toBe(1);

    const empty = await harness({ history: true, channels: ['missing'] });
    await empty.run();
    empty.setEventsLive(true);
    expect((await empty.run()).finalStats.historySkipped).toBeUndefined();
  });

  it('leaves history to a verified Events API subscription and does not call conversations.history', async () => {
    const h = await harness({ history: true, tightknit: { enabled: true } });
    await h.run();
    h.setEventsLive(true);
    h.setNow(at(0.5));
    const poll = await h.run();
    expect(poll.finalStats.historySkipped).toBe(1);
    expect(poll.slack).not.toContain('conversations.history');
    expect(poll.slack).toEqual(['conversations.info', 'conversations.info', 'auth.test']);
    expect(poll.tightknit.length).toBeGreaterThan(0);
    expect(h.live.at(-1)).toEqual({ types: ['message'], since: at(0.5 - 24) });
    // Once the deliveries stop for a day, the poll goes back to history.
    h.setEventsLive(false);
    h.setNow(at(1));
    const resumed = await h.run();
    expect(resumed.slack).toContain('conversations.history');
    expect(resumed.finalStats.historySkipped).toBeUndefined();
  });

  it('never reads a newly selected channel, or newly enabled history, from its beginning in a poll', async () => {
    // Walked with #general only; #random is selected later. Its old message is
    // history, which a poll would label live for a tag-filtered rule.
    const narrow = await harness({ history: true, channels: ['general'] });
    await narrow.run();
    expect(narrow.state().since).toBe(at(0));
    const broad = await harness({ history: true });
    broad.setStore(narrow.store());
    const old = { type: 'message', user: 'U2BOB', text: 'old', ts: '1767229200.000900' };
    const fresh = { type: 'message', user: 'U2BOB', text: 'new', ts: '1791190000.000100' };
    broad.slack.history.C0RANDOM?.push(fresh, old);
    broad.setNow(at(1));
    const poll = await broad.run();
    const ids = poll.activities.map((a) => a.externalId);
    expect(ids).toContain('msg:C0RANDOM:1791190000.000100');
    expect(ids).not.toContain('msg:C0RANDOM:1767229200.000900');
    expect(
      poll.slackParams.find((p) => p.channel === 'C0RANDOM' && p.oldest !== undefined)?.oldest,
    ).toBe(baselineTs({ since: at(0) }));
    expect(broad.state().history.C0RANDOM).toBe('1791190000.000100');

    // History switched on after a walk without it: the poll starts at the
    // walk, not at the beginning of every channel.
    const off = await harness({});
    await off.run();
    const on = await harness({ history: true });
    on.setStore(off.store());
    on.setNow(at(0.5));
    const first = await on.run();
    expect(first.activities.filter((a) => a.type === 'message')).toEqual([]);
    expect(on.state().history).toEqual({
      C0GENERAL: baselineTs({ since: at(0) }),
      C0RANDOM: baselineTs({ since: at(0) }),
    });
  });

  it("reads a Tightknit author the poll has not read yet, so a newcomer's site post is not skipped for good", async () => {
    // The daily refresh read only Alice; Bob joined since and posted twice, on
    // the site and in Slack. Without the lookup the site post is skipped, the
    // feed's mark moves past it, and no later poll reads it again.
    const h = await harness({ tightknit: { enabled: true } }, { userIds: ['U1ALICE'] });
    for (const post of tightknit?.posts ?? [])
      Object.assign((post as { author: object }).author, { slack_user_id: 'U2BOB' });
    await h.run();
    h.setNow(at(0.5));
    const poll = await h.run();
    expect(poll.slack).toEqual([
      'conversations.info',
      'conversations.info',
      'auth.test',
      'users.info',
    ]);
    expect(poll.fragments.some((f) => f.externalId === 'U2BOB')).toBe(true);
    expect(poll.activities.map((a) => a.identityExternalId)).toContain('U2BOB');
    expect(poll.threads.map((t) => t.rootExternalId)).toEqual(['U2BOB', 'U2BOB']);
    // An id Slack does not know stays unknown and is never invented.
    const ghost = await harness({ tightknit: { enabled: true } }, { userIds: ['U1ALICE'] });
    for (const post of tightknit?.posts ?? [])
      Object.assign((post as { author: object }).author, { slack_user_id: 'U9GHOST' });
    const skipped = await ghost.run();
    expect(skipped.fragments.some((f) => f.externalId === 'U9GHOST')).toBe(false);
    expect(skipped.activities.some((a) => a.identityExternalId === 'U9GHOST')).toBe(false);
    expect(skipped.threads.some((t) => t.rootExternalId === 'U9GHOST')).toBe(false);
  });

  it('refreshes the member list, the channels and their members at most once a day', async () => {
    const h = await harness({ history: true });
    await h.run();
    const refreshes = async (hours: number) => {
      h.setNow(at(hours));
      const r = await h.run();
      return {
        users: r.slack.filter((m) => m === 'users.list').length,
        channels: r.slack.filter((m) => m === 'conversations.list').length,
        members: r.slack.filter((m) => m === 'conversations.members').length,
      };
    };
    expect(await refreshes(0.5)).toEqual({ users: 0, channels: 0, members: 0 });
    expect(await refreshes(23.5)).toEqual({ users: 0, channels: 0, members: 0 });
    expect(await refreshes(24)).toEqual({ users: 1, channels: 1, members: 2 });
    expect(h.state().refreshedAt).toBe(at(24));
    expect(await refreshes(24.5)).toEqual({ users: 0, channels: 0, members: 0 });
    // Changing which channels are read refreshes the stored list at once.
    const narrowed = await harness({ history: true, channels: ['general'] });
    narrowed.setStore(h.store());
    narrowed.setNow(at(25));
    const r = await narrowed.run();
    expect(r.slack.filter((m) => m === 'conversations.list')).toHaveLength(1);
    expect(narrowed.state().channels).toEqual([{ id: 'C0GENERAL', name: 'general' }]);
    expect(Object.keys(narrowed.state().history)).toEqual(['C0GENERAL']);
  });

  it('resumes a rate-limited poll from its cursor, and moves a mark only when its channel is read to the end', async () => {
    const h = await harness(
      { history: true, messagesPerPage: 1 },
      { deferRateLimits: true, rateLimitOnce: ['conversations.history'] },
    );
    // The walk itself is rate limited once: the page throws, the stored
    // cursor stays, and the same call goes on from where it stood.
    let cursor: SlackApiCursor | null = null;
    let deferred = 0;
    for (;;) {
      try {
        const page = await h.connector.backfill(h.ctx(), cursor);
        h.setStore(page.pieceStore ?? {});
        cursor = page.nextCursor;
        if (cursor === null) break;
      } catch (err) {
        expect(err).toBeInstanceOf(ConnectorRateLimitError);
        deferred += 1;
      }
    }
    expect(deferred).toBe(1);
    expect(h.state().history.C0GENERAL).toBe('1767236400.000300');

    // A poll that stops between two pages of one channel leaves the mark.
    for (const ts of ['1767240000.000400', '1767243600.000500'])
      h.slack.history.C0GENERAL?.unshift({ type: 'message', user: 'U2BOB', text: 'x', ts });
    h.setNow(at(0.5));
    const first = await h.connector.backfill(h.ctx(), null);
    h.setStore(first.pieceStore ?? {});
    expect(first.nextCursor).toMatchObject({ stream: 'history', mode: 'poll', cursor: '1' });
    expect(h.state().history.C0GENERAL).toBe('1767236400.000300');
    const resumed = first.nextCursor;
    const second = await h.connector.backfill(h.ctx(), resumed);
    h.setStore(second.pieceStore ?? {});
    expect(second.activities.map((a) => a.externalId)).toEqual(['msg:C0GENERAL:1767240000.000400']);
    expect(h.state().history.C0GENERAL).toBe('1767243600.000500');
  });

  it('a stored pre-change cursor still parses and resumes as the walk it was', async () => {
    const stored = {
      stream: 'history',
      channelIndex: 1,
      cursor: null,
      channels: [
        { id: 'C0GENERAL', name: 'general' },
        { id: 'C0RANDOM', name: 'random' },
      ],
    };
    expect(SlackApiCursor.parse(stored)).toEqual(stored);
    const companion = {
      stream: 'tightknit',
      channelIndex: 0,
      cursor: null,
      channels: stored.channels,
      tightknit: { phase: 'feeds', feedPage: 0 },
    };
    expect(SlackApiCursor.parse(companion).tightknit).toMatchObject({ phase: 'feeds' });
    const h = await harness({ history: true });
    const r = await h.run(SlackApiCursor.parse(stored));
    expect(r.slack).toEqual(['conversations.info', 'conversations.history']);
    expect(r.slackParams[0]?.oldest).toBeUndefined();
    // Finishing it is the first walk to the end: later null cursors poll.
    expect(h.state().walkedAt).toBe(at(0));
    // A store with only Tightknit marks has no polling baseline, so it walks.
    const old = await harness({ history: true });
    old.setStore({ 'tightknit:watermarks': {} });
    expect((await old.run()).slack).toContain('users.list');
  });

  it('verify says when polling is worth switching on', async () => {
    const off = await harness({ enabled: false, tightknit: { enabled: true } });
    const result = await off.connector.verify(off.ctx());
    expect(result.details.polling).toEqual({
      enabled: false,
      intervalMinutes: 30,
      recommended: true,
      reasons: ['tightknit'],
    });
    expect(result.message).toContain(`--config '{"enabled":true}'`);
    const on = await harness({ history: true });
    const verified = await on.connector.verify(on.ctx());
    expect(verified.details.polling).toMatchObject({ enabled: true, recommended: false });
    expect(verified.message).not.toContain('scheduled polling is off');
  });
});

/**
 * While Events API deliveries are live, a poll leaves history alone and moves
 * each channel's mark only as far as its own newest delivery. Advancing every
 * mark to the live window's start would skip messages in quiet channels.
 */
describe('channel marks behind live Events', () => {
  it('moves each mark only as far as its own channel’s deliveries, never back', async () => {
    const h = await harness({ history: true });
    h.slack.history.C0RANDOM?.push({
      type: 'message',
      user: 'U2BOB',
      text: 'old',
      ts: '1767236500.000100',
    });
    await h.run();
    const randomWalked = h.state().history.C0RANDOM;
    expect(randomWalked).toBe('1767236500.000100');
    h.setEventsLive(true);
    // Events delivered in #general an hour ago; nothing in #random since the walk.
    h.setDeliveries({ C0GENERAL: at(29) });
    h.setNow(at(30));
    const live = await h.run();
    expect(live.slack).not.toContain('conversations.history');
    expect(h.state().history.C0GENERAL).toBe((Date.parse(at(29)) / 1000).toFixed(6));
    // #random keeps its mark at its own last message, so whatever Events
    // missed there is read once history is read again.
    expect(h.state().history.C0RANDOM).toBe(randomWalked);
    // The first live poll asks for the whole window; the next only since then.
    expect(h.deliveriesAsked.at(-1)).toBe(at(30 - 24));
    h.setNow(at(31));
    await h.run();
    expect(h.deliveriesAsked.at(-1)).toBe(new Date(Date.parse(at(30)) - 300_000).toISOString());
    // Never past now less the clock margin, and never back.
    h.setDeliveries({ C0GENERAL: at(40), C0RANDOM: '2025-01-01T00:00:00.000Z' });
    h.setNow(at(32));
    await h.run();
    expect(h.state().history.C0GENERAL).toBe(baselineTs({ since: at(32) }));
    expect(h.state().history.C0RANDOM).toBe(randomWalked);
    // Deliveries stop: #random is read from its own mark.
    h.setEventsLive(false);
    h.setNow(at(60));
    const after = await h.run();
    expect(
      after.slackParams.find((p) => p.channel === 'C0RANDOM' && p.oldest !== undefined)?.oldest,
    ).toBe(randomWalked);
  });
});

/**
 * A connection can have completed ingests but no `walkedAt`. Its next
 * scheduled run is a poll, so walking everything would label newly read
 * history as live. The last completed ingest supplies a baseline for each
 * channel instead.
 */
describe('a connection walked before polling state existed', () => {
  it('polls from its last completed ingest instead of walking everything again', async () => {
    const h = await harness({ history: true }, { lastCompletedIngestAt: at(0) });
    const old = { type: 'message', user: 'U2BOB', text: 'old', ts: '1767229200.000900' };
    const fresh = { type: 'message', user: 'U2BOB', text: 'new', ts: '1791190000.000100' };
    h.slack.history.C0RANDOM?.push(fresh, old);
    h.setNow(at(1));
    const poll = await h.run();
    const ids = poll.activities.map((a) => a.externalId);
    expect(ids).toContain('msg:C0RANDOM:1791190000.000100');
    expect(ids).not.toContain('msg:C0RANDOM:1767229200.000900');
    const history = poll.slackParams.filter((p) => p.channel !== undefined && 'oldest' in p);
    expect(history.length).toBeGreaterThan(0);
    for (const p of poll.slackParams.filter((q) => q.channel === 'C0RANDOM'))
      if (p.oldest !== undefined) expect(p.oldest).toBe(baselineTs({ since: at(0) }));
    // The completed ingest supplies the walk baseline; this poll is the last chain.
    expect(h.state()).toMatchObject({ walkedAt: at(0), since: at(1) });
    const fresh2 = await harness({ history: true });
    const walk = await fresh2.run();
    expect(walk.slackParams.some((p) => p.oldest !== undefined)).toBe(false);
  });
});

/**
 * A poll reads a Tightknit feed with no mark only from the chain baseline,
 * so old site posts are not labelled live. An explicit walk reads every feed
 * whole, including the history a poll skips.
 */
describe('a Tightknit feed new to a polling connection', () => {
  it('is read from the baseline by a poll, and whole by a walk', async () => {
    const h = await harness({ tightknit: { enabled: true } });
    await h.run();
    const tk = tightknit as Tightknit;
    tk.feeds.push({
      id: 'feed-2',
      slack_channel_id: 'C0RANDOM',
      slack_channel_name: 'random',
      slack_channel_is_private: false,
      label: 'Random',
      is_archived: false,
      is_unlisted: false,
    });
    const post = (id: string, created: string, ts: number) => ({
      id,
      message_id: `message-${id}`,
      source: 'site',
      title: `Title ${id}`,
      content_created_at: created,
      created_at: created,
      body_plaintext: 'words',
      comments_count: 0,
      reactions_count: 0,
      selected_answer_message_ids: [],
      author: { profile_id: 'profile-1', slack_user_id: 'U1' },
      slack_message: { message_ts: ts, permalink: null, parent_slack_message_id: null },
    });
    tk.postsByFeed.set('feed-2', [
      post('new', at(0.25), 1791190000.0002),
      post('old', '2026-09-01T12:00:00Z', 1788264000.0001),
    ]);
    h.setNow(at(0.5));
    const poll = await h.run();
    const polled = poll.activities.map((a) => a.externalId);
    expect(polled).toContain('msg:C0RANDOM:1791190000.000200');
    expect(polled).not.toContain('msg:C0RANDOM:1788264000.000100');
    // The original floor survives a second poll. A post arriving late
    // between that floor and the watermark must still be collected.
    tk.postsByFeed.get('feed-2')?.splice(1, 0, post('late', at(0.1), 1791189000.0003));
    h.setNow(at(0.75));
    const again = (await h.run()).activities.map((a) => a.externalId);
    expect(again).toContain('msg:C0RANDOM:1791189000.000300');
    expect(again).not.toContain('msg:C0RANDOM:1788264000.000100');
    // An explicit walk ignores the marks, so the old post is not lost for good.
    h.setNow(at(1));
    const walk = await h.run(SlackApiCursor.parse({ stream: 'users' }));
    expect(walk.activities.map((a) => a.externalId)).toContain('msg:C0RANDOM:1788264000.000100');
  });

  it('is read from its start by a run the engine records as history', async () => {
    // `ocmgr ingest` with no cursor: a poll by the connector's state, history
    // by the engine's label, so nothing it inserts is announced as live.
    const h = await harness({ tightknit: { enabled: true } }, { pollRun: false });
    await h.run();
    const tk = tightknit as Tightknit;
    tk.feeds.push({
      id: 'feed-2',
      slack_channel_id: 'C0RANDOM',
      slack_channel_name: 'random',
      slack_channel_is_private: false,
      label: 'Random',
      is_archived: false,
      is_unlisted: false,
    });
    tk.postsByFeed.set('feed-2', [
      {
        id: 'old',
        message_id: 'message-old',
        source: 'site',
        title: 'Title old',
        content_created_at: '2026-09-01T12:00:00Z',
        created_at: '2026-09-01T12:00:00Z',
        body_plaintext: 'words',
        comments_count: 0,
        reactions_count: 0,
        selected_answer_message_ids: [],
        author: { profile_id: 'profile-1', slack_user_id: 'U1' },
        slack_message: {
          message_ts: 1788264000.0001,
          permalink: null,
          parent_slack_message_id: null,
        },
      },
    ]);
    h.setNow(at(0.5));
    const run = await h.run();
    expect(run.activities.map((a) => a.externalId)).toContain('msg:C0RANDOM:1788264000.000100');
  });
});

describe('Slack reply collection', () => {
  const channel = 'C0GENERAL';
  const ts = (hours: number) => ((T0 + hours * 3_600_000) / 1000).toFixed(6);
  const message = (hours: number, parent?: string) => ({
    type: 'message',
    user: 'U1',
    ts: ts(hours),
    text: '',
    ...(parent ? { thread_ts: parent } : {}),
  });
  it('resumes reply pages before committing the channel history watermark', async () => {
    const h = await harness({ history: true, channels: [channel], messagesPerPage: 2 });
    h.slack.history[channel] = [{ ...message(-24), reply_count: 4 }];
    h.slack.threads[`${channel}:${ts(-24)}`] = [
      message(-24),
      ...[-23, -22, -21, -20].map((hour) => message(hour, ts(-24))),
    ];
    const start = SlackApiCursor.parse({
      stream: 'history',
      channelIndex: 0,
      channels: [{ id: channel, name: 'general' }],
      started: at(0),
    });
    const first = await h.connector.backfill(h.ctx(), start);
    expect(first.nextCursor?.replies?.roots).toEqual([ts(-24)]);
    h.setStore(first.pieceStore ?? {});
    const replies = await h.connector.backfill(
      h.ctx(),
      SlackApiCursor.parse(JSON.parse(JSON.stringify(first.nextCursor))),
    );
    expect(replies.nextCursor?.replies?.cursor).toBe('2');
    h.setStore(replies.pieceStore ?? {});
    expect(h.state().history[channel]).toBeUndefined();
    const rest = await h.run(SlackApiCursor.parse(JSON.parse(JSON.stringify(replies.nextCursor))));
    expect(
      [...first.activities, ...replies.activities, ...rest.activities]
        .filter((a) => a.type === 'message')
        .map((a) => a.externalId),
    ).toContain(`msg:${channel}:${ts(-20)}`);
    expect(h.state().history[channel]).toBe(ts(-24));
    expect(h.state().replyScans[channel]?.since).toBe(baselineTs({ since: at(0) }));
  });
  it('finds replies on later old-root pages without advancing the sweep lower bound too early', async () => {
    const h = await harness({ history: true, channels: [channel], messagesPerPage: 1 });
    const newer = { ...message(-24), reply_count: 1, latest_reply: ts(-23) };
    const older = { ...message(-48), reply_count: 1, latest_reply: ts(-47) };
    h.slack.history[channel] = [newer, older];
    h.slack.threads[`${channel}:${ts(-24)}`] = [message(-24), message(-23, ts(-24))];
    h.slack.threads[`${channel}:${ts(-48)}`] = [message(-48), message(-47, ts(-48))];
    await h.run();
    older.latest_reply = ts(1);
    h.slack.threads[`${channel}:${ts(-48)}`]?.push(message(1, ts(-48)));
    h.setNow(at(2));
    const firstSweep = await h.run();
    expect(firstSweep.activities).toEqual([]);
    expect(h.state().replyScans[channel]?.cursor).toBe('1');
    expect(h.state().replyScans[channel]?.since).toBe(baselineTs({ since: at(0) }));
    // A reply on the already-scanned page must remain eligible next cycle.
    newer.latest_reply = ts(2.5);
    h.slack.threads[`${channel}:${ts(-24)}`]?.push(message(2.5, ts(-24)));
    h.setNow(at(3));
    const secondSweep = await h.run();
    expect(secondSweep.activities.map((a) => a.externalId)).toEqual([`msg:${channel}:${ts(1)}`]);
    expect(h.state().replyScans[channel]?.since).toBe(ts(2));
    h.setNow(at(4));
    expect((await h.run()).activities.map((a) => a.externalId)).toEqual([
      `msg:${channel}:${ts(2.5)}`,
    ]);
  });
  it('reports inaccessible threads and restarts expired old-root cursors without losing the lower bound', async () => {
    const h = await harness(
      { history: true, channels: [channel] },
      { missingScope: ['conversations.replies'] },
    );
    const cursor = SlackApiCursor.parse({
      stream: 'history',
      channels: [{ id: channel, name: 'general' }],
      high: ts(-24),
      replies: { roots: [ts(-24)], cursor: null, historyNext: null },
    });
    const refused = await h.connector.backfill(h.ctx(), cursor);
    expect(refused.stats?.unavailableThreads).toBe(1);
    expect(refused.warnings?.[0]).toContain('token may lack reply access');
    h.setStore({
      [SLACK_POLL_STATE]: {
        walkedAt: at(0),
        history: { [channel]: ts(-24) },
        replyScans: { [channel]: { cursor: 'expired', since: ts(0), started: ts(1) } },
      },
    });
    const expired = createSlackApiConnector({
      fetch: async (input) =>
        String(input).endsWith('conversations.info')
          ? Response.json({
              ok: true,
              channel: { id: channel, is_channel: true, is_private: false, is_archived: false },
            })
          : new Response(JSON.stringify({ ok: false, error: 'invalid_cursor' }), {
              headers: { 'content-type': 'application/json' },
            }),
    });
    const page = await expired.backfill(
      h.ctx(),
      SlackApiCursor.parse({
        stream: 'history',
        mode: 'poll',
        scan: true,
        cursor: 'expired',
        channels: [{ id: channel, name: 'general' }],
      }),
    );
    expect(SlackPollState.parse(page.pieceStore?.[SLACK_POLL_STATE]).replyScans[channel]).toEqual({
      cursor: null,
      since: ts(0),
      started: ts(1),
    });
  });
  it('defers a throttled reply page without committing its channel high-water', async () => {
    const h = await harness(
      { history: true, channels: [channel] },
      { rateLimitAlways: ['conversations.replies'], deferRateLimits: true },
    );
    h.slack.history[channel] = [{ ...message(-24), reply_count: 1 }];
    const first = await h.connector.backfill(
      h.ctx(),
      SlackApiCursor.parse({
        stream: 'history',
        channels: [{ id: channel, name: 'general' }],
        started: at(0),
      }),
    );
    h.setStore(first.pieceStore ?? {});
    await expect(h.connector.backfill(h.ctx(), first.nextCursor)).rejects.toBeInstanceOf(
      ConnectorRateLimitError,
    );
    expect(h.state().history[channel]).toBeUndefined();
  });
});
