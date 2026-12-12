import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ConnectorContext, WebhookRequest } from '@ocmgr/core';
import type { GradualConfig } from './config.js';

export function verifyGradualWebhook(
  ctx: ConnectorContext<GradualConfig>,
  req: WebhookRequest,
): void {
  if (req.method.toUpperCase() !== 'POST') throw new Error('Gradual webhook requires POST');
  const secret = ctx.credentials.webhookSecret;
  if (!secret) throw new Error('Gradual webhookSecret is required');
  const header =
    Object.entries(req.headers).find(([key]) => key.toLowerCase() === 'gradual-signature')?.[1] ??
    '';
  const parts = header.split(',').map((value) => value.trim());
  const timestamps = parts.filter((value) => value.startsWith('t='));
  if (timestamps.length !== 1 || !/^t=\d+$/.test(timestamps[0] ?? ''))
    throw new Error('Invalid Gradual signature timestamp');
  const timestamp = timestamps[0]?.slice(2) ?? '';
  if (
    !Number.isFinite(Date.parse(ctx.now())) ||
    Math.abs(Date.parse(ctx.now()) / 1000 - Number(timestamp)) > 300
  )
    throw new Error('Expired Gradual signature timestamp');
  const expected = createHmac('sha256', secret).update(`${timestamp}.${req.rawBody}`).digest();
  // During a rotation Gradual sends multiple v0 signatures for 48 hours; accept any matching one.
  const valid = parts
    .filter((value) => /^v0=[a-fA-F0-9]{64}$/.test(value))
    .some((value) => timingSafeEqual(expected, Buffer.from(value.slice(3), 'hex')));
  if (!valid) throw new Error('Invalid Gradual webhook signature');
}
