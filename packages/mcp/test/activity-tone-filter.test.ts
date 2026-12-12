import { expect, it } from 'vitest';
import {
  ExportActivityInput,
  ListActivityInput,
  ListBusyThreadsInput,
} from '../src/schemas/members.js';

/*
 * Per-event tone labels apply to one person's activity too (ADR 0038), so
 * `member_id` and a tone filter may be combined.
 */
it('accepts member_id with a tone filter on every activity input schema, since a label describes an event', () => {
  const member_id = '11111111-2222-4333-8444-555555555555';
  for (const schema of [ListActivityInput, ExportActivityInput, ListBusyThreadsInput]) {
    for (const tone of [[], ['negative']]) {
      expect(schema.safeParse({ member_id, filters: { tone } }).success).toBe(true);
    }
    expect(schema.safeParse({ member_id }).success).toBe(true);
    expect(schema.safeParse({ filters: { segment: 'support', tone: ['negative'] } }).success).toBe(
      true,
    );
    expect(schema.safeParse({ member_id, filters: { tone: ['angry'] } }).success).toBe(false);
  }
});

it('validates B2 filters and exclusive ranges with the same schema on every activity surface', () => {
  for (const schema of [ListActivityInput, ExportActivityInput, ListBusyThreadsInput]) {
    expect(
      schema.safeParse({
        filters: { first_contribution: false, exclude_activity_tags: ['handled'] },
        since: '2026-10-01T00:00:00Z',
        until: '2026-10-02T00:00:00Z',
      }).success,
    ).toBe(true);
    for (const until of ['2026-10-01T00:00:00Z', '2026-09-30T00:00:00Z', '2026-10-01']) {
      expect(schema.safeParse({ since: '2026-10-01T00:00:00Z', until }).success).toBe(false);
    }
    for (const exclude_activity_tags of [[], [' '], Array(21).fill('handled')]) {
      expect(schema.safeParse({ filters: { exclude_activity_tags } }).success).toBe(false);
    }
    expect(
      schema.safeParse({ since: '2026-10-01T00:00:00Z', until: '2026-10-01T00:00:00.000001Z' })
        .success,
    ).toBe(true);
  }
  expect(
    ListActivityInput.safeParse({
      include: ['daily'],
      sort: 'oldest',
      tz: 'Europe/London',
      days: 90,
    }).success,
  ).toBe(true);
  for (const input of [
    { tz: 'Bogus/Nowhere' },
    { tz: '+02:00' },
    { days: 0 },
    { days: 91 },
    { sort: 'asc' },
  ]) {
    expect(ListActivityInput.safeParse(input).success).toBe(false);
  }
  for (const schema of [ExportActivityInput, ListBusyThreadsInput]) {
    expect(schema.safeParse({ include: ['daily'] }).success).toBe(false);
    expect(schema.safeParse({ sort: 'oldest' }).success).toBe(false);
  }
});

it('compares equivalent and sub-millisecond bounds without losing fractional precision', () => {
  for (const schema of [ListActivityInput, ListBusyThreadsInput, ExportActivityInput]) {
    expect(
      schema.safeParse({
        since: '2026-10-01T00:00:00.10000000000Z',
        until: '2026-10-01T00:00:00.1Z',
      }).success,
    ).toBe(false);
    expect(
      schema.safeParse({
        since: '2026-10-01T00:00:00.000001Z',
        until: '2026-10-01T00:00:00.000002Z',
      }).success,
    ).toBe(true);
    expect(schema.safeParse({ since: '2026-10-01 00:00:00+00' }).success).toBe(false);
  }
});
