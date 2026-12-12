import { expect, it } from 'vitest';
import { drainFixtureTimes, summarizePlan } from '../../../scripts/perf/drain-claim-explain.mjs';

it('reports scan filtering and buffers without summing inclusive parent counters', () => {
  const report = summarizePlan({
    'Planning Time': 0.2,
    'Execution Time': 10,
    Plan: {
      'Node Type': 'Limit',
      'Actual Rows': 25,
      'Actual Loops': 1,
      'Shared Hit Blocks': 130,
      Plans: [
        {
          'Node Type': 'Index Scan',
          'Relation Name': 'outbound_events',
          'Index Name': 'outbound_publications_pending_idx',
          'Actual Loops': 2,
          'Actual Rows': 25,
          'Rows Removed by Filter': 10000,
          'Rows Removed by Index Recheck': 3,
          'Shared Hit Blocks': 120,
          'Shared Read Blocks': 10,
          'Temp Written Blocks': 2,
        },
      ],
    },
  });
  expect(report.nodes[0]).not.toHaveProperty('reportedRowsExamined');
  expect(report.nodes[0]?.buffers).toEqual({ 'Shared Hit Blocks': 130 });
  expect(report.nodes[1]).toMatchObject({
    path: '0.0',
    nodeType: 'Index Scan',
    relation: 'outbound_events',
    index: 'outbound_publications_pending_idx',
    loops: 2,
    rowsRemovedByFilterPerLoop: 10000,
    rowsRemovedByIndexRecheckPerLoop: 3,
    reportedRowsExamined: 20056,
    buffers: { 'Shared Hit Blocks': 120, 'Shared Read Blocks': 10, 'Temp Written Blocks': 2 },
  });
  expect(report.executionMs).toBe(10);
});

it('handles unexecuted subplans without inventing examined rows', () => {
  expect(
    summarizePlan({ Plan: { 'Node Type': 'Seq Scan', 'Actual Loops': 0 } }).nodes[0],
  ).toMatchObject({
    loops: 0,
    rowsReturnedPerLoop: 0,
    rowsRemovedByFilterPerLoop: 0,
    reportedRowsExamined: 0,
    buffers: {},
  });
});

it.each(['2000-01-01T00:00:00.123456Z', '2040-06-01T12:00:00.999999Z'])(
  'keeps both fixture populations after the actual recorded boundary %s',
  (value) => {
    const since = new Date(value);
    const original = since.getTime();
    const times = drainFixtureTimes(since);
    // Date drops sub-millisecond precision: the next whole millisecond is an
    // upper bound on the Postgres boundary, including a workspace created later.
    expect(times.older.getTime()).toBeGreaterThan(original + 1);
    expect(times.older.getTime() + 19999).toBeLessThan(times.clean.getTime());
    expect(times.clean.getTime()).toBeGreaterThan(original + 1);
    expect(since.getTime()).toBe(original);
  },
);

it('rejects a missing/invalid timestamp instead of silently backdating fixture events', () => {
  expect(() => drainFixtureTimes(new Date(Number.NaN))).toThrow(
    'Invalid recorded delivery boundary',
  );
});
