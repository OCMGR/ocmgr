import type { TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as history from '../src/sinks/history-plan.js';
import { readSweepPage, SWEEP_COMMIT_WINDOW, sinkEventScan } from '../src/sinks/selection.js';
import type { SinkRow } from '../src/sinks/shared.js';

// Exercise the real page controller and generated SQL without connecting to
// Postgres. Ordered SELECT results are supplied explicitly; these tests do
// not establish database plans, RLS, commit visibility or rollback semantics.
const topics = ['activity.created', 'member.redacted', 'member.updated'];
const sink = (overrides: Partial<SinkRow> = {}) =>
  ({
    id: '018f0000-0000-7000-8000-000000000001',
    kind: 'crm',
    subject: 'member',
    mapping: 'hubspot',
    mappingVersion: 1,
    filter: {},
    config: {},
    fields: [],
    enabled: true,
    deletedAt: null,
    backfillStartedAt: null,
    backfillCompletedAt: null,
    topics: ['member.updated'],
    activityRefreshFrom: new Date('2020-01-01'),
    createdAt: new Date('2020-01-01'),
    receiptsPrunedThrough: null,
    sweptThroughSeq: '10',
    sweptTopics: topics,
    sweptPosition: null,
    ...overrides,
  }) as SinkRow;
const event = (id: string, seq?: string) => ({
  id,
  topic: 'member.updated',
  payload: {},
  split_covered: false,
  eligible: true,
  created_key: '2026-12-11 12:00:00.123456+00',
  ...(seq === undefined ? {} : { seq }),
});

function reader(results: unknown[][]) {
  const queries: ReturnType<PgDialect['sqlToQuery']>[] = [];
  const execute = vi.fn(async (query: SQL) => {
    queries.push(new PgDialect().sqlToQuery(query));
    const rows = results.shift();
    if (!rows) throw new Error('Unexpected query');
    return { rows };
  });
  const tx = { execute } as unknown as TenantTx;
  return {
    queries,
    read: (row = sink(), head: string | null = '20', own = false, limit = 3) => {
      const scan = sinkEventScan(row, true);
      return readSweepPage(tx, row, scan.topics, scan.predicate, { head, own }, limit);
    },
  };
}

beforeEach(() => vi.spyOn(history, 'underestimatedHistory').mockResolvedValue(false));
afterEach(() => vi.restoreAllMocks());

describe('sink sweep page boundaries', () => {
  it('keeps draining a full first page of own events without a committed head', async () => {
    const r = reader([[], [event('own-1'), event('own-2'), event('own-3')]]);
    const page = await r.read(sink({ sweptThroughSeq: null }), null, true);
    expect(page).toMatchObject({ advanceTo: null, more: true });
    expect(page.events.map((e) => e.id)).toEqual(['own-1', 'own-2', 'own-3']);
    expect(r.queries[0]?.sql).toContain('e.commit_id is null');
    expect(r.queries[1]?.sql).toContain("current_setting('ocmgr.event_commit', true)");
  });

  it('stops a short own page without inventing a committed watermark', async () => {
    const r = reader([[], [event('own-1')]]);
    expect(await r.read(sink({ sweptThroughSeq: null }), null, true)).toMatchObject({
      advanceTo: null,
      more: false,
    });
  });

  it('leaves a large commit open across repeated full pages, then settles it', async () => {
    const r = reader([
      [event('1', '15'), event('2', '15'), event('3', '15')],
      [event('4', '15'), event('5', '15'), event('6', '15')],
      [event('7', '15')],
    ]);
    expect(await r.read()).toMatchObject({ advanceTo: '14', more: true });
    const progressed = sink({ sweptThroughSeq: '14' });
    expect(await r.read(progressed)).toMatchObject({ advanceTo: null, more: true });
    expect(await r.read(progressed)).toMatchObject({ advanceTo: '20', more: false });
    expect(r.queries.every((q) => q.sql.includes('order by c.seq, e.created_at, e.id'))).toBe(true);
    expect(r.queries[1]?.params).toContain('14');
  });

  it('advances on candidates even when every row is receipted or ineligible', async () => {
    const r = reader([[1, 2, 3].map((n) => ({ ...event(String(n), '15'), eligible: false }))]);
    const page = await r.read();
    expect(page).toMatchObject({
      events: [],
      advanceTo: '14',
      more: true,
      cursor: { seq: '15', id: '3', createdAt: '2026-12-11 12:00:00.123456+00' },
    });
    const query = r.queries[0]?.sql ?? '';
    const materializedEnd = query.indexOf('), decisions as materialized');
    expect(materializedEnd).toBeGreaterThan(0);
    expect(query).toContain('with candidates as materialized');
    expect(query.slice(0, materializedEnd)).not.toContain('sink_event_receipts');
    expect(query.slice(0, materializedEnd)).not.toContain('e.topic in');
    expect(query.slice(0, materializedEnd).match(/limit /g)).toHaveLength(2);
    expect(query.slice(materializedEnd)).toContain('sink_event_receipts');
    expect(query).toContain('case when e.eligible then');
  });

  it('uses durable progress after restart, retaining timestamp precision', async () => {
    const r = reader([[event('1', '15'), event('2', '15'), event('3', '15')], []]);
    const first = await r.read();
    await r.read(sink({ sweptThroughSeq: '14', sweptPosition: first.cursor ?? null }));
    const resumed = r.queries[1];
    expect(resumed?.sql).toContain('(e.created_at, e.id) >=');
    expect(resumed?.sql).toMatch(/e\.id <> \$\d+::uuid/);
    expect(resumed?.sql).toContain("else '-infinity'::timestamptz end");
    expect(resumed?.sql).toContain("else '00000000-0000-0000-0000-000000000000'::uuid end");
    expect(resumed?.params).toContain('2026-12-11 12:00:00.123456+00');
    expect(resumed?.params).toContain(first.cursor?.id);
    expect(resumed?.params.filter((value) => value === first.cursor?.seq)).toHaveLength(2);
  });

  it.each([
    { sweptThroughSeq: null },
    { sweptThroughSeq: '13' },
    { sweptTopics: ['member.redacted'] },
    { topics: ['member.created'] },
    { kind: 'analytics' },
    { subject: 'organisation' },
    { mapping: 'salesforce' },
    { filter: { segmentId: 'changed' } },
    { mappingVersion: 2 },
    { config: { group_type: 'company' } },
    { fields: ['email'] },
    { createdAt: new Date('2021-01-01') },
    { enabled: false },
    { deletedAt: new Date('2026-12-11') },
    { backfillStartedAt: new Date('2026-12-11') },
    { backfillCompletedAt: new Date('2026-12-11') },
    { receiptsPrunedThrough: new Date('2026-11-11') },
  ])('invalidates durable progress when eligibility changes: %j', async (change) => {
    const first = await reader([[event('1', '15'), event('2', '15'), event('3', '15')]]).read();
    const r = reader([[], [], []]);
    await r.read(sink({ sweptThroughSeq: '14', sweptPosition: first.cursor ?? null, ...change }));
    expect(r.queries.every((q) => !q.sql.includes('(e.created_at, e.id) >='))).toBe(true);
  });

  it.each([
    { updatedAt: new Date('2026-12-12') },
    { lastTestAt: new Date('2026-12-12') },
    { verifiedAt: new Date('2026-12-12') },
    { lastError: 'verification failed' },
    { backfillCursor: 'next-subject' },
    { name: 'Renamed sink' },
    { topics: ['member.updated', 'member.redacted', 'member.updated'] },
    { sweptTopics: [...topics].reverse() },
  ])('keeps durable progress for bookkeeping or equivalent topics: %j', async (change) => {
    const first = await reader([[event('1', '15'), event('2', '15'), event('3', '15')]]).read();
    const r = reader([[], [], []]);
    await r.read(
      sink({
        sweptThroughSeq: '14',
        sweptPosition: first.cursor ?? null,
        ...change,
      }),
    );
    expect(r.queries.some((q) => q.sql.includes('(e.created_at, e.id) >='))).toBe(true);
  });

  it('settles only commits before the last event, with exact bigint subtraction and gaps', async () => {
    const r = reader([
      [
        event('1', '9007199254740993'),
        event('2', '9007199254740995'),
        event('3', '9007199254740995'),
      ],
    ]);
    expect(
      await r.read(sink({ sweptThroughSeq: '9007199254740992' }), '9007199254740999'),
    ).toMatchObject({ advanceTo: '9007199254740994', more: true });
  });

  it('advances an empty window to its end and requests another page', async () => {
    const r = reader([[{ seq: '1800' }], []]);
    expect(await r.read(sink(), '5000')).toMatchObject({ advanceTo: '1800', more: true });
    expect(r.queries[0]?.sql).toContain('order by c.seq offset');
    expect(r.queries[0]?.params).toContain(SWEEP_COMMIT_WINDOW - 1);
    expect(r.queries[1]?.params).toContain('1800');
    expect(r.queries[1]?.params).not.toContain('5000');
  });

  it('uses the head when sequence gaps leave fewer than a window of visible commits', async () => {
    const r = reader([[], []]);
    expect(await r.read(sink(), '5000')).toMatchObject({ advanceTo: '5000', more: false });
  });

  it('reads legacy rows first and cannot watermark a full legacy page', async () => {
    const r = reader([[event('legacy-1'), event('legacy-2'), event('legacy-3')]]);
    expect(await r.read(sink({ sweptThroughSeq: null }))).toMatchObject({
      advanceTo: null,
      more: true,
    });
    expect(r.queries).toHaveLength(1);
    expect(r.queries[0]?.sql).toContain('e.commit_id is null');
  });

  it('fills the rest of a legacy page from committed events before advancing', async () => {
    const r = reader([[event('legacy')], [event('1', '15'), event('2', '15')]]);
    const page = await r.read(sink({ sweptThroughSeq: null }));
    expect(page.events.map((e) => e.id)).toEqual(['legacy', '1', '2']);
    expect(page).toMatchObject({ advanceTo: '14', more: true });
    expect(r.queries[1]?.params.filter((v) => v === 2)).toHaveLength(2);
  });

  it('reads own events last and settles the head even when they fill the page', async () => {
    const r = reader([[event('committed', '15')], [event('own-1'), event('own-2')]]);
    const page = await r.read(sink(), '20', true);
    expect(page.events.map((e) => e.id)).toEqual(['committed', 'own-1', 'own-2']);
    expect(page).toMatchObject({ advanceTo: '20', more: true });
    expect(r.queries[0]?.sql).toContain('from event_commits c');
    expect(r.queries[1]?.sql).toContain("current_setting('ocmgr.event_commit', true)");
  });

  it('does not read own events ahead of later committed windows', async () => {
    const r = reader([[{ seq: '1800' }], []]);
    expect(await r.read(sink(), '5000', true)).toMatchObject({ advanceTo: '1800', more: true });
    expect(r.queries).toHaveLength(2);
    expect(r.queries.every((q) => !q.sql.includes("current_setting('ocmgr.event_commit'"))).toBe(
      true,
    );
  });

  it('ignores a watermark for different topics, including its legacy-row shortcut', async () => {
    const r = reader([[event('legacy')], []]);
    expect(await r.read(sink({ sweptTopics: ['member.redacted'] }))).toMatchObject({
      advanceTo: '20',
      more: false,
    });
    expect(r.queries[0]?.sql).toContain('e.commit_id is null');
    expect(r.queries[1]?.params).toContain('0');
    expect(r.queries[1]?.params).not.toContain('10');
  });

  it('keeps different sinks receipt probes and watermarks independent', async () => {
    const a = sink();
    const b = sink({ id: '018f0000-0000-7000-8000-000000000002', sweptThroughSeq: '5' });
    const r = reader([[], []]);
    await r.read(a);
    await r.read(b);
    expect(r.queries[0]?.params).toEqual(expect.arrayContaining([a.id, '10']));
    expect(r.queries[0]?.params).not.toContain(b.id);
    expect(r.queries[1]?.params).toEqual(expect.arrayContaining([b.id, '5']));
    expect(r.queries[1]?.params).not.toContain(a.id);
  });

  it.each([
    { kind: 'crm', subject: 'member' },
    { kind: 'warehouse', subject: 'activity' },
    { kind: 'analytics', subject: 'member' },
  ] as const)('keeps erasure subscribed for a disabled/archived $kind sink', (kind) => {
    const scan = sinkEventScan(sink({ ...kind, enabled: false, deletedAt: new Date() }), false);
    expect(scan.topics).toContain('member.redacted');
    expect(scan.topics).not.toContain('member.updated');
    const query = new PgDialect().sqlToQuery(scan.predicate);
    // Cleanup also bypasses the sink creation-date filter.
    expect(query.sql).toContain('or e.topic in');
    expect(query.params.at(-1)).toBe(
      kind.kind === 'analytics' ? 'organisation.dissolved' : 'member.redacted',
    );
  });
});

describe('receipt probe plan settings', () => {
  it.each(['on', 'off'])('restores the caller bitmap setting (%s)', async (previous) => {
    const execute = vi.fn().mockResolvedValueOnce({ rows: [{ bitmap: previous }] });
    const tx = { execute } as unknown as TenantTx;
    expect(await history.readWithReceiptProbePlan(tx, true, async () => 'page')).toBe('page');
    const restore = new PgDialect().sqlToQuery(execute.mock.calls[1]?.[0] as SQL);
    expect(restore.params).toEqual([previous]);
  });

  it('preserves the original query error when an aborted transaction refuses restoration', async () => {
    const original = Object.assign(new Error('timeout'), { code: '57014' });
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ bitmap: 'on' }] })
      .mockRejectedValueOnce(new Error('transaction aborted'));
    await expect(
      history.readWithReceiptProbePlan({ execute } as unknown as TenantTx, true, async () => {
        throw original;
      }),
    ).rejects.toBe(original);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('does not change settings without a proven underestimate', async () => {
    const execute = vi.fn();
    await history.readWithReceiptProbePlan(
      { execute } as unknown as TenantTx,
      false,
      async () => sql`select 1`,
    );
    expect(execute).not.toHaveBeenCalled();
  });
});
