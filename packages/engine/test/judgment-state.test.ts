import type { Identity, Observation } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { classifyError, JudgmentProviderUnavailableError } from '../src/errors.js';
import { accountState } from '../src/judgment-state.js';

function identity(fields: [Observation['field'], string][]): Identity {
  return {
    id: 'account',
    connectionId: 'connection',
    externalId: 'external',
    sourceKind: 'github',
    observations: fields.map(([field, value]) => ({
      identityId: 'account',
      field,
      value,
      valueNorm: value,
      verified: false,
      observedAt: '2026-10-02T00:00:00Z',
      ingestRunId: 'run',
    })),
  };
}

describe('judgment state personal-data boundary', () => {
  it.each([
    'x@ada%40example.com',
    'x@tel:+442079460958.example.com',
    'x@+442079460958.example.com',
    'x@202-555-0101.example.com',
    'x@２０２-５５５-０１０１.example.com',
  ])('withholds contact-bearing domain projections: %s', (value) => {
    expect(accountState(identity([['email', value]]))).toEqual({ source: 'github' });
    expect(accountState(identity([['commit_email', value]]))).toEqual({ source: 'github' });
  });

  it.each([
    'bad_domain.example',
    '-bad.example',
    'bad-.example',
    'bad..example',
    `${'a'.repeat(64)}.example`,
    `${`${'a'.repeat(63)}.`.repeat(4)}example`,
    'example.com/path',
  ])('withholds invalid DNS domains: %s', (domain) => {
    expect(accountState(identity([['email', `x@${domain}`]]))).toEqual({ source: 'github' });
  });

  it.each([
    ['x@Example.COM', 'example.com'],
    ['x@例え.テスト', 'xn--r8jz45g.xn--zckzah'],
    ['x@sub-domain.example', 'sub-domain.example'],
  ])('preserves canonical safe domains: %s', (address, domain) => {
    expect(accountState(identity([['email', address]]))).toEqual({
      source: 'github',
      email_domain: domain,
    });
  });

  it('continues to another observation after withholding an unsafe domain', () => {
    expect(
      accountState(
        identity([
          ['email', 'x@ada%40example.com'],
          ['commit_email', 'x@safe.example'],
        ]),
      ),
    ).toEqual({ source: 'github', email_domain: 'safe.example' });
  });

  it.each([
    'handle',
    'name',
    'bio',
    'title',
    'company',
    'location_city',
    'location_country',
  ] as const)('omits an address carried in %s', (field) => {
    const state = accountState(identity([[field, 'Contact ada@example.com']]));
    expect(JSON.stringify(state)).not.toContain('ada@example.com');
    expect(state).toEqual({ source: 'github' });
  });

  it('omits encoded addresses and checks before text truncation', () => {
    const state = accountState(
      identity([
        ['bio', 'Contact ada%40example.com'],
        ['company', `${'x'.repeat(490)} ada@example.com`],
        ['url', `https://example.test/${'x'.repeat(470)}?email=ada@example.com`],
      ]),
    );
    expect(state).toEqual({ source: 'github' });
  });

  it.each([
    'ada@例え.テスト',
    '用户@example.com',
    '用户@例子.广告',
    'josé@exämple.org',
    'jose\u0301@exa\u0308mple.org',
    '📮@example.com',
    encodeURIComponent('用户@例子.广告'),
  ])('omits internationalized email contacts: %s', (address) => {
    expect(
      accountState(
        identity([
          ['name', `Contact ${address}`],
          ['bio', `Contact ${address}`],
          ['url', `https://example.test/?email=${address}`],
        ]),
      ),
    ).toEqual({ source: 'github' });
  });

  it('preserves internationalized names and locations without contact details', () => {
    expect(
      accountState(
        identity([
          ['name', 'José García'],
          ['location_city', '東京'],
          ['bio', '国際コミュニティに参加しています'],
        ]),
      ),
    ).toMatchObject({
      display_name: 'José García',
      location: '東京',
      bio: '国際コミュニティに参加しています',
    });
  });

  it.each([
    'Call +44 20 7946 0958',
    'Mobile: 020 7946 0958',
    '(415) 555-2671',
    'phone: 4155552671',
    'tel:+14155552671',
    'https://example.com/?phone=%2B14155552671',
    '100% available; contact ada%40example.com',
  ])('omits contact details in free text or links: %s', (value) => {
    expect(
      accountState(
        identity([
          ['bio', value],
          ['url', value],
        ]),
      ),
    ).toEqual({ source: 'github' });
  });

  it.each([
    'Working since 2020',
    'Joined 2026-10-02',
    'Serves 12,345 members',
    'Account 1234567890',
  ])('preserves ordinary dates and metrics: %s', (value) => {
    expect(accountState(identity([['bio', value]]))).toMatchObject({ bio: value });
  });

  it('retains useful safe text and email domains', () => {
    expect(
      accountState(
        identity([
          ['name', 'Ada Lovelace'],
          ['bio', 'Builds compilers'],
          ['location_city', 'London'],
          ['location_country', 'UK'],
          ['email', 'ada@example.com'],
          ['url', 'https://example.com/ada'],
          ['xref', 'sso-v2:google:ada@example.com'],
        ]),
      ),
    ).toEqual({
      source: 'github',
      display_name: 'Ada Lovelace',
      bio: 'Builds compilers',
      location: 'London, UK',
      email_domain: 'example.com',
      urls: ['https://example.com/ada'],
    });
  });
});

describe('judgment state contract limits', () => {
  it('keeps a long city and country inside the 500-character location', () => {
    const state = accountState(
      identity([
        ['location_city', 'c'.repeat(400)],
        ['location_country', 'k'.repeat(400)],
      ]),
    );
    expect(state.location).toHaveLength(500);
    expect(state.location?.startsWith(`${'c'.repeat(400)}, k`)).toBe(true);
  });
});

describe('judgment activity metadata privacy', () => {
  it('omits contact-bearing activity keys and preserves safe event counts', () => {
    expect(
      accountState(identity([]), {
        activity: {
          'Contact ada@example.com': 3,
          'Call +44 20 7946 0958': 2,
          'Email 用户@例子.广告': 1,
          'https://example.test/?email=ada%40example.com': 4,
          post_created: 8,
          参加: 5,
        },
      }),
    ).toEqual({ source: 'github', activity_summary: { post_created: 8, 参加: 5 } });
  });

  it('omits an empty summary after withholding its contacts', () => {
    expect(accountState(identity([]), { activity: { 'ada@example.com': 3 } })).toEqual({
      source: 'github',
    });
  });
});

describe('evaluate_judgment without a provider', () => {
  it('is CONFIG on every surface, not an unclassified INTERNAL', () => {
    // The engine classifies judgment-off failures as CONFIG for REST and
    // hosted MCP as well as the CLI.
    expect(
      classifyError(new JudgmentProviderUnavailableError('No judgment provider')),
    ).toMatchObject({ code: 'CONFIG', message: 'No judgment provider' });
  });
});

it('keeps complete characters in a clipped account description', () => {
  const bio = 'x'.repeat(499);
  expect(accountState(identity([['bio', `${bio}🎉`]]))).toMatchObject({ bio });
});

it('sends the newest value when one timestamp has more fractional digits', () => {
  const account = identity([
    ['title', 'Engineer'],
    ['title', 'Manager'],
  ]);
  const [older, newer] = account.observations as [Observation, Observation];
  older.observedAt = '2026-10-02T00:00:00.123Z';
  newer.observedAt = '2026-10-02T00:00:00.123456Z';
  expect(accountState(account)).toMatchObject({ title: 'Manager' });
});
