import { createHash, timingSafeEqual } from 'node:crypto';
import {
  CircleAttendanceWebhook,
  type ConnectorContext,
  circleAttendanceSelected,
  DeliveryIgnoredError,
  URL_SECRET_MIN_LENGTH,
  type WebhookRequest,
  type WebhookResult,
} from '@ocmgr/core';
import { type BudgetLedger, CircleClient, type ClientOptions } from './client.js';
import type { CircleConfig } from './config.js';
import { assertCommunity, communityEvent, id, memberMapping, optionalRow, row } from './parse.js';

type Ctx = ConnectorContext<CircleConfig>;
export function verifyAttendanceWebhook(ctx: Ctx, request: WebhookRequest): void {
  const path = new URL(request.url).pathname.split('/');
  const secret = ctx.credentials.secret ?? '';
  const supplied =
    path.length === 5 &&
    path[1] === 'webhooks' &&
    path[2] === 'circle' &&
    path[3] === ctx.connectionId
      ? path[4]
      : undefined;
  if (
    request.method !== 'POST' ||
    !supplied ||
    secret.length < URL_SECRET_MIN_LENGTH ||
    !timingSafeEqual(
      createHash('sha256').update(decodeURIComponent(supplied)).digest(),
      createHash('sha256').update(secret).digest(),
    )
  )
    throw new Error('Invalid Circle attendance receiver secret.');
}
const SetupProbe = CircleAttendanceWebhook.strict().extend({
  data: CircleAttendanceWebhook.shape.data.strict(),
});
const isSetupProbe = (payload: ReturnType<typeof CircleAttendanceWebhook.parse>) =>
  payload.data.event_id === 1 && payload.data.space_id === 1;

/** Circle requires this synthetic delivery to succeed before saving a workflow URL. */
export function attendanceIntake(ctx: Ctx, request: WebhookRequest) {
  verifyAttendanceWebhook(ctx, request);
  const raw: unknown = JSON.parse(request.rawBody);
  const probe = SetupProbe.safeParse(raw);
  if (probe.success && isSetupProbe(probe.data)) {
    assertCommunity(ctx, probe.data.data.community_id);
    if (!circleAttendanceSelected(ctx.config, probe.data.data))
      throw new Error('Circle setup probe requires the fixed admin and enabled attendance.');
    return {
      providerEventId: `setup-probe:${attendanceDeliveryKey(probe.data)}`,
      response: {
        status: 200,
        body: '{"ok":true,"setupProbe":true}',
        contentType: 'application/json',
      },
    };
  }
  const payload = attendanceEnvelope(ctx, request.rawBody);
  return { providerEventId: attendanceDeliveryKey(payload) };
}

export function attendanceEnvelope(ctx: Ctx, raw: string) {
  const payload = CircleAttendanceWebhook.parse(JSON.parse(raw));
  assertCommunity(ctx, payload.data.community_id);
  // Setup probes are never attendance, including manual replay and explicit 1/1 selection.
  if (isSetupProbe(payload))
    throw new DeliveryIgnoredError(
      'Circle setup probe is not attendance. Nothing was imported, and replaying it will not change that.',
    );
  if (!circleAttendanceSelected(ctx.config, payload.data))
    throw new Error('Circle attendance event is not enabled on this connection.');
  return payload;
}
export function attendanceDeliveryKey(payload: ReturnType<typeof attendanceEnvelope>): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}
export async function handleAttendanceWebhook(
  ctx: Ctx,
  request: WebhookRequest,
  options: ClientOptions,
  ledger: BudgetLedger,
): Promise<WebhookResult> {
  if (!ctx.webhookVerified) verifyAttendanceWebhook(ctx, request);
  const payload = attendanceEnvelope(ctx, request.rawBody);
  const api = new CircleClient(ctx, options, ledger);
  await api.syncBudget();
  api.requireBudget(2);
  const memberId = String(payload.data.community_member_id),
    eventId = String(payload.data.event_id);
  const person = row(await api.get(`community_members/${memberId}`));
  const mapping = memberMapping(ctx, person);
  if (!mapping || mapping.memberId !== memberId)
    throw new Error('Circle attendance member binding could not be verified.');
  const rawEvent = row(await api.get(`events/${eventId}`));
  const space = optionalRow(rawEvent.space);
  if (id(rawEvent.id) !== eventId || !space || id(space.id) !== String(payload.data.space_id))
    throw new Error('Circle attendance event binding does not match the selected space.');
  const event = communityEvent(ctx, rawEvent);
  if (!event) throw new Error('Circle attendance event metadata could not be verified.');
  return {
    fragments: [],
    activities: [],
    events: [event],
    attendance: [
      {
        externalId: `${ctx.config.communityId}:user:${mapping.userId}`,
        eventId,
        spaceId: String(payload.data.space_id),
        observedAt: ctx.now(),
        occurredAt: null,
        basis: 'circle_attended_live_event_workflow',
      },
    ],
    // No piece store: deliveries arrive per member, in a burst when a room ends,
    // and a revision-fenced write would make them conflict and spend their reads
    // again. These calls are on the request counter, outside that fence.
    providerEventId: attendanceDeliveryKey(payload),
  };
}
