import { createHmac } from 'node:crypto';
import { expect, it } from 'vitest';
import { SlackWebhookError, verifySignature } from '../src/signature.js';

it('preserves Slack v0 authentication, case-insensitive headers and the five-minute window', () => {
  const timestamp = '1800000000';
  const rawBody = '{ "text": "é" }\n';
  const signature = `v0=${createHmac('sha256', 'secret').update(`v0:${timestamp}:${rawBody}`).digest('hex')}`;
  const req = {
    method: 'POST',
    url: 'https://login.ocmgr.com/webhooks/slack/app',
    rawBody,
    headers: { 'X-Slack-Signature': signature, 'X-Slack-Request-Timestamp': timestamp },
  };
  const now = Number(timestamp) * 1000;
  for (const offset of [-300000, 0, 300000]) {
    expect(() => verifySignature(req, 'secret', now + offset)).not.toThrow();
  }
  for (const offset of [-300001, 300001]) {
    expect(() => verifySignature(req, 'secret', now + offset)).toThrow(
      expect.objectContaining({ reason: 'stale_timestamp' }),
    );
  }
  expect(() => verifySignature(req, '', now)).toThrow(
    expect.objectContaining({ reason: 'no_signing_secret' }),
  );
  expect(() => verifySignature({ ...req, headers: {} }, 'secret', now)).toThrow(
    expect.objectContaining({ reason: 'missing_headers' }),
  );
  expect(() => verifySignature({ ...req, rawBody: '{}' }, 'secret', now)).toThrow(
    SlackWebhookError,
  );
  expect(() => verifySignature(req, 'wrong', now)).toThrow(
    expect.objectContaining({ reason: 'bad_signature' }),
  );
});
