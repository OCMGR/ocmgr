import { WORKSPACE_PERSON_HINT } from '@ocmgr/core';
/**
 * Building the MCP server from the tool list.
 *
 * One place decides three cross-cutting things, so no individual tool has to
 * remember them:
 *
 * - **Write gating.** A write tool with writes disabled returns a tool error
 *   naming the environment variable, not a protocol error and not a silent
 *   no-op. In compact/full stdio the tool stays listed, because "you may not do this here" and "this
 *   does not exist" are different facts and an agent should be able to tell
 *   them apart.
 * - **Errors are results.** An engine error becomes `isError: true` with the
 *   message and, where the engine offers one, its hint. A tool call that fails
 *   should teach the caller how to make it succeed. Every error text starts
 *   with the same code the CLI prints and REST returns (`CONFLICT: …`,
 *   `NOT_FOUND: …`, `FORBIDDEN: …`, `INTERNAL: …`), so an agent can tell
 *   "retrying will not help" from "file a report" without parsing prose.
 * - **Both content shapes.** Every result carries `structuredContent` (which the
 *   output schema validates) and a JSON text block, so clients that do not read
 *   structured content yet still show the answer.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { type CallToolResult, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { auditErasureRefusal, classifyError, isDryRunArgs, pgError } from '@ocmgr/engine';
import { invokeTool } from './agent-privacy.js';
import {
  CHART_APP_HTML,
  CHART_APP_MIME_TYPE,
  CHART_APP_URI,
  CHART_META_KEY,
  CHART_SHOWN_NOTE,
  presentReportChart,
  supportsChartApp,
} from './chart-app.js';
import { ToolAccessError, type ToolContext, ToolLimitError } from './context.js';
import { type HostedEventsOptions, registerEventsProtocol } from './events-protocol.js';
import { guidanceText } from './guidance.js';
import { SETUP_PROMPT_ARGS, setupPromptText } from './prompts.js';
import { publicError, renderErrorMessage } from './public-error.js';
import { DOC_RESOURCES, HOSTED_DOC_RESOURCES, readDoc, resolveDocsDir } from './resources.js';
import {
  actDiscoveryInstructions,
  compactDiscoveryInstructions,
  hostedDiscoveryInstructions,
  type ToolListMode,
  toolList,
} from './tool-list.js';
import { type AnyToolDefinition, TOOLS } from './tools.js';
import { WORKFLOW_PROMPTS, workflowPromptText } from './workflow-prompts.js';

/** The product name clients show for this server; code identifiers stay `ocmgr`. */
export const SERVER_NAME = 'datum';
export const SERVER_TITLE = 'Datum';

/**
 * What the server tells a client it is for. Clients show this to the model
 * before any tool is called, so it explains the privacy constraints and the
 * consequences of writes.
 */
export const SERVER_INSTRUCTIONS = `Datum is a community identity graph: the same person's Slack, GitHub, Discourse and CSV accounts joined into one member, with the evidence for every join kept.

Use search_members, get_member and list_activity to explore the community. Use get_review_queue and explain_link to understand identity matches. Activity history includes metadata and thread titles, without message bodies.

For masked addresses, call get_member with fields:["emails_masked"] and read emailsMasked. The review queue masks addresses by default. Full addresses require write access and an explicit request using get_member with fields:["emails"] or get_review_queue with unmask:"emails". Workspace privacy settings still apply. Reveals are audited once per actor, member and surface per 15 minutes. export_members requires write access and records a member count for each non-empty export.

Writes require write access on the hosted token or API key, or OCMGR_MCP_WRITE=1 locally. Removing a link can undo a merge. Observations added by add_identity_fragment stay in the history. Check destructiveHint before acting. The admin tool redact_member permanently erases personal data. Preview first and get explicit owner approval. To confirm, use the returned memberId as member_id and preview.scopeVersion as scope_version. Supply confirm:true and a non-personal reason.

Act runs reviewable scripts with gateway calls in the parent and redacted results in the guest. It requires write access. Use dry_run and plan_hash to review and enforce a plan. Default limits are 25 gateway calls, 100 distinct members and 60 seconds.

When you are asked to tidy a graph, read explain_link before proposing anything, and prefer showing a person the review item over deciding it yourself.`;

function errorResult(message: string, hint?: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: hint === undefined ? message : `${message}\n\nHint: ${hint}` }],
  };
}

function hintOf(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'hint' in err) {
    const hint = (err as { hint?: unknown }).hint;
    if (typeof hint === 'string') return hint;
  }
  return undefined;
}

/**
 * The code, message and hint a failed tool call reports: `classifyError`'s,
 * the one classifier the CLI's exit codes and REST's statuses come from, so an
 * erased member, a standing "not the same" and a taken name all read `CONFLICT`
 * here exactly as they exit 6 at a terminal. `ToolAccessError`
 * lives in this package rather than the engine, so it is read first.
 */
export function renderError(err: unknown): { code: string; message: string; hint?: string } {
  if (err instanceof ToolAccessError || err instanceof ToolLimitError) {
    const hint = hintOf(err);
    return { code: err.code, message: err.message, ...(hint !== undefined ? { hint } : {}) };
  }
  const classified = classifyError(err);
  // A driver hint can quote the same stored value as the rejected row.
  const hint = /^(22|23)/.test(pgError(err)?.code ?? '')
    ? classified.hint
    : (hintOf(err) ?? classified.hint);
  return {
    code: classified.code,
    message: renderErrorMessage(classified, (text) => guidanceText(text, 'mcp')),
    ...(hint !== undefined ? { hint: guidanceText(hint, 'mcp') } : {}),
  };
}

function register(
  server: McpServer,
  ctx: ToolContext,
  tool: AnyToolDefinition,
  disclosure: ErrorDisclosure,
  onToolFailure: McpServerOptions['onToolFailure'],
): void {
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description,
      inputSchema: tool.input,
      outputSchema: tool.output,
      annotations: tool.annotations,
    },
    async (args: unknown): Promise<CallToolResult> => {
      // Stdio has no person, regardless of its write switch. Keep the actionable
      // ownership refusal ahead of the ordinary read-only-server message.
      if (tool.name === 'create_workspace' && !ctx.createWorkspace)
        return errorResult(
          'FORBIDDEN: Workspace creation requires a person.',
          WORKSPACE_PERSON_HINT,
        );
      if (tool.write && !ctx.writeEnabled) {
        return errorResult(
          `FORBIDDEN: ${tool.name} is a write tool and this server is running read-only.`,
          'Start it with OCMGR_MCP_WRITE=1 to allow writes (hosted deployments use scoped tokens). Nothing was written.',
        );
      }
      try {
        // A long-lived stdio server reads privacy once per report call. Both
        // output projection and its optional image use that same decision.
        const callCtx =
          tool.name === 'run_report' && ctx.agentChannel && !ctx.agentPrivacy
            ? { ...ctx, agentPrivacy: {} }
            : ctx;
        const result = (await invokeTool(tool, callCtx, args)) as Record<string, unknown>;
        const rendersImage = tool.name === 'run_report' || tool.name === 'get_tracked_link_qr';
        const isImage = rendersImage && result.format === 'png' && typeof result.data === 'string';
        const structuredContent = { ...result };
        if (isImage) delete structuredContent.data;
        const chart =
          tool.name === 'run_report'
            ? await presentReportChart(
                callCtx,
                result,
                args as Parameters<typeof presentReportChart>[2],
                supportsChartApp(server.server.getClientCapabilities()),
              ).catch(() => undefined)
            : undefined;
        const image = isImage ? (result.data as string) : chart?.png;
        const chartShown =
          tool.name === 'run_report' &&
          (image ||
            chart?.svg ||
            (result.format === 'svg' &&
              typeof result.data === 'string' &&
              supportsChartApp(server.server.getClientCapabilities()) !== false));
        return {
          structuredContent,
          ...(chart?.svg ? { _meta: { [CHART_META_KEY]: { svg: chart.svg } } } : {}),
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                structuredContent,
                null,
                ['explore', 'act'].includes(tool.name) ? undefined : 2,
              ),
            },
            ...(image ? [{ type: 'image' as const, data: image, mimeType: 'image/png' }] : []),
            ...(rendersImage &&
            structuredContent.format === 'svg' &&
            typeof structuredContent.data === 'string'
              ? [{ type: 'text' as const, text: structuredContent.data }]
              : []),
            ...(chartShown ? [{ type: 'text' as const, text: CHART_SHOWN_NOTE }] : []),
          ],
        };
      } catch (err) {
        await auditErasureRefusal(ctx.run, err, {
          actor: ctx.actor,
          surface: 'mcp',
          path: tool.name,
          dryRun: isDryRunArgs(args),
        });
        const failure = disclosure === 'local' ? renderError(err) : publicError(err);
        try {
          onToolFailure?.(tool.name, err);
        } catch {
          // A logging hook must never replace the tool's own answer.
        }
        return errorResult(`${failure.code}: ${failure.message}`, failure.hint);
      }
    },
  );
}

/**
 * How much of a failure a tool result may carry.
 *
 * `public` (the default, and what the hosted endpoint uses) never returns a
 * driver's or provider's own words: an unclassified error is a generic
 * INTERNAL. `local` is `ocmgr mcp` over stdio — the operator's own process,
 * started at their own terminal against their own DATABASE_URL — which gets the
 * same full classification the CLI prints.
 */
export type ErrorDisclosure = 'public' | 'local';

export interface McpServerOptions {
  agentPrivacy?: 'standard' | 'masked' | 'pseudonymous';
  toolListMode?: ToolListMode;
  /** The running build's version, as `/healthz` and `ocmgr --version` report it. */
  version?: string;
  /** Authenticated workspace name, resolved through its tenant transaction. */
  workspaceName?: string;
  /** Effective live scopes, already intersected with role/consent. Absent on stdio. */
  hostedScopes?: readonly string[];
  hostedEvents?: HostedEventsOptions;
  /** Override the docs directory the `ocmgr://docs/*` resources read from. */
  docsDir?: string;
  errorDisclosure?: ErrorDisclosure;
  /**
   * Told about every tool failure after it is classified, so a hosted server
   * can log a bug it will not describe to the caller. Receives the raw error:
   * log it through `failureSummary`, never its message.
   */
  onToolFailure?(tool: string, error: unknown): void;
}

/** An MCP server bound to one workspace through `ctx`. */
export function createMcpServer(ctx: ToolContext, options: McpServerOptions = {}): McpServer {
  const hosted = options.hostedScopes !== undefined;
  // A hosted client cannot consume a path on this server. Oversized results
  // stop at the inline cap instead of leaving a spool file behind.
  if (hosted) ctx = { ...ctx, hosted: true, retainExportFile: false };
  const mode = options.toolListMode ?? 'compact';
  const serverInfo = {
    name: SERVER_NAME,
    title: SERVER_TITLE,
    version: options.version ?? '0.0.0',
  };
  const instructions = [
    SERVER_INSTRUCTIONS,
    ...(options.agentPrivacy === 'masked'
      ? [
          'Agent privacy is masked: whole addresses are never returned to agents here; emails_masked is available. Requests for emails or unmask are refused, and so are exports, CSV and rendered reports, and creating or retargeting destinations and sinks.',
        ]
      : []),
    ...(options.agentPrivacy === 'pseudonymous'
      ? [
          'Agent privacy is pseudonymous: people carry memberRef: "{{datum:<member id>}}", memberLabel: "Member xxxx" and memberResolvable: [...] beside their other keys. Names, handles, addresses, account labels and small-organisation names are withheld. Personal contact.name/contact.handle/contact.search conditions, member text search and name sorting are refused. DM destination labels are withheld. Refer to people by memberLabel in prose and pass member ids to tools. memberResolvable lists fields a future resolving gateway could fill, never values. Exports, CSV and rendered reports, and creating or retargeting destinations and sinks, are refused here. Edge-resolving actions (send_member_card, send_to_sink, routing DMs, send_member_to_agent) take a member_id and work unchanged. This is pseudonymisation, not anonymisation.',
        ]
      : []),
    ...(hosted || options.workspaceName !== undefined
      ? [
          `Connected workspace: ${JSON.stringify(options.workspaceName ?? ctx.workspaceId)} (id: ${ctx.workspaceId}). Use get_workspace_settings for its name, id, MCP URL and settings. This connection reads and writes this workspace only; for another workspace, call list_my_workspaces and give the user that workspace's mcpUrl to add as its own connector.`,
        ]
      : []),
    ...(mode === 'compact' ? [compactDiscoveryInstructions(options.hostedScopes)] : []),
    ...(mode === 'act' ? [actDiscoveryInstructions()] : []),
    ...(options.hostedScopes === undefined
      ? []
      : [
          `Your own granted scopes: ${options.hostedScopes.join(', ') || 'none'}.`,
          hostedDiscoveryInstructions(options.hostedScopes),
        ]),
  ].join('\n\n');
  const server = new McpServer(serverInfo, {
    // GHSA-46jr-4wx8-v453: byte limits alone do not bound schema validation.
    // Hosted calls count nested array elements and object keys before Zod;
    // local stdio retains the operator's existing bulk-input behaviour.
    ...(options.hostedScopes === undefined ? {} : { maxToolInputElements: 10_000 }),
    instructions,
  });
  for (const tool of TOOLS)
    register(server, ctx, tool, options.errorDisclosure ?? 'public', options.onToolFailure);

  // Keep every call handler registered: withholding a schema must not turn a
  // known, forbidden capability into an unknown tool. Override only discovery.
  // The SDK's default full listing drops discriminated union input schemas.
  // Use our object-root JSON Schema projection in every discovery mode.
  const scopes = options.hostedScopes;
  server.server.setRequestHandler(ListToolsRequestSchema, () => {
    const listed = toolList(
      scopes,
      mode,
      supportsChartApp(server.server.getClientCapabilities()) !== false,
    );
    // Stdio has named write switches rather than scopes. Its lean profile
    // advertises act only when that switch permits it.
    if (mode === 'act' && !ctx.writeEnabled)
      listed.tools = listed.tools.filter((tool) => tool.name !== 'act');
    return listed;
  });

  const docsDir = resolveDocsDir(options.docsDir ?? ctx.docsDir);
  for (const doc of hosted ? HOSTED_DOC_RESOURCES : DOC_RESOURCES) {
    server.registerResource(
      doc.name,
      doc.uri,
      { title: doc.title, description: doc.description, mimeType: 'text/markdown' },
      (uri) => ({
        contents: [{ uri: uri.href, mimeType: 'text/markdown', text: readDoc(doc, docsDir) }],
      }),
    );
  }

  server.registerResource(
    'datum_chart',
    CHART_APP_URI,
    {
      title: 'Datum chart',
      description:
        "Shows run_report's chart as Datum renders it, in clients that support MCP Apps.",
      mimeType: CHART_APP_MIME_TYPE,
    },
    (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: CHART_APP_MIME_TYPE,
          text: CHART_APP_HTML,
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    }),
  );

  if (!hosted)
    server.registerPrompt(
      'setup_ocmgr',
      {
        title: 'Set Datum up',
        description:
          'Install and configure a Datum instance for a community end to end: database, workspace, connections (stopping for the vendor clicks a human has to do), first ingest, matching, and a report of what was found.',
        argsSchema: SETUP_PROMPT_ARGS,
      },
      (args) => ({
        messages: [
          {
            role: 'user',
            content: { type: 'text', text: setupPromptText(args.community, args.sources) },
          },
        ],
      }),
    );

  for (const prompt of WORKFLOW_PROMPTS) {
    server.registerPrompt(
      prompt.name,
      {
        title: prompt.title,
        description: prompt.description,
        argsSchema: prompt.argsSchema,
      },
      (args: Record<string, string | undefined>) => ({
        messages: [
          {
            role: 'user' as const,
            content: { type: 'text' as const, text: workflowPromptText(prompt.name, args) },
          },
        ],
      }),
    );
  }

  if (options.hostedEvents)
    registerEventsProtocol(server, options.hostedEvents, {
      instructions,
      serverInfo,
    });
  return server;
}
