import {
  changeMigrationState,
  listMigrationRecords,
  MigrationCutoverInput,
  MigrationIdInput,
  MigrationInspectInput,
  MigrationInspection,
  MigrationRecordsInput,
  MigrationRecordsResult,
  MigrationReportResult,
  MigrationStageResult,
  MigrationStartRequest,
  MigrationStatusResult,
  MigrationStepResult,
  MigrationUploadInput,
  migrationCutover,
  migrationReport,
  migrationStatus,
  stageMigrationPage,
} from '@ocmgr/engine';
import { TOOL_PRIVACY } from '../tool-privacy.js';

import { defineTool, migrationOperator, READ, requireMigrationAdmin, WRITE } from './shared.js';

export const inspect_migration = defineTool({
  name: 'inspect_migration',
  privacy: TOOL_PRIVACY.inspect_migration,
  title: 'Inspect Common Room migration access',
  description:
    'Inspect Common Room migration access. Admin only. Historical data is imported silently; missing history remains explicit in the reconciliation report.',
  input: MigrationInspectInput,
  output: MigrationInspection,
  annotations: { ...READ('Inspect Common Room migration access'), openWorldHint: true },
  write: false,
  adminOnly: true,
  cli: 'ocmgr migration inspect',
  route: 'POST /v1/migrations/inspect',
  handler: async (ctx, input) => {
    requireMigrationAdmin(ctx);
    return MigrationInspection.parse(await migrationOperator(ctx).inspect(input));
  },
});

export const start_migration = defineTool({
  name: 'start_migration',
  privacy: TOOL_PRIVACY.start_migration,
  title: 'Start a Common Room migration',
  description:
    'Start a Common Room migration. Admin only. Historical data is imported silently; missing history remains explicit in the reconciliation report.',
  input: MigrationStartRequest,
  output: MigrationStatusResult,
  annotations: { ...WRITE('Start a Common Room migration', false), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr migration start',
  route: 'POST /v1/migrations',
  handler: async (ctx, input) => {
    requireMigrationAdmin(ctx);
    return MigrationStatusResult.parse(await migrationOperator(ctx).start(input));
  },
});

export const get_migration_status = defineTool({
  name: 'get_migration_status',
  privacy: TOOL_PRIVACY.get_migration_status,
  title: 'Read migration progress',
  description:
    'Read migration progress. Admin only. Historical data is imported silently; missing history remains explicit in the reconciliation report.',
  input: MigrationIdInput,
  output: MigrationStatusResult,
  annotations: READ('Read migration progress'),
  write: false,
  adminOnly: true,
  cli: 'ocmgr migration status',
  route: 'GET /v1/migrations/{id}',
  handler: async (ctx, input) => {
    requireMigrationAdmin(ctx);
    return MigrationStatusResult.parse(await ctx.run((tx) => migrationStatus(tx, input.id)));
  },
});

export const resume_migration = defineTool({
  name: 'resume_migration',
  privacy: TOOL_PRIVACY.resume_migration,
  title: 'Resume a paused migration',
  description:
    'Resume a paused migration. Admin only. Historical data is imported silently; missing history remains explicit in the reconciliation report.',
  input: MigrationIdInput,
  output: MigrationStatusResult,
  annotations: { ...WRITE('Resume a paused migration', false), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr migration resume',
  route: 'POST /v1/migrations/{id}/resume',
  handler: async (ctx, input) => {
    requireMigrationAdmin(ctx);
    return MigrationStatusResult.parse(
      await ctx.run((tx) => changeMigrationState(tx, input.id, 'resume')),
    );
  },
});

export const cancel_migration = defineTool({
  name: 'cancel_migration',
  privacy: TOOL_PRIVACY.cancel_migration,
  title: 'Cancel migration work without erasing imported history',
  description:
    'Cancel migration work without erasing imported history. Admin only. Historical data is imported silently; missing history remains explicit in the reconciliation report.',
  input: MigrationIdInput,
  output: MigrationStatusResult,
  annotations: WRITE('Cancel migration work without erasing imported history', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr migration cancel',
  route: 'POST /v1/migrations/{id}/cancel',
  handler: async (ctx, input) => {
    requireMigrationAdmin(ctx);
    return MigrationStatusResult.parse(
      await ctx.run((tx) => changeMigrationState(tx, input.id, 'cancel')),
    );
  },
});

export const get_migration_report = defineTool({
  name: 'get_migration_report',
  privacy: TOOL_PRIVACY.get_migration_report,
  title: 'Read reconciliation and cutover gaps',
  description:
    'Read reconciliation and cutover gaps. Admin only. Historical data is imported silently; missing history remains explicit in the reconciliation report.',
  input: MigrationIdInput,
  output: MigrationReportResult,
  annotations: READ('Read reconciliation and cutover gaps'),
  write: false,
  adminOnly: true,
  cli: 'ocmgr migration report',
  route: 'GET /v1/migrations/{id}/report',
  handler: async (ctx, input) => {
    requireMigrationAdmin(ctx);
    return MigrationReportResult.parse(await ctx.run((tx) => migrationReport(tx, input.id)));
  },
});

export const stage_migration_page = defineTool({
  name: 'stage_migration_page',
  privacy: TOOL_PRIVACY.stage_migration_page,
  title: 'Stage a normalized migration bundle page',
  description:
    'Stage a normalized migration bundle page. Admin only. Historical data is imported silently; missing history remains explicit in the reconciliation report.',
  input: MigrationUploadInput,
  output: MigrationStageResult,
  annotations: WRITE('Stage a normalized migration bundle page', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr migration stage',
  route: 'POST /v1/migrations/{id}/pages',
  handler: async (ctx, input) => {
    requireMigrationAdmin(ctx);
    return MigrationStageResult.parse(await ctx.run((tx) => stageMigrationPage(tx, input)));
  },
});

export const list_migration_records = defineTool({
  name: 'list_migration_records',
  privacy: TOOL_PRIVACY.list_migration_records,
  title: 'Inspect source snapshots and unresolved relationships',
  description:
    'Inspect source snapshots and unresolved relationships. Admin only. Historical data is imported silently; missing history remains explicit in the reconciliation report.',
  input: MigrationRecordsInput,
  output: MigrationRecordsResult,
  annotations: READ('Inspect source snapshots and unresolved relationships'),
  write: false,
  adminOnly: true,
  cli: 'ocmgr migration records',
  route: 'GET /v1/migrations/{id}/records',
  handler: async (ctx, input) => {
    requireMigrationAdmin(ctx);
    return MigrationRecordsResult.parse(await ctx.run((tx) => listMigrationRecords(tx, input)));
  },
});

export const run_migration_page = defineTool({
  name: 'run_migration_page',
  privacy: TOOL_PRIVACY.run_migration_page,
  title: 'Process one resumable migration page',
  description:
    'Process one resumable migration page. Admin only. Historical data is imported silently; missing history remains explicit in the reconciliation report.',
  input: MigrationIdInput,
  output: MigrationStepResult,
  annotations: { ...WRITE('Process one resumable migration page', false), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr migration run',
  route: 'POST /v1/migrations/{id}/run',
  handler: async (ctx, input) => {
    requireMigrationAdmin(ctx);
    return MigrationStepResult.parse(await migrationOperator(ctx).step(input.id));
  },
});

export const cutover_migration = defineTool({
  name: 'cutover_migration',
  privacy: TOOL_PRIVACY.cutover_migration,
  title: 'Prepare and verify migration cutover',
  description:
    'Admin only. Prepare immutable live-source boundaries, verify actual Slack workflow deliveries, and complete cutover with explicit reasons for accepted coverage gaps.',
  input: MigrationCutoverInput,
  output: MigrationReportResult,
  annotations: WRITE('Prepare and verify migration cutover', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr migration cutover',
  route: 'POST /v1/migrations/{id}/cutover',
  handler: async (ctx, input) => {
    requireMigrationAdmin(ctx);
    return MigrationReportResult.parse(
      await ctx.run((tx) => migrationCutover(tx, input, ctx.actor)),
    );
  },
});
