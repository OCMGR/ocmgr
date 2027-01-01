import { chartConfig } from '@ocmgr/chart-theme';
import type { Actor } from '@ocmgr/core';
import { checkExpected, expectedFields } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { and, desc, eq, getTableColumns, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { runQuery } from './analytics.js';
import { QueryInput, QueryResult, validateBindings } from './analytics-guard.js';
import { renderChart, validateChart } from './charts.js';
import { csvCell } from './csv.js';
import { runDescription } from './default-report-descriptions.js';
import { isCurrentDefaultReport } from './default-report-sql.js';
import { AnalyticsQueryError, CHART_HINT, ReportNotFoundError } from './errors.js';

import { outcomeParams, outcomeSource, outcomeTrend } from './outcome-trend.js';
import { outcomeSummary } from './outcomes.js';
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
// OpenAPI patterns are regex sources. The generator otherwise appends "/u".
const tagPattern = /^[^\p{Cc}]+$/u;
const ReportTag = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(tagPattern)
  .meta({ pattern: tagPattern.source });
const ReportTags = z
  .array(ReportTag)
  .max(20, 'A report can have up to 20 tags. Choose fewer tags and try again.');
function uniqueTags(tags: string[]) {
  const seen = new Set<string>();
  return tags.filter((tag) => {
    const key = tag.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export const CreateReportInput = z.strictObject({
  name: z.string().trim().min(1).max(160),
  description: z.string().max(1000).nullable().default(null),
  sql: QueryInput.shape.sql,
  params: Params,
  chart: ChartSpec.nullable().default(null),
  tags: ReportTags.default([]).describe(
    'Shared report tags, e.g. ["Engagement", "Weekly review"]. Reuse existing names from list_reports where possible.',
  ),
  pinned: z.boolean().default(false),
});
export const ReportId = z.strictObject({ id: z.uuid() });
const UpdateReportInputFields = z.strictObject({
  id: z.uuid(),
  name: CreateReportInput.shape.name.optional(),
  description: z.string().max(1000).nullable().optional(),
  sql: QueryInput.shape.sql.optional(),
  params: Params.removeDefault().optional(),
  chart: ChartSpec.nullable().optional(),
  tags: ReportTags.optional().describe(
    'Replace all shared tags. Send [] to clear them or omit to preserve.',
  ),
  add_tags: ReportTags.min(1)
    .optional()
    .describe('Add shared tags without replacing existing tags. Cannot be combined with tags.'),
  remove_tags: ReportTags.min(1)
    .optional()
    .describe(
      'Remove shared tags by name, ignoring case, before applying add_tags. Cannot be combined with tags.',
    ),
  starred: z
    .boolean()
    .optional()
    .describe('Set the caller’s personal star without changing Home pins.'),
  pinned: z.boolean().optional(),
});
export const UpdateReportInput = UpdateReportInputFields.extend({
  expected: expectedFields(
    UpdateReportInputFields.shape,
    'name',
    'description',
    'sql',
    'params',
    'chart',
    'tags',
    'starred',
    'pinned',
  ),
});
export const ReportOutput = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  sql: z.string(),
  params: Params,
  chart: z.record(z.string(), z.unknown()).nullable(),
  tags: ReportTags,
  starred: z.boolean(),
  via_agent: z.boolean(),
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
  tag: ReportTag.optional().describe('Shared tag, exact match ignoring case.'),
  untagged: z.boolean().optional().describe('Set true to find reports without tags.'),
  starred: z
    .boolean()
    .optional()
    .describe('Filter on the calling user, API key or operator’s own stars.'),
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
  outcome: outcomeTrend
    .omit({ source: true, chart: true, rows: true })
    .optional()
    .describe(
      'Matched counts, 95% difference interval and projected final rates for a saved outcome trend. Rates and bounds are fractions.',
    ),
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
type ReportRow = typeof schema.reports.$inferSelect & { starred?: boolean };
function callerStar(actor?: Actor) {
  if (!actor?.id) return sql<boolean>`false`;
  const owner = `${actor.type}:${actor.id}`;
  return sql<boolean>`exists (select 1 from report_stars s
    where s.workspace_id = ${schema.reports.workspaceId}
      and s.report_id = ${schema.reports.id} and s.actor = ${owner})`;
}

async function reportViews(tx: TenantTx, rows: ReportRow[]) {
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
const reportView = (row: ReportRow, creator?: string): z.infer<typeof ReportOutput> => ({
  id: row.id,
  name: row.name,
  description: row.description,
  sql: row.sql,
  params: row.params,
  chart: row.chart,
  tags: row.tags,
  starred: row.starred ?? false,
  via_agent: row.viaAgent,
  pinned: row.pinned,
  default_key: row.defaultKey,
  created_by: row.createdBy,
  created_by_label:
    creator?.trim() && !creator.includes('@')
      ? creator.trim()
      : ({
          system: 'Datum default',
          api: 'API key',
          user: 'Team member',
          operator: 'Terminal operator',
          import: 'Import',
        }[row.createdBy.split(':')[0] ?? ''] ?? 'Unknown'),
  chart_type: chartType(row.chart),
  updated_at: row.updatedAt.toISOString(),
});
export async function getReport(
  tx: TenantTx,
  id: string,
  actor?: Actor,
): Promise<z.infer<typeof ReportOutput>> {
  const [row] = await tx
    .select({ ...getTableColumns(schema.reports), starred: callerStar(actor) })
    .from(schema.reports)
    .where(and(eq(schema.reports.id, id), isNull(schema.reports.deletedAt)));
  if (!row) throw new ReportNotFoundError();
  return (await reportViews(tx, [row]))[0] as z.infer<typeof ReportOutput>;
}
export async function listReports(
  tx: TenantTx,
  input: z.input<typeof ListReportsInput> = {},
  actor?: Actor,
): Promise<z.infer<typeof ListReportsOutput>> {
  const options = ListReportsInput.parse(input);
  const segment = options.segment === undefined ? undefined : await getSegment(tx, options.segment);
  const tag = options.tag?.toLowerCase();
  const query = options.query?.toLowerCase();
  // Discard ASCII misses before fetching full SQL and chart definitions. Under
  // UTF-8, multibyte values need the same JS comparison as the web and tag edits
  // (e.g. final sigma and dotted I), even when the search text is ASCII.
  const rows = await tx
    .select({ ...getTableColumns(schema.reports), starred: callerStar(actor) })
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
        options.starred === undefined ? undefined : sql`${callerStar(actor)} = ${options.starred}`,
        options.untagged === undefined
          ? undefined
          : sql`(cardinality(${schema.reports.tags}) = 0) = ${options.untagged}`,
        tag === undefined
          ? undefined
          : sql`exists (select 1 from unnest(${schema.reports.tags}) t
              where octet_length(t) <> char_length(t) or lower(t collate "C") = ${tag})`,
        options.pinned === undefined ? undefined : eq(schema.reports.pinned, options.pinned),
        query
          ? sql`(octet_length(${schema.reports.name}) <> char_length(${schema.reports.name})
              or position(${query} in lower(${schema.reports.name} collate "C")) > 0)`
          : undefined,
      ),
    )
    .orderBy(desc(schema.reports.updatedAt), schema.reports.id);
  if (!query && tag === undefined) return { reports: await reportViews(tx, rows) };
  const matches = rows.filter(
    (row) =>
      (!query || row.name.toLowerCase().includes(query)) &&
      (tag === undefined || row.tags.some((value) => value.toLowerCase() === tag)),
  );
  return { reports: await reportViews(tx, matches) };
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
function savedParams(source: string, params: z.infer<typeof Params>, allowArraySelect: boolean) {
  if (source === outcomeSource) {
    outcomeParams.parse(params);
    return params;
  }
  return validateBindings(source, params, { allowArraySelect, blankDatesAsNull: true }).params;
}
/** Caller-created reports never supply server provenance. */
export async function createReport(
  tx: TenantTx,
  raw: z.input<typeof CreateReportInput>,
  actor: Actor,
  viaAgent = false,
): Promise<z.infer<typeof ReportOutput>> {
  return insertReport(tx, raw, actor, undefined, viaAgent);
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
  viaAgent = false,
): Promise<z.infer<typeof ReportOutput>> {
  const parsed = CreateReportInput.parse(raw);
  const input = {
    ...parsed,
    params: savedParams(parsed.sql, parsed.params, isCurrentDefaultReport(parsed.sql, defaultKey)),
  };
  await lockWorkspace(tx, 'exclusive', 'reports.create');
  await checkPins(tx, input.pinned);
  const [row] = await tx
    .insert(schema.reports)
    .values({
      ...input,
      tags: uniqueTags(input.tags),
      viaAgent,
      defaultKey,
      createdBy: `${actor.type}:${actor.id ?? ''}`,
    })
    .returning();
  if (!row) throw new Error('Report insert returned no row');
  await tx.insert(schema.auditEvents).values({
    actorType: actor.type,
    actorId: actor.id ?? null,
    action: 'report.created',
    subjects: { reportId: row.id },
    after: { name: row.name, pinned: row.pinned, tagCount: row.tags.length },
  });
  return (await reportViews(tx, [row]))[0] as z.infer<typeof ReportOutput>;
}
export async function updateReport(
  tx: TenantTx,
  raw: z.input<typeof UpdateReportInput>,
  actor: Actor,
): Promise<z.infer<typeof ReportOutput>> {
  const {
    id,
    starred,
    expected,
    tags: replacement,
    add_tags,
    remove_tags,
    ...patch
  } = UpdateReportInput.parse(raw);
  if (replacement !== undefined && (add_tags || remove_tags))
    throw new AnalyticsQueryError(
      'Use tags alone to replace tags, or add_tags and remove_tags to edit them',
    );
  await lockWorkspace(tx, 'exclusive', 'reports.update');
  const before = await getReport(tx, id, actor);
  checkExpected(expected, before, ['tags']);
  if (starred !== undefined) {
    if (!actor.id) throw new AnalyticsQueryError('A personal star needs an identified caller');
    const owner = `${actor.type}:${actor.id}`;
    if (starred)
      await tx
        .insert(schema.reportStars)
        .values({ actor: owner, reportId: id })
        .onConflictDoNothing();
    else
      await tx
        .delete(schema.reportStars)
        .where(and(eq(schema.reportStars.actor, owner), eq(schema.reportStars.reportId, id)));
  }
  // Apply the editor's changes to the latest tags under the same lock as other writers.
  const removed = new Set(remove_tags?.map((tag) => tag.toLowerCase()));
  const kept = before.tags.filter((tag) => !removed.has(tag.toLowerCase()));
  const tags = uniqueTags(replacement ?? [...kept, ...(add_tags ?? [])]);
  // A personal star or a retried tag edit must leave the shared clock and audit alone.
  if (
    !Object.keys(patch).length &&
    tags.length === before.tags.length &&
    tags.every((tag, i) => tag === before.tags[i])
  )
    return { ...before, starred: starred ?? before.starred };
  const parsed = CreateReportInput.parse({
    name: before.name,
    description: before.description,
    sql: before.sql,
    params: before.params,
    chart: before.chart,
    pinned: before.pinned,
    ...patch,
    tags,
  });
  const input = {
    ...parsed,
    params: savedParams(
      parsed.sql,
      parsed.params,
      parsed.sql === before.sql && isCurrentDefaultReport(before.sql, before.default_key),
    ),
  };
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
    before: { name: before.name, pinned: before.pinned, tagCount: before.tags.length },
    after: { name: row.name, pinned: row.pinned, tagCount: row.tags.length },
  });
  return (await reportViews(tx, [{ ...row, starred: starred ?? before.starred }]))[0] as z.infer<
    typeof ReportOutput
  >;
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
    await tx.delete(schema.reportStars).where(eq(schema.reportStars.reportId, id));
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
// PostgreSQL returns bigint and numeric as strings to preserve precision.
// Only pass through decimal literals from those columns. Text still uses csvCell.
function reportCell(type: string, value: unknown): string {
  if (
    typeof value === 'string' &&
    (type === 'bigint' || type === 'numeric') &&
    /^-?\d+(?:\.\d+)?$/.test(value)
  )
    return value;
  return csvCell(value);
}

export function resultCsv({ columns, rows }: z.infer<typeof QueryResult>): string {
  const header = columns.map((c) => csvCell(c.name)).join(',');
  const lines = rows.map((row) => columns.map((c) => reportCell(c.type, row[c.name])).join(','));
  return `${[header, ...lines].join('\n')}\n`;
}
// Built-in outcome reports use the same visibility checks and aggregation as
// get_outcome_report. Never expose case records or extend the analyst SQL role.
async function runOutcome(
  db: TenantDb,
  workspaceId: string,
  params: z.infer<typeof Params>,
  admin: boolean,
) {
  const start = performance.now();
  const { 1: id, 2: revision, 3: days } = outcomeParams.parse(params);
  const { trend } = await db.tenant(workspaceId, (tx) =>
    outcomeSummary(tx, { id, revision, days }, admin),
  );
  const columns = Object.entries({
    deadline: 'timestamptz',
    series: 'text',
    rate: 'float8',
    met: 'int4',
    measured: 'int4',
    lower: 'float8',
    upper: 'float8',
    current: 'bool',
  }).map(([name, type]) => ({ name, type }));
  return {
    outcome: {
      candidate: trend.candidate,
      baseline: trend.baseline,
      difference: trend.difference,
      forecast: trend.forecast,
      end: trend.end,
      settling: trend.settling,
    },
    rows: trend.rows,
    columns,
    truncated: false,
    duration_ms: Math.round(performance.now() - start),
    sql: outcomeSource,
  };
}

export async function runReport(
  db: TenantDb,
  workspaceId: string,
  raw: z.input<typeof RunReportInput>,
  privacy: { agentPseudonymous?: boolean; adminEnabled?: boolean } = {},
  actor?: Actor,
): Promise<z.infer<typeof RunReportOutput>> {
  const input = RunReportInput.parse(raw);
  const report = await db.tenant(workspaceId, (tx) => getReport(tx, input.id, actor));
  const params = { ...report.params, ...input.params };
  // MCP renders alternate themes and the web shows the header from this
  // caption. `report` stays the saved definition, so a client that copies it
  // into update_report cannot freeze one run's dates into the description.
  const caption = runDescription(report, params);
  const result =
    report.sql === outcomeSource
      ? await runOutcome(db, workspaceId, params, privacy.adminEnabled === true)
      : await runQuery(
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
