import { createTightknitStream, TightknitCursor } from '@ocmgr/connector-tightknit';
/**
 * The `slack` connector: the Slack **Web API**, as opposed to `slack-export`.
 *
 * Standard Slack exports omit email addresses. The Web API with the
 * `users:read.email` bot scope returns `profile.email`, which is the anchor
 * ADR 0006's deterministic `verified_email` rule needs.
 *
 * Auth is an encrypted per-connection bot token, with `SLACK_BOT_TOKEN`
 * retained as the environment fallback. The app is the instance's or the
 * operator's own. An operator app created from
 * `deploy/slack-manifest.yaml` is an internal, customer-built app, exempt from
 * the `conversations.history` caps Slack applies to distributed apps.
 *
 * The backfill walks three streams in order: `users` once, then
 * `conversations.members` per public channel, then — only when `history` is on
 * — `conversations.history` per public channel. Message text is never stored
 * (ADR 0007): a message contributes activity plus the references
 * `textReferences` finds in it. Each history page drains its thread replies
 * before its channel watermark advances. Polls also rotate through one older
 * history page per channel, fetching new replies on old roots without emitting
 * those roots as live activity. Both paths retain resumable reply cursors.
 *
 * Nothing here fails a run over a degradation. A missing scope, a channel the
 * bot is not in, a history endpoint capped to a trickle: each becomes a warning
 * on the page and the walk moves on, because a backfill that dies on channel
 * 40 of 300 has thrown away 39 channels of identities to report a condition the
 * operator could have read in a warning.
 */

import type {
  ActivityEvent,
  BackfillPage,
  Connector,
  ConnectorContext,
  ConnectorSetup,
  IdentityFragment,
  VerifyResult,
  WebhookRequest,
  WebhookResult,
} from '@ocmgr/core';
import {
  StalledPageError,
  transientBody,
  verificationFailure,
  verificationGuidance,
} from '@ocmgr/core';
import { actorIds, SlackActors, UNCLASSIFIED_ACTORS_WARNING } from './actors.js';
import {
  nextCursor,
  SlackApiError,
  SlackClient,
  type SlackOk,
  type SlackResponse,
  type Sleeper,
} from './api-client.js';
import {
  advance,
  BASELINE_SLACK_SECONDS,
  baselineTs,
  EVENTS_LIVE_HOURS,
  initialCursor,
  maxTs,
  REFRESH_HOURS,
  SLACK_POLL_STATE,
  SlackApiConfig,
  SlackApiCursor,
  type SlackChannelRef,
  SlackPollState,
  tsAfter,
} from './api-config.js';
import {
  apiUserFragments,
  channelInfo,
  channelSelected,
  emailVerification,
  membershipActivity,
  type SlackApiChannel,
  type SlackConversation,
} from './api-parse.js';
import { CHAT_WRITE_SCOPE, IM_WRITE_SCOPE } from './chat.js';
import { slackAppCredentials } from './instance-app.js';
import {
  SLACK_BASE_MANIFEST,
  SLACK_BOT_EVENTS,
  SLACK_BOT_SCOPES,
  SLACK_MANIFEST_HASH,
} from './manifest.js';
import {
  botAndPersonIds,
  deactivationActivity,
  isPerson,
  parseMessages,
  type SlackMessage,
  type SlackProfileField,
  type SlackUser,
} from './parse.js';
import { TokenMemo } from './token-memo.js';
import { parseEvent, verifySignature } from './webhook.js';

export { UNCLASSIFIED_ACTORS_WARNING } from './actors.js';

export const EMAIL_SCOPE = 'users:read.email';

/**
 * How many members `verify` asks `users.list` for. One page, no paging, and
 * enough rows to get past the bots at the top of a workspace's list — they
 * are usually its oldest accounts.
 */
export const PROBE_USERS = 10;

const PROFILE_FIELDS_WARNING =
  'Slack: custom profile fields are unavailable (needs users.profile:read on a paid plan); GitHub/Twitter fields on member profiles were not read.';

/**
 * How many distinct named people `discover` will collect before it stops.
 *
 * `discover` answers a *picker*, and a picker is a dropdown somebody scrolls,
 * not an export. A ten-thousand-person workspace would otherwise spend fifty
 * Tier 2 calls — three seconds apart — to fill a list nobody reads to the end,
 * on a screen that is waiting. Whoever needs somebody outside the first two
 * thousand can paste the `U…` id, which every surface accepts.
 */
export const DISCOVER_USER_CAP = 2_000;
class PendingSlackActors extends Error {
  constructor(
    readonly count: number,
    readonly fragments: IdentityFragment[] = [],
  ) {
    super('Slack account classification continues on the next page.');
  }
}

/** One person a routing rule can be pointed at, as `discover` reports them. */
export interface SlackApiUser {
  id: string;
  /** The handle: `ada`. */
  name: string;
  /** What Slack shows in the sidebar, when it differs. */
  displayName: string | null;
}

export interface SlackApiDiscovery {
  team: { id: string; name: string; domain: string | null };
  channels: SlackApiChannel[];
  /**
   * The people a rule can DM: humans, not bots, not deactivated.
   *
   * Bots and deactivated accounts are filtered here rather than greyed out in
   * the picker, because neither can be messaged at all — `cannot_dm_bot` and
   * `account_inactive` are two of the permanent failures in `chat.ts`, and an
   * option whose only outcome is a skipped delivery is a question with a wrong
   * answer on it.
   */
  users: SlackApiUser[];
  /** Channels the per-channel streams will walk, after `config.channels`. */
  selected: number;
}

export interface SlackApiConnectorOptions {
  fetch?: typeof fetch;
  sleep?: Sleeper;
  /** Milliseconds since the epoch, for pacing and signature freshness. */
  now?: () => number;
  baseUrl?: string;
  maxRetries?: number;
}

export const apiSetup: ConnectorSetup = {
  ownApp: {
    vendor: 'Slack',
    customerApp: true,
    instance: {
      description: 'Connect Datum to your Slack workspace.',
      values: [
        {
          label: 'Permission',
          kind: 'text',
          value:
            'Read members, profiles and public activity; post only when you configure routing.',
        },
      ],
      note: 'No app registration needed.',
    },
    steps: [
      {
        title: 'Create an app from the manifest',
        instruction:
          'Create a new app from a manifest, choose your workspace and paste this JSON manifest. Alternatively, enter an App configuration token below and Datum creates the app for you.',
        values: [
          {
            label: 'Manifest',
            kind: 'text',
            value: JSON.stringify(
              {
                ...SLACK_BASE_MANIFEST,
                oauth_config: {
                  ...SLACK_BASE_MANIFEST.oauth_config,
                  redirect_urls: ['<REDIRECT_URI>'],
                },
              },
              null,
              2,
            ),
            copy: true,
            mono: true,
          },
        ],
        link: {
          url: 'https://api.slack.com/apps',
          label: 'Open Slack apps',
        },
      },
      {
        title: 'Check OAuth settings',
        instruction: 'Keep these bot scopes and turn token rotation off.',
        values: [
          {
            label: 'Redirect URI',
            kind: 'url',
            value: '<REDIRECT_URI>',
          },
          {
            label: 'Scopes',
            kind: 'scopes',
            value: '<SCOPES>',
          },
          {
            label: 'Token rotation',
            kind: 'choice',
            value: 'Off',
          },
        ],
      },
      {
        title: 'Paste the app keys and connect',
        instruction: 'Copy the keys from Slack. Datum keeps them encrypted.',
        values: [],
        inputs: ['clientId', 'clientSecret', 'token', 'configToken'],
      },
      {
        title: 'Enable live events',
        instruction:
          'After saving, prepare the connection webhook URL and store the app signing secret. Register the request URL and bot events in the app. A pasted bot token can also be used for backfill only.',
        values: [
          {
            label: 'Events request URL',
            kind: 'after_connect',
            note: 'Shown after saving. Choose Webhook URL in Datum to get the exact request URL.',
          },
          {
            label: 'Bot events',
            kind: 'events',
            value: SLACK_BOT_EVENTS,
          },
        ],
        afterConnect: true,
        optional: true,
      },
    ],
  },
  auth: {
    kind: 'oauth2',
    authorizeUrl: 'https://slack.com/oauth/v2/authorize',
    tokenUrl: 'https://slack.com/api/oauth.v2.access',
    scopes: SLACK_BOT_SCOPES,
    pkce: 'none',
    tokenAuth: 'body',
    refresh: 'standard',
    tokenInputs: ['configToken', 'token'],
  },
  inputs: [
    {
      name: 'tightknit.enabled',
      label: 'Read Tightknit site posts',
      kind: 'boolean',
      required: false,
      description:
        'Optional companion stream using existing Slack authors. Off by default. A dotted name is a nested key: in --config send {"tightknit":{"enabled":true}}.',
    },
    {
      name: 'tightknitApiKey',
      label: 'Tightknit API key',
      kind: 'secret',
      required: false,
      description: 'Stored only in the vault. Requires feed and post read permissions.',
    },
    {
      name: 'configToken',
      label: 'App configuration token',
      kind: 'secret',
      required: false,
      description:
        'Generate under Your App Configuration Tokens at api.slack.com/apps. Used once to create or update your own app; it is removed after use.',
    },
    { name: 'clientId', label: 'Source app client ID', kind: 'secret', required: false },
    { name: 'clientSecret', label: 'Source app client secret', kind: 'secret', required: false },
    {
      name: 'token',
      label: 'Bot User OAuth Token',
      kind: 'secret',
      required: false,
      env: 'SLACK_BOT_TOKEN',
      description:
        'The `xoxb-…` token from your own Slack app, installed to the workspace. It is only used to read.',
    },
    {
      name: 'signingSecret',
      label: 'Signing secret',
      kind: 'secret',
      required: false,
      env: 'SLACK_SIGNING_SECRET',
      description:
        'Basic Information → App Credentials. Only needed to receive Events API webhooks; a backfill-only install does not use it.',
    },
    {
      name: 'enabled',
      label: 'Poll every 30 minutes',
      kind: 'boolean',
      required: false,
      description:
        'Off by default. Switch it on when Tightknit site posts are read, or when message history is wanted without the Events API: each poll reads only what is new since the last one, and the member and channel lists once a day.',
    },
    {
      name: 'history',
      label: 'Read message history',
      kind: 'boolean',
      required: false,
      description:
        'Off by default. On, Datum imports past messages, and scheduled polls pick up new ones when live events stop. It keeps message metadata and the references a message carries, not the text (ADR 0007). Live events from the selected public channels are ingested whether this is on or off.',
    },
    {
      name: 'channels',
      label: 'Channels',
      kind: 'json',
      required: false,
      description: 'Restrict the per-channel streams to these public channels (ids or names).',
    },
    {
      name: 'teamId',
      label: 'Workspace id',
      kind: 'string',
      required: false,
      description:
        'The `T…` id `connection verify` reports. Setting it pins the connection to one workspace: an Events API delivery carrying another workspace id is refused (a signing secret is per app, not per workspace), and a Slack Connect member from another workspace does not get a verified email address.',
    },
  ],
  humanSteps: [
    {
      human_url: 'https://api.slack.com/apps',
      what_to_say:
        'To create the app automatically, generate a token under Your App Configuration Tokens, enter it in App configuration token and press Connect while signed in to Slack as the workspace owner. Alternatively, create an app from the Datum manifest (deploy/slack-manifest.yaml in the Datum repository), install it, and enter its xoxb- token in Bot User OAuth Token. Keep users:read.email so Slack profiles carry addresses for matching.',
    },
  ],
  verify: {
    description:
      'Calls auth.test and a ten-user users.list probe, reports the workspace and the token owner, and checks that users:read.email was actually granted — reading the address off a real member rather than whichever account the workspace lists first. It also reports chat:write and im:write, which are what decide whether this connection can be a routing destination — a channel needs the first, a person needs both — and details.polling, which says whether scheduled polling is on and when it is worth switching on.',
  },
};

/**
 * Degradations, per ingest run. A condition discovered on page 3 is still true
 * on page 4, so the warning belongs on every page it held for; the engine
 * deduplicates them onto the backfill report. Kept per run id because the
 * connector is a module-level singleton and a fixed token must not inherit the
 * previous run's verdict.
 */
class RunWarnings {
  private readonly byRun = new Map<string, Set<string>>();
  add(runId: string, warning: string): void {
    const set = this.byRun.get(runId) ?? new Set<string>();
    set.add(warning);
    this.byRun.set(runId, set);
    // One run's worth of warnings is a handful of strings, but the map itself
    // would grow for the life of the process without a bound.
    while (this.byRun.size > 32) {
      const oldest = this.byRun.keys().next().value;
      if (oldest === undefined || oldest === runId) break;
      this.byRun.delete(oldest);
    }
  }
  has(runId: string, warning: string): boolean {
    return this.byRun.get(runId)?.has(warning) ?? false;
  }
  list(runId: string): string[] {
    return [...(this.byRun.get(runId) ?? [])];
  }
}

/** Errors that mean "this stream is not available", never "the run failed". */
const UNAVAILABLE = [
  'missing_scope',
  'not_in_channel',
  'channel_not_found',
  'is_archived',
  'restricted_action',
  'ratelimited',
] as const;

async function currentSelectedChannel(
  client: SlackClient,
  ctx: ConnectorContext<SlackApiConfig>,
  id: string,
): Promise<SlackApiChannel | null> {
  const info = await client.callAllowing<{ channel: SlackConversation }>(
    'conversations.info',
    { channel: id },
    ['missing_scope', 'channel_not_found', 'not_in_channel', 'restricted_action'],
  );
  const row = info?.data.channel;
  if (row?.id !== id || typeof row.is_archived !== 'boolean') return null;
  const channel = channelInfo(row);
  return channel &&
    (!channel.isArchived || ctx.config.includeArchived) &&
    channelSelected(channel, ctx.config.channels)
    ? channel
    : null;
}

function tokenOf(ctx: ConnectorContext<SlackApiConfig>): string {
  const token =
    ctx.credentials.accessToken ?? ctx.credentials.access_token ?? ctx.credentials.token;
  if (token === undefined || token.length === 0) {
    throw new Error('Slack bot token missing: set SLACK_BOT_TOKEN (see `connection setup slack`)');
  }
  return token;
}

export function createSlackApiConnector(
  options: SlackApiConnectorOptions = {},
): Connector<SlackApiConfig, SlackApiCursor, SlackApiDiscovery> {
  const warnings = new RunWarnings();
  const tightknit = createTightknitStream(options);
  // Shared by every client this connector makes, so tier pacing survives the
  // page boundary (a fresh client per page would forget it every time).
  const lastCall = new Map<string, number>();
  // Each webhook delivery used to ask Slack for the token's workspace and for
  // every channel it names: about two calls per delivery on a busy workspace
  // (2026-12-04 load test). A token's workspace never changes. Channel metadata
  // decides privacy and selection, so share concurrent lookups only: a completed
  // answer must not authorise a later delivery after access or visibility changes.
  const tokenTeams = new TokenMemo<string>(24 * 60 * 60 * 1000, 1000, options.now);
  const channels = new TokenMemo<SlackConversation>(0, 1000, options.now);

  const clientFor = (ctx: ConnectorContext<SlackApiConfig>): SlackClient =>
    new SlackClient({
      token: tokenOf(ctx),
      pacing: ctx.config.pacing,
      lastCall,
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
      ...(ctx.log !== undefined ? { log: ctx.log } : {}),
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      deferRateLimits: ctx.deferRateLimits ?? false,
    });

  async function* publicChannels(client: SlackClient, ctx: ConnectorContext<SlackApiConfig>) {
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const res = await client.call<{ channels: SlackConversation[] }>('conversations.list', {
        types: 'public_channel',
        exclude_archived: !ctx.config.includeArchived,
        limit: ctx.config.channelsPerPage,
        ...(cursor !== null ? { cursor } : {}),
      });
      if (!Array.isArray(res.data.channels)) throw new Error('Slack omitted the channel list.');
      for (const row of res.data.channels) {
        const info = channelInfo(row);
        if (info === null) continue;
        yield { info, member: row.is_member };
      }
      cursor = nextCursor(res.data);
      if (cursor !== null) {
        if (seen.has(cursor)) throw new Error(verificationGuidance.slack.cursor);
        seen.add(cursor);
      }
    } while (cursor !== null);
  }

  const listChannels = async (client: SlackClient, ctx: ConnectorContext<SlackApiConfig>) => {
    const out: SlackApiChannel[] = [];
    for await (const { info } of publicChannels(client, ctx)) {
      if (info.isArchived && !ctx.config.includeArchived) continue;
      out.push(info);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  };

  const discoverChannels = async (client: SlackClient, ctx: ConnectorContext<SlackApiConfig>) => {
    const named = (c: SlackApiChannel) => c.name.trim() !== '' && c.name.trim() !== c.id;
    const channels = new Map<string, SlackApiChannel>();
    for await (const { info } of publicChannels(client, ctx)) {
      // Pages can overlap. Keep the first usable name, but an archive flag
      // on either page rules out offering this channel as a destination.
      const previous = channels.get(info.id);
      if (!previous) channels.set(info.id, info);
      else {
        if (!named(previous) && named(info)) previous.name = info.name;
        previous.isArchived ||= info.isArchived;
      }
    }
    return [...channels.values()]
      .filter((c) => named(c) && (ctx.config.includeArchived || !c.isArchived))
      .sort((a, b) => a.name.localeCompare(b.name));
  };

  const selectedChannels = (
    channels: readonly SlackApiChannel[],
    ctx: ConnectorContext<SlackApiConfig>,
  ): SlackChannelRef[] =>
    channels
      .filter((c) => channelSelected(c, ctx.config.channels))
      .map((c) => ({ id: c.id, name: c.name }));

  /**
   * The people, for the destination picker.
   *
   * A missing `users:read` degrades to an empty list rather than failing the
   * whole call: a workspace that can list channels and not people should still
   * get a channel picker. Never use the opaque account ID as a display name.
   */
  const listUsers = async (
    client: SlackClient,
    ctx: ConnectorContext<SlackApiConfig>,
  ): Promise<SlackApiUser[]> => {
    const users = new Map<string, SlackApiUser>();
    const seen = new Set<string>();
    let cursor: string | null = null;
    try {
      do {
        if (cursor !== null) {
          if (seen.has(cursor)) {
            ctx.log?.('slack: stopped listing people after a repeated cursor');
            break;
          }
          seen.add(cursor);
        }
        const res = await client.call<{ members: SlackUser[] }>('users.list', {
          limit: ctx.config.usersPerPage,
          ...(cursor !== null ? { cursor } : {}),
        });
        for (const user of res.data.members ?? []) {
          if (!isPerson(user) || user.deleted === true || users.has(user.id)) continue;
          const usable = (value: unknown) =>
            typeof value === 'string' && value.trim() && value.trim() !== user.id
              ? value.trim()
              : undefined;
          const display = usable(user.profile?.display_name);
          const name =
            usable(user.name) ??
            display ??
            usable(user.real_name) ??
            usable(user.profile?.real_name);
          if (!name) continue;
          users.set(user.id, {
            id: user.id,
            name,
            displayName: display ?? null,
          });
          if (users.size === DISCOVER_USER_CAP) break;
        }
        cursor = nextCursor(res.data);
      } while (cursor !== null && users.size < DISCOVER_USER_CAP);
    } catch (err) {
      if (!(err instanceof SlackApiError)) throw err;
      ctx.log?.('slack: could not list people for the destination picker', { error: err.code });
    }
    return [...users.values()].sort((a, b) => a.name.localeCompare(b.name));
  };

  const discover = async (ctx: ConnectorContext<SlackApiConfig>): Promise<SlackApiDiscovery> => {
    const client = clientFor(ctx);
    const team = await client.call<{ team: { id: string; name?: string; domain?: string } }>(
      'team.info',
    );
    if (ctx.config.teamId && ctx.config.teamId !== team.data.team?.id)
      throw new Error(
        'Slack returned a different workspace from the one configured. Verify the connection before choosing a destination.',
      );
    const channels = await discoverChannels(client, ctx);
    const users = await listUsers(client, ctx);
    return {
      users,
      team: {
        id: team.data.team?.id ?? '',
        name: team.data.team?.name ?? '',
        domain: team.data.team?.domain ?? null,
      },
      channels,
      selected: selectedChannels(channels, ctx).length,
    };
  };

  /**
   * Custom profile fields, for the users on this page that have any.
   *
   * `users.list` returns a field's `value` but not its `label`, and the label is
   * the only thing that makes a bare `torvalds` a GitHub handle rather than a
   * favourite-food answer. `users.profile.get` returns both, so it is called —
   * Tier 4, bounded per page, and only for users the list payload already shows
   * as having filled something in. On a free plan nobody has fields, so nothing
   * is called; on a missing scope it degrades to the label-less list payload.
   */
  const fetchProfileFields = async (
    client: SlackClient,
    ctx: ConnectorContext<SlackApiConfig>,
    users: readonly SlackUser[],
  ): Promise<{ fields: Map<string, Record<string, SlackProfileField>>; calls: number }> => {
    const fields = new Map<string, Record<string, SlackProfileField>>();
    if (!ctx.config.profileFields || ctx.config.maxProfileCalls === 0) return { fields, calls: 0 };
    const wanted = users
      .filter((u) => {
        const f = u.profile?.fields;
        return f !== null && typeof f === 'object' && Object.keys(f).length > 0;
      })
      .slice(0, ctx.config.maxProfileCalls);
    let calls = 0;
    for (const user of wanted) {
      if (warnings.has(ctx.ingestRunId, PROFILE_FIELDS_WARNING)) break;
      try {
        calls += 1;
        const res = await client.call<{
          profile: { fields?: Record<string, SlackProfileField> | null };
        }>('users.profile.get', { user: user.id });
        const got = res.data.profile?.fields;
        if (got !== null && got !== undefined) fields.set(user.id, got);
      } catch (err) {
        if (!(err instanceof SlackApiError)) throw err;
        if (err.code === 'user_not_found' || err.code === 'account_inactive') continue;
        // Anything else — no scope, no paid plan, rate limited — stops the
        // whole optional stream for the run rather than costing a call per user.
        warnings.add(ctx.ingestRunId, PROFILE_FIELDS_WARNING);
        ctx.log?.('slack: custom profile fields unavailable', { error: err.code });
        break;
      }
    }
    return { fields, calls };
  };

  const usersPage = async (
    client: SlackClient,
    ctx: ConnectorContext<SlackApiConfig>,
    cursor: string | null,
    actors: SlackActors,
  ): Promise<{
    fragments: IdentityFragment[];
    activities: ActivityEvent[];
    stats: Record<string, number>;
    next: string | null;
    evidence: { bots: string[]; people: string[] };
  }> => {
    const res = await client.call<{ members: SlackUser[] }>('users.list', {
      limit: ctx.config.usersPerPage,
      ...(cursor !== null ? { cursor } : {}),
    });
    const members = Array.isArray(res.data.members) ? res.data.members : [];
    actors.seed(members);
    const evidence = botAndPersonIds(members);
    const people = members.filter(
      (m) => isPerson(m) && (m.deleted !== true || ctx.config.includeDeleted),
    );
    const { fields, calls } = await fetchProfileFields(client, ctx, people);
    const fragments: IdentityFragment[] = [];
    const activities: ActivityEvent[] = [];
    const stats = {
      users: people.length,
      skippedUsers: members.length - people.length,
      deactivatedUsers: 0,
      emails: 0,
      verifiedEmails: 0,
      roleMailboxes: 0,
      unconfirmedEmails: 0,
      externalAccounts: 0,
      neverSignedIn: 0,
      profileCalls: calls,
    };
    // The workspace this connection is for, when it is configured: an account
    // from another one reached us through Slack Connect and its address is not
    // ours to call verified (`emailVerification`).
    const team = ctx.config.teamId === undefined ? {} : { teamId: ctx.config.teamId };
    for (const user of people) {
      const extra = fields.get(user.id);
      fragments.push(
        ...apiUserFragments(ctx, user, {
          ...team,
          ...(extra !== undefined ? { fields: extra } : {}),
        }),
      );
      const verdict = emailVerification(user, team);
      if (verdict.reason !== 'no_email') {
        stats.emails += 1;
        if (verdict.verified) stats.verifiedEmails += 1;
        if (verdict.reason === 'role_mailbox') stats.roleMailboxes += 1;
        if (verdict.reason === 'unconfirmed') stats.unconfirmedEmails += 1;
        if (verdict.reason === 'external_account') stats.externalAccounts += 1;
        if (verdict.reason === 'never_signed_in') stats.neverSignedIn += 1;
      }
      const deactivated = deactivationActivity(ctx, user);
      if (deactivated !== null) {
        activities.push(deactivated);
        stats.deactivatedUsers += 1;
      }
    }
    return { evidence, fragments, activities, stats, next: nextCursor(res.data) };
  };

  const membersPage = async (
    client: SlackClient,
    ctx: ConnectorContext<SlackApiConfig>,
    channel: SlackChannelRef,
    cursor: string | null,
  ): Promise<{
    activities: ActivityEvent[];
    stats: Record<string, number>;
    next: string | null;
    unavailable: string | null;
  }> => {
    const res = await client.callAllowing<{ members: string[] }>(
      'conversations.members',
      {
        channel: channel.id,
        limit: ctx.config.membersPerPage,
        ...(cursor !== null ? { cursor } : {}),
      },
      UNAVAILABLE,
    );
    if (res === null) {
      return { activities: [], stats: {}, next: null, unavailable: 'members_unavailable' };
    }
    const ids = Array.isArray(res.data.members) ? res.data.members : [];
    const activities = ids
      .filter((id) => typeof id === 'string' && id.length > 0 && id !== 'USLACKBOT')
      .map((id) => membershipActivity(ctx, channel, id));
    return {
      activities,
      stats: { memberships: activities.length },
      next: nextCursor(res.data),
      unavailable: null,
    };
  };

  const historyPage = async (
    client: SlackClient,
    ctx: ConnectorContext<SlackApiConfig>,
    channel: SlackChannelRef,
    cursor: string | null,
    /** A poll's high-water: only messages after it (Slack's `oldest` is exclusive). */
    oldest?: string,
  ): Promise<{
    fragments: IdentityFragment[];
    activities: ActivityEvent[];
    stats: Record<string, number>;
    next: string | null;
    unavailable: string | null;
    /** The newest `ts` on the page, bots and skipped messages included. */
    newest?: string;
    roots: { ts: string; latest?: string }[];
  }> => {
    const params = {
      channel: channel.id,
      limit: ctx.config.messagesPerPage,
      ...(oldest !== undefined ? { oldest } : {}),
      ...(cursor !== null ? { cursor } : {}),
    };
    let res = await client.callAllowing<{ messages: SlackMessage[]; has_more?: boolean }>(
      'conversations.history',
      params,
      UNAVAILABLE,
    );
    if (res === null && ctx.config.joinChannels) {
      // `channels:join` is a write — the channel gets a join message — so this
      // only happens when the operator asked for it.
      const joined = await client.callAllowing('conversations.join', { channel: channel.id }, [
        ...UNAVAILABLE,
        'method_not_supported_for_channel_type',
      ]);
      if (joined !== null) {
        res = await client.callAllowing<{ messages: SlackMessage[]; has_more?: boolean }>(
          'conversations.history',
          params,
          UNAVAILABLE,
        );
      }
    }
    if (res === null) {
      return {
        fragments: [],
        activities: [],
        stats: {},
        next: null,
        unavailable: 'history_unavailable',
        roots: [],
      };
    }
    const newest = maxTs(
      (Array.isArray(res.data.messages) ? res.data.messages : []).map((m) => m?.ts),
    );
    const parsed = parseMessages(ctx, channel.id, res.data.messages, {
      networkPublic: true,
      storeMessageText: ctx.config.storeMessageText,
      ref: `#${channel.name}`,
      // `done` classifies every author against Slack's user list.
      keepAppPostsByUsers: true,
    });
    return {
      roots: (Array.isArray(res.data.messages) ? res.data.messages : []).flatMap((m) =>
        typeof m?.ts === 'string' &&
        /^\d+(?:\.\d+)?$/.test(m.ts) &&
        (m.reply_count ?? 0) > 0 &&
        (!m.thread_ts || m.thread_ts === m.ts)
          ? [{ ts: m.ts, ...(m.latest_reply ? { latest: m.latest_reply } : {}) }]
          : [],
      ),
      fragments: parsed.fragments,
      activities: parsed.activities,
      stats: {
        messages: parsed.stats.messages,
        joins: parsed.stats.joins,
        reactions: parsed.stats.reactions,
        skippedMessages: parsed.stats.skipped,
        malformedMessages: parsed.stats.malformed,
      },
      next: nextCursor(res.data),
      unavailable: null,
      ...(newest !== undefined ? { newest } : {}),
    };
  };

  const verifyWebhook = (ctx: ConnectorContext<SlackApiConfig>, req: WebhookRequest): void => {
    if (req.method.toUpperCase() !== 'POST') throw new Error('Slack webhook requires POST');
    // The instance app's secret, only while this connection's grant holds.
    const credentials = slackAppCredentials(ctx.credentials, ctx.connectionId, ctx.config.teamId);
    verifySignature(req, credentials.signingSecret ?? '', options.now?.() ?? Date.parse(ctx.now()));
  };

  return {
    name: 'slack',
    source: 'slack',
    durableState: true,
    /**
     * Off by default: an app that already receives the Events API
     * needs no poll for messages. On, a scheduled run reads only what can have
     * moved: Tightknit since its per-feed marks, history after each channel's
     * high-water when no live Events delivery covers it, and the member and
     * channel lists once a day. Its runs are polls.
     */
    polling: { intervalMinutes: 30, defaultEnabled: false, walk: 'incremental' },
    webhookSecretKey: 'signingSecret',
    runKind: 'backfill',
    setup: apiSetup,
    configSchema: SlackApiConfig,
    cursorSchema: SlackApiCursor,

    async readActivityBodies(ctx, events) {
      const client = clientFor(ctx);
      const bodies = new Map<string, string>();
      const publicChannels = new Map<string, boolean>();
      for (const event of events) {
        const match = /^msg:([^:]+):(\d+\.\d+)$/.exec(event.externalId);
        if (!match) continue;
        const channel = match[1];
        if (!channel) continue;
        if (!publicChannels.has(channel))
          publicChannels.set(channel, Boolean(await currentSelectedChannel(client, ctx, channel)));
        if (!publicChannels.get(channel)) continue;
        const ts = match[2];
        const thread = event.payload.thread_ts;
        const replies = typeof thread === 'string';
        let cursor: string | undefined;
        const seen = new Set<string>();
        for (;;) {
          const response = await client.call<{
            messages?: SlackMessage[];
            response_metadata?: { next_cursor?: string };
          }>(replies ? 'conversations.replies' : 'conversations.history', {
            channel,
            ...(replies ? { ts: thread } : {}),
            ...(cursor ? { cursor } : {}),
            oldest: ts,
            latest: ts,
            inclusive: true,
            // Replies returns the parent first, even when the requested event
            // is a reply. Leave room for both, and follow a shorter first page.
            limit: replies ? 2 : 1,
          });
          const message = response.data.messages?.find((m) => m.ts === ts);
          if (message) {
            const body = transientBody(message.text).body;
            if (body) bodies.set(event.externalId, body);
            break;
          }
          cursor = nextCursor(response.data) ?? undefined;
          if (!replies || !cursor || seen.has(cursor)) break;
          seen.add(cursor);
        }
      }
      return bodies;
    },
    async logo(ctx) {
      const { data } = await clientFor(ctx).call<{
        team?: { id?: string; icon?: Record<string, unknown> };
      }>('team.info');
      const icon = data.team?.icon;
      if (ctx.config.teamId && data.team?.id !== ctx.config.teamId) return null;
      // `image_default` is Slack's own flag for "this workspace never set an icon".
      if (!icon || icon.image_default === true) return null;
      for (const value of [icon.image_230, icon.image_132, icon.image_102, icon.image_88]) {
        const url = typeof value === 'string' && value.trim();
        if (url) return { url };
      }
      return null;
    },
    async verify(ctx): Promise<VerifyResult> {
      try {
        const client = clientFor(ctx);
        const auth = await client.call<{
          team?: string;
          team_id?: string;
          user?: string;
          bot_id?: string;
        }>('auth.test');
        // The probe does two jobs: it proves `users:read` works, and its
        // response headers say which scopes the install actually granted.
        //
        // It asks for ten rather than one because `users.list` uses its own
        // order. Bots without addresses can sit at the top, so a one-user
        // probe could report no email despite the workspace having addresses.
        const probe = await client.call<{ members: SlackUser[] }>('users.list', {
          limit: PROBE_USERS,
        });
        const scopes = [...new Set([...auth.scopes, ...probe.scopes])];
        const probed = probe.data.members ?? [];
        // The same `isPerson` the backfill filters on, plus deactivated
        // accounts: a deleted member's profile comes back stripped, so its
        // missing address says nothing about the scope.
        const humans = probed.filter((m) => isPerson(m) && m.deleted !== true);
        const sawEmail = humans.some(
          (m) => typeof m.profile?.email === 'string' && m.profile.email.length > 0,
        );
        // The header is the authority; the probe proves the scope is there but
        // cannot disprove it — every human in those ten may legitimately have
        // no address on file.
        const emailScope = scopes.length > 0 ? scopes.includes(EMAIL_SCOPE) : sawEmail;
        // Routing's one scope. Reported here rather than only discovered at
        // delivery time: a rule cannot be enabled without it, and the place to
        // learn that is the command whose whole job is "is this connection
        // usable", not a skipped delivery at 3am.
        const chatWrite = scopes.includes(CHAT_WRITE_SCOPE);
        // The second half of the same question: a rule may be pointed at a
        // channel or at a *person*, and only `im:write` opens a conversation
        // with somebody who has never spoken to the app. Reported beside
        // `chatWrite` rather than instead of it, because an install with one
        // and not the other is a supported install with half the destinations.
        const imWrite = scopes.includes(IM_WRITE_SCOPE);
        const routing = chatWrite
          ? imWrite
            ? ''
            : `; ${IM_WRITE_SCOPE} is not granted, so a rule can post to a channel but not to a person (add the scope in the app's OAuth & Permissions page and reinstall)`
          : `; ${CHAT_WRITE_SCOPE} is not granted, so this connection cannot be a routing destination (add the scope in the app's OAuth & Permissions page and reinstall; every other feature works without it)`;
        const missing = [
          'users:read',
          'team:read',
          'channels:read',
          ...(ctx.config.history ? ['channels:history'] : []),
          ...(ctx.config.history && ctx.config.joinChannels ? ['channels:join'] : []),
        ].filter((s) => scopes.length > 0 && !scopes.includes(s));
        const teamId = auth.data.team_id ?? null;
        // `verify` is where an operator learns the id, so it is where they are
        // told to pin it: a signing secret is per app, not per workspace.
        //
        // The hint is the command, not a description of one (ADR 0019): it
        // names this connection and this workspace id, so an agent can run it
        // without inventing the arguments.
        const pin =
          ctx.config.teamId === undefined && teamId !== null
            ? `; pin this connection to the workspace it belongs to — run: ocmgr connection update ${ctx.connectionId} --config '{"teamId":"${teamId}"}' (it is what refuses a webhook from another workspace the same app is installed in, and what marks Slack Connect members' addresses unverified)`
            : '';
        // A stored id the token contradicts is not a warning, it is a broken
        // connection. `auth.test` cannot be wrong about which
        // workspace this token belongs to, so there is no configuration in
        // which the two disagree and the stored one is right — and the cost is
        // the worst of any misconfiguration here: `isExternalAccount` reads
        // `teamId`, so an id that is not the token's own marks every member of
        // the workspace external and every address unverified, which is the
        // deterministic tier gone with nothing in any log. So it fails, with
        // the command that fixes it, and the export connector does the same on
        // the same contradiction.
        const contradiction =
          ctx.config.teamId !== undefined && teamId !== null && ctx.config.teamId !== teamId
            ? `this connection's teamId is ${ctx.config.teamId} but the token belongs to ` +
              `${teamId}: every member read through it would be marked external and every ` +
              'address unverified, which is the deterministic tier gone. Fix the pin — run: ' +
              `ocmgr connection update ${ctx.connectionId} --config '{"teamId":"${teamId}"}' — ` +
              `or give this connection a token for ${ctx.config.teamId}`
            : null;
        const note = emailScope
          ? ''
          : `; WARNING: ${EMAIL_SCOPE} is not granted — Slack will return no email addresses, so this connector cannot link members to other sources deterministically. Add the scope in the app's OAuth & Permissions page and reinstall.`;
        // The Tightknit companion has no webhook, so without a poll its posts
        // arrive only
        // when somebody runs an ingest; history has the Events API as its
        // live path, and a poll only for an install without it.
        const pollReasons = [
          ...(ctx.config.tightknit.enabled ? ['tightknit'] : []),
          ...(ctx.config.history ? ['history_without_events'] : []),
        ];
        const polling = {
          enabled: ctx.config.enabled,
          intervalMinutes: 30,
          recommended: ctx.config.tightknit.enabled,
          reasons: pollReasons,
        };
        // Slack refuses `conversations.history` in a channel the app has not
        // joined (`not_in_channel`). Only a complete bot-membership check
        // can return an empty list. User tokens can read public channels
        // without joining, and a missing listing scope leaves membership unknown.
        let historyUnreadable: string[] | null = null;
        if (ctx.config.history && !ctx.config.joinChannels && auth.data.bot_id && !contradiction) {
          try {
            const missingMembership: string[] = [];
            for await (const { info, member } of publicChannels(client, ctx)) {
              if (info.isArchived && !ctx.config.includeArchived) continue;
              if (!channelSelected(info, ctx.config.channels)) continue;
              if (typeof member !== 'boolean')
                throw new Error(verificationGuidance.slack.membership);
              if (!member) missingMembership.push(info.name);
            }
            historyUnreadable = missingMembership.sort((a, b) => a.localeCompare(b));
          } catch (error) {
            if (!(error instanceof SlackApiError) || error.code !== 'missing_scope') throw error;
          }
        }
        const shown = (historyUnreadable ?? []).slice(0, 5).map((name) => `#${name}`);
        const more = (historyUnreadable?.length ?? 0) - shown.length;
        const invite = `Invite ${auth.data.user ? `@${auth.data.user}` : 'the app'} to each channel`;
        const remedy =
          scopes.length && !scopes.includes('channels:join')
            ? `${invite}. Automatic joining requires the channels:join scope.`
            : `${invite}, or let it join them — run: ocmgr connection update ${ctx.connectionId} --config '{"joinChannels":true}'`;
        const historyNote = historyUnreadable?.length
          ? `; WARNING: history is on but the app is not in ${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}, so Slack refuses their messages and none are read. ${remedy}`
          : '';
        const pollHint =
          !ctx.config.enabled && ctx.config.tightknit.enabled
            ? `; scheduled polling is off, so Tightknit site posts arrive only when somebody runs an ingest — switch it on (every 30 minutes, reading only what is new): ocmgr connection update ${ctx.connectionId} --config '{"enabled":true}'`
            : !ctx.config.enabled && ctx.config.history
              ? `; history arrives live only through the Events API — without it, switch scheduled polling on: ocmgr connection update ${ctx.connectionId} --config '{"enabled":true}'`
              : '';
        const details = {
          ...(ctx.config.tightknit.enabled ? { tightknit: await tightknit.verify(ctx) } : {}),
          polling,
          auth: ctx.config.app_id ? 'manifest' : 'token',
          manifestStale: ctx.config.app_id
            ? ctx.config.manifestHash !== SLACK_MANIFEST_HASH
            : false,
          team: auth.data.team ?? null,
          teamId,
          configuredTeamId: ctx.config.teamId ?? null,
          teamIdMatches: ctx.config.teamId === undefined ? null : ctx.config.teamId === teamId,
          botUser: auth.data.user ?? null,
          scopes,
          emailScope,
          /** Whether a routing rule may be enabled against this connection. */
          chatWrite,
          /** Whether one of those rules may be pointed at a person. */
          imWrite,
          // `null`, not `false`, when the probe found no human at all: the
          // flag is evidence about addresses, and ten bots are no evidence.
          emailSeenOnProbe: humans.length === 0 ? null : sawEmail,
          probedUsers: probed.length,
          humansProbed: humans.length,
          missingScopes: missing,
          /** Selected public channels whose history the app cannot read; see `historyNote`. */
          historyUnreadable,
        };
        if (contradiction !== null) return { ok: false, message: contradiction, details };
        return {
          ok: true,
          message:
            `token belongs to ${auth.data.user ?? 'a bot'} in ${auth.data.team ?? 'the workspace'}` +
            (missing.length > 0 ? `; missing scopes ${missing.join(', ')}` : '') +
            note +
            historyNote +
            routing +
            pin +
            pollHint,
          details,
        };
      } catch (err) {
        const slack = verificationGuidance.slack;
        let message = verificationFailure('slack', err);
        if (!(ctx.credentials.accessToken ?? ctx.credentials.access_token ?? ctx.credentials.token))
          message = slack.missing;
        else if (err instanceof SlackApiError) {
          switch (err.code) {
            case 'missing_scope':
              message = slack.scope;
              break;
            case 'invalid_auth':
            case 'token_expired':
            case 'token_revoked':
            case 'account_inactive':
            case 'not_authed':
              message = slack.token;
              break;
            case 'network':
              message = verificationFailure('slack', err, 'network');
              break;
            case 'invalid_json':
            case 'response_too_large':
              message = verificationFailure('slack', err, 'response');
              break;
            case 'ratelimited':
              message = slack.rate;
              break;
          }
        } else if (err instanceof Error) {
          if (err.message === slack.membership) message = slack.membership;
          if (err.message === slack.cursor) message = slack.cursor;
        }
        return { ok: false, message, details: {} };
      }
    },

    discover,

    verifyWebhook,

    async backfill(ctx, cursor): Promise<BackfillPage<SlackApiCursor>> {
      ctx.signal?.throwIfAborted();
      const client = clientFor(ctx);
      const actors = new SlackActors(ctx, client);
      const classificationPass = cursor?.classificationPass ?? 0;
      if (classificationPass >= 100)
        throw new Error(
          'Slack account classification did not settle after 100 passes. Reduce the page size and restart this source page.',
        );
      if (cursor?.classificationPass) {
        const { classificationPass: _, ...resume } = cursor;
        cursor = resume;
      }
      const loaded = SlackPollState.safeParse(ctx.pieceStore?.[SLACK_POLL_STATE] ?? {});
      // A state this release cannot read is treated as none: the next null
      // cursor walks, which is what an unknown state can safely do.
      let state: SlackPollState = loaded.success ? loaded.data : { history: {}, replyScans: {} };
      // A connection can have completed ingests but no `walkedAt`. The engine
      // labels its next scheduled run a poll; walking everything under that
      // label would route newly read history as live activity. Start the poll
      // state from the last completed ingest so every channel has a baseline.
      // An explicit cursor still starts a walk.
      if (
        cursor === null &&
        state.walkedAt === undefined &&
        ctx.lastCompletedIngestAt !== undefined
      )
        state = {
          ...state,
          walkedAt: ctx.lastCompletedIngestAt,
          since: ctx.lastCompletedIngestAt,
        };
      const companion = ctx.config.tightknit.enabled && Boolean(ctx.credentials.tightknitApiKey);
      /** When this chain began: now for a chain this call starts, else what its cursor carries. */
      const started = cursor === null ? ctx.now() : cursor.started;
      /** The piece store a page returns: whatever it carried, plus the poll state. */
      const store = (
        base: Record<string, unknown> | undefined,
        s: SlackPollState,
        next: unknown,
      ): Record<string, unknown> => ({
        ...(base ?? ctx.pieceStore ?? {}),
        // A chain that ends has walked to the end; the first one to do so
        // turns every later null cursor into an incremental poll. Its start is
        // where the next poll begins a channel it has no mark for.
        [SLACK_POLL_STATE]:
          next === null
            ? {
                ...s,
                walkedAt: s.walkedAt ?? ctx.now(),
                ...(started !== undefined ? { since: started } : {}),
              }
            : s,
      });
      if (cursor?.stream === 'tightknit') {
        // The companion can finish a poll that left Slack history to the Events API.
        const skipped = cursor.readHistory === false ? { historySkipped: 1 } : {};
        if (!companion)
          return {
            fragments: [],
            activities: [],
            nextCursor: null,
            stats: skipped,
            pieceStore: store(ctx.pieceStore, state, null),
          };
        // The same public, unarchived, selected channels Slack's own streams read.
        const scope = cursor.channels ?? selectedChannels(await listChannels(client, ctx), ctx);
        // A post's author this connection has not read yet. A poll re-reads the
        // member list once a day, the feeds every 30 minutes, and a feed's mark
        // moves past every post it read: a member who joined this morning and
        // posted on the site would have that post skipped for good, and the
        // thread fact of a post they wrote in Slack would hold their title
        // with no account erasure could find it by. So the Slack connection
        // reads the author itself (`users.info`, through the same person
        // filter as `users.list`); Tightknit still never names an account.
        const resolved: IdentityFragment[] = [];
        const team = ctx.config.teamId === undefined ? {} : { teamId: ctx.config.teamId };
        const companionCtx: ConnectorContext<SlackApiConfig> = {
          ...ctx,
          knownIdentityExternalIds: async (ids) => {
            const pending = await actors.resolve(ids);
            if (pending.length) throw new PendingSlackActors(pending.length);
            const known = new Set(
              Array.from(
                ctx.knownIdentityExternalIds ? await ctx.knownIdentityExternalIds(ids) : [],
              ).filter((id) => actors.human(id)),
            );
            for (const id of ids.filter((i) => !known.has(i))) {
              if (!actors.human(id)) continue;
              if (!/^[UW][A-Z0-9]{2,63}$/.test(id)) continue;
              const user = await actors.profile(id);
              // Cached as a person, but Slack no longer describes the account.
              if (!actors.human(id)) continue;
              if (!user) {
                if (!resolved.length)
                  throw new Error(
                    'Slack companion profile metadata is unavailable; retry after checking users:read access.',
                  );
                throw new PendingSlackActors(
                  ids.filter((i) => !known.has(i) && actors.human(i)).length,
                  resolved,
                );
              }
              if (!user || user.id !== id || !isPerson(user)) continue;
              if (user.deleted === true && !ctx.config.includeDeleted) continue;
              resolved.push(...apiUserFragments(ctx, user, team));
              known.add(id);
            }
            return known;
          },
        };
        let page: Awaited<ReturnType<typeof tightknit.backfill>>;
        try {
          page = await tightknit.backfill(
            companionCtx,
            cursor.tightknit ?? null,
            scope,
            async (channelId) =>
              (await currentSelectedChannel(client, ctx, channelId))?.isArchived === false,
          );
        } catch (error) {
          if (!(error instanceof PendingSlackActors)) throw error;
          return {
            fragments: error.fragments,
            activities: [],
            nextCursor: { ...cursor, classificationPass: classificationPass + 1 },
            stats: { pendingActors: error.count },
            pieceStore: actors.store(ctx.pieceStore),
          };
        }
        const next = page.nextCursor ? { ...cursor, tightknit: page.nextCursor } : null;
        return {
          ...page,
          fragments: [...resolved, ...page.fragments],
          ...(page.threads
            ? {
                threads: page.threads.filter(
                  (thread) => thread.rootExternalId === null || actors.human(thread.rootExternalId),
                ),
              }
            : {}),
          nextCursor: next,
          pieceStore: actors.store(store(page.pieceStore, state, next)),
          stats: {
            ...page.stats,
            ...(next === null ? skipped : {}),
            ...(actors.unavailableCount ? { unclassifiedActors: actors.unavailableCount } : {}),
          },
          ...(actors.unavailableCount
            ? { warnings: [...(page.warnings ?? []), UNCLASSIFIED_ACTORS_WARNING] }
            : {}),
        };
      }
      const s: SlackPollState = {
        ...state,
        history: { ...state.history },
        replyScans: { ...state.replyScans },
      };
      const scopeKey = JSON.stringify([ctx.config.channels ?? null, ctx.config.includeArchived]);
      /** Read the channel list now, and remember it for the polls of the next day. */
      const refresh = async (): Promise<SlackChannelRef[]> => {
        const list = selectedChannels(await listChannels(client, ctx), ctx);
        s.refreshedAt = ctx.now();
        s.channels = list;
        s.scope = scopeKey;
        const keep = new Set(list.map((c) => c.id));
        for (const id of Object.keys(s.history)) if (!keep.has(id)) delete s.history[id];
        for (const id of Object.keys(s.replyScans)) if (!keep.has(id)) delete s.replyScans[id];
        return list;
      };
      let channels: SlackChannelRef[];
      let cur: SlackApiCursor | null;
      if (cursor === null && s.walkedAt === undefined) {
        // The first walk: everything, from the beginning.
        channels = await refresh();
        cur = { ...initialCursor(channels), ...(started !== undefined ? { started } : {}) };
      } else if (cursor === null) {
        // An incremental poll re-reads the member list, channels and their
        // members at most once a day; history is read only
        // after each channel's high-water, and only when no live Events API
        // delivery of messages says the live path already has it.
        const due =
          s.refreshedAt === undefined ||
          s.channels === undefined ||
          s.scope !== scopeKey ||
          Date.parse(ctx.now()) - Date.parse(s.refreshedAt) >= REFRESH_HOURS * 3_600_000;
        channels = due ? await refresh() : [...(s.channels ?? [])];
        const live =
          ctx.config.history && ctx.liveActivitySince !== undefined
            ? await ctx.liveActivitySince(
                ['message'],
                new Date(Date.parse(ctx.now()) - EVENTS_LIVE_HOURS * 3_600_000).toISOString(),
              )
            : false;
        // While deliveries flow, the poll leaves history to them and advances
        // each channel's mark to its newest Events API message, never back or
        // past now less the clock margin. A channel whose deliveries stopped
        // keeps its last mark, so history can read whatever Events missed.
        // Moving every mark to the window's start would skip those messages.
        if (live && ctx.liveDeliveriesByChannel !== undefined) {
          const nowMs = Date.parse(ctx.now());
          const windowStart = nowMs - EVENTS_LIVE_HOURS * 3_600_000;
          const checked = s.liveCheckedAt === undefined ? Number.NaN : Date.parse(s.liveCheckedAt);
          const from =
            Number.isNaN(checked) || checked - BASELINE_SLACK_SECONDS * 1000 < windowStart
              ? windowStart
              : checked - BASELINE_SLACK_SECONDS * 1000;
          const delivered = await ctx.liveDeliveriesByChannel(
            ['message'],
            new Date(from).toISOString(),
          );
          const cap = baselineTs({ since: ctx.now() });
          for (const [id, mark] of Object.entries(s.history)) {
            const at = delivered[id];
            if (at === undefined || cap === undefined) continue;
            let ts = (Date.parse(at) / 1000).toFixed(6);
            if (tsAfter(ts, cap)) ts = cap;
            if (tsAfter(ts, mark)) s.history[id] = ts;
          }
          s.liveCheckedAt = ctx.now();
        }
        const base = {
          channelIndex: 0,
          cursor: null,
          channels: [...channels],
          mode: 'poll' as const,
          readHistory: ctx.config.history && !live,
          ...(started !== undefined ? { started } : {}),
        };
        cur = due
          ? { stream: 'users', ...base }
          : base.readHistory && channels.length > 0
            ? { stream: 'history', ...base }
            : null;
      } else {
        channels = cursor.channels ?? selectedChannels(await listChannels(client, ctx), ctx);
        cur = { ...cursor, channels };
      }
      const clientStats = (extra: Record<string, number> = {}): Record<string, number> => ({
        requests: client.stats.requests,
        sleeps: client.stats.sleeps,
        retries: client.stats.retries,
        rateLimited: client.stats.rateLimited,
        channels: channels.length,
        ...extra,
      });
      const warn = (): { warnings?: string[] } => {
        const list = warnings.list(ctx.ingestRunId);
        return list.length > 0 ? { warnings: list } : {};
      };
      // The Tightknit pass a chain ends with reads as the chain does:
      // a poll stops at each feed's mark and reads a feed it has
      // no mark for only from the chain baseline; a walk reads every feed
      // whole, so what a poll left behind as history a walk still reaches.
      const polling = cursor === null ? state.walkedAt !== undefined : cursor.mode === 'poll';
      // A run the engine records as history (an `ingest` somebody ran) may read
      // a new feed from its start: what it inserts is not announced as live.
      const holdBack = polling && ctx.pollRun !== false;
      const baseline = state.since ?? state.walkedAt;
      const companionCursor = (): TightknitCursor =>
        holdBack
          ? TightknitCursor.parse({
              baseline:
                baseline === undefined
                  ? null
                  : new Date(Date.parse(baseline) - BASELINE_SLACK_SECONDS * 1000).toISOString(),
            })
          : polling
            ? TightknitCursor.parse({})
            : TightknitCursor.parse({ ignoreMarks: true });
      const historySkipped =
        ctx.config.history && channels.length > 0 && (cur === null || cur.readHistory === false);
      const done = async (
        fragments: IdentityFragment[] = [],
        activities: ActivityEvent[] = [],
        stats: Record<string, number> = {},
        next: SlackApiCursor | null = null,
      ): Promise<BackfillPage<SlackApiCursor>> => {
        const pending = await actors.resolve(actorIds(fragments, activities));
        if (pending.length && cur) {
          const resume = { ...cur, classificationPass: classificationPass + 1 };
          return {
            fragments: [],
            activities: [],
            nextCursor: resume,
            stats: clientStats({ pendingActors: pending.length }),
            // The page is replayed once classification finishes. In particular,
            // never commit its high-water or reply position before its humans.
            pieceStore: actors.store(store(ctx.pieceStore, state, resume)),
          };
        }
        if (actors.unavailableCount) warnings.add(ctx.ingestRunId, UNCLASSIFIED_ACTORS_WARNING);
        const nextCursor: SlackApiCursor | null =
          next ??
          (companion
            ? {
                stream: 'tightknit',
                channelIndex: 0,
                cursor: null,
                channels,
                tightknit: companionCursor(),
                ...(historySkipped ? { readHistory: false } : {}),
                ...(started !== undefined ? { started } : {}),
              }
            : null);
        const humanActivities = activities.filter((activity) =>
          actors.human(activity.identityExternalId),
        );
        // The parser sees app posts before Slack classifies their authors.
        // Source run counts should describe the activities this page returns.
        const count = (type: string) =>
          humanActivities.filter((activity) => activity.type === type).length;
        return {
          fragments: fragments.filter((fragment) => actors.human(fragment.externalId)),
          activities: humanActivities,
          nextCursor,
          stats: clientStats({
            ...stats,
            ...(nextCursor === null && historySkipped ? { historySkipped: 1 } : {}),
            excludedNonHumanActivities: activities.length - humanActivities.length,
            ...(actors.unavailableCount ? { unclassifiedActors: actors.unavailableCount } : {}),
            ...(stats.memberships !== undefined ? { memberships: humanActivities.length } : {}),
            ...(stats.messages !== undefined ? { messages: count('message') } : {}),
            ...(stats.replies !== undefined ? { replies: count('message') } : {}),
            ...(stats.reactions !== undefined ? { reactions: count('reaction') } : {}),
            ...(stats.joins !== undefined ? { joins: count('join') } : {}),
          }),
          pieceStore: actors.store(store(ctx.pieceStore, s, nextCursor)),
          ...warn(),
        };
      };
      // A poll with nothing due: no Slack request at all.
      if (cur === null) return done();
      const at: SlackApiCursor = cur;
      const step = (): SlackApiCursor | null =>
        advance(at, channels, ctx.config.history && at.readHistory !== false);

      // A cursor minted before the channel list shrank, or a per-channel stream
      // in a workspace with no public channels.
      if (at.stream !== 'users' && at.channelIndex >= channels.length) {
        return done([], [], {}, step());
      }

      if (at.stream === 'users') {
        const page = await usersPage(client, ctx, at.cursor, actors);
        const next =
          page.next !== null ? { ...at, cursor: page.next, channels: [...channels] } : step();
        const result = {
          ...(await done(page.fragments, page.activities, page.stats, next)),
          nonPersonAccounts: { ...page.evidence, observedAt: ctx.now() },
        };
        // Refreshing the actor cache changes the store even when Slack sends the same cursor.
        if (page.next && page.next === at.cursor)
          throw new StalledPageError('Slack users.list cursor did not advance', result);
        return result;
      }

      if (at.stream === 'history' && !ctx.config.history) return done();
      const candidate = channels[at.channelIndex] as SlackChannelRef;
      const channel = await currentSelectedChannel(client, ctx, candidate.id);
      if (!channel) return done([], [], { skippedChannels: 1 }, step());
      if (at.stream === 'members') {
        const page = await membersPage(client, ctx, channel, at.cursor);
        if (page.unavailable !== null) {
          warnings.add(
            ctx.ingestRunId,
            `Slack: could not read the member list of #${channel.name}; its membership is missing from this run.`,
          );
          return done([], [], { skippedChannels: 1 }, step());
        }
        const next =
          page.next !== null ? { ...at, cursor: page.next, channels: [...channels] } : step();
        const result = await done([], page.activities, page.stats, next);
        if (page.next && page.next === at.cursor && !result.stats.pendingActors)
          throw new StalledPageError('Slack conversations.members cursor did not advance', result);
        return result;
      }

      // A poll reads a channel from its high-water. One it has no mark for —
      // selected or joined since, or every channel the first time `history`
      // is switched on — it reads only from the start of the last complete
      // chain, and that becomes its mark: what was posted before is history,
      // which a walk reads, and a poll would label it live (ADR 0037's
      // amendments). Read from its beginning, a newly selected channel's
      // years of messages would reach a tag-filtered rule as if posted now.
      if (at.mode === 'poll' && s.history[channel.id] === undefined) {
        const baseline = baselineTs(s);
        if (baseline !== undefined) s.history[channel.id] = baseline;
      }
      const mark = at.mode === 'poll' ? s.history[channel.id] : undefined;
      const scan = s.replyScans[channel.id] ?? {
        cursor: null,
        since: baselineTs({
          since: (at.mode === 'poll' ? (s.since ?? s.walkedAt) : at.started) ?? ctx.now(),
        }) as string,
      };
      if (at.scan && !scan.started) scan.started = (Date.parse(ctx.now()) / 1000).toFixed(6);
      const finishHistory = (high?: string): SlackApiCursor | null => {
        if (
          high !== undefined &&
          (s.history[channel.id] === undefined || tsAfter(high, s.history[channel.id] as string))
        )
          s.history[channel.id] = high;
        s.replyScans[channel.id] = scan;
        return at.mode === 'poll'
          ? { ...at, scan: true, replies: undefined, cursor: scan.cursor, high: undefined }
          : step();
      };
      const finishPage = (historyNext: string | null, high?: string): SlackApiCursor | null => {
        if (at.scan) {
          // Keep the sweep's lower bound until the entire channel was revisited.
          // Advancing it on each poll would miss replies on pages not scanned yet.
          s.replyScans[channel.id] = historyNext
            ? { ...scan, cursor: historyNext }
            : { cursor: null, since: scan.started ?? scan.since };
          return step();
        }
        return historyNext
          ? { ...at, replies: undefined, cursor: historyNext, high }
          : finishHistory(high);
      };
      if (at.replies) {
        const pending = at.replies;
        const root = pending.roots[0] as string;
        let response: SlackResponse<
          SlackOk<{ messages: SlackMessage[]; has_more?: boolean }>
        > | null;
        try {
          response = await client.callAllowing<{ messages: SlackMessage[]; has_more?: boolean }>(
            'conversations.replies',
            {
              channel: channel.id,
              ts: root,
              limit: ctx.config.messagesPerPage,
              ...(pending.cursor ? { cursor: pending.cursor } : {}),
              ...(pending.oldest ? { oldest: pending.oldest } : {}),
            },
            [
              ...UNAVAILABLE.filter((code) => code !== 'ratelimited'),
              'thread_not_found',
              'not_allowed_token_type',
              'no_permission',
            ],
          );
        } catch (error) {
          if (error instanceof SlackApiError && error.code === 'invalid_cursor' && pending.cursor)
            return done(
              [],
              [],
              { restartedReplyPages: 1 },
              { ...at, replies: { ...pending, cursor: null } },
            );
          throw error;
        }
        const next = response ? nextCursor(response.data) : null;
        if (next && next === pending.cursor)
          throw new Error('Slack thread reply cursor did not advance');
        if (response?.data.has_more && !next)
          throw new Error('Slack thread replies omitted the next cursor');
        if (response && !Array.isArray(response.data.messages))
          throw new Error('Slack thread replies omitted messages');
        const messages = (response?.data.messages ?? []).filter(
          (m) =>
            (m.ts === root || m.thread_ts === root) &&
            (!pending.oldest || tsAfter(m.ts, pending.oldest)),
        );
        const parsed = parseMessages(ctx, channel.id, messages, {
          networkPublic: true,
          storeMessageText: ctx.config.storeMessageText,
          ref: `#${channel.name}`,
          keepAppPostsByUsers: true,
        });
        if (!response)
          warnings.add(
            ctx.ingestRunId,
            `Slack: replies to a thread in #${channel.name} are unavailable; the thread may be deleted or the token may lack reply access.`,
          );
        const roots = next ? pending.roots : pending.roots.slice(1);
        return done(
          parsed.fragments,
          parsed.activities,
          {
            replyPages: 1,
            replies: parsed.stats.messages,
            unavailableThreads: response ? 0 : 1,
          },
          roots.length
            ? { ...at, replies: { ...pending, roots, cursor: next } }
            : finishPage(pending.historyNext, at.high),
        );
      }
      let page: Awaited<ReturnType<typeof historyPage>>;
      try {
        page = await historyPage(client, ctx, channel, at.cursor, at.scan ? undefined : mark);
      } catch (error) {
        if (
          at.scan &&
          at.cursor &&
          error instanceof SlackApiError &&
          error.code === 'invalid_cursor'
        ) {
          s.replyScans[channel.id] = { ...scan, cursor: null };
          return done([], [], { restartedReplyScans: 1 }, step());
        }
        throw error;
      }
      if (page.unavailable !== null) {
        warnings.add(
          ctx.ingestRunId,
          `Slack: message history is unavailable for #${channel.name} (channel access, scopes or rate limits). Identity data is unaffected.`,
        );
        return done([], [], { skippedChannels: 1 }, step());
      }
      if (page.next && page.next === at.cursor)
        throw new Error('Slack history cursor did not advance');
      const high = at.scan ? at.high : maxTs([at.high, page.newest]);
      const oldest = at.scan ? scan.since : mark;
      const roots = page.roots
        .filter((root) => !oldest || !root.latest || tsAfter(root.latest, oldest))
        .map((root) => root.ts);
      if (at.scan) s.replyScans[channel.id] = scan;
      const next = roots.length
        ? {
            ...at,
            high,
            replies: { roots, cursor: null, historyNext: page.next, ...(oldest ? { oldest } : {}) },
          }
        : finishPage(page.next, high);
      // The old-root scan only discovers threads. Their old root activity and
      // references must never be replayed as live contributions or observations.
      return done(
        at.scan ? [] : page.fragments,
        at.scan ? [] : page.activities,
        at.scan ? { replyScanPages: 1, replyRoots: roots.length } : page.stats,
        next,
      );
    },

    async handleWebhook(ctx, req: WebhookRequest): Promise<WebhookResult> {
      if (!ctx.webhookVerified) verifyWebhook(ctx, req);
      let body: unknown;
      try {
        body = JSON.parse(req.rawBody);
      } catch {
        // A body that is not JSON but *is* correctly signed is Slack changing
        // shape under us; say so rather than returning a silent empty result.
        throw new Error('slack webhook: signed body is not JSON');
      }
      const parsed = parseEvent(ctx, body, {
        storeMessageText: ctx.config.storeMessageText,
        includeDeleted: ctx.config.includeDeleted,
        ...(ctx.config.teamId === undefined ? {} : { teamId: ctx.config.teamId }),
        // Every author is classified below, before anything is returned.
        keepAppPostsByUsers: true,
      });
      const eventUser = (body as { event?: { user?: unknown } })?.event?.user;
      if (
        !parsed.fragments.length &&
        !parsed.activities.length &&
        (typeof eventUser !== 'object' || eventUser === null)
      )
        return parsed;
      const client = clientFor(ctx);
      // Event payloads identify channels by ID and omit their name/archive state.
      // Resolve that metadata only after signature and workspace validation, then
      // apply the same public-channel selection as backfill before any writes.
      const channelIds = new Set(
        parsed.activities
          .map((activity) => activity.payload?.channel)
          .filter((id): id is string => typeof id === 'string'),
      );
      const token = tokenOf(ctx);
      const channelNames = new Map<string, string>();
      for (const id of channelIds) {
        const row = await channels.get(
          ctx.connectionId,
          token,
          `conversations.info:${id}`,
          async () => {
            const response = await client.call<{ channel: SlackConversation }>(
              'conversations.info',
              {
                channel: id,
              },
            );
            const answer = response.data.channel;
            if (!answer || answer.id !== id)
              throw new Error('Slack returned invalid channel metadata for the webhook');
            return answer;
          },
        );
        if (!row || row.id !== id)
          throw new Error('Slack returned invalid channel metadata for the webhook');
        if (row.is_private === true || row.is_channel === false)
          return { fragments: [], activities: [], discardPrivateContent: true };
        if (
          row.is_channel !== true ||
          row.is_private !== false ||
          typeof row.is_archived !== 'boolean'
        )
          throw new Error('Slack returned incomplete channel metadata for the webhook');
        const info = channelInfo(row);
        if (
          !info ||
          (info.isArchived && !ctx.config.includeArchived) ||
          !channelSelected(info, ctx.config.channels)
        )
          return { fragments: [], activities: [], discardUnselectedChannel: true };
        if (typeof row.name === 'string' && row.name.length > 0) channelNames.set(id, row.name);
      }
      for (const activity of parsed.activities)
        if (channelIds.has(String(activity.payload.channel))) {
          activity.payload.networkVisibility = 'public';
          // History and membership rows carry the public channel's name. Keep
          // live rows comparable, e.g. as one analytics sink chart dimension.
          const name = channelNames.get(String(activity.payload.channel));
          if (name !== undefined) activity.payload.channel_name = name;
        }
      const actors = new SlackActors(ctx, client, () =>
        tokenTeams.get(ctx.connectionId, token, 'auth.test', async () => {
          const team = (await client.call<{ team_id?: string }>('auth.test')).data.team_id;
          // Only a well-formed answer is remembered; SlackActors repeats this check.
          if (typeof team !== 'string' || !team || team.length > 128)
            throw new Error(
              'Slack returned invalid workspace metadata for account classification.',
            );
          return team;
        }),
      );
      if (typeof eventUser === 'object' && eventUser !== null)
        actors.seed([eventUser as SlackUser]);
      const pending = await actors.resolve(actorIds(parsed.fragments, parsed.activities));
      if (pending.length) throw new Error('Slack webhook has too many unclassified accounts.');
      // The classification cache is read-only here. A returned store commits
      // behind a revision read before the calls above, so concurrent deliveries
      // and any backfill page in flight would fail on each other's bump. Backfill
      // pages own the cache; a webhook only costs a `users.info` on a miss.
      return {
        ...parsed,
        ...(channelIds.size > 0 ? { confirmedSlackChannel: true as const } : {}),
        fragments: parsed.fragments.filter((fragment) => actors.human(fragment.externalId)),
        activities: parsed.activities.filter((activity) =>
          actors.human(activity.identityExternalId),
        ),
        ...(actors.unavailableCount
          ? { stats: { unclassifiedActors: actors.unavailableCount } }
          : {}),
      };
    },
  };
}

/** The default instance: real fetch, real sleeper, api.slack.com. */
export const slackApiConnector = createSlackApiConnector();
