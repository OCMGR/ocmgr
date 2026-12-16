import type { Actor } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantDb, type TenantTx, tryLockWorkspace } from '@ocmgr/db';
import { ensureWorkspaceKey } from '@ocmgr/vault';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { createSeededReport, HOME_PINS } from './analytics-reports.js';
import {
  COALESCE_BOUND_HOME_REPORTS,
  FIRST_SHARED_HOME_REPORTS,
  LATERAL_START_HOME_REPORTS,
  LIVE_ACTIVITY_HOME_REPORTS,
  NUMERIC_TEXT_HOME_REPORTS,
  PRE_SHARED_HOME_REPORTS,
  UNBOUNDED_START_HOME_REPORTS,
  VERBOSE_HOME_DESCRIPTIONS,
} from './default-report-versions.js';
import { HOME_METRICS, metricReportSql } from './metrics/reports.js';

// Null bounds roll forward on every run; operators can override $1 (start) and
// $2 (exclusive end) without editing SQL.
const params = { '1': null, '2': null };
const window = (span: string) =>
  `bounds as (select coalesce($1::timestamptz, now() - interval '${span}') as lo, coalesce($2::timestamptz, now()) as hi)`;
const chart = (
  mark: string | Record<string, unknown>,
  x: string | Record<string, unknown>,
  xt: string,
  y: string | Record<string, unknown>,
  yt: string,
  extra = {},
) => ({
  data: { name: 'rows' },
  mark,
  encoding: {
    x: typeof x === 'string' ? { field: x, type: xt } : { ...x, type: xt },
    y: typeof y === 'string' ? { field: y, type: yt } : { ...y, type: yt },
    ...extra,
  },
});
export const DEFAULT_REPORTS = [
  {
    key: 'active-weekly',
    name: 'Active members, weekly',
    pinned: true,
    params,
    description:
      'Distinct non-team people with at least one contribution per week; last 12 weeks, including partial boundary weeks. Weeks without contributions are 0; staff and classified bots are excluded.',
    columns: ['week', 'members'],
    sql: metricReportSql(HOME_METRICS['active-weekly']),
    chart: chart('line', 'week', 'temporal', 'members', 'quantitative'),
  },
  {
    key: 'new-vs-returning',
    name: 'New vs returning, monthly',
    pinned: true,
    params,
    description:
      'Active non-team people, new when first seen in that month and returning otherwise; last six calendar months, current month in progress.',
    columns: ['month', 'kind', 'members'],
    sql: metricReportSql(HOME_METRICS['new-vs-returning']),
    // A band per month: on a temporal axis six bars are hairlines.
    chart: chart(
      'bar',
      { field: 'month', timeUnit: 'utcyearmonth', title: 'month' },
      'ordinal',
      'members',
      'quantitative',
      {
        color: { field: 'kind', type: 'nominal' },
      },
    ),
  },
  {
    key: 'source-mix',
    name: 'Where the community is active',
    pinned: true,
    params,
    description:
      'Distinct active non-team people per source over 90 days; people on multiple sources count in each, so counts are not additive.',
    columns: ['source', 'members'],
    sql: metricReportSql(HOME_METRICS['source-mix']),
    chart: chart('bar', 'members', 'quantitative', { field: 'source', sort: '-x' }, 'nominal'),
  },
  {
    key: 'contributor-funnel',
    name: 'Contributor funnel',
    pinned: false,
    params,
    description:
      'Non-team contributors with at least one event, two events, or three distinct active weeks over 90 days; sustained means three weeks.',
    columns: ['stage', 'members'],
    sql: metricReportSql(HOME_METRICS['contributor-funnel']),
    chart: chart('bar', 'stage', 'ordinal', 'members', 'quantitative'),
  },
  {
    key: 'responsiveness',
    name: 'Time to first team reply',
    pinned: false,
    params,
    description:
      'Median hours from each known thread’s first non-team event to its first later team reply; weekly over 12 weeks, with known and answered coverage. No answer means null.',
    columns: ['week', 'known_threads', 'answered_threads', 'median_hours'],
    sql: metricReportSql(HOME_METRICS.responsiveness),
    // Points keep a lone answered week visible.
    chart: chart(
      { type: 'line', point: true },
      'week',
      'temporal',
      'median_hours',
      'quantitative',
      {
        tooltip: [
          { field: 'known_threads', type: 'quantitative' },
          { field: 'answered_threads', type: 'quantitative' },
          { field: 'median_hours', type: 'quantitative' },
        ],
      },
    ),
  },
  {
    key: 'retention-cohorts',
    name: 'Retention by first-seen month',
    pinned: false,
    params,
    description:
      'Cohorts starting in the last six calendar months; whole cohorts include inactive members, excluding staff and bots. Current month is in progress; future cells are blank.',
    columns: ['cohort', 'month_number', 'cohort_members', 'active_members', 'retained_percent'],
    sql: metricReportSql(HOME_METRICS['retention-cohorts']),
    chart: chart('rect', 'month_number', 'ordinal', 'cohort', 'ordinal', {
      color: { field: 'retained_percent', type: 'quantitative' },
    }),
  },
];

/**
 * Earlier shipped versions of a default, byte for byte. Restore moves a default
 * still holding one of these to the current definition: nobody edited it, so
 * nobody's work changes. A default whose SQL anybody touched is left alone.
 */
const SUPERSEDED: Record<string, { sql: string; description: string }[]> = {
  ...PRE_SHARED_HOME_REPORTS,
  'active-weekly': [
    ...PRE_SHARED_HOME_REPORTS['active-weekly'],
    {
      // Shipped SQL that omits quiet weeks rather than filling them with 0.
      sql: `with ${window('12 weeks')}
select date_trunc('week', occurred_at)::date as week, count(distinct member_id)::int as members
from analytics.activity cross join bounds
where not is_team and is_contribution and occurred_at >= lo and occurred_at < hi group by 1 order by 1`,
      description:
        'Distinct non-team people with at least one contribution per week; last 12 weeks, including partial boundary weeks.',
    },
  ],
};

for (const [key, versions] of [
  ...Object.entries(FIRST_SHARED_HOME_REPORTS),
  ...Object.entries(NUMERIC_TEXT_HOME_REPORTS),
  ...Object.entries(COALESCE_BOUND_HOME_REPORTS),
  ...Object.entries(LIVE_ACTIVITY_HOME_REPORTS),
  ...Object.entries(UNBOUNDED_START_HOME_REPORTS),
  ...Object.entries(LATERAL_START_HOME_REPORTS),
])
  SUPERSEDED[key] = [...(SUPERSEDED[key] ?? []), ...versions];

type DefaultReportRow = Pick<
  typeof schema.reports.$inferSelect,
  'id' | 'defaultKey' | 'sql' | 'description' | 'deletedAt'
>;

/** Restore and background upgrades recognise exactly the same shipped text. */
function defaultReportUpdate(
  row: DefaultReportRow,
  definition: Pick<(typeof DEFAULT_REPORTS)[number], 'key' | 'sql' | 'description'>,
) {
  if (row.deletedAt || row.defaultKey !== definition.key) return;
  const earlier = SUPERSEDED[definition.key]?.find((v) => v.sql === row.sql);
  const verboseDescription =
    row.sql === definition.sql && row.description === VERBOSE_HOME_DESCRIPTIONS[definition.key];
  if (!earlier && !verboseDescription) return;
  return {
    sql: definition.sql,
    ...(verboseDescription || row.description === earlier?.description
      ? { description: definition.description }
      : {}),
  };
}

async function applyDefaultReportUpdate(
  tx: TenantTx,
  id: string,
  patch: NonNullable<ReturnType<typeof defaultReportUpdate>>,
  actor: Actor,
) {
  // updated_at stays: Home orders pins by it, and nobody changed this one.
  await tx.update(schema.reports).set(patch).where(eq(schema.reports.id, id));
  await tx.insert(schema.auditEvents).values({
    actorType: actor.type,
    actorId: actor.id ?? null,
    action: 'report.updated',
    subjects: { reportId: id },
    before: { defaultVersion: 'superseded' },
    after: { defaultVersion: 'current' },
  });
}

/** Upgrade only existing, live stock SQL; adding/removing reports belongs to restore. */
export async function upgradeDefaultReports(tx: TenantTx): Promise<number> {
  const candidates = async () => {
    // The unique (workspace_id, default_key) index bounds this to six rows,
    // regardless of how many custom reports the workspace has saved.
    const rows = await tx
      .select({
        id: schema.reports.id,
        defaultKey: schema.reports.defaultKey,
        sql: schema.reports.sql,
        description: schema.reports.description,
        deletedAt: schema.reports.deletedAt,
      })
      .from(schema.reports)
      .where(
        and(
          inArray(
            schema.reports.defaultKey,
            DEFAULT_REPORTS.map((r) => r.key),
          ),
          isNull(schema.reports.deletedAt),
        ),
      );
    return DEFAULT_REPORTS.flatMap((definition) => {
      const row = rows.find((r) => r.defaultKey === definition.key);
      if (!row || row.sql === definition.sql) return [];
      const patch = defaultReportUpdate(row, definition);
      // Explicit restore can preserve custom prose while upgrading SQL. The
      // automatic path leaves any description edit alone as well as SQL edits.
      return patch?.description === undefined ? [] : [{ id: row.id, patch }];
    });
  };
  if (!(await candidates()).length) return 0;
  // Never queue behind an import; the next hourly pass retries a busy tenant.
  if (!(await tryLockWorkspace(tx, 'exclusive', 'reports.seed'))) return 0;
  // A user edit, deletion or another upgrade may have committed since the check.
  const updates = await candidates();
  for (const { id, patch } of updates)
    await applyDefaultReportUpdate(tx, id, patch, { type: 'system' });
  return updates.length;
}

export const RestoreDefaultReportsInput = z.strictObject({ dry_run: z.boolean().default(false) });
export const RestoreDefaultReportsOutput = z.object({
  dryRun: z.boolean().describe('True when this was a preview; no reports were changed.'),
  message: z.string().describe('Summary of what was restored or would be restored.'),
  reports: z
    .record(z.string(), z.object({ id: z.uuid().nullable(), name: z.string() }))
    .describe(
      'Report names and ids keyed by the default keys used below. A new dry-run report has no id yet.',
    ),
  added: z.array(z.string()),
  /**
   * The subset of `added` that is a Home pin by default but was added unpinned,
   * because pinning it would have gone past Home's six. Pin it once there is
   * room; restore never unpins somebody else's report to make it.
   */
  unpinned: z.array(z.string()),
  kept: z.array(z.string()),
  /**
   * The subset of `kept` whose SQL was an earlier shipped version, untouched,
   * and now matches the current default. Its name, pin and params are kept.
   */
  updated: z.array(z.string()),
  removed: z.array(z.string()),
});
export async function seedDefaultReports(
  tx: TenantTx,
  actor: Actor = { type: 'system' },
  dryRun = false,
) {
  await lockWorkspace(tx, 'exclusive', 'reports.seed');
  const existing = await tx.select().from(schema.reports);
  const result: z.infer<typeof RestoreDefaultReportsOutput> = {
    dryRun,
    message: 'Nothing was missing.',
    reports: {},
    added: [],
    unpinned: [],
    kept: [],
    updated: [],
    removed: [],
  };
  // Home holds six pins. A missing default that would be a seventh is added
  // unpinned rather than refusing the restore; somebody else's pins are never
  // changed to make room. Counted the same way in a dry run.
  let room = HOME_PINS - existing.filter((r) => r.pinned && !r.deletedAt).length;
  for (const { key, columns: _columns, ...definition } of DEFAULT_REPORTS) {
    const row = existing.find((r) => r.defaultKey === key);
    if (row) {
      result.reports[key] = { id: row.id, name: row.name };
      result[row.deletedAt ? 'removed' : 'kept'].push(key);
      const patch = defaultReportUpdate(row, { key, ...definition });
      if (patch) {
        result.updated.push(key);
        if (!dryRun) await applyDefaultReportUpdate(tx, row.id, patch, actor);
      }
      continue;
    }
    result.reports[key] = { id: null, name: definition.name };
    const pinned = definition.pinned && room > 0;
    if (pinned) room -= 1;
    if (definition.pinned && !pinned) result.unpinned.push(key);
    if (!dryRun) {
      const report = await createSeededReport(tx, key, { ...definition, pinned }, actor);
      result.reports[key] = { id: report.id, name: report.name };
    }
    result.added.push(key);
  }
  if (result.added.length || result.updated.length)
    result.message = `${dryRun ? 'Would add' : 'Added'} ${result.added.length} default reports; ${dryRun ? 'would update' : 'updated'} ${result.updated.length}.`;
  return result;
}
export async function restoreDefaultReports(
  tx: TenantTx,
  raw: z.input<typeof RestoreDefaultReportsInput> = {},
  actor: Actor = { type: 'system' },
) {
  return seedDefaultReports(tx, actor, RestoreDefaultReportsInput.parse(raw).dry_run);
}

/** Called by every production workspace-creation path inside its original transaction. */
export async function initializeWorkspace(db: Pick<TenantDb, 'tenant'>, workspaceId: string) {
  await db.tenant(workspaceId, async (tx) => {
    // Credential-free terminal installs remain usable without master keys.
    if (process.env.OCMGR_MASTER_KEYS) await ensureWorkspaceKey(tx);
    await seedDefaultReports(tx);
  });
}
