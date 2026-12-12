import { createHmac } from 'node:crypto';
import { expect, it } from 'vitest';
import { hubSpotSignedUri, verifyHubSpotSignatureV3 } from '../src/hubspot-signature.js';

it('verifies HubSpot v3 over the public URI, exact body and fresh millisecond timestamp', () => {
  const uri = 'https://login.ocmgr.com/webhooks/hubspot/app?path=%2Ffoo%3Fbar&space=%20';
  const decoded = 'https://login.ocmgr.com/webhooks/hubspot/app?path=/foo?bar&space=%20';
  expect(hubSpotSignedUri(uri)).toBe(decoded);
  const rawBody = '[ {"portalId":1} ]\n';
  const timestamp = '1800000000000';
  const signature = createHmac('sha256', 'secret')
    .update(`POST${decoded}${rawBody}${timestamp}`)
    .digest('base64');
  const input = {
    method: 'post',
    uri,
    rawBody,
    timestamp,
    signature,
    clientSecret: 'secret',
    nowMs: Number(timestamp),
  };
  expect(verifyHubSpotSignatureV3(input)).toBe(true);
  for (const patch of [
    { uri: 'https://cell.example/webhooks/hubspot/app' },
    { rawBody: '[]' },
    { clientSecret: 'wrong' },
    { signature: undefined },
    { signature: 'bad' },
    { timestamp: undefined },
    { timestamp: 'invalid' },
    { nowMs: input.nowMs - 300001 },
    { nowMs: input.nowMs + 300001 },
  ])
    expect(verifyHubSpotSignatureV3({ ...input, ...patch })).toBe(false);
  expect(verifyHubSpotSignatureV3({ ...input, nowMs: input.nowMs + 300000 })).toBe(true);
});
