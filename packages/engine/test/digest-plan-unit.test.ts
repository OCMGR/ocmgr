import { expect, it } from 'vitest';
import { type DigestPlan, isOrderedLatestSeek, lastEventLimits } from './helpers/digest-plan.js';

const scan: DigestPlan = {
  'Node Type': 'Index Scan',
  'Index Name': 'activity_events_oldest_idx',
  'Index Cond': '(a_1.workspace_id = $1)',
  'Scan Direction': 'Backward',
};
const limit = (input: DigestPlan): DigestPlan => ({
  'Node Type': 'Limit',
  'Parent Relationship': 'InitPlan',
  'Subplan Name': 'InitPlan 29 (returns $28)',
  'Plan Rows': 1,
  Output: ['a_1.occurred_at'],
  Plans: [input],
});

it.each(['Sort', 'Incremental Sort'])('rejects Limit → %s → scan', (type) => {
  expect(isOrderedLatestSeek(limit({ 'Node Type': type, Plans: [scan] }))).toBe(false);
});

it.each(['Index Scan', 'Index Only Scan'])('accepts Limit → %s', (type) => {
  expect(isOrderedLatestSeek(limit({ ...scan, 'Node Type': type }))).toBe(true);
  expect(
    isOrderedLatestSeek(
      limit({
        ...scan,
        'Node Type': type,
        'Index Name': 'activity_events_occurred_idx',
        'Scan Direction': 'Forward',
      }),
    ),
  ).toBe(true);
});

it.each(['SubPlan', 'InitPlan'])(
  'ignores a two-row bot filter Sort inside the scan’s %s',
  (relationship) => {
    const filter: DigestPlan = {
      'Node Type': 'Aggregate',
      'Parent Relationship': relationship,
      'Subplan Name': `${relationship} 30`,
      Plans: [
        {
          'Node Type': 'Sort',
          'Plan Rows': 2,
          Plans: [{ 'Node Type': 'Seq Scan', Output: ['non_person_accounts.identity_id'] }],
        },
      ],
    };
    expect(isOrderedLatestSeek(limit({ ...scan, Plans: [filter] }))).toBe(true);
    // A good index inside a filter cannot rescue a sorted main input.
    expect(
      isOrderedLatestSeek(
        limit({
          'Node Type': 'Sort',
          Plans: [scan, { ...scan, 'Parent Relationship': relationship }],
        }),
      ),
    ).toBe(false);
  },
);

it('selects the timestamp InitPlan even when an unrelated Limit has a good seek', () => {
  const latest = limit({ 'Node Type': 'Sort', Plans: [scan] });
  const tree: DigestPlan = {
    'Node Type': 'Result',
    Plans: [
      { ...limit(scan), Output: ['1'] },
      { ...limit(scan), 'Parent Relationship': 'SubPlan' },
      { ...limit(scan), 'Plan Rows': 2 },
      latest,
    ],
  };
  expect(lastEventLimits(tree)).toEqual([latest]);
  expect(lastEventLimits(tree).map(isOrderedLatestSeek)).toEqual([false]);
  expect(lastEventLimits({ 'Node Type': 'Result' })).toEqual([]);
});

it('requires the time index to seek within the workspace', () => {
  const { 'Index Cond': _, ...unboundedScan } = scan;
  expect(isOrderedLatestSeek(limit(unboundedScan))).toBe(false);
  expect(isOrderedLatestSeek(limit({ ...scan, 'Index Cond': '(a_1.occurred_at < $1)' }))).toBe(
    false,
  );
});

it('rejects an oldest-first direction, a different index and a filter-only scan', () => {
  expect(isOrderedLatestSeek(limit({ ...scan, 'Scan Direction': 'Forward' }))).toBe(false);
  expect(isOrderedLatestSeek(limit({ ...scan, 'Index Name': 'activity_events_thread_idx' }))).toBe(
    false,
  );
  expect(isOrderedLatestSeek(limit({ ...scan, 'Parent Relationship': 'SubPlan' }))).toBe(false);
});
