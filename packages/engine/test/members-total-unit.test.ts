import * as db from '@ocmgr/db';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as erased from '../src/erasedGuard.js';
import * as estimates from '../src/member-plan-estimate.js';
import {
  isUnfilteredMemberView,
  type ListMembersOptions,
  listMembers,
} from '../src/members-list.js';
import type { WorkspaceSettingsView } from '../src/team-state.js';

const dialect = new PgDialect();
const settings = { teamDomains: [] } as unknown as WorkspaceSettingsView;
function harness(n: number | number[], size?: number, failPage = false) {
  const counts = Array.isArray(n) ? [...n] : undefined;
  const queries: { sql: string; params: unknown[] }[] = [];
  const tx = {
    workspaceId: '00000000-0000-4000-8000-000000000001',
    execute: vi.fn(async (query: SQL) => {
      const compiled = dialect.sqlToQuery(query);
      queries.push(compiled);
      if (compiled.sql.includes('capped_members')) {
        const observed = counts ? counts.shift() : (n as number);
        if (observed === undefined) throw new Error('Unexpected count');
        return { rows: [{ n: observed, jit: 'on', nestloop: 'on' }] };
      }
      if (failPage && compiled.sql.trimStart().startsWith('with'))
        throw new Error('Page failed; transaction rolls back');
      if (compiled.sql.includes('member_view_sizes'))
        return {
          rows:
            size === undefined
              ? []
              : [
                  {
                    everyone: size,
                    community: size - 1,
                    team: 1,
                    computed_at: '2026-12-11T20:00:00Z',
                  },
                ],
        };
      return { rows: [] };
    }),
  } as unknown as db.TenantTx;
  return { tx, queries };
}
beforeEach(() => {
  vi.spyOn(db, 'anyEstimateDisproved').mockResolvedValue(false);
  vi.spyOn(estimates, 'workspaceMemberEstimate').mockResolvedValue(550_000);
  vi.spyOn(estimates, 'workspaceMemberWitness').mockResolvedValue(8);
  vi.spyOn(erased, 'notErasedActivitySql').mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('bounded member totals', () => {
  it.each([
    [0, 0, false],
    [4, 4, false],
    [5, 5, false],
    [6, 5, true],
  ] as const)('observed %s yields total %s, capped %s', async (n, total, totalCapped) => {
    const { tx, queries } = harness(n);
    expect(await listMembers(tx, { totalCapForTest: 5 }, settings)).toMatchObject({
      total,
      totalCapped,
    });
    const count = queries.find((q) => q.sql.includes('capped_members'));
    expect(count?.sql).toMatch(/select 1 from[\s\S]*limit \$\d+/);
    expect(count?.params).toContain(6);
    expect(count?.sql).toContain("current_setting('jit')");
    expect(count?.sql).toContain("current_setting('enable_nestloop')");
  });
  it('only reads an estimate for a capped unfiltered view', async () => {
    for (const [n, options, expected] of [
      [6, {}, 550_000],
      [5, {}, undefined],
      [6, { source: 'github' }, undefined],
    ] as const) {
      const { tx } = harness(n, 550_000);
      const result = await listMembers(tx, { ...options, totalCapForTest: 5 }, settings);
      expect(result.estimatedTotal).toBe(expected);
      expect(result.estimatedAt).toBe(
        expected === undefined ? undefined : '2026-12-11T20:00:00.000Z',
      );
    }
  });
  it.each([
    'query',
    'source',
    'connection',
    'company',
    'seenSince',
    'contributedSince',
    'tags',
    'organisation',
    'segment',
    'filter',
    'memberIds',
    'segmentStatus',
    'hasNotes',
  ] as const)('explicit %s suppresses whole-view estimates', (key) => {
    expect(isUnfilteredMemberView({ [key]: false } as ListMembersOptions)).toBe(false);
  });
  it('paging, projection and sort leave whole-view eligibility intact', () => {
    expect(
      isUnfilteredMemberView({
        team: true,
        sort: 'impact',
        limit: 1,
        cursor: 'cursor',
        include: ['tags'],
      }),
    ).toBe(true);
  });
  it('keeps capped impact sorts broad even when the test cap is below 500', async () => {
    const { tx, queries } = harness(6);
    await listMembers(tx, { totalCapForTest: 5, sort: 'impact' }, settings);
    const page = queries.find((q) => q.sql.includes('impact_candidates as'))?.sql;
    expect(page).toContain('impact_candidates as not materialized');
    expect(page).toContain('join identities ai on ai.member_id = s.id');
    expect(queries.some((q) => q.sql.includes('set_config'))).toBe(false);
  });
  it('uses observed rows, not an inflated estimate, to recover joins', async () => {
    vi.mocked(estimates.workspaceMemberEstimate).mockResolvedValue(1);
    const { tx, queries } = harness(6);
    await listMembers(tx, { totalCapForTest: 5, sort: 'impact' }, settings);
    expect(estimates.workspaceMemberWitness).toHaveBeenCalled();
    const settingsQueries = queries.filter((q) => q.sql.includes('set_config'));
    expect(settingsQueries).toHaveLength(2);
    expect(settingsQueries[1]?.params).toEqual(['on', 'on']);
  });
  it.each([
    [1000, 950, false],
    [1000, 700, true],
    [550000, 10001, true],
  ])(
    'uses one filter pass only for near-workspace activity (%i estimated, %i observed)',
    async (estimate, observed, scoped) => {
      vi.mocked(estimates.workspaceMemberEstimate).mockResolvedValue(estimate);
      const { tx, queries } = harness(observed);
      await listMembers(tx, { sort: 'most_active', source: 'github' }, settings);
      const page = queries.find((q) => q.sql.includes('activity_candidates as'))?.sql;
      expect(page).toContain('join activity_candidates ac on ac.id = m.id');
      expect(page?.includes('select id from activity_candidates')).toBe(scoped);
    },
  );
  it('keeps capped scoped activity on the grouped, nonmaterialized path', async () => {
    const { tx, queries } = harness(6);
    await listMembers(tx, { totalCapForTest: 5, sort: 'most_active', source: 'github' }, settings);
    expect(queries.find((q) => q.sql.includes('activity_candidates as'))?.sql).toContain(
      'activity_candidates as not materialized',
    );
  });
  it.each([undefined, 'github'] as const)(
    'keeps histogram work after the page limit for most-active source=%s',
    async (source) => {
      const { tx, queries } = harness(10_001);
      await listMembers(
        tx,
        {
          sort: 'most_active',
          team: false,
          include: ['activity'],
          ...(source ? { source } : {}),
        },
        settings,
      );
      const page = queries.find((q) => q.sql.includes('picked as materialized'))?.sql;
      if (!page) throw new Error('Missing page SQL');
      const ranking = page.slice(0, page.indexOf('picked as materialized'));
      expect(ranking).toContain('count(*)::int as n');
      expect(ranking).not.toContain('e.bucket');
      expect(ranking).not.toContain('extract(epoch');
      expect(page).toContain('select ranked.*, row_number() over');
      expect(page).toMatch(/limit \$\d+ offset \$\d+\s+\) ranked/);
      expect(page).toContain('am.id in (select member_id from page)');
      expect(page).toContain('a.workspace_id = i.workspace_id and a.identity_id = i.id');
      expect(page).not.toContain('act_all.weeks');
    },
  );
});

describe('member totals are never cached', () => {
  it('reads each transaction’s own count, below and above the cap', async () => {
    for (const [first, second] of [
      [9_000, 8_999],
      [10_001, 9_999],
    ] as const) {
      const a = harness(first);
      const b = harness(second);
      const one = await listMembers(a.tx, { team: false, source: 'slack' }, settings);
      const two = await listMembers(b.tx, { team: false, source: 'slack' }, settings);
      expect(one.total).toBe(Math.min(first, 10_000));
      expect(two.total).toBe(Math.min(second, 10_000));
      expect(b.queries.some((q) => q.sql.includes('capped_members'))).toBe(true);
    }
  });

  it('counts again on the same transaction when the set changes', async () => {
    for (const [first, second] of [
      [9_000, 8_999],
      [10_001, 9_999],
    ] as const) {
      const { tx } = harness([first, second]);
      const options = { team: false, source: 'slack' } as const;
      expect((await listMembers(tx, options, settings)).total).toBe(Math.min(first, 10_000));
      expect((await listMembers(tx, options, settings)).total).toBe(Math.min(second, 10_000));
    }
  });

  it('does not keep a count from a page that failed for another transaction', async () => {
    const options = { team: false, source: 'slack' } as const;
    await expect(
      listMembers(harness(9_500, undefined, true).tx, options, settings),
    ).rejects.toThrow('Page failed');
    expect((await listMembers(harness(4_000).tx, options, settings)).total).toBe(4_000);
  });
});
