/**
 * Connection config and the backfill cursor for the Slack **Web API** connector
 * (kind `slack`), as distinct from the export importer (kind `slack-export`).
 *
 * The streams run in one order — the whole member list once, then per-channel
 * membership, then, only when `history` is on, per-channel message metadata —
 * so the cursor is `{stream, channelIndex, cursor}` and a run resumes anywhere.
 */

import { TightknitCursor } from '@ocmgr/connector-tightknit';
import { z } from 'zod';

/**
 * Unknown keys are refused on every surface, with a message saying what to
 * send instead. A dotted input name such as `tightknit.enabled` must be nested;
 * silently dropping it would leave the companion off. The stored `connector`
 * selector is stripped before parsing (`storedConnectorSettings`).
 */
export const SlackApiConfig = z.strictObject(
  {
    app_id: z.string().min(1).optional(),
    /**
     * Which app this connection uses (ADR 0026's amendment): the instance's
     * own, or one the customer created. Set by the connect flow;
     * moving to the other is a reconnect.
     */
    app: z.enum(['instance', 'customer']).optional(),
    botUserId: z.string().min(1).optional(),
    manifestHash: z.string().min(1).optional(),
    /**
     * Read `conversations.history`. Off by default: it is the expensive stream,
     * it is the one Slack caps hardest for non-Marketplace distributed apps
     * (policy of 2025-05-29), and the identity graph does not need it — the
     * member list is where the emails are. On, it contributes activity and the
     * weak references a message text carries, never the text (ADR 0007).
     */
    history: z.boolean().default(false),
    /**
     * Scheduled polling every 30 minutes. Off by default: an app that already
     * receives the Events API does not need it for
     * messages, and Slack's `conversations.history` limits for apps outside the
     * Marketplace are tight. Switch it on when the Tightknit companion is on, or
     * when history is wanted without the Events API. A poll reads only what can
     * have moved since the last one (`SLACK_POLL_STATE`).
     */
    enabled: z.boolean().default(false),
    tightknit: z.strictObject({ enabled: z.boolean().default(false) }).default({ enabled: false }),
    /**
     * Accepted for stored-config compatibility; message text is never stored,
     * whatever this says (ADR 0038; ADR 0007's amendment).
     */
    storeMessageText: z.boolean().default(false),
    /**
     * The Slack workspace this connection is for (`T…`), as `connection verify`
     * reports it in `details.teamId`.
     *
     * Two things need it:
     *
     * - **The verified-email decision.** An account whose `team_id` is not this
     *   one is somebody else's member, reached through Slack Connect, and its
     *   address is their workspace's assertion rather than ours
     *   (`emailVerification`). Slack's own `is_stranger` flag catches the common
     *   case without this; the id catches the rest.
     * - **`handleWebhook`.** A signing secret belongs to the *app*, not to a
     *   workspace, so an app installed into two workspaces signs both with the
     *   same key and a verified event is not by itself proof of which workspace
     *   it came from. Data events require this pin and a matching signed `team_id`.
     *   URL verification challenges still work before an installation is pinned.
     */
    teamId: z.string().min(1).optional(),
    /** Restrict the per-channel streams to these public channels (id or name). */
    channels: z.array(z.string().min(1)).optional(),
    /** Include archived public channels in discovery and the per-channel streams. */
    includeArchived: z.boolean().default(false),
    /** Deactivated accounts are still people; keep them by default. */
    includeDeleted: z.boolean().default(true),
    /**
     * Ask `users.profile.get` for the custom profile fields of users whose list
     * entry shows some. `users.list` returns field values without their labels,
     * and a bare handle is only a GitHub handle because the label says so — so
     * the extra call is what makes those fields usable. Paid plans only;
     * `missing_scope` and rate limits degrade to a warning, never an error.
     */
    profileFields: z.boolean().default(true),
    /** Most `users.profile.get` calls one page may spend. */
    maxProfileCalls: z.number().int().min(0).max(500).default(50),
    /**
     * Let the bot `conversations.join` a public channel whose history it cannot
     * read. Off by default: joining is a *write* — the channel gets a join
     * message and every member sees it — so it is opt-in, and without it a
     * `not_in_channel` channel is reported as unavailable and skipped.
     */
    joinChannels: z.boolean().default(false),
    usersPerPage: z.number().int().min(1).max(1000).default(200),
    channelsPerPage: z.number().int().min(1).max(1000).default(200),
    membersPerPage: z.number().int().min(1).max(1000).default(200),
    messagesPerPage: z.number().int().min(1).max(999).default(200),
    /**
     * Multiplier on the built-in per-method pacing (see `TIER_INTERVAL_MS`).
     * `0` disables pacing and leaves only `Retry-After` handling — useful when a
     * caller knows it is the only client of a quiet workspace.
     */
    pacing: z.number().min(0).max(10).default(1),
  },
  {
    error: (issue) => {
      if (issue.code !== 'unrecognized_keys') return undefined;
      const dotted = issue.keys.filter((key) => key.includes('.'));
      return dotted.length
        ? `Unrecognized key${dotted.length > 1 ? 's' : ''} ${dotted.map((k) => `"${k}"`).join(', ')}: a dotted setup input names a nested key; send ${dotted
            .map((key) => nested(key))
            .join(', ')}`
        : `Unrecognized key${issue.keys.length > 1 ? 's' : ''}: ${issue.keys.map((k) => `"${k}"`).join(', ')}`;
    },
  },
);
/** `a.b` as the JSON that sets it: `{"a":{"b":…}}`. */
function nested(path: string): string {
  return path.split('.').reduceRight((inner, key) => `{${JSON.stringify(key)}:${inner}}`, '…');
}
export type SlackApiConfig = z.infer<typeof SlackApiConfig>;

export const SLACK_API_STREAMS = ['users', 'members', 'history', 'tightknit'] as const;
export type SlackApiStream = (typeof SLACK_API_STREAMS)[number];

/** A public channel as discovery found it. */
export const SlackChannelRef = z.object({ id: z.string().min(1), name: z.string() });
export type SlackChannelRef = z.infer<typeof SlackChannelRef>;

const SlackTimestamp = z.string().regex(/^\d+(?:\.\d+)?$/);
const ReplyScan = z.object({
  cursor: z.string().nullable(),
  since: SlackTimestamp,
  started: SlackTimestamp.optional(),
});

export const SlackApiCursor = z.object({
  /** Replay the same source page while bounded actor lookups fill the cache. No actor IDs. */
  classificationPass: z.number().int().min(1).max(1000).optional(),
  /** One older-root discovery page per channel/poll, then its reply pages. */
  scan: z.boolean().optional(),
  replies: z
    .object({
      roots: z.array(SlackTimestamp).min(1).max(999),
      cursor: z.string().nullable(),
      historyNext: z.string().nullable(),
      oldest: SlackTimestamp.optional(),
    })
    .optional(),
  tightknit: TightknitCursor.optional(),
  /**
   * `poll` when the chain is an incremental poll: history pages ask Slack only
   * for messages after each channel's high-water `ts`. Absent means a walk,
   * so cursors without a mode resume as walks.
   */
  mode: z.enum(['walk', 'poll']).optional(),
  /**
   * Whether this chain reads the history stream, decided once when it starts:
   * `history` on and, for a poll, no live Events API delivery of messages
   * (`EVENTS_LIVE_HOURS`). Absent means the config's `history`.
   */
  readHistory: z.boolean().optional(),
  /**
   * The newest message `ts` seen so far in the channel the history stream is
   * paging. Committed as that channel's high-water only when its paging ends,
   * so a chain that stops between pages re-reads rather than skips.
   */
  high: z.string().optional(),
  /**
   * When this chain began (ISO). Stored as the poll state's `since` when the
   * chain ends, so the next poll knows from when a channel it has no mark for
   * is new (`baselineTs`). Optional for stored-cursor compatibility.
   */
  started: z.string().optional(),
  stream: z.enum(SLACK_API_STREAMS),
  /** Index into `channels` for the per-channel streams; ignored by `users`. */
  channelIndex: z.number().int().nonnegative().default(0),
  /** Slack's opaque `response_metadata.next_cursor`; `null` starts a stream. */
  cursor: z.string().nullable().default(null),
  /**
   * The public channels as discovered when the run started, so a resumed run
   * walks the same list even if a channel was created or archived meanwhile.
   * Without it a resumed page would be reading a different channel than the one
   * the cursor was minted against.
   */
  channels: z.array(SlackChannelRef).optional(),
});
export type SlackApiCursor = z.infer<typeof SlackApiCursor>;

export function initialCursor(channels: readonly SlackChannelRef[]): SlackApiCursor {
  return { stream: 'users', channelIndex: 0, cursor: null, channels: [...channels] };
}

/**
 * The connection's durable poll state, kept in its piece store beside the
 * Tightknit watermarks and committed with each page.
 *
 * - `walkedAt`: when a walk first ran to the end. Until then a null cursor is a
 *   walk; after it, a null cursor is an incremental poll.
 * - `refreshedAt` and `channels`: when the member list, the channel list and
 *   channel membership were last read, and the channel list it read. A poll
 *   re-reads them at most once a day (`REFRESH_HOURS`); in between it walks the
 *   stored list.
 * - `history`: each channel's high-water message `ts`.
 */
export const SLACK_POLL_STATE = 'slack:poll';
export const SlackPollState = z.object({
  replyScans: z.record(z.string(), ReplyScan).default({}),
  walkedAt: z.string().optional(),
  refreshedAt: z.string().optional(),
  channels: z.array(SlackChannelRef).optional(),
  /** The `channels` and `includeArchived` the stored list was read under; a change refreshes it. */
  scope: z.string().optional(),
  history: z.record(z.string(), z.string()).default({}),
  /**
   * When the last chain that ran to the end began. A poll meeting a channel
   * with no high-water — newly selected or joined, or every channel the first
   * time `history` is switched on after a walk — reads it only from here
   * (`baselineTs`): what was posted before is history, which a walk reads and a
   * poll must not label live (ADR 0037's amendments).
   */
  since: z.string().optional(),
  /**
   * When a live poll last asked which messages the Events API delivered, per
   * channel: the next one asks only since then, so each delivered
   * row is read about once.
   */
  liveCheckedAt: z.string().optional(),
});
export type SlackPollState = z.infer<typeof SlackPollState>;
/** How often a poll chain re-reads the member list, the channels and their members. */
export const REFRESH_HOURS = 24;
/**
 * How recent a live Events API `message` delivery must be for a poll to leave
 * history to the Events API. A delivery proves the subscription is verified and
 * flowing; a day without one sends the next poll back to history, which picks
 * up from each channel's high-water, so a subscription that broke costs at most
 * a day of lateness and never a message.
 */
export const EVENTS_LIVE_HOURS = 24;

/**
 * Slack's clock and ours are two clocks: a channel's first poll reads from
 * this much before `since`, and the dedupe key absorbs the overlap.
 */
export const BASELINE_SLACK_SECONDS = 300;

/**
 * The `oldest` a poll gives a channel it has no high-water for: the start of
 * the last complete chain (`since`, else the end of the first walk), less
 * `BASELINE_SLACK_SECONDS`. Undefined only when the state knows neither,
 * which reads the channel from its start.
 */
export function baselineTs(state: Pick<SlackPollState, 'since' | 'walkedAt'>): string | undefined {
  const from = state.since ?? state.walkedAt;
  if (from === undefined) return undefined;
  const ms = Date.parse(from);
  if (Number.isNaN(ms)) return undefined;
  return Math.max(0, ms / 1000 - BASELINE_SLACK_SECONDS).toFixed(6);
}

/** Slack `ts` strings compared exactly: seconds, then the six-digit fraction. */
export function tsAfter(a: string, b: string): boolean {
  const [as = '0', af = ''] = a.split('.');
  const [bs = '0', bf = ''] = b.split('.');
  if (as.length !== bs.length) return as.length > bs.length;
  if (as !== bs) return as > bs;
  return af.padEnd(6, '0') > bf.padEnd(6, '0');
}
export function maxTs(values: readonly (string | null | undefined)[]): string | undefined {
  let best: string | undefined;
  for (const v of values) {
    if (typeof v !== 'string' || !/^\d+(\.\d+)?$/.test(v)) continue;
    if (best === undefined || tsAfter(v, best)) best = v;
  }
  return best;
}

/**
 * The cursor for the step after `cur`'s page is exhausted: the next channel in
 * the same stream, else the next stream, else `null` (the backfill is done).
 */
export function advance(
  cur: SlackApiCursor,
  channels: readonly SlackChannelRef[],
  history: boolean,
): SlackApiCursor | null {
  const rest = {
    channels: [...channels],
    ...(cur.mode !== undefined ? { mode: cur.mode } : {}),
    ...(cur.readHistory !== undefined ? { readHistory: cur.readHistory } : {}),
    ...(cur.started !== undefined ? { started: cur.started } : {}),
  };
  const perChannel = (stream: SlackApiStream, index: number): SlackApiCursor | null =>
    index < channels.length ? { stream, channelIndex: index, cursor: null, ...rest } : null;
  if (cur.stream === 'users') {
    return perChannel('members', 0) ?? (history ? perChannel('history', 0) : null);
  }
  if (cur.stream === 'members') {
    return (
      perChannel('members', cur.channelIndex + 1) ?? (history ? perChannel('history', 0) : null)
    );
  }
  return perChannel('history', cur.channelIndex + 1);
}
