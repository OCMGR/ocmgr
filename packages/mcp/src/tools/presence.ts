import {
  ConfigurePresenceInput,
  configurePresence,
  ExportPresenceOutput,
  getPresenceSummary,
  ImportSlackAnalyticsInput,
  ImportSlackAnalyticsOutput,
  importSlackAnalytics,
  ListPresenceInput,
  ListPresenceOutput,
  listPresence,
  PresenceSourceOutput,
  PresenceSummaryOutput,
  PresenceWindowInput,
  PushPresenceInput,
  PushPresenceOutput,
  presenceExportChunks,
  pushPresence,
  RequestRefusedError,
  SyncPresenceInput,
  SyncPresenceOutput,
} from '@ocmgr/engine';
import { ToolAccessError } from '../context.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import { collectToolExport, defineTool, READ, requireConnectionAdmin, WRITE } from './shared.js';

export const configure_presence = defineTool({
  name: 'configure_presence',
  privacy: TOOL_PRIVACY.configure_presence,
  title: 'Configure community presence',
  description:
    'Enable or pause daily presence for an existing source. PostHog requires an exact community host. Does not install a browser tracker.',
  input: ConfigurePresenceInput,
  output: PresenceSourceOutput,
  annotations: WRITE('Configure presence', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr presence configure',
  route: 'POST /v1/presence/sources',
  handler: (ctx, input) => {
    requireConnectionAdmin(ctx);
    return ctx.run((tx) => configurePresence(tx, input, ctx.actor));
  },
});

export const push_presence = defineTool({
  name: 'push_presence',
  privacy: TOOL_PRIVACY.push_presence,
  title: 'Record observed community visits',
  description:
    'Record daily presence for existing source-account IDs. No identity creation or ordinary activity alerts. Anonymous records are unresolved.',
  input: PushPresenceInput,
  output: PushPresenceOutput,
  annotations: WRITE('Record presence', true),
  write: true,
  cli: 'ocmgr presence push',
  route: 'POST /v1/presence',
  handler: (ctx, input) => ctx.run((tx) => pushPresence(tx, input)),
});

export const list_presence = defineTool({
  name: 'list_presence',
  privacy: TOOL_PRIVACY.list_presence,
  title: 'Read community presence',
  description:
    'Observed UTC visit days, separately from contributions, with source coverage. Quiet means no recorded contributions in the selected community and period; missing visits do not establish inactivity.',
  input: ListPresenceInput,
  output: ListPresenceOutput,
  annotations: READ('Read presence'),
  write: false,
  cli: 'ocmgr presence list',
  route: 'GET /v1/presence',
  handler: (ctx, input) => ctx.run((tx) => listPresence(tx, input)),
});

export const sync_presence = defineTool({
  name: 'sync_presence',
  privacy: TOOL_PRIVACY.sync_presence,
  title: 'Sync a Discourse presence page',
  description:
    'Read one page of Discourse last-seen snapshots. Repeat until complete. The worker also polls hourly. PostHog uses its existing piece poller.',
  input: SyncPresenceInput,
  output: SyncPresenceOutput,
  annotations: { ...WRITE('Sync presence', true), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr presence sync',
  route: 'POST /v1/presence/sync',
  handler: (ctx, input) => {
    requireConnectionAdmin(ctx);
    if (!ctx.presenceSync)
      throw new RequestRefusedError('CONFIG', 'Presence runtime unavailable in this process.');
    return ctx.presenceSync(input.connectionId);
  },
});

export const import_slack_analytics = defineTool({
  name: 'import_slack_analytics',
  privacy: TOOL_PRIVACY.import_slack_analytics,
  title: "Import Slack's member analytics as presence",
  description:
    "Turn Slack's member analytics CSV (Admin → Analytics → Members → Export) into presence for this Slack connection's existing accounts, so readers who never post are counted. A one-day export records daily_active for each active member; a longer one records one date-only last_seen on each member's last-active day inside the range and nothing for the other days. Reads only the user id, days active and last active columns; email, name and every other column are ignored. Unknown ids are counted, never created. Enable presence on the connection first. Served calls read the file only from OCMGR_IMPORT_DIR/<workspaceId>. dry_run reports what would be recorded.",
  input: ImportSlackAnalyticsInput,
  output: ImportSlackAnalyticsOutput,
  annotations: WRITE('Import Slack analytics', true),
  write: true,
  cli: 'ocmgr presence import-slack-analytics',
  route: 'POST /v1/presence/slack-analytics',
  handler: (ctx, input) =>
    importSlackAnalytics(
      ctx.run,
      input,
      ctx.importRoot === undefined ? {} : { importRoot: ctx.importRoot },
    ),
});

export const get_presence_summary = defineTool({
  name: 'get_presence_summary',
  privacy: TOOL_PRIVACY.get_presence_summary,
  title: 'Summarize community presence',
  description:
    'Distinct observed visitors, average observed day, stickiness and previous-window comparison. Fixed workspace-wide cohorts use saved-segment filters. Missing days remain unknown; no emails.',
  input: PresenceWindowInput,
  output: PresenceSummaryOutput,
  annotations: READ('Summarize presence'),
  write: false,
  cli: 'ocmgr presence summary',
  route: 'GET /v1/presence/summary',
  handler: (ctx, input) => ctx.run((tx) => getPresenceSummary(tx, input)),
});
export const export_presence = defineTool({
  name: 'export_presence',
  privacy: TOOL_PRIVACY.export_presence,
  title: 'Export community presence',
  description:
    'Export all observed member/community rows as CSV. REST returns a text/csv attachment, and the CLI writes a private file. Local MCP has no admin access, so it refuses this tool. Hosted MCP points to the authenticated REST download. Requires admin because it exports names. No emails or message text; only observed days.',
  input: PresenceWindowInput,
  output: ExportPresenceOutput,
  annotations: READ('Export presence'),
  write: false,
  adminOnly: true,
  cli: 'ocmgr presence export',
  route: 'GET /v1/presence/export',
  handler: async (ctx, input) => {
    if (!ctx.adminEnabled)
      throw new ToolAccessError(
        'FORBIDDEN',
        'export_presence needs the admin scope because it exports names.',
      );
    const result = await collectToolExport(
      ctx,
      presenceExportChunks(ctx.run, input, ctx.workspaceId),
      {
        subject: 'presence',
        format: 'csv',
        inlineBytes: 0,
        ...(ctx.exportDir === undefined ? {} : { dir: ctx.exportDir }),
      },
    );
    return ExportPresenceOutput.parse({ path: result.path, rows: result.rows });
  },
});
