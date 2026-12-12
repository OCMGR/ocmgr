import type { MessagePoster, MessageRef, PrepareMessage } from '@ocmgr/core';

import type { TenantTx } from '@ocmgr/db';
import { tracingEnabled, withSpan } from '@ocmgr/telemetry';

import { and, eq } from 'drizzle-orm';

import { LocalDeliveryError } from '../errors.js';
import { assertDmDestinationIsTeam } from './destinations.js';
import { dmChannels, IM_WRITE_SCOPE } from './shared.js';

// ---------------------------------------------------------------------------
// Deliver: one delivery → one Slack message
// ---------------------------------------------------------------------------

/**
 * One message per second per channel, in this process.
 *
 * Slack's `chat.postMessage` is documented as "1 per second per channel, with
 * short bursts allowed". Waiting out the second costs a second; being told to
 * wait costs a minute and a `Retry-After`, so the polite version is also the
 * fast one — the same argument the read client's tier pacing makes.
 *
 * Per process, like the read client's `lastCall` map. Two workers on one
 * channel can still trip the limit, and that is what `Retry-After` handling is
 * for; a distributed rate limiter would be a second piece of infrastructure to
 * run (ground rule 6) to save a retry that already works.
 */
export class ChannelPacer {
  private readonly lastPost = new Map<string, number>();
  constructor(
    private readonly intervalMs = 1000,
    private readonly now: () => number = () => Date.now(),
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((r) => setTimeout(r, ms)),
  ) {}

  async pace(channelId: string): Promise<void> {
    const last = this.lastPost.get(channelId);
    const at = this.now();
    if (last !== undefined) {
      const wait = last + this.intervalMs - at;
      if (wait > 0) {
        if (tracingEnabled())
          await withSpan(
            'pacing.wait',
            'INTERNAL',
            {
              'pacing.reason': 'slack.channel',
              'pacing.planned_ms': wait,
            },
            () => this.sleep(wait),
          );
        else await this.sleep(wait);
      }
    }
    this.lastPost.set(channelId, this.now());
  }
}

/**
 * A tenant transaction, opened by whoever is calling.
 *
 * The three surfaces each have one of a different shape — the worker a whole
 * `TenantDb`, the CLI an open handle, an MCP tool its `ctx.run` — and the DM
 * cache has to be readable and writable from all three without the engine
 * learning which it is talking to.
 */
export type TenantRunner = <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>;

/** The conversation with this person, as it was last written down. */
export async function cachedDmChannel(
  tx: TenantTx,
  connectionId: string,
  userId: string,
): Promise<string | undefined> {
  const [row] = await tx
    .select({ channelId: dmChannels.channelId })
    .from(dmChannels)
    .where(and(eq(dmChannels.connectionId, connectionId), eq(dmChannels.userId, userId)))
    .limit(1);
  return row?.channelId ?? undefined;
}

/** Write down a conversation we have opened, so it is opened once. */
export async function rememberDmChannel(
  tx: TenantTx,
  connectionId: string,
  userId: string,
  channelId: string,
  now: Date = new Date(),
): Promise<void> {
  await tx
    .insert(dmChannels)
    .values({ connectionId, userId, channelId, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({
      target: [dmChannels.connectionId, dmChannels.userId],
      set: { channelId, updatedAt: now },
    });
}

/** Drop a cached conversation, so the next delivery opens a fresh one. */
export async function forgetDmChannel(
  tx: TenantTx,
  connectionId: string,
  userId: string,
): Promise<void> {
  await tx
    .update(dmChannels)
    .set({ channelId: null, updatedAt: new Date() })
    .where(and(eq(dmChannels.connectionId, connectionId), eq(dmChannels.userId, userId)));
}

/**
 * The `D…` channel for one person, opened once and remembered.
 *
 * Slack hands out the same conversation id per (app, person) on request, so
 * this is a cache that is almost always right — and without it a workspace
 * DMing one person about every new issue would spend a `conversations.open` on
 * every card. "Almost": a cached `D…` can stop resolving (the app reinstalled
 * against a new team, a workspace migrated, a row edited by hand), and the
 * caller's answer to that is `forgetDmChannel` and one retry — see `deliver`.
 * The vendor call is made outside any transaction, exactly as `deliver`'s post
 * is: the write that records the answer opens its own.
 *
 * **The team gate lives here**, and it is why `run` is required rather than
 * optional: this is the one function every direct message goes through — a
 * rule's delivery, a rule test, an ad-hoc `routing test --user` — so a check
 * here cannot be walked around by adding a fourth caller. Checking on every
 * send rather than only at rule creation is what makes removing somebody from
 * the team take effect on the next card instead of whenever a rule is next
 * edited.
 *
 * A poster with no `openDirectMessage` is a poster that cannot do this at all —
 * an export, or a test double for channel posting — and it is a permanent
 * failure with the scope named, not a retry.
 */
export async function directMessageChannel(
  run: TenantRunner | undefined,
  connectionId: string,
  userId: string,
  poster: MessagePoster,
  now: () => Date = () => new Date(),
  options: { reopen?: boolean } = {},
): Promise<{ channelId: string; cached: boolean }> {
  if (run === undefined) {
    // Fail closed. Without a transaction there is no way to ask whether this
    // person is on the team, and "we could not check, so we sent it" is the
    // one answer this gate must never give.
    throw new LocalDeliveryError(
      'no_tenant_runner',
      `cannot direct-message ${userId}: no tenant transaction was supplied, and without one Datum cannot check that they are on your team`,
      false,
    );
  }
  await run((tx) => assertDmDestinationIsTeam(tx, connectionId, userId));
  if (options.reopen !== true) {
    const cached = await run((tx) => cachedDmChannel(tx, connectionId, userId));
    if (cached !== undefined) return { channelId: cached, cached: true };
  }
  if (poster.openDirectMessage === undefined) {
    throw new LocalDeliveryError(
      'missing_scope',
      `this connection cannot open a direct message with ${userId}; the Slack app needs the ${IM_WRITE_SCOPE} bot scope (it is in deploy/slack-manifest.yaml)`,
      false,
    );
  }
  const channelId = await poster.openDirectMessage(userId);
  await run((tx) => rememberDmChannel(tx, connectionId, userId, channelId, now()));
  return { channelId, cached: false };
}

/** The Slack transport prepares after its own pacing, conversation checks and retries.
 * Synchronous-handoff posters prepare once at the engine boundary. */
export async function postPrepared(
  poster: MessagePoster,
  channelId: string,
  prepare: PrepareMessage,
) {
  if (poster.postPrepared) return poster.postPrepared(channelId, prepare);
  return poster.post({ ...(await prepare()), channelId });
}

export async function updatePrepared(
  poster: MessagePoster,
  ref: MessageRef,
  prepare: PrepareMessage,
) {
  if (poster.updatePrepared) return poster.updatePrepared(ref, prepare);
  return poster.update(ref, { ...(await prepare()), channelId: ref.channelId });
}
