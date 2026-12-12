/**
 * Posting into Slack — the messaging half of the Slack connector.
 *
 * It is deliberately a separate file and separate scopes. `chat:write` posts
 * into a conversation; `im:write` opens one with a person. They let the routing
 * engine put words in a customer's workspace, and keeping them here means the
 * answer to "what could ocmgr post, and where?" is one file long.
 *
 * `createSlackPoster` returns a `MessagePoster` (`@ocmgr/core`), which is
 * what the routing engine takes. The engine builds the Block Kit; this
 * translates Slack's failure vocabulary into the two questions the queue
 * actually needs answered — is it worth trying again, and how long should we
 * wait.
 */
import {
  ConnectorRateLimitError,
  MessageDeliveryError,
  type MessagePost,
  type MessagePoster,
  type MessagePostResult,
  type MessageRef,
  type PrepareMessage,
} from '@ocmgr/core';
import {
  SlackApiError,
  SlackClient,
  type SlackClientOptions,
  type SlackParams,
} from './api-client.js';

import { PERMANENT_CODES } from './error-codes.js';

export { PERMANENT_CODES } from './error-codes.js';

/** The bot scope a token needs before any of this works. */
export const CHAT_WRITE_SCOPE = 'chat:write';

/**
 * The second scope, and only for a destination that is a *person*.
 *
 * `chat:write` posts into a conversation; `im:write` is what lets the app open
 * one with somebody who has never spoken to it. They are separate on purpose —
 * an install that only ever posts into #community never needs the ability to
 * appear in anybody's DMs, and a rule pointed at a person is refused with this
 * scope named rather than failing at the first delivery.
 */
export const IM_WRITE_SCOPE = 'im:write';

export interface SlackPosterOptions extends SlackClientOptions {
  /**
   * Join a public channel the bot is not in, on the first delivery to it, and
   * post again.
   *
   * Off by default, and that default is the same judgement `joinChannels`
   * makes on the read side: joining is a *write* that every member of the
   * channel sees. With it off, a `not_in_channel` is reported as a skip whose
   * message says to invite the bot — which somebody in that channel can do in
   * five seconds, and which is a decision they should get to make.
   */
  joinChannels?: boolean;
}

/**
 * Turn a Slack failure into the delivery vocabulary.
 *
 * `retryAfterSeconds` is only set for an actual rate limit: it is what the
 * caller re-enqueues with, and reading it out of anything else would delay a
 * retry by a number Slack did not mean.
 */
function asDeliveryError(err: unknown, method: string): MessageDeliveryError {
  if (err instanceof ConnectorRateLimitError)
    return new MessageDeliveryError(
      'ratelimited',
      `Slack rate limited ${method}`,
      true,
      err.retryAfterSeconds,
    );
  if (err instanceof SlackApiError) {
    if (err.code === 'ratelimited') {
      return new MessageDeliveryError(
        'ratelimited',
        `Slack rate limited ${method}`,
        true,
        err.retryAfterSeconds ?? 60,
      );
    }
    const permanent = PERMANENT_CODES.has(err.code);
    return new MessageDeliveryError(
      err.code,
      err.message,
      !permanent,
      undefined,
      err.method,
      err.needed,
    );
  }
  const message = err instanceof Error ? err.message : String(err);
  // A transport failure is the retryable case by default: DNS, a reset
  // connection, a proxy having a moment.
  return new MessageDeliveryError('transport_error', message, true);
}

class PreparationFailure extends Error {}

export interface SlackPoster extends MessagePoster {
  postPrepared(channelId: string, prepare: PrepareMessage): Promise<MessagePostResult>;
  updatePrepared(ref: MessageRef, prepare: PrepareMessage): Promise<void>;
  /** Scopes the last call saw on the token; empty until something has been called. */
  readonly seenScopes: readonly string[];
}

/**
 * A `MessagePoster` over the Slack Web API.
 *
 * `unfurl_links: false` and `unfurl_media: false` on every post. A routing card
 * already carries the link and the title; letting Slack expand the link
 * underneath doubles the height of every message and — on a private issue
 * tracker the bot cannot see — renders an unfurl that says nothing at all.
 */
export function createSlackPoster(options: SlackPosterOptions): SlackPoster {
  const { joinChannels = false, ...clientOptions } = options;
  const client = new SlackClient(clientOptions);
  let scopes: string[] = [];

  const call = async <T>(
    method: string,
    params: SlackParams | (() => Promise<SlackParams>),
  ): Promise<T> => {
    try {
      const res = await client.call<T>(method, params);
      if (res.scopes.length > 0) scopes = res.scopes;
      return res.data;
    } catch (err) {
      if (err instanceof PreparationFailure) throw err.cause;
      throw asDeliveryError(err, method);
    }
  };

  // G-prefixed ids name both legacy private channels and group DMs. Only a
  // confirmed room may receive a card here. A D id has already passed the
  // routing engine's single-person team check and conversations.open.
  const checkConversation = async (id: string): Promise<void> => {
    if (/^[CD][A-Z0-9]+$/.test(id)) return;
    if (/^G[A-Z0-9]+$/.test(id)) {
      const { channel } = await call<{
        channel?: {
          id?: string;
          is_channel?: boolean;
          is_group?: boolean;
          is_im?: boolean;
          is_mpim?: boolean;
        };
      }>('conversations.info', { channel: id });
      if (
        channel?.id === id &&
        (channel.is_channel === true || channel.is_group === true) &&
        channel.is_im !== true &&
        channel.is_mpim === false
      )
        return;
    }
    throw new MessageDeliveryError(
      'method_not_supported_for_channel_type',
      'Choose a Slack channel ID or send an individual direct message to a teammate.',
      false,
    );
  };

  const fields = async (prepare: PrepareMessage) => {
    try {
      const message = await prepare();
      return { text: message.text, blocks: JSON.stringify(message.blocks) };
    } catch (cause) {
      throw new PreparationFailure('Message preparation failed', { cause });
    }
  };
  const postPrepared = async (
    channelId: string,
    prepare: PrepareMessage,
  ): Promise<MessagePostResult> => {
    const postOnce = async () => {
      const body = await call<{ ts?: string; channel?: string }>('chat.postMessage', async () => ({
        channel: channelId,
        ...(await fields(prepare)),
        unfurl_links: false,
        unfurl_media: false,
      }));
      if (typeof body.ts !== 'string')
        throw new MessageDeliveryError(
          'no_ts',
          'Slack accepted the post but returned no ts',
          false,
        );
      return { channelId: body.channel ?? channelId, ts: body.ts };
    };
    await checkConversation(channelId);
    try {
      return await postOnce();
    } catch (err) {
      if (!joinChannels || !(err instanceof MessageDeliveryError) || err.code !== 'not_in_channel')
        throw err;
      await call('conversations.join', { channel: channelId });
      return postOnce();
    }
  };
  const updatePrepared = async (ref: MessageRef, prepare: PrepareMessage) => {
    await checkConversation(ref.channelId);
    await call('chat.update', async () => ({
      channel: ref.channelId,
      ts: ref.ts,
      ...(await fields(prepare)),
    }));
  };
  return {
    get seenScopes() {
      return scopes;
    },
    postPrepared,
    updatePrepared,
    post: (post: MessagePost) => postPrepared(post.channelId, async () => post),
    update: (ref: MessageRef, post: MessagePost) => updatePrepared(ref, async () => post),
    /**
     * The `D…` id for a DM with this person, opening it if there is not one.
     *
     * `conversations.open` is idempotent and silent: it returns the existing
     * conversation when there is one, and opening it notifies nobody — the
     * person hears from ocmgr when a card is actually posted, which is the
     * next call. `return_im: true` is what makes the response carry the channel
     * object rather than just an ok.
     */
    async openDirectMessage(userId: string): Promise<string> {
      const body = await call<{ channel?: { id?: string } }>('conversations.open', {
        users: userId,
        return_im: true,
      });
      const id = body.channel?.id;
      if (typeof id !== 'string' || !/^D[A-Z0-9]+$/.test(id)) {
        throw new MessageDeliveryError(
          'no_im_channel',
          `Slack opened a conversation with ${userId} but returned no channel id`,
          false,
        );
      }
      return id;
    },
  };
}

export interface ChatWriteCheck {
  /** Scopes the token holds, as `auth.test`'s response headers report them. */
  scopes: string[];
  hasChatWrite: boolean;
  /** Whether a rule may be pointed at a *person* rather than a channel. */
  hasImWrite: boolean;
  /** When the check itself failed — a bad token, an unreachable Slack. */
  detail?: string;
}

/**
 * Does this token hold `chat:write`?
 *
 * One `auth.test` (Tier 4, cheap) read for its `x-oauth-scopes` header. It is
 * asked at the moment a rule is enabled, which is the moment somebody is
 * looking at the screen and can act on the answer — rather than at 3am when the
 * first matching event arrives and the only evidence is a skipped delivery.
 *
 * A token Slack refuses outright reports `hasChatWrite: false` with the reason,
 * not an exception: "your token is dead" and "your token lacks one scope" are
 * both answers to the question that was asked.
 */
export async function checkChatWrite(options: SlackClientOptions): Promise<ChatWriteCheck> {
  const client = new SlackClient(options);
  try {
    const res = await client.call('auth.test');
    return {
      scopes: res.scopes,
      hasChatWrite: res.scopes.includes(CHAT_WRITE_SCOPE),
      hasImWrite: res.scopes.includes(IM_WRITE_SCOPE),
    };
  } catch (err) {
    const detail =
      err instanceof SlackApiError
        ? `Slack refused the token: ${err.code}`
        : err instanceof Error
          ? err.message
          : String(err);
    return { scopes: [], hasChatWrite: false, hasImWrite: false, detail };
  }
}
