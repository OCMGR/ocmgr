import { describe, expect, it } from 'vitest';
import {
  describeDefinition,
  describeFilter,
  describeWhere,
  shortDate,
  sourceName,
} from '../src/segment-description.js';
import { SEGMENT_FIELDS } from '../src/segment-filter.js';

describe('shared segment sentences', () => {
  it('names linked accounts and explicit membership in plain words', () => {
    expect(
      describeFilter({ field: 'contact.identity_count', op: 'gte', value: 3 }, SEGMENT_FIELDS),
    ).toBe('People with 3 or more linked accounts');
    expect(describeDefinition({}, SEGMENT_FIELDS)).toBe('Added by hand');
  });

  it('preserves OR grouping when a definition combines a tree and legacy conditions', () => {
    expect(
      describeDefinition(
        {
          source: 'github',
          filter: {
            any: [
              { field: 'contact.company', op: 'is', value: 'Acme' },
              { field: 'contact.tags', op: 'any_of', value: ['tag-id'] },
            ],
          },
        },
        SEGMENT_FIELDS,
        { 'tag-id': 'Champion' },
      ),
    ).toBe('(company is Acme or tags is Champion) and sources is GitHub');
  });

  it('labels a single saved source and preserves unknown values', () => {
    expect(sourceName('github')).toBe('GitHub');
    expect(sourceName('constructor')).toBe('constructor');
  });

  it('names sources and organization kinds in the words the app uses', () => {
    const say = (filter: Parameters<typeof describeFilter>[0]) =>
      describeFilter(filter, SEGMENT_FIELDS);
    expect(
      say({ field: 'contact.sources', op: 'none_of', value: ['gainsight-cc', 'csv', 'generic'] }),
    ).toBe('sources is not Gainsight Customer Communities, CSV import or Push API');
    expect(
      say({
        field: 'activity.count',
        op: 'gte',
        value: 3,
        where: { source: 'stackoverflow', within_last_days: 30 },
      }),
    ).toMatch(/ is at least 3 \(Stack Overflow, in the last 30 days\)$/);
    expect(say({ field: 'organisation.kind', op: 'any_of', value: ['github_org'] })).toMatch(
      / is GitHub organization$/,
    );
    // A value the list does not know, and a text value that matches a source id, stay as typed.
    expect(
      say({ field: 'contact.sources', op: 'any_of', value: ['newthing', 'constructor'] }),
    ).toBe('sources is newthing or constructor');
    expect(say({ field: 'contact.company', op: 'is', value: 'github' })).toBe('company is github');
  });
});

it.each([
  ['2026-01-01T00:00:00Z', '1 Jan 2026'],
  ['2026-01-01T00:30:00', '1 Jan 2026'],
  ['2026-09-01T00:00:00Z', '1 Sept 2026'],
  ['2026-01-01T00:30:00+02:00', '31 Dec 2025'],
  ['not a date', 'not a date'],
])('formats %s with fixed UTC calendar words', (value, expected) => {
  expect(shortDate(value)).toBe(expected);
});

it('keeps contribution qualifiers visible in a first-activity filter', () => {
  expect(describeWhere({ is_contribution: true })).toBe(' (contributions only)');
  expect(describeWhere({ is_contribution: false })).toBe(' (membership and account events only)');
  expect(describeWhere({ initiated_by_member: true })).toBe(' (started by the member)');
  expect(describeWhere({ initiated_by_member: false })).toBe(
    ' (reactions, votes and account events only)',
  );
});
