import { TEAMS_CHANNEL_ID, TEAMS_DM_PREFIX, TEAMS_USER_ID } from '@ocmgr/core';
import type { TenantTx } from '@ocmgr/db';

import { eq, sql } from 'drizzle-orm';
import { notErasedIdentitySql } from '../erasedGuard.js';
import {
  RequestRefusedError,
  RoutingDestinationError,
  RoutingDestinationNotTeamError,
  RoutingScopeError,
  RoutingTokenMissingError,
} from '../errors.js';
import { getWorkspaceSettings, isTeamMemberSql } from '../team.js';
import {
  CHAT_WRITE_SCOPE,
  connections,
  IM_WRITE_SCOPE,
  identities,
  observations,
  SLACK_USER_ID,
} from './shared.js';

/**
 * What the engine needs to know about a destination before a rule may go live.
 *
 * Injected rather than fetched, exactly as `updateConnection` takes
 * `connectorFor`: knowing whether a token holds `chat:write` means asking
 * Slack, and the engine does no I/O of its own. The CLI, the REST route and
 * the MCP tool all wire the same checker.
 */
export interface DestinationCheck {
  /** Which connector the row resolves to; `slack-export` cannot post. */
  connector: string;
  /** Scopes the token actually holds, as the vendor reports them. */
  scopes: string[];
  hasChatWrite: boolean;
  /** Whether it may open a conversation with a person: `im:write`. */
  hasImWrite?: boolean;
  /** Whether this connection is allowed to join a public channel it is not in. */
  joinChannels: boolean;
  /** No bot token is stored (or allowed from the environment): not a scope problem. */
  tokenMissing?: boolean;
  /** Why not, when `hasChatWrite` is false and the reason is not the obvious one. */
  detail?: string;
}

export type CheckDestination = (row: {
  id: string;
  kind: string;
  config: Record<string, unknown>;
}) => Promise<DestinationCheck>;

/** Kind and existence apply even to a disabled draft; this never asks for a token. */
export async function assertRoutingDestination(tx: TenantTx, connectionId: string) {
  const [row] = await tx
    .select({ id: connections.id, kind: connections.kind, config: connections.config })
    .from(connections)
    .where(eq(connections.id, connectionId))
    .limit(1);
  if (row === undefined) {
    throw new RequestRefusedError(
      'NOT_FOUND',
      `No connection ${connectionId} in this workspace.`,
      'Use list_connections to choose a destination connection.',
    );
  }
  if (row.kind !== 'slack' && !(row.kind === 'generic' && row.config.connector === 'teams')) {
    throw new RoutingDestinationError(
      connectionId,
      `it is a ${row.kind} connection, and only a Slack Web API connection or Microsoft Teams can post`,
    );
  }
  if (row.config.connector === 'slack-export')
    throw new RoutingDestinationError(
      connectionId,
      'a Slack export is a ZIP file and has no token to post with. Use describe_connector with kind slack, then create_connection and connect_connection to connect the Slack app, then list_connections to find its id.',
    );
  return row;
}

/**
 * Check the destination can actually carry this rule.
 *
 * Run when a rule is created or updated *into* the enabled state, and not
 * otherwise: a workspace setting a rule up before its Slack token is ready should
 * be able to save it disabled, and re-checking on every unrelated edit would
 * put a Slack round trip in the middle of renaming a rule.
 */
export async function assertCanPost(
  tx: TenantTx,
  connectionId: string,
  check: CheckDestination | undefined,
  kind: 'channel' | 'user' = 'channel',
): Promise<void> {
  const row = await assertRoutingDestination(tx, connectionId);
  if (check === undefined) return;
  const result = await check(row);
  if (result.connector === 'slack-export') {
    throw new RoutingDestinationError(
      connectionId,
      'it is a Slack *export* import, which is a ZIP file and has no token to post with. ' +
        'Connect the Slack app with create_connection and connect_connection (kind slack; CLI: `ocmgr connection setup slack`) and point the rule at that.',
    );
  }
  // No token is not a missing scope: adding `chat:write` and reinstalling would
  // send somebody to the wrong page. Say what is missing and how to save the rule.
  if (result.tokenMissing === true) throw new RoutingTokenMissingError(connectionId);
  if (row.config.connector === 'teams') {
    if (
      result.connector !== 'teams' ||
      !result.hasChatWrite ||
      (kind === 'user' && !result.hasImWrite)
    )
      throw new RoutingDestinationError(
        connectionId,
        'Reconnect Microsoft Teams with ChannelMessage.Send. Direct messages also require Chat.ReadWrite, User.Read and TeamMember.Read.All.',
      );
    return;
  }
  const held = result.scopes.length === 0 ? 'no scopes we could read' : result.scopes.join(', ');
  if (!result.hasChatWrite) {
    throw new RoutingScopeError(
      connectionId,
      CHAT_WRITE_SCOPE,
      result.detail ?? `the token holds ${held}`,
    );
  }
  // A DM is the second scope, and it is asked for only when the rule needs one:
  // an install that posts into #community should never be told to grant the
  // ability to appear in somebody's direct messages.
  if (kind === 'user' && result.hasImWrite !== true) {
    throw new RoutingScopeError(
      connectionId,
      IM_WRITE_SCOPE,
      result.detail ??
        `it can post in a channel but not open a conversation with a person; the token holds ${held}`,
    );
  }
}

/**
 * A Slack conversation that is a *person* rather than a room: a member id
 * (`U…`, `W…`), a DM's `D…`, or the legacy `@handle`.
 *
 * `chat.postMessage` takes any of them as its `channel` and delivers into that
 * person's direct messages with nothing beyond `chat:write` — so a "channel"
 * destination holding one would be a DM that never met the team gate, and
 * `send_member_card` with `channel_id` set to a community member's `U…` would
 * be exactly the outreach the gate exists to refuse. A person is addressed as a
 * person (`destination_user_id`, `user_id`), where the gate is applied.
 */
export function namesAPerson(channelId: string): boolean {
  return (
    TEAMS_USER_ID.test(channelId.trim()) ||
    channelId.trim().startsWith(TEAMS_DM_PREFIX) ||
    (channelId.trim().startsWith('19:') && !TEAMS_CHANNEL_ID.test(channelId.trim())) ||
    /^(?:[UWD][A-Z0-9]{2,}|@.+)$/.test(channelId.trim())
  );
}

/** Refuse a channel destination that is really somebody's direct messages. */
export function assertChannelIsARoom(channelId: string): void {
  if (namesAPerson(channelId)) {
    throw new RequestRefusedError(
      'USAGE',
      `"${channelId}" is a person or a direct message, not a channel. To message somebody, name them as the person destination (destination_user_id; CLI: \`--user\`), which only reaches your own team`,
    );
  }
}

/**
 * Which of the two destinations this input names, or why it names neither.
 *
 * Both is refused rather than resolved by precedence: a caller that passed a
 * channel *and* a person has a bug, and picking one for them would post a
 * fortnight of cards to whichever we guessed.
 */
export function destinationFrom(input: {
  destinationChannelId?: string;
  destinationUserId?: string;
}): { kind: 'channel'; channelId: string } | { kind: 'user'; userId: string } {
  const channelId = input.destinationChannelId?.trim() ?? '';
  const userId = input.destinationUserId?.trim() ?? '';
  if (channelId !== '' && userId !== '') {
    throw new RequestRefusedError(
      'USAGE',
      'a routing rule posts to a channel or to a person, not both; pass one destination',
    );
  }
  if (userId !== '') {
    if (!SLACK_USER_ID.test(userId) && !TEAMS_USER_ID.test(userId)) {
      throw new RequestRefusedError(
        'USAGE',
        `"${userId}" is not a Slack user id or Microsoft Entra object ID. Choose a colleague with \`connection discover\`.`,
      );
    }
    return { kind: 'user', userId: TEAMS_USER_ID.test(userId) ? userId.toLowerCase() : userId };
  }
  if (channelId === '') {
    throw new RequestRefusedError(
      'USAGE',
      'a routing rule needs a destination: a channel id, or a person',
    );
  }
  assertChannelIsARoom(channelId);
  if (!/^[CG][A-Z0-9]+$/.test(channelId) && !TEAMS_CHANNEL_ID.test(channelId))
    throw new RequestRefusedError(
      'USAGE',
      'destination_channel_id must be a Slack C… or G… channel id or a Teams channel id from discovery.',
    );
  return { kind: 'channel', channelId };
}

export async function validateRoutingTarget(
  tx: TenantTx,
  connectionId: string,
  target: { kind: 'user'; userId: string } | { kind: 'channel'; channelId: string },
) {
  const row = await assertRoutingDestination(tx, connectionId);
  const teams = row.config.connector === 'teams';
  if (
    target.kind === 'user'
      ? !(teams ? TEAMS_USER_ID : SLACK_USER_ID).test(target.userId)
      : teams
        ? !TEAMS_CHANNEL_ID.test(target.channelId)
        : !/^[CG][A-Z0-9]+$/.test(target.channelId)
  )
    throw new RequestRefusedError(
      'USAGE',
      'Choose a ' + (teams ? 'Microsoft Teams' : 'Slack') + ' target from connection discovery.',
    );
}

// A Teams roster uses generic provenance. Only this selector may give a
// generic identity access to direct messages, never a generic push source.
const messagingIdentity = sql`(i.source_kind='slack' or (i.source_kind='generic' and exists (
 select 1 from connections mc where mc.id=i.connection_id and mc.config->>'connector'='teams'
)))`;

/**
 * Is this Slack account one of the customer's own staff?
 *
 * Answered from the graph rather than from Slack, for the same reason
 * `slackUserIdForEmail` is: the app holds no scope that would tell it who is on
 * the payroll, and the workspace has already said who its team is twice over
 * (`team_domains`, the `team` tag). `known: false` is a genuinely different
 * answer from `team: false` — "we have never ingested this person" and "this
 * person is in your community" want different sentences — so both come back.
 */
export async function slackUserTeamStatus(
  tx: TenantTx,
  connectionId: string,
  userId: string,
): Promise<{ known: boolean; team: boolean }> {
  const settings = await getWorkspaceSettings(tx);
  const [row] = (
    await tx.execute<{ is_team: boolean }>(sql`
      select ${isTeamMemberSql(settings, sql`i.member_id`)} as is_team
      from ${identities} i
      where i.connection_id = ${connectionId}::uuid
        and ${messagingIdentity} and ${notErasedIdentitySql(sql`i.id`)}
        and i.external_id = ${userId}
      limit 1
    `)
  ).rows;
  if (row === undefined) return { known: false, team: false };
  return { known: true, team: row.is_team === true };
}

/**
 * Which of these Slack ids belong to the team, in one query.
 *
 * The picker's version of `slackUserTeamStatus`. A workspace with eighteen
 * thousand members returns two thousand people from `users.list`, and asking
 * the question once per person would be two thousand round trips to render one
 * dropdown.
 */
export async function teamSlackUserIds(
  tx: TenantTx,
  connectionId: string,
  userIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (userIds.length === 0) return new Set();
  const settings = await getWorkspaceSettings(tx);
  const ids = sql.join(
    userIds.map((u) => sql`${u}`),
    sql`, `,
  );
  const { rows } = await tx.execute<{ external_id: string }>(sql`
    select i.external_id
    from ${identities} i
    where i.connection_id = ${connectionId}::uuid
      and ${messagingIdentity} and ${notErasedIdentitySql(sql`i.id`)}
      and i.external_id in (${ids})
      and ${isTeamMemberSql(settings, sql`i.member_id`)}
  `);
  return new Set(rows.map((r) => r.external_id));
}

/**
 * The gate: a person a rule may direct-message is a person on the team.
 *
 * Applied in three places, which between them cover every path that can put a
 * message in somebody's direct messages: when a rule is created pointing at a
 * person, when an existing rule is moved onto one, and — because a team is not
 * a fixed list — in `directMessageChannel`, which every DM goes through
 * whatever surface asked for it. The third is the one that matters at 3am: a
 * rule written when somebody was staff must stop delivering when they are not,
 * exactly as it stops when the token loses a scope.
 */
export async function assertDmDestinationIsTeam(
  tx: TenantTx,
  connectionId: string,
  userId: string,
): Promise<void> {
  const { known, team } = await slackUserTeamStatus(tx, connectionId, userId);
  if (!team) throw new RoutingDestinationNotTeamError(userId, known);
}

/**
 * The Slack id of whoever has this address, according to this connection.
 *
 * `--user-email` has to become a `U…` somehow, and the graph already knows: the
 * Slack connector reads `profile.email` under `users:read.email` and every
 * address it saw is an observation on the identity whose `external_id` is that
 * person's Slack id. So the lookup is a query against what has been ingested,
 * not a call to `users.lookupByEmail` — which is a scope this app deliberately
 * does not ask for, and which would answer for people outside the community
 * graph entirely.
 *
 * It follows that an address the last ingest did not see does not resolve, and
 * the error says so rather than saying the person does not exist.
 *
 * **It resolves team members only**, which is the same restriction
 * `assertDmDestinationIsTeam` applies to a `U…` typed in directly — and it is
 * applied *here*, in the resolver, rather than left to the gate downstream,
 * because a convenience that turns any community member's address into a Slack
 * id is a people-search built out of a routing flag. An address belonging to
 * somebody outside the team comes back `undefined`, exactly as an unknown one
 * does: the caller says "no team member has that address", and does not
 * confirm or deny that the address is in the graph at all.
 */
export async function slackUserIdForEmail(
  tx: TenantTx,
  connectionId: string,
  email: string,
): Promise<string | undefined> {
  const normalised = email.trim().toLowerCase();
  if (normalised === '') return undefined;
  const settings = await getWorkspaceSettings(tx);
  const [row] = (
    await tx.execute<{ external_id: string }>(sql`
      select i.external_id
      from ${identities} i
      join ${observations} o on o.identity_id = i.id
      where i.connection_id = ${connectionId}::uuid
        and ${messagingIdentity} and ${notErasedIdentitySql(sql`i.id`)}
        and o.field = 'email'
        and lower(coalesce(o.value_norm, o.value)) = ${normalised}
        and ${isTeamMemberSql(settings, sql`i.member_id`)}
      order by o.observed_at desc
      limit 1
    `)
  ).rows;
  return row?.external_id;
}

/**
 * The connection row a poster is built from: id, kind and config.
 *
 * `listConnections` deliberately does not return `config` — it is the read the
 * UI makes on every page load, and a config can carry a private channel list.
 * Routing needs three keys of it (which connector, and `joinChannels`), so it
 * asks for the row it needs rather than widening the list everybody reads.
 */
export async function connectionForRouting(
  tx: TenantTx,
  connectionId: string,
): Promise<{ id: string; kind: string; config: Record<string, unknown> } | undefined> {
  const [row] = await tx
    .select({ id: connections.id, kind: connections.kind, config: connections.config })
    .from(connections)
    .where(eq(connections.id, connectionId))
    .limit(1);
  return row === undefined
    ? undefined
    : { id: row.id, kind: row.kind, config: row.config as Record<string, unknown> };
}
