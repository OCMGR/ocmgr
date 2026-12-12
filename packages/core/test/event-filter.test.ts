import { describe, expect, it } from 'vitest';
import { eventFilter, segmentDefinitionTree } from '../src/event-filter.js';

describe('event filter context', () => {
  it('preserves thresholds and enum values while redacting every unconstrained literal', () => {
    expect(
      eventFilter({
        all: [
          { field: 'contact.search', op: 'contains', value: 'person@example.com' },
          { field: 'contact.custom.Email', op: 'is', value: 'person@example.com' },
          { field: 'contact.tags', op: 'any_of', value: ['a-person-id'] },
          {
            field: 'activity.count',
            op: 'gte',
            value: 5,
            where: {
              source: 'slack',
              channel: 'private',
              types: ['private'],
              within_last_days: 30,
            },
          },
          { field: 'contact.sources', op: 'any_of', value: ['github'] },
        ],
      }),
    ).toEqual({
      all: [
        { field: 'contact.search', op: 'contains', value: '[redacted]' },
        { field: 'contact.custom.[redacted]', op: 'is', value: '[redacted]' },
        { field: 'contact.tags', op: 'any_of', value: '[redacted]' },
        {
          field: 'activity.count',
          op: 'gte',
          value: 5,
          where: {
            source: 'slack',
            channel: '[redacted]',
            types: ['[redacted]'],
            within_last_days: 30,
          },
        },
        { field: 'contact.sources', op: 'any_of', value: ['github'] },
      ],
    });
    expect(eventFilter({ field: 'organisation.members', op: 'gte', value: 3 }, true)).toEqual({
      field: 'organisation.members',
      op: 'gte',
      value: 3,
    });
    expect(
      eventFilter(
        { field: 'organisation.search', op: 'contains', value: 'person@example.com' },
        true,
      ),
    ).toEqual({ field: 'organisation.search', op: 'contains', value: '[redacted]' });
  });
  it.each([false, true])('copies only canonical date values (organisation=%s)', (organisation) => {
    const field = organisation ? 'organisation.first_seen' : 'contact.first_seen';
    for (const value of ['2099-01-01 (alice@example.com)', '2099-01-01 (private message words)']) {
      expect(eventFilter({ field, op: 'before', value }, organisation)).toEqual({
        field,
        op: 'before',
        value: '2099-01-01T00:00:00.000Z',
      });
    }
    expect(
      eventFilter({ field, op: 'after', value: '2026-01-01T01:00:00.123456+01:00' }, organisation),
    ).toEqual({
      field,
      op: 'after',
      value: '2026-01-01T00:00:00.123456Z',
    });
    expect(eventFilter({ field, op: 'within_last', value: { days: 30 } }, organisation)).toEqual({
      field,
      op: 'within_last',
      value: { days: 30 },
    });
    expect(() =>
      eventFilter({ field, op: 'within_last', value: { days: 30, note: 'private' } }, organisation),
    ).toThrow();
    expect(() =>
      eventFilter({ field, op: 'within_last', value: { days: -1 } }, organisation),
    ).toThrow();
  });
  it('uses null only for explicit-only definitions and converts legacy search clauses', () => {
    expect(segmentDefinitionTree(null)).toBeNull();
    expect(
      eventFilter(segmentDefinitionTree({ query: 'private@example.com', source: 'github' })),
    ).toEqual({
      all: [
        { field: 'contact.sources', op: 'any_of', value: ['github'] },
        { field: 'contact.search', op: 'contains', value: '[redacted]' },
      ],
    });
  });
});
