import { describe, expect, it } from 'vitest';
import { callbackUrl, oauthReturnUrl } from '../src/client.js';
import {
  oauthRelayCookieDomain,
  oauthRelayFromEnv,
  relayState,
  stripRelayState,
} from '../src/relay.js';
import { OAuthStateError } from '../src/state.js';

const relay = { origin: 'https://login.ocmgr.com', slug: 'acme' };
const state = `${'A_b-'.repeat(10)}xyz`;
const cell = 'https://acme.ocmgr.com';

describe('vendor app relay', () => {
  it.each([
    ['github', 'https://login.ocmgr.com/connect/github/callback'],
    ['slack', 'https://login.ocmgr.com/connect/slack/callback'],
    ['discord', 'https://login.ocmgr.com/connect/discord/callback'],
    ['piece:hubspot', 'https://login.ocmgr.com/connect/piece%3Ahubspot/callback'],
    ['piece:typeform', 'https://login.ocmgr.com/connect/piece%3Atypeform/callback'],
    ['piece:calendly', 'https://login.ocmgr.com/connect/piece%3Acalendly/callback'],
    ['piece:google-sheets', 'https://login.ocmgr.com/connect/piece%3Agoogle-sheets/callback'],
  ])(
    'uses the exact registered spelling for %s and preserves local callbacks',
    (kind, expected) => {
      expect(oauthReturnUrl(cell, kind, true, relay.origin)).toBe(expected);
      expect(oauthReturnUrl(cell, kind, true)).toBe(callbackUrl(cell, kind));
      expect(oauthReturnUrl(cell, kind, false, relay.origin)).toBe(callbackUrl(cell, kind));
    },
  );

  it('prefixes only the vendor state and accepts old bare links', () => {
    expect(relayState(undefined, state)).toBe(state);
    expect(relayState('acme', state)).toBe(`acme.${state}`);
    expect(stripRelayState(`acme.${state}`, 'acme')).toBe(state);
    expect(stripRelayState(state, 'acme')).toBe(state);
    expect(stripRelayState(state, undefined)).toBe(state);
    for (const raw of [`other.${state}`, `a.b.${state}`, `Acme.${state}`, `acme.short`]) {
      expect(() => stripRelayState(raw, 'acme')).toThrow(OAuthStateError);
      expect(() => stripRelayState(raw, 'acme')).toThrowError(
        expect.objectContaining({ reason: 'not_found' }),
      );
    }
    expect(() => stripRelayState(`acme.${state}`, undefined)).toThrow(OAuthStateError);
  });

  it('selects the narrowest shared cookie domain', () => {
    expect(oauthRelayCookieDomain(cell, relay)).toBe('.ocmgr.com');
    expect(
      oauthRelayCookieDomain('https://a.team.ocmgr.com', {
        ...relay,
        origin: 'https://login.team.ocmgr.com',
      }),
    ).toBe('.team.ocmgr.com');
    expect(
      oauthRelayCookieDomain('https://app.example.uk', {
        ...relay,
        origin: 'https://login.example.uk',
      }),
    ).toBe('.example.uk');
    expect(oauthRelayCookieDomain(cell)).toBeUndefined();
  });

  it.each([
    ['http://localhost:3000', 'http://localhost:4000'],
    ['http://127.0.0.1:3000', 'http://127.0.0.1:4000'],
    ['http://[::1]:3000', 'http://[::1]:4000'],
    [cell, 'https://unrelated.com'],
    ['https://a.ocmgr.com.', 'https://login.ocmgr.com'],
    ['https://a.co.uk', 'https://b.co.uk'],
    ['https://a.github.io', 'https://b.github.io'],
    ['https://a.appspot.com', 'https://b.appspot.com'],
    [cell, 'http://localhost:4000'],
  ])('omits cookies without a safe common parent: %s, %s', (publicUrl, origin) => {
    expect(oauthRelayCookieDomain(publicUrl, { origin, slug: 'acme' })).toBeUndefined();
  });

  it('requires a complete valid pair but remains inert when unset', () => {
    expect(oauthRelayFromEnv({})).toBeUndefined();
    expect(oauthRelayFromEnv({ OCMGR_OAUTH_RELAY_URL: '', OCMGR_CELL_SLUG: '' })).toBeUndefined();
    for (const origin of [relay.origin, 'http://127.0.0.1:4000', 'http://localhost:4000'])
      expect(oauthRelayFromEnv({ OCMGR_OAUTH_RELAY_URL: origin, OCMGR_CELL_SLUG: 'acme' })).toEqual(
        { origin, slug: 'acme' },
      );
    for (const env of [{ OCMGR_OAUTH_RELAY_URL: relay.origin }, { OCMGR_CELL_SLUG: 'acme' }])
      expect(() => oauthRelayFromEnv(env)).toThrow('must be set together');
    for (const origin of [
      'http://login.ocmgr.com',
      `${relay.origin}/path`,
      `${relay.origin}?`,
      `${relay.origin}#`,
      'https://user:pass@login.ocmgr.com',
      'garbage',
      'https://login.ocmgr.com/../',
      ' https://login.ocmgr.com',
    ])
      expect(() =>
        oauthRelayFromEnv({ OCMGR_OAUTH_RELAY_URL: origin, OCMGR_CELL_SLUG: 'acme' }),
      ).toThrow();
    for (const slug of ['Acme', 'a.b', '-a', 'a-', 'a--b', '//evil', 'a'.repeat(64)])
      expect(() =>
        oauthRelayFromEnv({ OCMGR_OAUTH_RELAY_URL: relay.origin, OCMGR_CELL_SLUG: slug }),
      ).toThrow();
  });
});
