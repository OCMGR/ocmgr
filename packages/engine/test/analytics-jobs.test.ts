import type { TenantDb, TenantTx } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as analytics from '../src/analytics.js';
import { analyticsRefreshJob } from '../src/analytics-jobs.js';
import * as defaultReports from '../src/default-reports.js';
import * as employerCounts from '../src/employer-counts.js';
import * as keyVersion from '../src/key-version.js';
import * as memberSizes from '../src/members-list.js';
import * as organisations from '../src/organisation-dissolution.js';
import { enqueueBehindKeyRebuilds } from '../src/pipeline-jobs.js';

describe('analytics.refresh queue', () => {
  it('lets the job outlive the refresh statement’s own budget', () => {
    // pg-boss fails an active job at its expiry. The default fifteen minutes
    // covers only the refresh statement's budget; the job also needs time
    // for the orphan sweep.
    const minutes = /^(\d+)min$/.exec(analytics.ANALYTICS_REFRESH_TIMEOUT)?.[1];
    expect(minutes).toBeDefined();
    const refreshSeconds = Number(minutes) * 60;
    const job = analyticsRefreshJob({} as TenantDb);
    expect(job.queue?.expireInSeconds ?? 0).toBeGreaterThan(refreshSeconds);
  });
});

describe('employer-count bootstrap failures', () => {
  const ids = [
    '00000000-0000-4000-8000-000000000001',
    '00000000-0000-4000-8000-000000000002',
    '00000000-0000-4000-8000-000000000003',
  ];
  const privateText = 'insert into private_table values ($1); params: private-payload';
  const bootstrapError = new Error(privateText, {
    cause: Object.assign(new Error(privateText), { code: '57014', detail: privateText }),
  });

  function harness() {
    const db = {
      sweeper: vi.fn(async (run: (tx: unknown) => Promise<unknown>) =>
        run({ execute: async () => ({ rows: ids.map((id) => ({ id })) }) }),
      ),
      tenant: vi.fn(async (id: string, run: (tx: TenantTx) => Promise<unknown>) =>
        run({ workspaceId: id, execute: vi.fn(async () => ({ rows: [] })) } as unknown as TenantTx),
      ),
    } as unknown as TenantDb;
    const log = vi.fn();
    const ctx = { db, log } as unknown as JobContext;
    const enqueueDerived = vi.fn(async () => {});
    return { db, ctx, log, enqueueDerived };
  }

  beforeEach(() => {
    vi.spyOn(analytics, 'refreshAnalytics').mockResolvedValue(undefined);
    vi.spyOn(memberSizes, 'refreshMemberViewSizes').mockResolvedValue(undefined);
    vi.spyOn(memberSizes, 'refreshMemberActivityRanks').mockResolvedValue(undefined);
    vi.spyOn(defaultReports, 'upgradeDefaultReports').mockResolvedValue(0);
    vi.spyOn(employerCounts, 'prepareEmployerCounts').mockResolvedValue(undefined);
    vi.spyOn(keyVersion, 'keysNeedRebuild').mockResolvedValue(false);
    vi.spyOn(organisations, 'sweepOrphanedOrganisations').mockResolvedValue(0);
  });
  afterEach(() => vi.restoreAllMocks());

  it('upgrades every workspace independently even after refresh and report failures', async () => {
    const { db, ctx, log } = harness();
    const earlierError = new Error('refresh failed');
    vi.mocked(analytics.refreshAnalytics).mockRejectedValueOnce(earlierError);
    vi.mocked(defaultReports.upgradeDefaultReports).mockRejectedValueOnce(bootstrapError);
    await expect(analyticsRefreshJob(db).run({}, ctx)).rejects.toBe(earlierError);
    expect(
      vi.mocked(defaultReports.upgradeDefaultReports).mock.calls.map(([tx]) => tx.workspaceId),
    ).toEqual(ids);
    expect(organisations.sweepOrphanedOrganisations).toHaveBeenCalledTimes(ids.length);
    expect(log).toHaveBeenCalledWith('Default reports upgrade failed', {
      workspaceId: ids[0],
      failure: expect.objectContaining({ error_class: 'Error', pg_code: '57014' }),
    });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/private|params|insert into/);
  });

  it('fails the job after visiting all workspaces when only a report upgrade fails', async () => {
    const { db, ctx } = harness();
    vi.mocked(defaultReports.upgradeDefaultReports).mockRejectedValueOnce(bootstrapError);
    await expect(analyticsRefreshJob(db).run({}, ctx)).rejects.toBe(bootstrapError);
    expect(defaultReports.upgradeDefaultReports).toHaveBeenCalledTimes(ids.length);
    expect(organisations.sweepOrphanedOrganisations).toHaveBeenCalledTimes(ids.length);
  });

  it('refreshes every member view in its own tenant transaction after a failure', async () => {
    const { db, ctx } = harness();
    const failure = new Error('member sizes failed');
    vi.mocked(memberSizes.refreshMemberViewSizes).mockRejectedValueOnce(failure);
    await expect(analyticsRefreshJob(db).run({}, ctx)).rejects.toBe(failure);
    expect(
      vi.mocked(memberSizes.refreshMemberViewSizes).mock.calls.map(([tx]) => tx.workspaceId),
    ).toEqual(ids);
    expect(
      vi.mocked(memberSizes.refreshMemberActivityRanks).mock.calls.map(([tx]) => tx.workspaceId),
    ).toEqual(ids);
    expect(analytics.refreshAnalytics).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: ids[0] }),
      { memberViews: false },
    );
  });

  it('continues other tenants after a rank refresh fails', async () => {
    const { db, ctx } = harness();
    const failure = new Error('member ranks failed');
    vi.mocked(memberSizes.refreshMemberActivityRanks).mockRejectedValueOnce(failure);
    await expect(analyticsRefreshJob(db).run({}, ctx)).rejects.toBe(failure);
    expect(
      vi.mocked(memberSizes.refreshMemberActivityRanks).mock.calls.map(([tx]) => tx.workspaceId),
    ).toEqual(ids);
    expect(
      vi.mocked(memberSizes.refreshMemberViewSizes).mock.calls.map(([tx]) => tx.workspaceId),
    ).toEqual(ids.slice(1));
  });

  it('checks and enqueues later workspaces at startup after a bootstrap fails', async () => {
    const { db } = harness();
    vi.mocked(employerCounts.prepareEmployerCounts).mockRejectedValueOnce(bootstrapError);
    vi.mocked(keyVersion.keysNeedRebuild)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const enqueue = vi.fn(async () => {});

    await expect(enqueueBehindKeyRebuilds(db, enqueue)).resolves.toEqual({
      workspaces: 3,
      enqueued: 1,
      countsDeferred: 1,
    });
    expect(vi.mocked(keyVersion.keysNeedRebuild).mock.calls.map(([tx]) => tx.workspaceId)).toEqual(
      ids,
    );
    expect(enqueue.mock.calls).toEqual([[ids[1]]]);
    expect(
      vi.mocked(employerCounts.prepareEmployerCounts).mock.calls.map(([tx]) => tx.workspaceId),
    ).toEqual([ids[0], ids[2]]);
  });

  it.each([false, true])(
    'finishes hourly maintenance and rethrows the first bootstrap error (orphan failure: %s)',
    async (orphanFails) => {
      const { db, ctx, log, enqueueDerived } = harness();
      vi.mocked(employerCounts.prepareEmployerCounts)
        .mockRejectedValueOnce(bootstrapError)
        .mockRejectedValueOnce(new TypeError(privateText));
      if (orphanFails)
        vi.mocked(organisations.sweepOrphanedOrganisations).mockRejectedValueOnce(
          new Error('orphan failure'),
        );

      await expect(analyticsRefreshJob(db, { enqueueDerived }).run({}, ctx)).rejects.toBe(
        bootstrapError,
      );

      expect(enqueueDerived.mock.calls).toEqual(ids.map((id) => [ctx, id]));
      expect(
        vi.mocked(employerCounts.prepareEmployerCounts).mock.calls.map(([tx]) => tx.workspaceId),
      ).toEqual(ids);
      expect(
        vi
          .mocked(organisations.sweepOrphanedOrganisations)
          .mock.calls.map(([tx]) => tx.workspaceId),
      ).toEqual(ids);
      expect(log).toHaveBeenCalledTimes(2);
      expect(log.mock.calls).toEqual([
        [
          'Employer counts bootstrap failed',
          {
            workspaceId: ids[0],
            failure: expect.objectContaining({ error_class: 'Error', pg_code: '57014' }),
          },
        ],
        [
          'Employer counts bootstrap failed',
          {
            workspaceId: ids[1],
            failure: expect.objectContaining({ error_class: 'TypeError' }),
          },
        ],
      ]);
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/private|params|insert into/);
    },
  );

  it.each(['refresh', 'derived'] as const)(
    'preserves an earlier %s error through bootstrap and orphan failures',
    async (phase) => {
      const { db, ctx, enqueueDerived } = harness();
      const earlierError = new Error('earlier failure');
      if (phase === 'refresh')
        vi.mocked(analytics.refreshAnalytics).mockRejectedValueOnce(earlierError);
      else enqueueDerived.mockRejectedValueOnce(earlierError);
      vi.mocked(employerCounts.prepareEmployerCounts).mockRejectedValueOnce(bootstrapError);
      vi.mocked(organisations.sweepOrphanedOrganisations).mockRejectedValueOnce(
        new Error('orphan failure'),
      );

      await expect(analyticsRefreshJob(db, { enqueueDerived }).run({}, ctx)).rejects.toBe(
        earlierError,
      );
      expect(enqueueDerived.mock.calls).toEqual(ids.map((id) => [ctx, id]));
      expect(
        vi.mocked(employerCounts.prepareEmployerCounts).mock.calls.map(([tx]) => tx.workspaceId),
      ).toEqual(ids);
      expect(
        vi
          .mocked(organisations.sweepOrphanedOrganisations)
          .mock.calls.map(([tx]) => tx.workspaceId),
      ).toEqual(ids);
    },
  );

  it.each([false, true])(
    'keeps orphan failure accounting when bootstrap returns normally (orphan failure: %s)',
    async (orphanFails) => {
      // prepareEmployerCounts also returns normally when the graph fence is busy.
      const { db, ctx, log } = harness();
      const orphanError = new Error('orphan failure');
      if (orphanFails)
        vi.mocked(organisations.sweepOrphanedOrganisations).mockRejectedValueOnce(orphanError);
      const result = analyticsRefreshJob(db).run({}, ctx);
      if (orphanFails) await expect(result).rejects.toBe(orphanError);
      else await expect(result).resolves.toBeUndefined();
      expect(log).not.toHaveBeenCalled();
      expect(
        vi
          .mocked(organisations.sweepOrphanedOrganisations)
          .mock.calls.map(([tx]) => tx.workspaceId),
      ).toEqual(ids);
    },
  );
});
