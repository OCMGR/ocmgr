import { readUsageLimit } from '@ocmgr/db';
import {
  assertAgentConnectionWrite,
  CsvUploadBatch,
  CsvUploadReceipt,
  importCsvBatch,
  importSlackExportBatch,
  SlackExportBatch,
} from '@ocmgr/engine';
import { z } from 'zod';
import { guidanceText } from '../guidance.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';

/**
 * The ocmgr tool set: what an agent can do with a community's identity
 * graph, and what it deliberately cannot.
 *
 * A tool here is data — name, description, input and output schema,
 * annotations, the engine call, and the CLI command that covers the same
 * ground. `server.ts` turns the list into an MCP server; `parity.ts` turns the
 * same list into the matrix CI checks. Adding a tool without a CLI command
 * fails that test on purpose (ADR 0019).
 *
 * Three rules the descriptions and the shapes enforce:
 *
 * 1. **Data minimisation by default.** Search returns no addresses; `get_member`
 *    needs `fields` before it returns any; the review queue masks them
 *    everywhere by default. Small default projections keep personal data out
 *    of calls that did not ask for it.
 * 2. **Writes preserve history.** A merge is a link, `not_same` is an
 *    assertion, and a fragment is an observation. Permanent member erasure
 *    and provider email clears are explicit exceptions with `destructiveHint`.
 * 3. **Writes are gated.** Hosted calls need a write scope (ADR 0009); local
 *    stdio needs `OCMGR_MCP_WRITE=1`. Compact/full stdio keeps disabled tools
 *    listed, with the reason in the error, so an agent can tell "not permitted
 *    here" from "does not exist".
 */

import {
  CONNECTOR_KINDS,
  CsvMappingProposal,
  CsvMappingRequest,
  connectionHealthDescriptor,
  connectorForConnection,
  lookupConnector,
  mapCsvUpload,
  proposeCsvMapping,
} from '@ocmgr/connectors';

import {
  BackfillRequest,
  BackfillSubmission,
  ConnectionNotFoundError,
  ConnectionRunsInput,
  ConnectionRunsOutput,
  ConnectionStatsInput,
  ConnectionStatsOutput,
  ConnectionWebhookInput,
  ConnectionWebhookOutput,
  connectionForRouting,
  connectionHumanStep,
  connectionSummary,
  createConnection,
  EnrichmentUsageResult,
  GitHubRedeliverInput,
  GitHubRedeliverOutput,
  getConnectionStats,
  getEnrichmentUsage,
  getInbound,
  githubRedeliverFailed,
  InboundDetail,
  InboundId,
  InboundPage,
  InboundQuery,
  InboundReceipt,
  intakeRetry,
  listConnectionRuns,
  listConnections,
  listInbound,
  NO_BACKFILL_WORKER,
  PushSourceData,
  prepareConnectionCreate,
  prepareConnectionUpdate,
  previewTransaction,
  pushSourceData,
  RequestRefusedError,
  readCredentials,
  replayInbound,
  UnknownConnectorError,
  updateConnection,
  VerifyConnectionsResult,
  validateBackfill,
  verifyConnection,
  verifyConnections,
} from '@ocmgr/engine';

import { listPieces, PieceList } from '@ocmgr/pieces-host';

import { VerifyConnectionInput, VerifyConnectionOutput } from '../admin-schemas.js';

import {
  ConnectConnectionInput,
  ConnectConnectionOutput,
  CreateConnectionInput,
  CreateConnectionOutput,
  GetConnectionInput,
  GetConnectionOutput,
} from '../connection-schemas.js';

import {
  GetWorkspaceSettingsInput,
  ListConnectionsInput,
  ListConnectionsOutput,
  UpdateConnectionInput,
  UpdateConnectionOutput,
} from '../schemas.js';

import {
  bindBrowserConnectStep,
  defineTool,
  READ,
  requireConnectionAdmin,
  setupRuntime,
  WRITE,
} from './shared.js';

export const list_pieces = defineTool({
  name: 'list_pieces',
  privacy: TOOL_PRIVACY.list_pieces,
  title: 'List reviewed pieces',
  description:
    'Inspect mapping-gated piece pins and installation integrity. No credentials or arbitrary registry packages are exposed.',
  input: GetWorkspaceSettingsInput,
  output: PieceList,
  annotations: READ('List reviewed pieces'),
  write: false,
  adminOnly: true,
  cli: 'ocmgr pieces list',
  route: 'GET /v1/pieces',
  handler: (ctx) => {
    requireConnectionAdmin(ctx);
    return listPieces();
  },
});

export const get_enrichment_usage = defineTool({
  name: 'get_enrichment_usage',
  privacy: TOOL_PRIVACY.get_enrichment_usage,
  title: 'Read enrichment usage',
  description:
    'Provider key presence, reserved calls and owner-set caps for the current UTC month. No credentials or lookup keys are returned.',
  input: GetWorkspaceSettingsInput,
  output: EnrichmentUsageResult,
  annotations: READ('Read enrichment usage'),
  write: false,
  cli: 'ocmgr enrichment usage',
  route: 'GET /v1/enrichment/usage',
  handler: (ctx) => ctx.run((tx) => getEnrichmentUsage(tx)),
});

export const list_inbound = defineTool({
  name: 'list_inbound',
  privacy: TOOL_PRIVACY.list_inbound,
  title: 'List inbound deliveries',
  description:
    'Inspect retained inbound delivery metadata, failures and processing status. Payloads are excluded.',
  input: InboundQuery,
  output: InboundPage,
  annotations: READ('List inbound deliveries'),
  write: false,
  cli: 'ocmgr inbound list',
  route: 'GET /v1/inbound',
  handler: (ctx, input) => ctx.run((tx) => listInbound(tx, input)),
});

export const get_inbound_event = defineTool({
  name: 'get_inbound_event',
  privacy: TOOL_PRIVACY.get_inbound_event,
  title: 'Inspect inbound delivery',
  description:
    'Read one retained delivery. Payloads require admin scope and the workspace events_include_personal_data opt-in; other callers receive metadata only. Excluded from explore.',
  input: InboundId,
  output: InboundDetail,
  annotations: READ('Inspect inbound delivery'),
  write: false,
  cli: 'ocmgr inbound show',
  route: 'GET /v1/inbound/{id}',
  handler: (ctx, input) => ctx.run((tx) => getInbound(tx, input.id, ctx.adminEnabled === true)),
});

export const replay_inbound = defineTool({
  name: 'replay_inbound',
  privacy: TOOL_PRIVACY.replay_inbound,
  title: 'Replay inbound delivery',
  description:
    'Append a replay using the current mapping and original observation time. The worker processes it asynchronously.',
  input: InboundId.extend({ dryRun: z.boolean().optional() }),
  output: InboundReceipt.omit({ inbound_event_id: true }).extend({
    inbound_event_id: z.uuid().optional(),
    dryRun: z.boolean().optional(),
  }),
  annotations: WRITE('Replay inbound delivery', false),
  write: true,
  cli: 'ocmgr inbound replay',
  route: 'POST /v1/inbound/{id}/replay',
  handler: async (ctx, input) => {
    if (input.dryRun) {
      const { inbound_event_id: _id, ...receipt } = await previewTransaction(ctx.run, (tx) =>
        replayInbound(tx, input.id),
      );
      return { ...receipt, dryRun: true };
    }
    const { receipt, capped } = await ctx.run(async (tx) => {
      const receipt = await replayInbound(tx, input.id);
      const capped = (await readUsageLimit(tx, ctx.billingMode ?? 'off'))?.state === 'capped';
      return { receipt, capped };
    });
    // The recovery sweep owns any notification missed after the commit.
    if (capped) return { ...receipt, usage_state: 'capped' as const };
    await ctx.enqueueInbound?.(receipt.inbound_event_id).catch(() => undefined);
    return receipt;
  },
});

export const push_source_data = defineTool({
  name: 'push_source_data',
  privacy: TOOL_PRIVACY.push_source_data,
  title: 'Push source data',
  description:
    'Accept up to 1 MiB of JSON for a generic source. Returns a durable receipt before the worker maps and ingests it. Over REST the request body is the payload itself, such as `{"users":[…],"activities":[…]}`, and `live` is the query parameter `?live=true`.',
  input: PushSourceData,
  output: InboundReceipt,
  annotations: WRITE('Push source data', true),
  write: true,
  cli: 'ocmgr sources push',
  route: 'POST /v1/sources/{id}/push',
  handler: async (ctx, input) => {
    const { receipt, capped } = await intakeRetry()(() =>
      ctx.run(async (tx) => {
        const receipt = await pushSourceData(tx, input, ctx.actor);
        const capped = (await readUsageLimit(tx, ctx.billingMode ?? 'off'))?.state === 'capped';
        return { receipt, capped };
      }),
    );
    if (capped) return { ...receipt, usage_state: 'capped' as const };
    await ctx.enqueueInbound?.(receipt.inbound_event_id).catch(() => undefined);
    return receipt;
  },
});

export const run_backfill = defineTool({
  name: 'run_backfill',
  privacy: TOOL_PRIVACY.run_backfill,
  title: 'Run backfill',
  description:
    'Queue bounded resumable pages for a connection. Returns no_worker with a terminal command when no worker is live; never imports inline.',
  input: BackfillRequest,
  output: BackfillSubmission,
  annotations: { ...WRITE('Run backfill', false), openWorldHint: true },
  write: true,
  cli: 'ocmgr ingest',
  route: 'POST /v1/connections/{id}/backfill',
  handler: async (ctx, input) => {
    await validateBackfill(ctx.run, input, connectorForConnection);
    if (input.dryRun) {
      if (!ctx.previewBackfill)
        throw new RequestRefusedError('CONFIG', 'Backfill preview runtime is unavailable.');
      return ctx.previewBackfill(input);
    }
    return ctx.enqueueBackfill === undefined ? NO_BACKFILL_WORKER : ctx.enqueueBackfill(input);
  },
});

export const verify_connection = defineTool({
  name: 'verify_connection',
  privacy: TOOL_PRIVACY.verify_connection,
  title: 'Verify connection',
  description:
    'Check stored credentials and provider reachability; record the result for setup status.',
  input: VerifyConnectionInput,
  output: VerifyConnectionOutput,
  annotations: { ...WRITE('Verify connection', true), openWorldHint: true },
  write: true,
  cli: 'ocmgr connection verify',
  route: 'POST /v1/connections/{id}/verify',
  handler: (ctx, input) => verifyConnection(ctx.run, input.id, setupRuntime(ctx)),
});

export const verify_connections = defineTool({
  name: 'verify_connections',
  privacy: TOOL_PRIVACY.verify_connections,
  title: 'Verify all connections',
  description:
    'Verify every configured source in sequence, recording each result and continuing after individual failures. Internal provenance connections are excluded.',
  input: z.strictObject({
    dryRun: z
      .boolean()
      .optional()
      .describe('Probe without recording verification results or refreshing credentials.'),
  }),
  output: VerifyConnectionsResult,
  annotations: { ...WRITE('Verify all connections', true), openWorldHint: true },
  write: true,
  cli: 'ocmgr connection verify-all',
  route: 'POST /v1/connections/verify',
  handler: (ctx, input) =>
    verifyConnections(ctx.run, setupRuntime(ctx), { dryRun: input.dryRun === true }),
});

export const create_connection = defineTool({
  name: 'create_connection',
  privacy: TOOL_PRIVACY.create_connection,
  title: 'Create a source connection',
  description:
    'Create a connection with validated config and optional vault-encrypted credentials. For CSV uploads set config.browserUpload:true and config.columns to the reviewed propose_csv_mapping columns. Returns credential names only. An owner authorizes OAuth sources through connect_connection.',
  input: CreateConnectionInput,
  output: CreateConnectionOutput,
  annotations: WRITE('Create a source connection', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr connection create',
  route: 'POST /v1/connections',
  handler: async (ctx, input) => {
    requireConnectionAdmin(ctx);
    // A kind nobody registered is the caller's to fix (USAGE, with the kinds
    // there are), as `ocmgr connection create --kind` refuses it — not the
    // CONFIG/500 `UnknownConnectorError` means for a stored row.
    const connector = lookupConnector(input.kind);
    if (!connector)
      throw new RequestRefusedError(
        'USAGE',
        `unknown connector kind ${input.kind}`,
        `Known kinds: ${CONNECTOR_KINDS.join(', ')}. \`list_connectors\` describes each.`,
      );
    // Enrichment connections are immediately eligible for member lookups;
    // unlike a sink or gateway they need no separately guarded destination.
    if (connector.source === 'enrichment' && ctx.agentChannel)
      await ctx.run((tx) => assertAgentConnectionWrite(tx));
    return prepareConnectionCreate(
      {
        agentChannel: ctx.agentChannel === true,
        kind: input.kind,
        config: input.config,
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.credentials === undefined ? {} : { credentials: input.credentials }),
        actor: ctx.actor,
      },
      connector,
      ctx,
    ).then((prepared) => ctx.run((tx) => createConnection(tx, prepared, connector)));
  },
});

export const connect_connection = defineTool({
  name: 'connect_connection',
  privacy: TOOL_PRIVACY.connect_connection,
  title: 'Authorize a source connection',
  description:
    'Return the browser URL a workspace owner opens to authorize their own provider OAuth app. Relay what_to_say and poll connection verify. Tokens are stored in the vault and never returned.',
  input: ConnectConnectionInput,
  output: ConnectConnectionOutput,
  annotations: WRITE('Authorize a source connection', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr connection connect',
  route: 'POST /v1/connections/{id}/connect',
  handler: async (ctx, input) => {
    requireConnectionAdmin(ctx);
    const row = await ctx.run((tx) => connectionForRouting(tx, input.id));
    if (!row) throw new ConnectionNotFoundError(input.id);
    const connector = connectorForConnection(row);
    if (!connector) throw new UnknownConnectorError(row.id, row.kind);
    if (!ctx.publicUrl)
      throw new RequestRefusedError(
        'CONFIG',
        'The instance has no public authorization address. Ask its operator to configure the public URL before connecting an OAuth source.',
      );
    const credentials = await ctx.run((tx) => readCredentials(tx, input.id));
    return bindBrowserConnectStep(
      ctx,
      connectionHumanStep(
        input.id,
        connector,
        ctx.publicUrl,
        row.config,
        input.scopes,
        credentials,
      ),
    );
  },
});

export const prepare_connection_webhook = defineTool({
  name: 'prepare_connection_webhook',
  privacy: TOOL_PRIVACY.prepare_connection_webhook,
  title: 'Prepare source webhook URL',
  description:
    'Return the source webhook URL. With a configured Hookdeck API key, provision an authenticated gateway and retries, then return its generated custom-domain URL. Admin only; existing provider settings must be updated separately. Dry run makes no external changes. rotateDeliveryToken replaces only an existing gateway delivery credential, without exposing it; treat the old one as revoked only on deliveryTokenRotation complete, and retry preparation when it is pending.',
  input: ConnectionWebhookInput,
  output: ConnectionWebhookOutput,
  annotations: { ...WRITE('Prepare source webhook URL', false), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr connection webhook',
  route: 'POST /v1/connections/{id}/webhook',
  handler: async (ctx, input) => {
    requireConnectionAdmin(ctx);
    if (!ctx.webhook)
      throw new RequestRefusedError('CONFIG', 'Webhook setup runtime is unavailable.');
    const result = await ctx.webhook(
      input.id,
      input.dryRun,
      input.rotateDeliveryToken,
      input.finishPendingRotationOnly,
    );
    // The hint is authored for every surface; the web page shows it as written.
    return ctx.surface === 'mcp' || ctx.surface === 'rest'
      ? { ...result, hint: guidanceText(result.hint, ctx.surface) }
      : result;
  },
});

export const get_connection = defineTool({
  name: 'get_connection',
  privacy: TOOL_PRIVACY.get_connection,
  title: 'Read source connection settings',
  description:
    'Read one connection config, credential names and OAuth scope/expiry/status. Admin only because configuration can name private channels. Never returns tokens or client secrets.',
  input: GetConnectionInput,
  output: GetConnectionOutput,
  annotations: READ('Read source connection settings'),
  write: false,
  adminOnly: true,
  cli: 'ocmgr connection show',
  route: 'GET /v1/connections/{id}',
  handler: (ctx, input) => {
    requireConnectionAdmin(ctx);
    return ctx.run((tx) =>
      connectionSummary(tx, input.id, connectorForConnection, {
        descriptor: connectionHealthDescriptor,
        setup: setupRuntime(ctx),
      }),
    );
  },
});

export const update_connection = defineTool({
  name: 'update_connection',
  privacy: TOOL_PRIVACY.update_connection,
  title: 'Change a connection’s settings',
  description:
    'For CSV, config.browserUpload enables uploads and config.columns accepts the reviewed propose_csv_mapping columns. Change the settings of a connection that already exists — the workspace id a Slack connection is pinned to, the channels it reads, whether it reads history at all. The config you send is merged into the stored one, so send only what you are changing; pass replace to store it whole instead. The connector’s own schema validates the result, so a setting it will choke on at ingest time is refused here instead. Admin scope is required because endpoints determine where stored credentials are sent. Optional credentials merge into the encrypted vault record; a null value removes that stored input without changing other credentials or ingestion history. Removing a stored input may restore its environment fallback; it does not revoke the token at the provider. Responses return names only. A token inside config is refused. This is how you act on `connection verify`’s hints, which name this tool and its arguments.',
  input: UpdateConnectionInput,
  output: UpdateConnectionOutput,
  annotations: WRITE('Change a connection’s settings', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr connection update',
  route: 'PATCH /v1/connections/{id}',
  handler: async (ctx, input) => {
    requireConnectionAdmin(ctx);
    if (ctx.agentChannel) await ctx.run((tx) => assertAgentConnectionWrite(tx, input.id));
    return prepareConnectionUpdate(
      ctx.run,
      {
        agentChannel: ctx.agentChannel === true,
        connectionId: input.id,
        ...(input.status === undefined ? {} : { status: input.status }),
        config: input.config,
        ...(input.credentials === undefined ? {} : { credentials: input.credentials }),
        ...(input.expectedConfig === undefined ? {} : { expectedConfig: input.expectedConfig }),
        ...(input.replace !== undefined ? { replace: input.replace } : {}),
        connectorFor: connectorForConnection,
        actor: ctx.actor,
      },
      ctx,
    ).then((prepared) => ctx.run((tx) => updateConnection(tx, prepared)));
  },
});

export const list_connections = defineTool({
  name: 'list_connections',
  privacy: TOOL_PRIVACY.list_connections,
  title: 'List the sources',
  description:
    'The connections feeding this workspace, with what a health check needs: server-derived health and its suggested fix, seven-day run and failure counts, verified-email matching share, last success/event and account counts. Matching includes staff accounts and returns no email addresses. Neither the config nor the credentials are returned — a config can carry a private channel list, and this is the read a dashboard makes on every page load. Use get_connection (admin) to read the settings and update_connection to change them.',
  input: ListConnectionsInput,
  output: ListConnectionsOutput,
  annotations: READ('List the sources'),
  write: false,
  cli: 'ocmgr connection list',
  route: 'GET /v1/connections',
  handler: (ctx) =>
    ctx.run(async (tx) => ({
      connections: await listConnections(tx, connectionHealthDescriptor, {
        setup: setupRuntime(ctx),
      }),
    })),
});

export const get_connection_stats = defineTool({
  name: 'get_connection_stats',
  privacy: TOOL_PRIVACY.get_connection_stats,
  title: 'Read connection community statistics',
  description:
    'Community accounts, cross-connection linked share, review pairs involving either side, and contributions in the last 30 days. Excludes team. Returns counts only, no configuration, credentials, addresses or message text.',
  input: ConnectionStatsInput,
  output: ConnectionStatsOutput,
  annotations: READ('Read connection community statistics'),
  write: false,
  cli: 'ocmgr connection stats',
  route: 'GET /v1/connections/{id}/stats',
  handler: (ctx, input) =>
    ctx.run((tx) => getConnectionStats(tx, input, connectionHealthDescriptor)),
});

export const list_connection_runs = defineTool({
  name: 'list_connection_runs',
  privacy: TOOL_PRIVACY.list_connection_runs,
  title: 'List connection runs',
  description:
    'Newest first run history with explicit continuation pages folded into walks and webhooks grouped by UTC day. Includes the latest successful presence receipt; its duration and per-push counts are unavailable. Only recorded counters and safe failure summaries, never stored diagnostics, credentials or payloads. Cursors bind to the workspace and connection.',
  input: ConnectionRunsInput,
  output: ConnectionRunsOutput,
  annotations: READ('List connection runs'),
  write: false,
  cli: 'ocmgr connection runs',
  route: 'GET /v1/connections/{id}/runs',
  handler: (ctx, input) => ctx.run((tx) => listConnectionRuns(tx, input)),
});

export const import_csv_batch = defineTool({
  name: 'import_csv_batch',
  privacy: TOOL_PRIVACY.import_csv_batch,
  title: 'Import a CSV upload batch',
  description:
    'Map up to 1,000 rows of an uploaded CSV through a browser-upload CSV source’s columns plan and durably queue them for import. For a hosted workspace, which cannot put a file in the server’s import directory. Send every batch of one file with the same file name and observation time; retry a batch with the same batch ID.',
  input: CsvUploadBatch,
  output: CsvUploadReceipt,
  annotations: WRITE('Import CSV upload batch', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr csv import',
  route: 'POST /v1/connections/{id}/csv-upload',
  handler: async (ctx, input) => {
    requireConnectionAdmin(ctx);
    const receipt = await ctx.run((tx) =>
      importCsvBatch(tx, input, ctx.actor, mapCsvUpload, ctx.importRoot),
    );
    if (!input.dry_run && receipt.inbound_event_id)
      await ctx.enqueueInbound?.(receipt.inbound_event_id).catch(() => undefined);
    return receipt;
  },
});

export const import_slack_export_batch = defineTool({
  name: 'import_slack_export_batch',
  privacy: TOOL_PRIVACY.import_slack_export_batch,
  title: 'Import a Slack export batch',
  description:
    'Parse up to 1,000 Slack export user or public-channel message records and durably queue metadata-only history. Message text is discarded before storage. Retry with the same batch ID and observation time.',
  input: SlackExportBatch,
  output: InboundReceipt,
  annotations: WRITE('Import Slack export batch', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr slack-export import',
  route: 'POST /v1/connections/{id}/slack-export',
  handler: async (ctx, input) => {
    requireConnectionAdmin(ctx);
    const receipt = await ctx.run((tx) => importSlackExportBatch(tx, input, ctx.actor));
    await ctx.enqueueInbound?.(receipt.inbound_event_id).catch(() => undefined);
    return receipt;
  },
});

export const propose_csv_mapping = defineTool({
  name: 'propose_csv_mapping',
  privacy: TOOL_PRIVACY.propose_csv_mapping,
  title: 'Suggest CSV column mapping',
  description:
    'Preview the same header mapping as the browser Suggested mapping, with optional sample rows. Returns editable columns for create_connection or update_connection config, confidence and the mapping vocabulary. Does not save or import anything.',
  input: CsvMappingRequest,
  output: CsvMappingProposal,
  annotations: READ('Suggest CSV column mapping'),
  write: false,
  cli: 'ocmgr csv propose',
  route: 'POST /v1/csv/propose',
  handler: async (_ctx, input) => proposeCsvMapping(input),
});

export const github_redeliver_failed = defineTool({
  name: 'github_redeliver_failed',
  title: 'Redeliver failed GitHub hooks',
  description:
    'Recover failed GitHub App hook deliveries for this connection, within the last 24 hours. At most 50 requests and five pages. Skips received GUIDs and durable redelivery intents. Dry-run lists counts without requesting deliveries or recording claims. Admin scope required.',
  privacy: TOOL_PRIVACY.github_redeliver_failed,
  input: GitHubRedeliverInput,
  output: GitHubRedeliverOutput,
  annotations: { ...WRITE('Redeliver failed GitHub hooks', true), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr connection github-redeliver',
  route: 'POST /v1/connections/{id}/github-redeliver',
  handler: (ctx, input) => {
    requireConnectionAdmin(ctx);
    return githubRedeliverFailed(ctx.run, input, ctx.actor);
  },
});
