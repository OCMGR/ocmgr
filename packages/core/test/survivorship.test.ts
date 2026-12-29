import { describe, expect, it } from 'vitest';
import { canonicalUrl } from '../src/normalise/url.js';
import { buildProfile } from '../src/survivorship.js';
import { SOURCE_RANK } from '../src/types.js';
import { ident } from './helpers.js';

describe('buildProfile', () => {
  it('prefers the higher-ranked source and explains the loser', () => {
    const gh = ident('gh', 'github', [['name', 'Jane Doe', { at: '2026-01-01T00:00:00Z' }]]);
    const csv = ident('csv', 'csv', [['name', 'Jane Q. Doe', { at: '2026-06-01T00:00:00Z' }]]);
    const p = buildProfile({ memberId: 'm1', identities: [csv, gh] });
    expect(p.attrs.name).toBe('Jane Doe');
    expect(p.why.name).toMatchObject({
      value: 'Jane Doe',
      rule: 'source_rank',
      chosen_obs: gh.observations[0]?.id,
    });
    expect(p.why.name?.considered).toEqual([
      { obs: gh.observations[0]?.id, source: 'github:gh', value: 'Jane Doe', lost_on: 'won' },
      {
        obs: csv.observations[0]?.id,
        source: 'csv:csv',
        value: 'Jane Q. Doe',
        lost_on: 'source_rank',
      },
    ]);
  });

  it('falls back to observed_at, then completeness, within one rank', () => {
    const a = ident('a', 'slack', [['title', 'Engineer', { at: '2026-01-01T00:00:00Z' }]]);
    const b = ident('b', 'slack', [['title', 'Staff Engineer', { at: '2026-03-01T00:00:00Z' }]]);
    const p = buildProfile({ memberId: 'm', identities: [a, b] });
    expect(p.attrs.title).toBe('Staff Engineer');
    expect(p.why.title?.rule).toBe('observed_at');

    const c = ident('c', 'slack', [['name', 'J Doe', { at: '2026-01-01T00:00:00Z' }]]);
    const d = ident('d', 'slack', [['name', 'Jane Doe', { at: '2026-01-01T00:00:00Z' }]]);
    const q = buildProfile({ memberId: 'm', identities: [c, d] });
    expect(q.attrs.name).toBe('Jane Doe');
    expect(q.why.name?.rule).toBe('completeness');
    expect(q.why.name?.considered[1]?.lost_on).toBe('completeness');
  });

  it('uses only the latest observation per identity for single-valued fields', () => {
    const a = ident('a', 'slack', [
      ['title', 'Old title', { at: '2026-01-01T00:00:00Z' }],
      ['title', 'New title', { at: '2026-02-01T00:00:00Z' }],
    ]);
    const p = buildProfile({ memberId: 'm', identities: [a] });
    expect(p.attrs.title).toBe('New title');
    expect(p.why.title?.rule).toBe('only_candidate');
    expect(p.why.title?.considered).toHaveLength(1);
  });

  it('an active override wins over everything and is explained as such', () => {
    const gh = ident('gh', 'github', [['name', 'Jane Doe']]);
    const p = buildProfile({
      memberId: 'm1',
      identities: [gh],
      overrides: [
        { memberId: 'm1', field: 'name', value: 'Jane D.', actor: { type: 'user' } },
        {
          memberId: 'm1',
          field: 'title',
          value: 'Removed',
          actor: { type: 'user' },
          removedAt: '2026-01-02T00:00:00Z',
        },
        { memberId: 'other', field: 'name', value: 'Not mine', actor: { type: 'user' } },
      ],
    });
    expect(p.attrs.name).toBe('Jane D.');
    expect(p.why.name).toMatchObject({ rule: 'override', chosen_obs: 'override:m1:name' });
    expect(p.why.name?.considered[0]?.lost_on).toBe('override');
    expect(p.attrs.title).toBeUndefined();
  });

  it('unions multi-valued fields with per-value provenance', () => {
    const sl = ident('sl', 'slack', [['email', 'jane@acme.com', { at: '2026-01-01T00:00:00Z' }]]);
    const gh = ident('gh', 'github', [
      ['email', 'Jane@Acme.com', { at: '2026-02-01T00:00:00Z' }],
      ['email', 'jane@gmail.com', { at: '2026-02-01T00:00:00Z' }],
    ]);
    const p = buildProfile({ memberId: 'm', identities: [sl, gh] });
    // Same rank and observed_at: the completeness tie-break orders the longer value first.
    expect(p.attrs.email).toEqual(['jane@gmail.com', 'Jane@Acme.com']);
    expect(p.why.email).toMatchObject({
      rule: 'union',
      chosen_obs: [gh.observations[1]?.id, gh.observations[0]?.id],
    });
    expect(p.why.email?.considered).toEqual([
      expect.objectContaining({ source: 'github:gh', value: 'jane@gmail.com', lost_on: 'won' }),
      expect.objectContaining({ source: 'github:gh', value: 'Jane@Acme.com', lost_on: 'won' }),
      expect.objectContaining({
        source: 'slack:sl',
        value: 'jane@acme.com',
        lost_on: 'source_rank',
      }),
    ]);
  });

  it('preserves distinct URL paths on one identity and across sources', () => {
    const upper = 'https://notes.test/Event';
    const lower = 'https://notes.test/event';
    const gh = ident('gh', 'github', [
      ['url', upper],
      ['url', lower, { at: '2026-02-01T00:00:00Z' }],
    ]);
    const slack = ident('sl', 'slack', [['url', 'https://www.NOTES.test/Event/']]);
    // ident lowercases all fields. Supply actual stored URL keys and exercise a missing key too.
    for (const obs of gh.observations) obs.valueNorm = canonicalUrl(obs.value) ?? '';
    for (const obs of slack.observations) obs.valueNorm = '';
    const profile = buildProfile({ memberId: 'm', identities: [gh, slack] });
    expect(profile.attrs.url).toEqual([lower, upper]);
    expect(profile.why.url?.considered.map((c) => c.lost_on)).toEqual([
      'won',
      'won',
      'source_rank',
    ]);
    expect(
      buildProfile({
        memberId: 'm',
        identities: [{ ...gh, observations: gh.observations.slice(1) }, slack],
      }).attrs.url,
    ).toEqual([lower, 'https://www.NOTES.test/Event/']);
  });

  it.each([
    ['https://github.com/Ada', 'http://www.github.com/ada/'],
    ['https://twitter.com/Ada_L', 'https://twitter.com/ada_l'],
    ['https://www.linkedin.com/in/Ada-L', 'https://linkedin.com/in/ada-l/'],
  ])('lists one profile page once however its login is capitalised: %s', (first, second) => {
    const gh = ident('gh', 'github', [['url', first]]);
    const slack = ident('sl', 'slack', [['url', second]]);
    for (const obs of [...gh.observations, ...slack.observations])
      obs.valueNorm = canonicalUrl(obs.value) ?? '';
    expect(buildProfile({ memberId: 'm', identities: [gh, slack] }).attrs.url).toEqual([first]);
  });

  it('is idempotent and independent of identity order', () => {
    const a = ident('a', 'slack', [
      ['name', 'A'],
      ['email', 'a@x.com'],
    ]);
    const b = ident('b', 'github', [
      ['name', 'B'],
      ['email', 'b@x.com'],
    ]);
    const p1 = buildProfile({ memberId: 'm', identities: [a, b] });
    const p2 = buildProfile({ memberId: 'm', identities: [b, a] });
    expect(p1).toEqual(p2);
    expect(buildProfile({ memberId: 'm', identities: [a, b] })).toEqual(p1);
  });

  it('honours a custom source rank and the fields filter', () => {
    const sl = ident('sl', 'slack', [['name', 'From Slack']]);
    const gh = ident('gh', 'github', [
      ['name', 'From GitHub'],
      ['bio', 'x'],
    ]);
    const p = buildProfile({
      memberId: 'm',
      identities: [sl, gh],
      fields: ['name'],
      sourceRank: {
        ...SOURCE_RANK,
        slack: 1.5,
      },
    });
    expect(p.attrs).toEqual({ name: 'From Slack' });
  });

  it('keeps message-text mentions out of the golden record', () => {
    // `xref_mention` is a link the member pasted about someone else. It blocks,
    // it shows on a review card, and it is never one of their attributes —
    // publishing it would put who-they-talk-about into every profile read and
    // `ocmgr export --json`, and grow without bound for a busy poster.
    const sl = ident('sl', 'slack', [
      ['name', 'Alice Example'],
      ['xref', 'github:alice'],
      ['xref_mention', 'github:janedoe'],
      ['xref_mention', 'site:forum.example.org/u/janedoe'],
    ]);
    const p = buildProfile({ memberId: 'm', identities: [sl] });
    expect(Object.keys(p.attrs).sort()).toEqual(['name', 'xref']);
    expect(p.attrs.xref).toEqual(['github:alice']);
    expect(p.why.xref_mention).toBeUndefined();
    // The observations are untouched: only the profile declines them.
    expect(sl.observations.filter((o) => o.field === 'xref_mention')).toHaveLength(2);
    // A caller that names the field still gets it.
    const asked = buildProfile({ memberId: 'm', identities: [sl], fields: ['xref_mention'] });
    expect(asked.attrs.xref_mention).toEqual([
      'site:forum.example.org/u/janedoe',
      'github:janedoe',
    ]);
  });

  it('carries the version through', () => {
    expect(buildProfile({ memberId: 'm', identities: [], version: 7 })).toEqual({
      memberId: 'm',
      attrs: {},
      why: {},
      version: 7,
    });
  });
});

describe('timestamp comparison', () => {
  it('ranks observations by instant, not by the offset the source wrote', () => {
    // 09:00+05:00 is 04:00Z: earlier than 07:00Z, though it sorts after as a string.
    const a = ident('a', 'slack', [['title', 'Engineer', { at: '2026-03-01T09:00:00+05:00' }]]);
    const b = ident('b', 'slack', [['title', 'Staff Engineer', { at: '2026-03-01T07:00:00Z' }]]);
    const p = buildProfile({ memberId: 'm', identities: [a, b] });
    expect(p.attrs.title).toBe('Staff Engineer');
    expect(p.why.title?.rule).toBe('observed_at');
  });

  it('treats two spellings of one instant as a tie, not as an observed_at win', () => {
    const a = ident('a', 'slack', [['title', 'Engineer', { at: '2026-03-01T00:00:00Z' }]]);
    const b = ident('b', 'slack', [
      ['title', 'Staff Engineer', { at: '2026-03-01T00:00:00.000Z' }],
    ]);
    const p = buildProfile({ memberId: 'm', identities: [a, b] });
    expect(p.attrs.title).toBe('Staff Engineer');
    expect(p.why.title?.rule).toBe('completeness');
  });

  it('keeps the latest observation per identity across offsets', () => {
    const a = ident('a', 'slack', [
      ['title', 'Old', { at: '2026-03-01T23:00:00-01:00' }],
      ['title', 'New', { at: '2026-03-02T02:00:00+01:00' }],
    ]);
    expect(buildProfile({ memberId: 'm', identities: [a] }).attrs.title).toBe('New');
  });
});

/**
 * Discord is a community source, not a second Slack. Its `global_name` is a
 * self-chosen display name on a consumer account; ranking it above Discourse,
 * DEV, Stack Overflow and Meetup would let a server nickname beat a real name
 * those profiles state.
 */
it('ranks Discord with the other community sources, not with Slack', () => {
  expect(SOURCE_RANK.discord).toBe(SOURCE_RANK.discourse);
  expect(SOURCE_RANK.discord).toBeGreaterThan(SOURCE_RANK.slack);
  for (const kind of ['dev', 'stackoverflow', 'meetup'] as const) {
    expect(SOURCE_RANK[kind]).toBe(SOURCE_RANK.discourse);
  }
});
