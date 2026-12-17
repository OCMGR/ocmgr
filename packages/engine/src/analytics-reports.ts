import { chartConfig } from '@ocmgr/chart-theme';
import type { Actor } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { runQuery } from './analytics.js';
import { boundQuery, QueryInput, QueryResult } from './analytics-guard.js';
import { renderChart, validateChart } from './charts.js';
import { csvCell } from './csv.js';
import { runDescription } from './default-report-descriptions.js';
import { isCurrentDefaultReport } from './default-report-sql.js';
import { AnalyticsQueryError, CHART_HINT, ReportNotFoundError } from './errors.js';

import { getSegment } from './segment-store.js';
import { reportSegmentReference } from './segment-usage.js';

const Params = QueryInput.shape.params;
export const ChartSpec = z.record(z.string(), z.unknown()).superRefine((value, ctx) => {
  try {
    validateChart(value);
  } catch (e) {
    ctx.addIssue({ code: 'custom', message: e instanceof Error ? e.message : 'Invalid chart' });
  }
});
export const CreateReportInput = z.strictObject({
  name: z.string().trim().min(1).max(160),
  description: z.string().max(1000).nullable().default(null),
  sql: QueryInput.shape.sql,
  params: Params,
  chart: ChartSpec.nullable().default(null),
  pinned: z.boolean().default(false),
});
export const ReportId = z.strictObject({ id: z.uuid() });
export const UpdateReportInput = z.strictObject({
  id: z.uuid(),
  name: CreateReportInput.shape.name.optional(),
  description: z.string().max(1000).nullable().optional(),
  sql: QueryInput.shape.sql.optional(),
  params: Params.removeDefault().optional(),
  chart: ChartSpec.nullable().optional(),
  pinned: z.boolean().optional(),
});
export const ReportOutput = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  sql: z.string(),
  params: Params,
  chart: z.record(z.string(), z.unknown()).nullable(),
  pinned: z.boolean(),
  default_key: z.string().nullable(),
  created_by: z.string(),
  created_by_label: z.string(),
  chart_type: z.string(),
  updated_at: z.string(),
});
export const ListReportsInput = z.strictObject({
  segment: z
    .string()
    .min(1)
    .optional()
    .describe('Only reports whose params contain this segment id; accepts a segment id or name.'),
  pinned: z
    .boolean()
    .optional()
    .describe('true selects pinned reports; false selects unpinned reports; omit for both.'),
  query: z.string().max(160).optional(),
});
export const ListReportsOutput = z.object({ reports: z.array(ReportOutput) });
export const DeleteReportOutput = z.object({ id: z.uuid(), deleted: z.literal(true) });
export const RunReportInput = ReportId.extend({
  params: Params.optional().describe(
    'Positional SQL parameter overrides (keys "1", "2", … for $1, $2, …) for this run; omitted values use the saved report parameters.',
  ),
  compact: z
    .boolean()
    .optional()
    .describe('Render a 552 by 224 chart preview with axes and legends, without export framing.'),
  format: z.enum(['json', 'csv', 'svg', 'png', 'vega']).default('json'),
  theme: z.enum(['light', 'dark']).default('light'),
  palette: z
    .enum(['categorical', 'sequential', 'diverging'])
    .default('categorical')
    .describe(
      'Chart colors: categorical = Distinct series; sequential = Light to dark; diverging = Two-sided scale.',
    ),
});
export const RunReportOutput = QueryResult.extend({
  report: ReportOutput,
  caption: z
    .string()
    .nullable()
    .describe(
      'The chart caption for this run. For an untouched default report run with date bounds it names the selected dates; otherwise it is the saved description. Display only: never save it as the description.',
    ),
  format: z.enum(['json', 'csv', 'svg', 'png', 'vega']),
  spec: z.record(z.string(), z.unknown()).nullable().optional(),
  config: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "Vega-Lite config in the app's chart style for the requested theme and palette; render {...spec, config}.",
    ),
  mime_type: z.string().optional(),
  data: z.string().optional(),
});
function chartType(chart: Record<string, unknown> | null): string {
  if (!chart) return 'Table';
  const mark =
    typeof chart.mark === 'string'
      ? chart.mark
      : chart.mark && typeof chart.mark === 'object' && 'type' in chart.mark
        ? String(chart.mark.type)
        : '';
  return (
    (
      {
        line: 'Line chart',
        bar: 'Bar chart',
        rect: 'Heatmap',
        area: 'Area chart',
        point: 'Scatter plot',
        circle: 'Scatter plot',
        arc: 'Pie chart',
      } as Record<string, string>
    )[mark] ?? 'Chart'
  );
}
async function reportViews(tx: TenantTx, rows: (typeof schema.reports.$inferSelect)[]) {
  const ids = rows.filter((r) => r.createdBy.startsWith('user:')).map((r) => r.id);
  const names = ids.length
    ? new Map(
        (
          await tx.execute<{ report_id: string; name: string | null }>(sql`
    select report_id, name from public.report_creator_names(array[${sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    )}])
  `)
        ).rows.map((r) => [r.report_id, r.name]),
      )
    : new Map<string, string>();
  return rows.map((r) => reportView(r, names.get(r.id) ?? undefined));
}
const reportView = (
  row: typeof schema.reports.$inferSelect,
  creator?: string,
): z.infer<typeof ReportOutput> => ({
  id: row.id,
  name: row.name,
  description: row.description,
  sql: row.sql,
  params: row.params,
  chart: row.chart,
  pinned: row.pinned,
  default_key: row.defaultKey,
  created_by: row.createdBy,
  created_by_label:
    creator?.trim() && !creator.includes('@')
      ? creator.trim()
      : ({ system: 'Datum default', api: 'API key', user: 'Team member', import: 'Import' }[
          row.createdBy.split(':')[0] ?? ''
        ] ?? 'Unknown'),
  chart_type: chartType(row.chart),
  updated_at: row.updatedAt.toISOString(),
});
export async function getReport(tx: TenantTx, id: string): Promise<z.infer<typeof ReportOutput>> {
  const [row] = await tx
    .select()
    .from(schema.reports)
    .where(and(eq(schema.reports.id, id), isNull(schema.reports.deletedAt)));
  if (!row) throw new ReportNotFoundError();
  return (await reportViews(tx, [row]))[0] as z.infer<typeof ReportOutput>;
}
export async function listReports(
  tx: TenantTx,
  input: z.input<typeof ListReportsInput> = {},
): Promise<z.infer<typeof ListReportsOutput>> {
  const options = ListReportsInput.parse(input);
  const segment = options.segment === undefined ? undefined : await getSegment(tx, options.segment);
  const rows = await tx
    .select()
    .from(schema.reports)
    .where(
      and(
        isNull(schema.reports.deletedAt),
        segment === undefined
          ? undefined
          : reportSegmentReference(sql`${schema.reports.params}`, {
              id: sql`${segment.id}`,
              name: sql`${segment.name}`,
            }),
        options.pinned === undefined ? undefined : eq(schema.reports.pinned, options.pinned),
        options.query
          ? sql`position(lower(${options.query}) in lower(${schema.reports.name})) > 0`
          : undefined,
      ),
    )
    .orderBy(desc(schema.reports.updatedAt));
  return { reports: await reportViews(tx, rows) };
}
/** How many reports Home shows pinned. */
export const HOME_PINS = 6;
async function checkPins(tx: TenantTx, pin: boolean, wasPinned = false) {
  if (pin && !wasPinned) {
    const rows = await listReports(tx, { pinned: true });
    if (rows.reports.length >= HOME_PINS)
      throw new AnalyticsQueryError(
        'Home allows at most six pinned reports',
        'Unpin one of the six first with `update_report` with pinned: false, then pin this one.',
      );
  }
}
/**
 * A date parameter saved as "" is no date: Postgres refuses `''::timestamptz`,
 * so it would fail every time the report opens. Null takes the SQL's own
 * fallback (`coalesce($1::timestamptz, …)`) as the app's empty field does.
 * Only a parameter the SQL casts to a date or time changes; an empty text
 * parameter is still a value.
 */
function savedParams<T extends Record<string, string | number | boolean | null>>(
  source: string,
  params: T,
): T {
  const dated = (key: string) =>
    new RegExp(`[$]${key}\\s*::\\s*(?:timestamptz|timestamp|date)\\b`, 'i').test(source);
  return Object.fromEntries(
    Object.entries(params).map(([key, value]) => [key, value === '' && dated(key) ? null : value]),
  ) as T;
}
/** Caller-created reports never supply server provenance. */
export async function createReport(
  tx: TenantTx,
  raw: z.input<typeof CreateReportInput>,
  actor: Actor,
): Promise<z.infer<typeof ReportOutput>> {
  return insertReport(tx, raw, actor);
}
/** Internal seeding path: validate exact current SQL and assign its key atomically. */
export async function createSeededReport(
  tx: TenantTx,
  key: string,
  raw: z.input<typeof CreateReportInput>,
  actor: Actor,
): Promise<z.infer<typeof ReportOutput>> {
  if (!isCurrentDefaultReport(raw.sql, key))
    throw new AnalyticsQueryError('A seeded report must use its exact current default SQL');
  return insertReport(tx, raw, actor, key);
}
async function insertReport(
  tx: TenantTx,
  raw: z.input<typeof CreateReportInput>,
  actor: Actor,
  defaultKey?: string,
): Promise<z.infer<typeof ReportOutput>> {
  const parsed = CreateReportInput.parse(raw);
  const input = { ...parsed, params: savedParams(parsed.sql, parsed.params) };
  boundQuery(input.sql, input.params, {
    allowArraySelect: isCurrentDefaultReport(input.sql, defaultKey),
  });
  await lockWorkspace(tx, 'exclusive', 'reports.create');
  await checkPins(tx, input.pinned);
  const [row] = await tx
    .insert(schema.reports)
    .values({ ...input, defaultKey, createdBy: `${actor.type}:${actor.id ?? ''}` })
    .returning();
  if (!row) throw new Error('Report insert returned no row');
  await tx.insert(schema.auditEvents).values({
    actorType: actor.type,
    actorId: actor.id ?? null,
    action: 'report.created',
    subjects: { reportId: row.id },
    after: { name: row.name, pinned: row.pinned },
  });
  return (await reportViews(tx, [row]))[0] as z.infer<typeof ReportOutput>;
}
export async function updateReport(
  tx: TenantTx,
  raw: z.input<typeof UpdateReportInput>,
  actor: Actor,
): Promise<z.infer<typeof ReportOutput>> {
  const { id, ...patch } = UpdateReportInput.parse(raw);
  await lockWorkspace(tx, 'exclusive', 'reports.update');
  const before = await getReport(tx, id);
  const parsed = CreateReportInput.parse({
    name: before.name,
    description: before.description,
    sql: before.sql,
    params: before.params,
    chart: before.chart,
    pinned: before.pinned,
    ...patch,
  });
  const input = { ...parsed, params: savedParams(parsed.sql, parsed.params) };
  boundQuery(input.sql, input.params, {
    allowArraySelect:
      input.sql === before.sql && isCurrentDefaultReport(before.sql, before.default_key),
  });
  await checkPins(tx, input.pinned, before.pinned);
  const [row] = await tx
    .update(schema.reports)
    .set({ ...input, updatedAt: new Date() })
    .where(eq(schema.reports.id, id))
    .returning();
  if (!row) throw new ReportNotFoundError();
  await tx.insert(schema.auditEvents).values({
    actorType: actor.type,
    actorId: actor.id ?? null,
    action: 'report.updated',
    subjects: { reportId: id },
    before: { name: before.name, pinned: before.pinned },
    after: { name: row.name, pinned: row.pinned },
  });
  return (await reportViews(tx, [row]))[0] as z.infer<typeof ReportOutput>;
}
export async function deleteReport(
  tx: TenantTx,
  id: string,
  actor: Actor,
): Promise<z.infer<typeof DeleteReportOutput>> {
  await lockWorkspace(tx, 'exclusive', 'reports.delete');
  const [before] = await tx.select().from(schema.reports).where(eq(schema.reports.id, id));
  if (!before || before.deletedAt) throw new ReportNotFoundError();
  if (!before.deletedAt) {
    await tx
      .update(schema.reports)
      .set({ deletedAt: new Date(), pinned: false, updatedAt: new Date() })
      .where(eq(schema.reports.id, id));
    await tx.insert(schema.auditEvents).values({
      actorType: actor.type,
      actorId: actor.id ?? null,
      action: 'report.deleted',
      subjects: { reportId: id },
    });
  }
  return { id, deleted: true };
}
export function resultCsv(result: z.infer<typeof QueryResult>): string {
  return `${[result.columns.map((c) => csvCell(c.name)).join(','), ...result.rows.map((r) => result.columns.map((c) => csvCell(r[c.name])).join(','))].join('\n')}\n`;
}
export async function runReport(
  db: TenantDb,
  workspaceId: string,
  raw: z.input<typeof RunReportInput>,
  privacy: { agentPseudonymous?: boolean } = {},
): Promise<z.infer<typeof RunReportOutput>> {
  const input = RunReportInput.parse(raw);
  const report = await db.tenant(workspaceId, (tx) => getReport(tx, input.id));
  const params = savedParams(report.sql, { ...report.params, ...input.params });
  // MCP renders alternate themes and the web shows the header from this
  // caption. `report` stays the saved definition, so a client that copies it
  // into update_report cannot freeze one run's dates into the description.
  const caption = runDescription(report, params);
  const result = await runQuery(
    db,
    workspaceId,
    {
      sql: report.sql,
      params,
    },
    { ...privacy, defaultReport: report.default_key },
  );
  const out: z.infer<typeof RunReportOutput> = {
    ...result,
    report,
    caption,
    format: input.format,
  };
  if (input.format === 'vega') {
    // Side-by-side named rows avoid doubling the bounded result. Validate again
    // at read time; old or out-of-band stored specs get no weaker boundary.
    if (report.chart) validateChart(report.chart);
    out.spec = report.chart;
    if (report.chart) out.config = chartConfig(input.theme, input.palette);
  }
  if (input.format === 'csv') {
    out.data = resultCsv(result);
    out.mime_type = 'text/csv';
  }
  if (input.format === 'svg' || input.format === 'png') {
    if (!report.chart)
      throw new AnalyticsQueryError(
        'This report has no chart; export CSV or save a Vega-Lite spec',
        CHART_HINT,
      );
    out.data = await renderChart({
      chart: report.chart,
      rows: result.rows,
      name: report.name,
      description: caption,
      id: report.id,
      truncated: result.truncated,
      format: input.format,
      theme: input.theme,
      palette: input.palette,
      compact: input.compact ?? false,
    });
    out.mime_type = input.format === 'png' ? 'image/png' : 'image/svg+xml';
  }
  return out;
}

export { ReportNotFoundError } from './errors.js';
