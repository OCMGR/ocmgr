import { describe, expect, it } from 'vitest';
import {
  activityShape,
  identityStart,
  jaccard,
  joinWindowShares,
  sharedTokens,
  sharedWeeks,
  topicTokens,
} from '../src/activity.js';
import { ident } from './helpers.js';

const WEEK = 7 * 86_400_000;
const at = (iso: string) => ({ occurredAt: iso });

describe('topicTokens', () => {
  it('reduces a channel, a category and a repo to the same word', () => {
    expect(topicTokens('#billing')).toEqual(['billing']);
    expect(topicTokens('billing')).toEqual(['billing']);
    expect(topicTokens('org/billing')).toEqual(['billing']);
    expect(topicTokens('https://forum.example.org/c/billing')).toEqual(['billing']);
  });

  it('splits compound refs and drops what locates rather than describes', () => {
    expect(topicTokens('org/webhooks-sdk')).toEqual(['webhooks', 'sdk']);
    // `general`, `random` and the like are where a community says hello.
    expect(topicTokens('#general')).toEqual([]);
    expect(topicTokens('#random')).toEqual([]);
    expect(topicTokens('#off-topic')).toEqual([]);
    expect(topicTokens('org/off-topic')).toEqual([]);
    // Too short, and pure numbers, say nothing.
    expect(topicTokens('#ci')).toEqual([]);
    expect(topicTokens('org/2024')).toEqual([]);
    expect(topicTokens(undefined)).toEqual([]);
    expect(topicTokens('')).toEqual([]);
  });

  it('drops the owner of a repo, which every row in a one-org backfill shares', () => {
    expect(topicTokens('hookdeck/hookdeck-cli')).toEqual(['hookdeck', 'cli']);
    expect(topicTokens('acme/payments')).toEqual(['payments']);
  });
});

describe('activityShape', () => {
  it('reduces events to first, weeks and topics', () => {
    const s = activityShape([
      { occurredAt: '2026-03-04T00:00:00Z', ref: '#billing' },
      { occurredAt: '2026-03-01T00:00:00Z', ref: '#billing' },
      { occurredAt: '2026-04-01T00:00:00Z', ref: 'org/webhooks' },
    ]);
    expect(s.first).toBe(Date.parse('2026-03-01T00:00:00Z'));
    // The first two are four days apart and fall in one week; the third does not.
    expect(s.weeks).toHaveLength(2);
    expect(s.weeks).toEqual([...s.weeks].sort((a, b) => a - b));
    expect(s.topics).toEqual(['billing', 'webhooks']);
  });

  it('ignores unparseable timestamps rather than throwing', () => {
    const s = activityShape([at('not a date'), at('2026-03-01T00:00:00Z')]);
    expect(s.first).toBe(Date.parse('2026-03-01T00:00:00Z'));
    expect(s.weeks).toHaveLength(1);
  });

  it('is empty for an identity with no events', () => {
    expect(activityShape([])).toEqual({ first: undefined, weeks: [], topics: [] });
  });
});

describe('set arithmetic', () => {
  it('jaccard is intersection over union', () => {
    expect(jaccard([1, 2, 3, 4], [3, 4, 5, 6])).toBeCloseTo(2 / 6, 10);
    expect(jaccard([1, 2], [1, 2])).toBe(1);
    expect(jaccard([1], [2])).toBe(0);
    expect(jaccard([], [1])).toBe(0);
  });

  it('sharedWeeks and sharedTokens walk both sorted lists once', () => {
    expect(sharedWeeks([1, 5, 9], [5, 6, 9])).toBe(2);
    expect(sharedTokens(['api', 'billing'], ['billing', 'webhooks'])).toEqual(['billing']);
  });
});

describe('identityStart and joinWindowShares', () => {
  it('prefers a stated join date, and takes the earliest of several', () => {
    const i = ident('a', 'github', [
      ['joined_at', '2026-06-01T00:00:00Z'],
      ['joined_at', '2026-03-01T00:00:00Z'],
    ]);
    expect(identityStart(i, undefined)).toBe(Date.parse('2026-03-01T00:00:00Z'));
  });

  it('falls back to the first activity, and to nothing when there is none', () => {
    const i = ident('a', 'slack', [['name', 'Jane']]);
    expect(identityStart(i, { first: 42, weeks: [], topics: [] })).toBe(42);
    expect(identityStart(i, undefined)).toBeUndefined();
  });

  it('shares are per source, so one crowded export cannot dilute another', () => {
    const day = '2023-06-03T00:00:00Z';
    const week = Math.floor(Date.parse(day) / WEEK);
    const identities = [
      ident('s1', 'slack', [['joined_at', day]]),
      ident('s2', 'slack', [['joined_at', day]]),
      ident('s3', 'slack', [['joined_at', day]]),
      ident('s4', 'slack', [['joined_at', '2025-01-01T00:00:00Z']]),
      ident('g1', 'github', [['joined_at', day]]),
    ];
    const shares = joinWindowShares(identities);
    expect(shares.get(`slack:${week}`)).toBeCloseTo(0.75, 10);
    expect(shares.get(`github:${week}`)).toBe(1);
  });

  it('ignores identities with no start at all', () => {
    const shares = joinWindowShares([ident('x', 'slack', [['name', 'Jane']])]);
    expect(shares.size).toBe(0);
  });
});
