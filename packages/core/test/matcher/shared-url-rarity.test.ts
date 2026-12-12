/**
 * A URL many people list is not evidence that two of them are one person.
 *
 * Bare platform roots and shared pages such as `twitter.com/home` or
 * `github.com/settings/profile` must not anchor `shared_url`. Otherwise two
 * different John Smiths listing the same page could auto-link. Holder counts
 * scale the weight of URLs that do qualify.
 */
import { describe, expect, it } from 'vitest';
import { blockingKeys, claimKeyValue, keyId } from '../../src/blocking.js';
import { urlKey } from '../../src/normalise/index.js';
import { employerDomainsFromKeys, scorePair } from '../../src/score.js';
import { ident } from '../helpers.js';

function johnSmiths(url: string, n?: number) {
  const k = urlKey(url);
  const keyCounts = new Map<string, number>();
  if (k !== null && n !== undefined) {
    keyCounts.set(keyId('url', k), n);
    keyCounts.set(keyId('url', claimKeyValue(k)), n);
  }
  return scorePair(
    ident('a', 'slack', [
      ['name', 'John Smith'],
      ['handle', 'jsmith'],
      ['url', url],
    ]),
    ident('b', 'discourse', [
      ['name', 'John Smith'],
      ['handle', 'johnny_s'],
      ['url', url],
    ]),
    { keyCounts },
  );
}

const sharedUrl = (r: ReturnType<typeof scorePair>) =>
  r.signals.find((s) => s.signal === 'shared_url');

describe('shared_url weighs what a URL says about one person (review of PR #72, M3)', () => {
  for (const url of [
    'https://www.facebook.com/',
    'https://medium.com',
    'https://gitlab.com',
    'https://instagram.com',
    'https://youtube.com',
    'https://google.com',
    'https://example.com',
    'https://twitter.com/home',
    'https://github.com/settings/profile',
    'https://www.facebook.com/profile.php?id=1',
  ]) {
    it(`never anchors on ${url}`, () => {
      for (const n of [undefined, 2, 200]) {
        const r = johnSmiths(url, n);
        expect(sharedUrl(r)?.anchor ?? false, `${url} n=${n}`).toBe(false);
        expect(r.decision, `${url} n=${n}`).not.toBe('auto');
      }
    });
  }

  it('scales a personal URL by how many identities list it, and stops anchoring when many do', () => {
    const rare = sharedUrl(johnSmiths('https://jsmith.dev', 2));
    const common = sharedUrl(johnSmiths('https://jsmith.dev', 200));
    expect(rare?.outcome).toBe('agree');
    expect(rare?.anchor).toBe(true);
    expect(common?.weight ?? 0).toBeLessThan(rare?.weight ?? 0);
    expect(common?.anchor).toBe(false);
    expect(johnSmiths('https://jsmith.dev', 200).decision).not.toBe('auto');
  });

  it('keeps a profile page on a multi-user site as evidence', () => {
    for (const url of ['https://medium.com/@jsmith', 'https://www.facebook.com/john.smith.77']) {
      const row = sharedUrl(johnSmiths(url, 2));
      expect(row?.outcome, url).toBe('agree');
      expect(row?.anchor, url).toBe(true);
    }
  });
});

/**
 * Shared roots and group pages do not identify a person: this includes
 * publishing and hosting platforms, local hosts, Discord invites, Telegram
 * and Meetup groups, Notion wikis, Google Forms and `acme.com/careers`.
 * A shared name and one of these URLs must not be enough to auto-link.
 */
describe('shared_url: shared roots, group pages and local hosts (second review of PR #72, M-B)', () => {
  for (const url of [
    'https://linktr.ee/',
    'https://about.me',
    'https://notion.so',
    'https://www.notion.so/Community-Wiki-abc123',
    'https://wordpress.com',
    'https://github.io',
    'https://vercel.app',
    'https://netlify.app',
    'https://pages.dev',
    'https://blogspot.com',
    'https://substack.com',
    'https://sites.google.com/',
    'https://calendly.com',
    'https://patreon.com',
    'https://ko-fi.com',
    'https://open.spotify.com',
    'https://news.ycombinator.com',
    'https://news.ycombinator.com/user?id=jsmith',
    'https://www.meetup.com/',
    'https://www.meetup.com/our-group/',
    'https://discord.gg/abc123',
    'https://discord.com/invite/abc123',
    'https://t.me/+AbCdEf123',
    'https://t.me/joinchat/AbCdEf123',
    'https://chat.whatsapp.com/AbCdEf123',
    'https://docs.google.com/forms/d/xyz',
    'https://forms.gle/xyz',
    'https://acme.slack.com',
    'https://us02web.zoom.us/j/123',
    'https://lu.ma/community-night',
    'https://luma.com/community-night',
    'https://acme.com/careers',
    'https://acme.com/events/2026-summit',
    'https://acme.com/join',
    'https://127.0.0.1',
    'http://192.168.1.10:8080/',
    'http://jsmith.local',
    'http://[::1]:3000/',
  ]) {
    it(`gives no weight to ${url}`, () => {
      for (const n of [undefined, 2, 5]) {
        const r = johnSmiths(url, n);
        expect(sharedUrl(r)?.anchor ?? false, `${url} n=${n}`).toBe(false);
        expect(sharedUrl(r)?.outcome, `${url} n=${n}`).not.toBe('agree');
        expect(r.decision, `${url} n=${n}`).not.toBe('auto');
      }
    });
  }

  it.each([
    [
      'news.ycombinator.com/user?id=alice',
      'news.ycombinator.com/user?id=bob',
      'site:news.ycombinator.com/user',
    ],
    [
      'facebook.com/profile.php?id=123',
      'facebook.com/profile.php?id=456',
      'site:facebook.com/profile.php',
    ],
  ])('ignores a profile key that lost its account ID: %s', (ownUrl, otherUrl, storedRef) => {
    const own = ident('alice', 'self', [['profile_url', ownUrl]]);
    for (const [field, value] of [
      ['url', otherUrl],
      ['xref', storedRef],
    ] as const) {
      const other = ident('bob', 'bevy', [[field, value]]);
      const result = scorePair(own, other);
      expect.soft(result.decision, field).not.toBe('auto');
      expect.soft(sharedUrl(result)?.weight, field).toBe(0);
    }
  });

  it.each([
    ['https://forum.acme.org/member.php?u=12', 'https://forum.acme.org/member.php?u=13'],
    [
      'https://forum.acme.org/memberlist.php?mode=viewprofile&u=2',
      'https://forum.acme.org/memberlist.php?mode=viewprofile&u=3',
    ],
    [
      'https://forum.acme.org/index.php?action=profile;u=3',
      'https://forum.acme.org/index.php?action=profile;u=4',
    ],
    ['https://community.acme.org/profile?id=7', 'https://community.acme.org/profile?ID=8'],
    ['https://news.ycombinator.com/user?id=alice', 'https://news.ycombinator.com/user?id=bob'],
  ])('keys no profile whose account ID is in the query on any host: %s', (ownUrl, otherUrl) => {
    expect(urlKey(ownUrl)).toBeNull();
    expect(urlKey(ownUrl, 'mention')).toBeNull();
    const own = ident('alice', 'self', [['profile_url', ownUrl]]);
    const other = ident('bob', 'bevy', [['url', otherUrl]]);
    expect(scorePair(own, other).decision).not.toBe('auto');
    const named = (who: string, url: string, source: 'slack' | 'discourse') =>
      ident(who, source, [
        ['name', 'John Smith'],
        ['url', url],
      ]);
    const shared = scorePair(named('a', ownUrl, 'slack'), named('b', otherUrl, 'discourse'));
    expect(shared.decision).not.toBe('auto');
    expect(sharedUrl(shared)?.weight ?? 0).toBe(0);
  });

  it('keeps a profile key when the query carries only tracking or view state', () => {
    expect(urlKey('https://jane.dev/about?utm_source=slack&ref=bio')).toBe('site:jane.dev/about');
    expect(urlKey('https://github.com/jane?tab=repositories')).toBe('github:jane');
  });

  it('gives YouTube and Vimeo media no shared or self-reference evidence, including stored refs', () => {
    for (const [first, second] of [
      ['www.youtube.com/watch?v=one', 'www.youtube.com/watch?v=two'],
      ['m.youtube.com/playlist?list=first', 'm.youtube.com/playlist?list=other'],
      ['youtu.be/abc123', 'youtu.be/abc123'],
      ['youtube.com/%73horts/abc123', 'youtube.com/%73horts/abc123'],
      ['music.youtube.com/watch?v=one', 'music.youtube.com/watch?v=two'],
      ['www.youtube-nocookie.com/embed/abc123', 'www.youtube-nocookie.com/embed/abc123'],
      ['mobile.youtube.com/live/abc123', 'mobile.youtube.com/live/abc123'],
      ['youtube.com/embed/abc123', 'youtube.com/embed/abc123'],
      ['youtube.com/watch_videos?video_ids=a,b', 'youtube.com/watch_videos?video_ids=c,d'],
      [
        'youtube.com/subscription_center?add_user=one',
        'youtube.com/subscription_center?add_user=two',
      ],
      ['youtube.com/@jsmith/live', 'youtube.com/@jsmith/live'],
      ['youtube.com/channel/UCAbCd/live', 'youtube.com/channel/UCAbCd/live'],
      ['youtube.googleapis.com/v/abc123', 'youtube.googleapis.com/v/abc123'],
      ['studio.youtube.com/channel/UCAbCd', 'studio.youtube.com/channel/UCAbCd'],
      ['vimeo.com/123456', 'vimeo.com/123456'],
      ['vimeo.com/%3123456', 'vimeo.com/%3123456'],
      ['vimeo.com/123456/unlisted', 'vimeo.com/123456/unlisted'],
      ['player.vimeo.com/video/123456', 'player.vimeo.com/video/123456'],
      ['vimeo.com/channels/staffpicks/123456', 'vimeo.com/channels/staffpicks/123456'],
      ['vimeo.com/showcase/123/video/456', 'vimeo.com/showcase/123/video/456'],
      ['vimeo.com/jsmith/myfilm', 'vimeo.com/jsmith/myfilm'],
      ['vimeo.com/jsmith/review/123/hash', 'vimeo.com/jsmith/review/123/hash'],
    ] as const) {
      const key = urlKey(second);
      if (!key) throw new Error(`Missing URL key for ${second}`);
      for (const leftField of ['url', 'profile_url'] as const) {
        const left = ident('a', 'slack', [
          ['name', 'John Smith'],
          [leftField, first],
        ]);
        for (const [rightField, value] of [
          ['url', second],
          ['xref', key],
        ] as const) {
          const right = ident('b', 'discourse', [
            ['name', 'John Smith'],
            [rightField, value],
          ]);
          const result = scorePair(left, right);
          expect(sharedUrl(result), first).toMatchObject({
            outcome: 'missing',
            weight: 0,
            anchor: false,
          });
          expect(result.decision, `${leftField} / ${rightField}: ${first}`).not.toBe('auto');
        }
      }
    }
  });

  it('reviews namesakes who share a current Luma event URL and a stored event reference', () => {
    const ref = 'site:luma.com/community-night';
    const current = ident('a', 'slack', [
      ['name', 'John Smith'],
      ['url', 'https://luma.com/community-night'],
    ]);
    const historical = ident('b', 'discourse', [
      ['name', 'John Smith'],
      ['xref', ref],
    ]);
    for (const account of [current, historical]) {
      expect(blockingKeys(account)).toContainEqual({
        identityId: account.id,
        kind: 'url',
        value: ref,
      });
    }
    const result = scorePair(current, historical);
    expect(sharedUrl(result)).toMatchObject({ outcome: 'missing', anchor: false, weight: 0 });
    expect(result.decision).toBe('review');
  });

  for (const url of [
    'https://www.facebook.com/john.smith.77',
    'https://www.youtube.com/@jsmith',
    'https://youtube.com/channel/UCAbCd',
    'https://youtube.com/user/jsmith',
    'https://youtube.com/c/jsmith',
    'https://youtube.com/jsmith',
    'https://m.youtube.com/@shorts',
    'https://youtube.com/@jsmith/shorts',
    'https://youtube.com/channel/UCAbCd/videos',
    'https://music.youtube.com/channel/UCAbCd',
    'https://vimeo.com/user123456',
    'https://vimeo.com/jsmith',
    'https://vimeo.com/jsmith/likes',
    'https://jsmith.github.io',
    'https://jsmith.vercel.app/',
    'https://sites.google.com/view/jsmith',
    'https://calendly.com/jsmith',
    'https://linktr.ee/jsmith',
    'https://www.meetup.com/members/12345/',
    'https://jsmith.dev/blog',
  ]) {
    it(`still reads ${url} as somebody's page`, () => {
      const row = sharedUrl(johnSmiths(url, 2));
      expect(row?.outcome, url).toBe('agree');
      expect(row?.anchor, url).toBe(true);
      const own = ident('a', 'slack', [['profile_url', url]]);
      const claim = ident('b', 'discourse', [['url', url]]);
      expect(scorePair(own, claim), url).toMatchObject({
        decision: 'review',
        guards: ['xref: unverified_one_sided_claim'],
      });
    });
  }

  it('lets a Telegram name anchor for two holders only: past that it is a group', () => {
    expect(sharedUrl(johnSmiths('https://t.me/jsmith', 2))?.anchor).toBe(true);
    for (const n of [3, 5, 200]) {
      const row = sharedUrl(johnSmiths('https://t.me/ourcommunity', n));
      expect(row?.outcome, `n=${n}`).toBe('agree');
      expect(row?.anchor, `n=${n}`).toBe(false);
      expect(johnSmiths('https://t.me/ourcommunity', n).decision, `n=${n}`).not.toBe('auto');
    }
  });

  it('scales a personal URL from two holders', () => {
    const two = sharedUrl(johnSmiths('https://jsmith.dev', 2));
    const five = sharedUrl(johnSmiths('https://jsmith.dev', 5));
    const one = sharedUrl(johnSmiths('https://jsmith.dev'));
    expect(two?.weight ?? 0).toBeLessThan(one?.weight ?? 0);
    expect(five?.weight ?? 0).toBeLessThan(two?.weight ?? 0);
    expect(two?.anchor).toBe(true);
    expect(five?.anchor).toBe(true);
  });
});

/**
 * A URL on either identity's own non-freemail email domain, or a parent of
 * it, is the employer's site: no weight. Colleagues who share a name and
 * list their employer's site must not auto-link on it, even at n=2.
 */
describe("shared_url: an employer's site is not a person's page", () => {
  const colleagues = (url: string, emailA: string, emailB: string, n = 2) => {
    const k = urlKey(url);
    const keyCounts = new Map<string, number>();
    if (k !== null) {
      keyCounts.set(keyId('url', k), n);
      keyCounts.set(keyId('url', claimKeyValue(k)), n);
    }
    return scorePair(
      ident('a', 'slack', [
        ['name', 'John Smith'],
        ['handle', 'jsmith'],
        ['email', emailA],
        ['url', url],
      ]),
      ident('b', 'discourse', [
        ['name', 'John Smith'],
        ['handle', 'johnny_s'],
        ['email', emailB],
        ['url', url],
      ]),
      {
        keyCounts,
        employerDomains: new Set([
          'acme.com',
          'eng.acme.com',
          'uk.acme.co.uk',
          'xn--r8jz45g.xn--zckzah',
        ]),
      },
    );
  };

  for (const [url, a, b] of [
    ['https://acme.com', 'jsmith@acme.com', 'john.smith@acme.com'],
    ['https://www.acme.com/', 'jsmith@acme.com', 'jsmith@gmail.com'],
    ['https://acme.com/team/john', 'jsmith@eng.acme.com', 'john@example.org'],
    ['https://acme.co.uk', 'jsmith@uk.acme.co.uk', 'jsmith2@uk.acme.co.uk'],
    ['https://acme.com', 'jsmith@eng。acme．com｡', 'john@acme｡com'],
    ['https://例え.テスト', 'jsmith@例え。テスト', 'john@例え｡テスト'],
  ] as const) {
    it(`gives ${url} no weight beside ${a} and ${b}`, () => {
      const r = colleagues(url, a, b);
      expect(sharedUrl(r)?.outcome).not.toBe('agree');
      expect(sharedUrl(r)?.evidence.join(' ')).toContain("employer's site");
      expect(r.decision).not.toBe('auto');
    });
  }

  it('counts colleagues on different subdomains at their shared parent site', () => {
    const accounts = [
      ident('a', 'slack', [
        ['name', 'John Smith'],
        ['location_city', 'London'],
        ['email', 'john@eng.acme.com'],
        ['url', 'https://acme.com'],
      ]),
      ident('b', 'discourse', [
        ['name', 'John Smith'],
        ['location_city', 'London'],
        ['email', 'john.smith@sales.acme.com'],
        ['url', 'https://acme.com'],
      ]),
    ] as const;
    const keys = accounts.flatMap((a) => blockingKeys(a));
    const keyCounts = new Map<string, number>();
    for (const k of keys)
      keyCounts.set(keyId(k.kind, k.value), (keyCounts.get(keyId(k.kind, k.value)) ?? 0) + 1);
    for (const employerDomains of [undefined, employerDomainsFromKeys(keys)]) {
      const r = scorePair(accounts[0], accounts[1], {
        keyCounts,
        ...(employerDomains === undefined ? {} : { employerDomains }),
      });
      expect(r.decision).not.toBe('auto');
      expect(sharedUrl(r)?.anchor ?? false).toBe(false);
    }
    // Copies of one subdomain address do not establish an employer either.
    expect(
      employerDomainsFromKeys([...blockingKeys(accounts[0]), ...blockingKeys(accounts[0])]),
    ).toEqual(new Set());
  });

  it.each([false, true])(
    'keeps a freelancer site when one address is on both accounts: %s',
    (both) => {
      const a = ident('ada-sl', 'slack', [
        ['name', 'Ada Lovelace'],
        ['url', 'https://adalovelace.dev'],
        ['email', 'ada@adalovelace.dev'],
      ]);
      const b = ident('ada-dc', 'discourse', [
        ['name', 'Ada Lovelace'],
        ['url', 'https://adalovelace.dev'],
        ...(both ? [['email', 'ADA@adalovelace.dev'] as ['email', string]] : []),
      ]);
      const r = scorePair(a, b, { employerDomains: new Set() });
      expect(sharedUrl(r)).toMatchObject({ outcome: 'agree', anchor: true });
      expect(r.decision).toBe('auto');
      // A second address anywhere in the workspace makes it an employer site.
      const employer = scorePair(a, b, { employerDomains: new Set(['adalovelace.dev']) });
      expect(sharedUrl(employer)?.outcome).not.toBe('agree');
    },
  );

  it('still reads a personal site beside a work address as a page', () => {
    const r = colleagues('https://jsmith.dev', 'jsmith@acme.com', 'john.smith@acme.com');
    expect(sharedUrl(r)?.outcome).toBe('agree');
    expect(sharedUrl(r)?.anchor).toBe(true);
  });

  it('does not read a freemail domain as an employer', () => {
    const r = colleagues('https://gmail.com/jsmith', 'jsmith@gmail.com', 'john.smith@gmail.com');
    expect(sharedUrl(r)?.evidence.join(' ') ?? '').not.toContain("employer's site");
  });
});
