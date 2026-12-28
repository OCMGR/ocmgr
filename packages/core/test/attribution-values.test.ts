import { describe, expect, it } from 'vitest';
import { ActivityAttribution, AttributionLabel, attributionFrom } from '../src/attribution.js';

describe('source-reported attribution values (ADR 0046)', () => {
  it('refuses an email address anywhere in a label, encoded or not', () => {
    for (const value of [
      'ada@example.com',
      'hi ada@example.com there',
      'ada%40example.com',
      'ADA%40EXAMPLE.COM',
      'ada%2540example.com',
      'ada%40example%2Ecom',
      '%61da%40example%2ecom',
      'ada%20@example.com',
      'sales%09@example.org',
      'ada@example%20.com',
      'ada%40example%E3%80%82com',
      'https://example.org/?gclid=PRIVATE-CLICK',
      'spring%26fbclid%3DPRIVATE-CLICK',
      'https://example.org/?msclkid=PRIVATE-CLICK',
      'my_gclid=PRIVATE-CLICK',
      'GCLID: PRIVATE-CLICK',
      'gclid=PRIVATE/CLICK',
      'ada%252540example.com',
      '%25252525252525252540',
    ])
      expect(AttributionLabel.safeParse(value).success, value).toBe(false);
    for (const value of [
      'newsletter',
      'issue-12.k7m2p9q',
      'a@b',
      '@handle',
      'Q4 50% off',
      'US | Search | GCLID=off',
      'PMax / UK / gclid={gclid}',
      'Fr%C3%BChling 2026',
    ])
      expect(AttributionLabel.safeParse(value).success, value).toBe(true);
    expect(
      ActivityAttribution.safeParse({ version: 1, utmContent: 'ada@example.com' }).success,
    ).toBe(false);
  });

  it('keeps what conforms and drops the rest, and nothing at all is no attribution', () => {
    expect(
      attributionFrom({
        utmSource: 'newsletter',
        utmMedium: ' padded ',
        utmCampaign: 'x'.repeat(201),
        utmContent: 'ada@example.com',
        utmTerm: 7,
        clickToken: 'short',
        referrerHost: 'https://example.com/path',
      }),
    ).toEqual({ version: 1, utmSource: 'newsletter' });
    expect(attributionFrom({ utmSource: ' padded ', clickToken: 'short' })).toBeUndefined();
    expect(attributionFrom({})).toBeUndefined();
  });
});
