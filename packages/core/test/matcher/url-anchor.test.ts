/**
 * A URL field that holds no personal URL must not become a shared-URL anchor.
 *
 * People type their email address into a "website" field. Adding a scheme to
 * `jsmith77@gmail.com` would make `new URL` read the local part as userinfo
 * and key every such address to `site:gmail.com`, falsely anchoring homonyms.
 * The legacy Twitter hash-bang form, `twitter.com/#!/alice`, must preserve
 * its handle rather than keying to a bare platform root.
 */
import { describe, expect, it } from 'vitest';
import { blockingKeys } from '../../src/blocking.js';
import { canonicalUrl, profileRefFromUrl, urlKey } from '../../src/normalise/index.js';
import { scorePair } from '../../src/score.js';
import type { ObservationField } from '../../src/types.js';
import { ident } from '../helpers.js';

type Obs = [ObservationField, string][];

function pair(a: Obs, b: Obs) {
  return scorePair(ident('a', 'discourse', a), ident('b', 'slack', b));
}

const sharedUrl = (r: ReturnType<typeof scorePair>) =>
  r.signals.find((s) => s.signal === 'shared_url')?.outcome;

describe('URL fields that name nobody', () => {
  it('keys an email address typed into a URL field to nothing', () => {
    for (const v of ['jsmith77@gmail.com', 'john.smith1@gmail.com', 'https://john@gmail.com']) {
      expect(urlKey(v), v).toBeNull();
      expect(canonicalUrl(v), v).toBeNull();
      expect(profileRefFromUrl(v), v).toBeNull();
    }
    const keys = blockingKeys(ident('a', 'discourse', [['url', 'jsmith77@gmail.com']]));
    expect(keys.filter((k) => k.kind === 'url')).toEqual([]);
  });

  it('does not auto-link two namesakes who each typed an address into the website field', () => {
    const r = pair(
      [
        ['name', 'John Smith'],
        ['url', 'john.smith1@gmail.com'],
      ],
      [
        ['name', 'John Smith'],
        ['url', 'jsmith77@gmail.com'],
      ],
    );
    expect(sharedUrl(r)).toBe('missing');
    expect(r.decision).toBe('review');
  });

  it('reads the handle out of a Twitter hash-bang URL', () => {
    expect(urlKey('https://twitter.com/#!/alice')).toBe('twitter:alice');
    expect(urlKey('twitter.com/#!/Bob')).toBe('twitter:bob');
    expect(
      sharedUrl(
        pair([['url', 'https://twitter.com/#!/alice']], [['url', 'https://twitter.com/#!/bob']]),
      ),
    ).toBe('missing');
    // A real fragment is still not part of the key.
    expect(urlKey('https://alice.dev/#about')).toBe('site:alice.dev');
  });

  it('excludes escaped generic paths in website fields and stored site references', () => {
    for (const page of ['acme.org/%63areers', 'facebook.com/%73ettings', 't.me/%6aoinchat/abc']) {
      const result = pair(
        [
          ['url', `https://${page}`],
          ['name', 'Alice Nguyen'],
        ],
        [
          ['xref', `site:${page}`],
          ['name', 'Alice Nguyen'],
        ],
      );
      expect(sharedUrl(result), page).toBe('missing');
      expect(result.decision, page).toBe('review');
    }
    const members = 'https://meetup.com/%6dembers/123';
    expect(sharedUrl(pair([['url', members]], [['url', members]]))).toBe('agree');
    const singleSegment = 'https://meetup.com/members%2F123';
    expect(sharedUrl(pair([['url', singleSegment]], [['url', singleSegment]]))).toBe('missing');
  });

  it('does not treat the bare root of a profile platform as a shared site', () => {
    for (const v of [
      'https://github.com',
      'https://github.com/',
      'twitter.com',
      'https://www.linkedin.com/',
    ]) {
      expect(urlKey(v), v).toBeNull();
    }
    expect(sharedUrl(pair([['url', 'https://github.com']], [['url', 'https://github.com/']]))).toBe(
      'missing',
    );
  });

  it('still keys real profile and personal URLs', () => {
    expect(urlKey('https://github.com/JaneDoe')).toBe('github:janedoe');
    expect(urlKey('https://medium.com/@jane')).toBe('site:medium.com/@jane');
    expect(urlKey('https://jane.dev')).toBe('site:jane.dev');
    expect(sharedUrl(pair([['url', 'https://jane.dev']], [['url', 'jane.dev/']]))).toBe('agree');
  });
});
