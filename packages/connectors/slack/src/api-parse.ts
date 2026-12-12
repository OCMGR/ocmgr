/**
 * What the Web API adds on top of `parse.ts`: the verified-email decision, and
 * the two shapes the export has no equivalent of (a channel's member list, and
 * an Events API payload).
 *
 * Everything else — profile → fragments, message → activity plus
 * `textReferences`, bot and deleted handling — is the export path's parser,
 * called from here, so the two connectors cannot drift.
 */
import type { ActivityEvent, ConnectorContext, IdentityFragment } from '@ocmgr/core';
import { isRoleMailbox, normaliseEmail } from '@ocmgr/core';
import { isPerson, type SlackUser, type UserFragmentOptions, userFragments } from './parse.js';

type Ctx = Pick<ConnectorContext, 'connectionId' | 'ingestRunId'> & { now(): string };

export interface EmailVerification {
  /** What the `email` fragment's `verified` flag should be. */
  verified: boolean;
  /** Why, in one token, for the run log. */
  reason:
    | 'no_email'
    | 'confirmed'
    | 'workspace_account'
    | 'unconfirmed'
    | 'role_mailbox'
    | 'not_a_person'
    | 'external_account'
    | 'never_signed_in';
}

/**
 * Options for `emailVerification`. `teamId` is the workspace the connection is
 * for, from `discover`'s `team.id`; without it the external-account test falls
 * back to Slack's own `is_stranger` flag alone.
 */
export interface EmailVerificationOptions {
  teamId?: string | null;
}

/**
 * Whether a Slack address may carry `verified: true` — the flag that lets ADR
 * 0006's deterministic `verified_email` rule link this identity to another
 * source at 0.99 without review. It is the whole point of the `users:read.email`
 * scope, so the standard has to be stated rather than assumed.
 *
 * - **Slack said so.** The Web API's member object carries `is_email_confirmed`.
 *   When it is `false`, the person has not clicked Slack's confirmation link and
 *   the address is a claim, not a fact: `verified: false`.
 * - **Slack said nothing.** The field is absent from many payloads (and from
 *   every export). A workspace address still reached us because Slack put it
 *   there, and Slack only puts it there two ways: the member confirmed it at
 *   sign-up, or an admin's IdP provisioned it over SSO/SCIM. Both are the
 *   workspace asserting the address belongs to that account, which is exactly
 *   the standard already applied to a GitHub public profile email
 *   (`parse.ts`, `userFragments`). So: `verified: true`, and this comment is the
 *   documentation ADR 0006 asks for.
 * - **Role mailboxes are never verified.** `info@`, `support@`, `hello@` are
 *   shared, so a deterministic link on one merges everybody who answers it.
 *   ADR 0006's `emailGuard` already refuses them at the rule (`role_mailbox`),
 *   but `verified` is read elsewhere too — survivorship, the review card — and a
 *   fragment should not claim a verification the address cannot support.
 *
 * The remaining risk, an address shared by several accounts inside one
 * workspace, is the guard list's `maxEmailPerSource`, which is a property of the
 * corpus rather than of one row and so is not a connector decision.
 *
 * ## The account classes the "Slack said nothing" branch is wrong for
 *
 * The whole of that branch rests on one claim: *this workspace* asserted the
 * address. Three classes of account are in `users.list` for which that is not
 * true, and for all three `is_email_confirmed` may be absent. Treating them as
 * verified would allow an unsupported auto-link at 0.99.
 *
 * - **Somebody else's member** (`is_stranger`, or a `team_id` that is not the
 *   connection's). Slack Connect and Enterprise Grid put external accounts in
 *   the member list because a shared channel brought them. Their address is
 *   their own workspace's assertion, not ours: we cannot see whether they
 *   confirmed it, whether that org's IdP provisioned it, or whether an admin
 *   there typed it. Everything the branch reasons from is a fact about a
 *   workspace we have no relationship with. `external_account`.
 * - **An invitation nobody has accepted** (`is_invited_user`). The address is
 *   literally what somebody typed into an invite box; the account has never
 *   been signed into. Slack does set `is_email_confirmed: false` here when it
 *   sends the field, but the field is exactly what these rows are most likely
 *   to be missing. `never_signed_in`.
 * - **Not a person at all** (`is_bot`, `USLACKBOT`).
 *   `isPerson` already keeps these out of the backfill and the webhook, so this
 *   is a second lock on the same door — but `emailVerification` is exported and
 *   is called for the run's own counters, and a function that decides whether
 *   an address may merge two people should not depend on its caller having
 *   filtered first. `not_a_person`.
 *
 * **Guests are deliberately not on that list.** `is_restricted` and
 * `is_ultra_restricted` are members of *this* workspace with a narrower view of
 * it. They are invited to an address and reach the workspace by following the
 * link Slack sends to it, which is the same proof of control a full member's
 * sign-up gives — the restriction is on which channels they can read, not on
 * whether the address is theirs. Treating a guest's address as unverified would
 * cost the deterministic tier in exactly the communities that use guest
 * accounts for their whole external community, which is the case this connector
 * exists for.
 */
export function emailVerification(
  user: SlackUser,
  options: EmailVerificationOptions = {},
): EmailVerification {
  const raw = user.profile?.email;
  const email = typeof raw === 'string' ? normaliseEmail(raw) : null;
  if (email === null) return { verified: false, reason: 'no_email' };
  if (isRoleMailbox(email)) return { verified: false, reason: 'role_mailbox' };
  if (!isPerson(user)) return { verified: false, reason: 'not_a_person' };
  if (isExternalAccount(user, options.teamId)) {
    return { verified: false, reason: 'external_account' };
  }
  if (user.is_invited_user === true) return { verified: false, reason: 'never_signed_in' };
  if (user.is_email_confirmed === false) return { verified: false, reason: 'unconfirmed' };
  return {
    verified: true,
    reason: user.is_email_confirmed === true ? 'confirmed' : 'workspace_account',
  };
}

/**
 * Whether this account belongs to another workspace.
 *
 * `is_stranger` is Slack's own flag for it and is enough on its own. The
 * `team_id` comparison is the belt: it only fires when the caller knows which
 * workspace the connection is for, because an absent or unknown `teamId` must
 * not turn every ordinary member into an external one.
 */
export function isExternalAccount(user: SlackUser, teamId?: string | null): boolean {
  if (user.is_stranger === true) return true;
  if (teamId === undefined || teamId === null || teamId === '') return false;
  return typeof user.team_id === 'string' && user.team_id !== '' && user.team_id !== teamId;
}

/** `userFragments` with the API's verified-email decision applied. */
export function apiUserFragments(
  ctx: Ctx,
  user: SlackUser,
  options: Omit<UserFragmentOptions, 'emailVerified'> & EmailVerificationOptions = {},
): IdentityFragment[] {
  const { teamId, ...rest } = options;
  return userFragments(ctx, user, {
    ...rest,
    emailVerified: emailVerification(user, teamId === undefined ? {} : { teamId }).verified,
  });
}

/**
 * A member of a public channel, from `conversations.members`.
 *
 * The type is `membership`, not the export's `join`: the API answers *who is in
 * the channel now* and gives no time at all, so the only honest stamp is the
 * ingest clock. Calling that a `join` would put a join event on today's date for
 * everyone in the workspace, and 90-day activity — which drives review priority
 * — would read it as a community that all arrived this morning.
 */
export function membershipActivity(
  ctx: Ctx,
  channel: { id: string; name: string },
  userId: string,
): ActivityEvent {
  return {
    source: 'slack',
    connectionId: ctx.connectionId,
    externalId: `member:${channel.id}:${userId}`,
    identityExternalId: userId,
    type: 'membership',
    occurredAt: ctx.now(),
    ref: `#${channel.name}`,
    payload: { channel: channel.id, channel_name: channel.name },
    ingestRunId: ctx.ingestRunId,
  };
}

// ---------------------------------------------------------------------------
// conversations.list
// ---------------------------------------------------------------------------

export interface SlackConversation {
  id: string;
  name?: string;
  is_channel?: boolean;
  is_private?: boolean;
  is_im?: boolean;
  is_mpim?: boolean;
  is_archived?: boolean;
  is_member?: boolean;
  num_members?: number;
}

export interface SlackApiChannel {
  id: string;
  name: string;
  isArchived: boolean;
  /** Whether the bot is in the channel; without it `conversations.history` is refused. */
  isMember: boolean;
  members: number;
}

export function channelInfo(row: SlackConversation): SlackApiChannel | null {
  if (typeof row?.id !== 'string' || row.id.length === 0) return null;
  if (
    row.is_private !== false ||
    row.is_channel !== true ||
    row.is_im === true ||
    row.is_mpim === true
  )
    return null; // the manifest never asks for groups:*
  return {
    id: row.id,
    name: typeof row.name === 'string' ? row.name : row.id,
    isArchived: row.is_archived === true,
    isMember: row.is_member === true,
    members: typeof row.num_members === 'number' ? row.num_members : 0,
  };
}

/** Whether `--config channels` selects this channel (by id or name). */
export function channelSelected(
  channel: SlackApiChannel,
  wanted: readonly string[] | undefined,
): boolean {
  if (wanted === undefined) return true;
  const set = new Set(wanted.map((w) => w.replace(/^#/, '').toLowerCase()));
  return set.has(channel.id.toLowerCase()) || set.has(channel.name.toLowerCase());
}
