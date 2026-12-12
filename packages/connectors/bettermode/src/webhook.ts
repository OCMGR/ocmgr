import { createHmac, timingSafeEqual } from 'node:crypto';
import type { WebhookRequest, WebhookResult } from '@ocmgr/core';
import { z } from 'zod';
import { assertNetwork, type Ctx, event, post, profile } from './parse.js';

const row = z.record(z.string(), z.unknown());
const Reaction = z.union([
  z.string().min(1),
  // Live subscription deliveries wrap the emoji name in a reaction object.
  z.object({ reaction: z.string().min(1) }).transform((value) => value.reaction),
]);
const Envelope = z.object({
  networkId: z.string().min(1),
  context: z.literal('NETWORK'),
  type: z.enum(['TEST', 'SUBSCRIPTION']),
  data: row,
});
const Subscription = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  time: z.string().min(1),
  actor: z.object({ id: z.string().min(1) }).optional(),
  object: row,
  target: row.optional(),
});
export function decode(ctx: Ctx, req: WebhookRequest) {
  let input: unknown;
  try {
    input = JSON.parse(req.rawBody);
  } catch {
    throw new Error('Invalid Bettermode webhook JSON.');
  }
  const envelope = Envelope.parse(input);
  // The app portal sends this literal placeholder for its signed challenge,
  // before it has a community event to deliver. Real subscription events and
  // every other network ID must still match the connection's network pin.
  if (!(envelope.type === 'TEST' && envelope.networkId === 'THIS_IS_A_TEST_NETWORK_ID'))
    assertNetwork(ctx, envelope.networkId);
  for (const nested of [envelope.data.object, envelope.data.target])
    if (nested && typeof nested === 'object' && 'networkId' in nested)
      assertNetwork(ctx, String(nested.networkId));
  return envelope;
}
export function verifyWebhook(ctx: Ctx, req: WebhookRequest) {
  if (req.method.toUpperCase() !== 'POST') throw new Error('Bettermode webhook requires POST.');
  const secret = ctx.credentials.signingSecret;
  if (!secret) throw new Error('Bettermode signingSecret is not configured.');
  const headers = Object.fromEntries(
    Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const timestamp = headers['x-bettermode-request-timestamp'] ?? '';
  if (
    !/^\d{13}$/.test(timestamp) ||
    !Number.isFinite(Date.parse(ctx.now())) ||
    Math.abs(Date.parse(ctx.now()) - Number(timestamp)) > 15 * 60 * 1000
  )
    throw new Error('Bettermode webhook timestamp is outside the allowed window.');
  const signature = headers['x-bettermode-signature'] ?? '';
  const expected = createHmac('sha256', secret).update(`${timestamp}:${req.rawBody}`).digest();
  if (
    !/^[a-f0-9]{64}$/i.test(signature) ||
    !timingSafeEqual(expected, Buffer.from(signature, 'hex'))
  )
    throw new Error('Invalid Bettermode webhook signature.');
  decode(ctx, req);
}
export function webhookIntake(
  ctx: Ctx,
  req: WebhookRequest,
): Pick<WebhookResult, 'providerEventId' | 'response'> {
  const envelope = decode(ctx, req);
  if (envelope.type === 'TEST') {
    const { challenge } = z
      .object({ challenge: z.string().min(1).max(10000) })
      .parse(envelope.data);
    return {
      response: {
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ type: 'TEST', status: 'SUCCEEDED', data: { challenge } }),
      },
    };
  }
  return { providerEventId: Subscription.parse(envelope.data).id };
}
export function parseWebhook(ctx: Ctx, req: WebhookRequest, parent?: unknown): WebhookResult {
  const envelope = decode(ctx, req);
  const output: WebhookResult = { fragments: [], activities: [], ...webhookIntake(ctx, req) };
  if (envelope.type === 'TEST') return output;
  const data = Subscription.parse(envelope.data);
  const object = data.object;
  const string = (key: string) =>
    typeof object[key] === 'string' ? (object[key] as string) : undefined;
  const spaceId = string('spaceId');
  if (
    ctx.config.spaceIds.length &&
    /^(post|reaction|space_membership)\./.test(data.name) &&
    !spaceId
  )
    throw new Error('Bettermode scoped webhook is missing its space ID.');
  if (ctx.config.spaceIds.length && spaceId && !ctx.config.spaceIds.includes(spaceId))
    return output;
  if (['member.created', 'member.verified', 'member.updated'].includes(data.name)) {
    // One delivery is one named record, retryable on its own with nothing
    // stranded behind it, so an unreadable member here stays an error — where
    // the same row inside a backfill page is merely skipped.
    const fragments = profile(ctx, object);
    if (!fragments) throw new Error('Bettermode member payload is unreadable.');
    output.fragments = fragments;
    if (data.name === 'member.created')
      output.activities.push(
        event(
          ctx,
          'member.created',
          z.string().min(1).parse(object.id),
          z.string().parse(object.createdAt),
          z.string().parse(object.id),
          {},
        ),
      );
  } else if (data.name === 'post.published') {
    const parsed = post(ctx, { ...object, ...(parent ? { repliedTo: parent } : {}) });
    if (!parsed) throw new Error('Bettermode post payload is unreadable.');
    output.fragments = parsed.fragments;
    output.activities = parsed.activities;
  } else if (['reaction.added', 'reaction.removed'].includes(data.name)) {
    const actor = z.string().min(1).parse(data.actor?.id);
    output.activities.push(
      event(ctx, data.name, actor, data.time, data.id, {
        postId: z.string().min(1).parse(object.postId),
        reaction: Reaction.parse(object.reaction),
        ...(spaceId ? { spaceId } : {}),
      }),
    );
  } else if (['space_membership.created', 'space_membership.deleted'].includes(data.name)) {
    output.activities.push(
      event(ctx, data.name, z.string().min(1).parse(object.memberId), data.time, data.id, {
        spaceId: z.string().min(1).parse(spaceId),
        ...(data.actor ? { performedByMemberId: data.actor.id } : {}),
      }),
    );
  }
  // Draft/moderation and deletion notifications never become published contributions.
  return output;
}
