import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ConnectorContext, WebhookRequest, WebhookResult } from '@ocmgr/core';
import { z } from 'zod';
import type { LumaConfig } from './config.js';
import { communityEvent, Guest, parseGuest, registrationKey, VendorEvent } from './parse.js';

// Published signing contract: https://help.luma.com/p/webhooks.
// Use the full whsec_ secret, HMAC-SHA256(timestamp + '.' + raw body), hex v1.
// Webhook-Id is NOT signed and must never determine the durable replay key.
export function verifyLumaWebhook(ctx: ConnectorContext<LumaConfig>, req: WebhookRequest): void {
  if (req.method.toUpperCase() !== 'POST') throw new Error('Luma webhook requires POST');
  const secret = ctx.credentials.webhookSecret;
  if (!secret) throw new Error('Luma webhookSecret is required');
  const header =
    Object.entries(req.headers).find(([key]) => key.toLowerCase() === 'webhook-signature')?.[1] ??
    '';
  const parts = header.split(',').map((part) => part.trim());
  const timestamps = parts.filter((part) => part.startsWith('t='));
  if (timestamps.length !== 1 || !/^t=\d+$/.test(timestamps[0] ?? ''))
    throw new Error('Invalid Luma signature timestamp');
  const timestamp = timestamps[0]?.slice(2) ?? '';
  if (
    !Number.isFinite(Date.parse(ctx.now())) ||
    Math.abs(Date.parse(ctx.now()) / 1000 - Number(timestamp)) > 300
  )
    throw new Error('Expired Luma signature timestamp');
  const expected = createHmac('sha256', secret).update(`${timestamp}.${req.rawBody}`).digest();
  if (
    !parts
      .filter((part) => /^v1=[a-fA-F0-9]{64}$/.test(part))
      .some((part) => timingSafeEqual(expected, Buffer.from(part.slice(3), 'hex')))
  )
    throw new Error('Invalid Luma webhook signature');
}

const Envelope = z.object({ type: z.string(), data: z.unknown() });
const GuestEvent = Guest.extend({ event: VendorEvent });
const guestTypes = new Set([
  'guest.registered',
  'guest.updated',
  'guest.refunded',
  'ticket.registered',
]);
const eventTypes = new Set(['event.created', 'event.updated', 'event.canceled']);
// The same allowlist is applied at durable intake. Descriptions, form answers,
// phones, wallets and amounts must not survive in the transport copy either.
export function lumaWebhookPayload(raw: unknown) {
  const envelope = Envelope.parse(raw);
  return {
    type: envelope.type,
    data: guestTypes.has(envelope.type)
      ? GuestEvent.parse(envelope.data)
      : eventTypes.has(envelope.type)
        ? VendorEvent.parse(envelope.data)
        : null,
  };
}
/**
 * Legacy cancellation keys are discarded on each page or webhook.
 * Cancellation state belongs in `community_events`; these keys have no
 * effect on event status or listing bounds.
 */
export const LEGACY_CANCELLATION_KEYS = [
  'luma:cancelled-events',
  'luma:cancelled-archive',
  'luma:cancelled-floor',
] as const;
/** The store without the legacy cancellation keys, or undefined when it had none. */
export function dropLegacyCancellations(
  store: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!store || !LEGACY_CANCELLATION_KEYS.some((key) => Object.hasOwn(store, key)))
    return undefined;
  const kept = { ...store };
  for (const key of LEGACY_CANCELLATION_KEYS) delete kept[key];
  return kept;
}
export function parseLumaWebhook(ctx: ConnectorContext<LumaConfig>, raw: unknown): WebhookResult {
  const envelope = lumaWebhookPayload(raw);
  const result: WebhookResult = { fragments: [], activities: [] };
  if (!eventTypes.has(envelope.type) && !guestTypes.has(envelope.type)) return result;
  const guest = guestTypes.has(envelope.type) ? GuestEvent.parse(envelope.data) : null;
  const event = communityEvent(guest ? guest.event : envelope.data);
  // `event.canceled` is the only place Luma says an event was cancelled. Every
  // other snapshot leaves `cancellationKnown: false`, so the stored row keeps a
  // cancellation it already has.
  if (envelope.type === 'event.canceled') {
    event.status = 'cancelled';
    delete event.cancellationKnown;
  }
  result.events = [event];
  const cleaned = dropLegacyCancellations(ctx.pieceStore);
  if (cleaned) result.pieceStore = cleaned;
  if (guest) {
    Object.assign(result, parseGuest(ctx, event, guest));
    // A refund can be partial or leave tickets valid. Only an explicit decline
    // cancels a registration; financial amounts are never read or retained.
    // Only a registration can be cancelled: a declined invitation never was one.
    // The key names the source registration timestamp. Changed timestamps keep
    // separate cancellations; reused timestamps cannot distinguish registrations.
    // Refund/decline redeliveries of one registration collapse.
    const registration = registrationKey(guest);
    if (
      registration &&
      guest.approval_status === 'declined' &&
      (envelope.type === 'guest.refunded' || envelope.type === 'guest.updated')
    ) {
      result.activities.push({
        source: 'luma',
        connectionId: ctx.connectionId,
        ingestRunId: ctx.ingestRunId,
        externalId: `${registration}:cancelled`,
        identityExternalId: guest.user_id || `guest:${guest.id}`,
        type: 'event_registration_cancelled',
        occurredAt: ctx.now(),
        ...(event.url ? { ref: event.url } : {}),
        payload: {
          title: event.title,
          event_id: event.externalId,
          thread_ref: event.threadRef,
          status: guest.approval_status,
        },
      });
    }
  }
  return result;
}
