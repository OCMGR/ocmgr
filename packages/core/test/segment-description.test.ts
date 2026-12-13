import { describe, expect, it } from 'vitest';
import {
  describeDefinition,
  describeFilter,
  describeWhere,
  shortDate,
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
    ).toBe('(company is Acme or tags is Champion) and sources is github');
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
  expect(describeWhere({ is_post_or_reply: true })).toBe(' (posts and replies only)');
  expect(describeWhere({ initiated_by_member: true })).toBe(' (started by the member)');
  expect(describeWhere({ initiated_by_member: false })).toBe(
    ' (reactions, votes and account events only)',
  );
});
