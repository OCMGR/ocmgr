/**
 * The contract for posting a message to Slack or Microsoft Teams.
 *
 * It lives beside `Connector` for the same reason `Connector` does: the engine
 * needs to name the thing it is going to call without depending on the package
 * that talks to the vendor, and the vendor package needs to know what shape to
 * implement without depending on the engine. `runBackfill` takes a
 * connector as an argument rather than importing one; a poster is the outbound
 * half of the same arrangement.
 *
 * Two things the interface deliberately does *not* have. There is no "send
 * text" method that takes a string a caller composed: the payload is Block Kit
 * plus a plain-text fallback, built by the engine, so ADR 0007's rule — titles
 * and metadata, never message text — is enforced where the message is
 * assembled rather than trusted at every call site. And there is no retry
 * policy: the queue owns retries, and a poster that also retried would turn one
 * job's six attempts into thirty-six.
 */

/** One message, ready to post. `blocks` is Block Kit; nothing here is a template. */
export interface MessagePost {
  channelId: string;
  /**
   * The notification and screen-reader fallback. Slack shows this in the
   * sidebar, on mobile and anywhere blocks cannot render, so a message with
   * only blocks is a message some people cannot read at all.
   */
  text: string;
  blocks: readonly unknown[];
}

export interface MessagePostResult {
  channelId: string;
  /** Slack timestamp or Graph message ID, retained for later edits. */
  ts: string;
}

/** Where an already-posted message lives, so it can be edited. */
export interface MessageRef {
  channelId: string;
  ts: string;
}

/**
 * A post that did not go through, classified by whether trying again could
 * help.
 *
 * `retryable: false` is the important half: a missing scope, a channel that
 * does not exist and a bot that cannot be added are all conditions that six
 * retries over an hour will not fix, and treating them as transient turns one
 * misconfigured rule into an hour of pointless traffic and a dead letter that
 * says "ratelimited" instead of "you did not grant chat:write".
 */
export class MessageDeliveryError extends Error {
  constructor(
    /** The vendor's own code: `not_in_channel`, `missing_scope`, `channel_not_found`. */
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    /** Seconds the vendor asked us to wait, when it said. */
    readonly retryAfterSeconds?: number,
    /** The provider method that failed, including nested operations such as joining. */
    readonly method?: string,
    /** The permission the provider says this method requires. */
    readonly requiredScope?: string,
  ) {
    super(message);
    this.name = 'MessageDeliveryError';
  }
}

/** Re-read the card and its disclosure permissions immediately before each write attempt. */
export type PrepareMessage = () => Promise<Pick<MessagePost, 'text' | 'blocks'>>;

export interface MessagePoster {
  postPrepared?(channelId: string, prepare: PrepareMessage): Promise<MessagePostResult>;
  updatePrepared?(ref: MessageRef, prepare: PrepareMessage): Promise<void>;
  /** Post, and return the handle a later edit needs. */
  post(post: MessagePost): Promise<MessagePostResult>;
  /** Replace an already-posted message's content, leaving it where it is. */
  update(ref: MessageRef, post: MessagePost): Promise<void>;
  /**
   * The conversation with one person, opened if it does not exist, as a channel
   * id that `post` accepts.
   *
   * Separate from `post` rather than a second shape of `MessagePost`, for two
   * reasons. It is a *different permission* — `im:write`, which an install that
   * only posts into channels never has to grant — so a poster may legitimately
   * not implement it, and the caller has to be able to see that and say so
   * rather than discover it at the vendor. And its answer is worth keeping: the
   * id is stable per (app, person), so the engine caches it and a workspace
   * routing a hundred cards to one person opens the conversation once.
   */
  openDirectMessage?(userId: string): Promise<string>;
}

/** Graph room IDs and private chat handles are deliberately disjoint. */
export const TEAMS_CHANNEL_ID = /^19:[a-zA-Z0-9_.-]{1,200}@thread\.(?:tacv2|skype)$/;
export const TEAMS_USER_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export const TEAMS_DM_PREFIX = 'teams-dm:';

export function teamsPermissions(scopes: readonly string[]) {
  const granted = new Set(
    scopes.map((s) => s.replace(/^https:\/\/graph\.microsoft\.com\//i, '').toLowerCase()),
  );
  return {
    chatWrite: granted.has('channelmessage.send'),
    canReadMembers: granted.has('teammember.read.all'),
    imWrite:
      granted.has('chat.readwrite') &&
      granted.has('user.read') &&
      granted.has('teammember.read.all'),
  };
}
