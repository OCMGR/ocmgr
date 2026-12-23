import {
  AnalyticsDescription,
  CreateReportInput,
  createReport,
  DeleteReportOutput,
  deleteReport,
  getMetricWithQuery,
  getReport,
  ListReportsInput,
  ListReportsOutput,
  listReports,
  MetricInput,
  MetricOutput,
  QueryInput,
  QueryResult,
  ReportId,
  ReportOutput,
  RestoreDefaultReportsInput,
  RestoreDefaultReportsOutput,
  RunReportInput,
  RunReportOutput,
  restoreDefaultReports,
  UpdateReportInput,
  updateReport,
} from '@ocmgr/engine';
import { z } from 'zod';
import { ToolAccessError } from '../context.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';

import { defineTool, READ, WRITE } from './shared.js';

export const list_reports = defineTool({
  name: 'list_reports',
  privacy: TOOL_PRIVACY.list_reports,
  title: 'List saved reports',
  description:
    'List saved SQL reports, optionally filtering by name, shared tag, untagged status, personal stars or Home pins.',
  input: ListReportsInput,
  output: ListReportsOutput,
  annotations: READ('List saved reports'),
  write: false,
  cli: 'ocmgr reports list',
  route: 'GET /v1/reports',
  handler: (ctx, input) => ctx.run((tx) => listReports(tx, input, ctx.actor)),
});

export const get_report = defineTool({
  name: 'get_report',
  privacy: TOOL_PRIVACY.get_report,
  title: 'Read a saved report',
  description: 'Read a saved report definition, parameters and chart specification.',
  input: ReportId,
  output: ReportOutput,
  annotations: READ('Read a saved report'),
  write: false,
  cli: 'ocmgr reports show',
  route: 'GET /v1/reports/{id}',
  handler: (ctx, input) => ctx.run((tx) => getReport(tx, input.id, ctx.actor)),
});

export const create_report = defineTool({
  name: 'create_report',
  privacy: TOOL_PRIVACY.create_report,
  title: 'Create a report',
  description:
    'Save a validated SELECT and optional Vega-Lite chart over the report rows. Include shared tags when saving, reusing names from list_reports. At most six reports can be pinned to Home.',
  input: CreateReportInput,
  output: ReportOutput,
  annotations: WRITE('Create a report', true),
  write: true,
  cli: 'ocmgr reports create',
  route: 'POST /v1/reports',
  handler: (ctx, input) => ctx.run((tx) => createReport(tx, input, ctx.actor, ctx.agentChannel)),
});

export const update_report = defineTool({
  name: 'update_report',
  privacy: TOOL_PRIVACY.update_report,
  title: 'Update a report',
  description:
    'Edit a saved report, replace tags with tags, edit with add_tags and remove_tags, set a personal star or pin it to Home. SQL and chart validation is the same as creation.',
  input: UpdateReportInput,
  output: ReportOutput,
  annotations: WRITE('Update a report', true),
  write: true,
  cli: 'ocmgr reports update',
  route: 'PATCH /v1/reports/{id}',
  handler: (ctx, input) => ctx.run((tx) => updateReport(tx, input, ctx.actor)),
});

export const delete_report = defineTool({
  name: 'delete_report',
  privacy: TOOL_PRIVACY.delete_report,
  title: 'Delete a report',
  description: 'Soft-delete a report and remove its Home pin; its row and audit trail remain.',
  input: ReportId,
  output: DeleteReportOutput,
  annotations: WRITE('Delete a report', true),
  write: true,
  cli: 'ocmgr reports delete',
  route: 'POST /v1/reports/{id}/delete',
  handler: (ctx, input) => ctx.run((tx) => deleteReport(tx, input.id, ctx.actor)),
});

export const run_report = defineTool({
  name: 'run_report',
  privacy: TOOL_PRIVACY.run_report,
  title: 'Run a saved report',
  description:
    "Run saved SQL with optional parameter overrides. Display the top-level caption for this run when present. On unedited default reports, it reflects the selected dates. Overrides leave report.description and the saved parameters unchanged. Never save the caption as the description. MCP Apps clients display Datum's chart under the call. Do not redraw it. Other clients receive a PNG in the same call. Choose json, vega, CSV, SVG or an 800 by 450 PNG with the shared chart theme. Vega returns the validated spec beside named rows. Table reports have a null spec. Use compact for a 552 by 224 preview with axes and legends, without export framing. Exports have the same 10,000-row cap. Explore permits json and vega only.",
  input: RunReportInput,
  output: RunReportOutput,
  annotations: READ('Run a saved report'),
  write: false,
  cli: 'ocmgr reports run',
  route: 'POST /v1/reports/{id}/run',
  handler: (ctx, input) => {
    if (!ctx.reportRun) throw new ToolAccessError('FORBIDDEN', 'Report binding is unavailable');
    return ctx.reportRun(input, { adminEnabled: ctx.adminEnabled });
  },
});

export const run_query = defineTool({
  name: 'run_query',
  privacy: TOOL_PRIVACY.run_query,
  title: 'Query analytics',
  description:
    'Run one read-only SELECT over analytics views. Positional $1 parameters use params keys "1", "2". Standard metrics filter is_team=false. Maximum 10,000 rows and five seconds.',
  input: QueryInput,
  output: QueryResult,
  annotations: READ('Query analytics'),
  write: false,
  cli: 'ocmgr analytics query',
  route: 'POST /v1/analytics/query',
  handler: (ctx, input) => {
    if (!ctx.analyticsQuery)
      throw new ToolAccessError('FORBIDDEN', 'Analytics binding is unavailable');
    return ctx.analyticsQuery(input);
  },
});

export const describe_analytics = defineTool({
  name: 'describe_analytics',
  privacy: TOOL_PRIVACY.describe_analytics,
  title: 'Describe analytics',
  description:
    'Read every analytics view and column definition, metric vocabulary, personal-data gate and query limits before writing SQL.',
  input: z.strictObject({}),
  output: AnalyticsDescription,
  annotations: READ('Describe analytics'),
  write: false,
  cli: 'ocmgr analytics describe',
  route: 'GET /v1/analytics',
  handler: (ctx) => {
    if (!ctx.analyticsDescribe)
      throw new ToolAccessError('FORBIDDEN', 'Analytics binding is unavailable');
    return ctx.analyticsDescribe();
  },
});

export const restore_default_reports = defineTool({
  name: 'restore_default_reports',
  privacy: TOOL_PRIVACY.restore_default_reports,
  title: 'Restore default reports',
  description:
    'Add missing default keys without overwriting edits or resurrecting removals. Dry runs list changes without writing.',
  input: RestoreDefaultReportsInput,
  output: RestoreDefaultReportsOutput,
  annotations: WRITE('Restore default reports', true),
  write: true,
  cli: 'ocmgr reports restore-defaults',
  route: 'POST /v1/reports/restore-defaults',
  handler: (ctx, input) => ctx.run((tx) => restoreDefaultReports(tx, input, ctx.actor)),
});

export const get_metric = defineTool({
  name: 'get_metric',
  privacy: TOOL_PRIVACY.get_metric,
  title: 'Get a community metric',
  description:
    'Chart tested community metrics as tidy rows with typed columns, units, definition, caveats and SQL. Read describe_analytics first; prefer list_reports/run_report for saved definitions. Staff and classified bots excluded unless team=true. UTC date bounds; count series include zero buckets, unobserved medians stay null. Retention defaults to cohorts starting within the window; cohort_range=all widens. Only supported grain/group_by choices are accepted. Same analyst guard, five seconds and 10,000 rows as run_query.',
  input: MetricInput,
  output: MetricOutput,
  annotations: READ('Get a community metric'),
  write: false,
  cli: 'ocmgr analytics metric',
  route: 'POST /v1/analytics/metric',
  handler: (ctx, input) => {
    if (!ctx.analyticsQuery)
      throw new ToolAccessError('FORBIDDEN', 'Analytics binding is unavailable');
    return getMetricWithQuery(ctx.analyticsQuery, input);
  },
});
