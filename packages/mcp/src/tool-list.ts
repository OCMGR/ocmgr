import { normalizeObjectSchema } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { isExpectedFields } from '@ocmgr/core';
import { grants } from '@ocmgr/db';
import { z } from 'zod';
import { TOOL_UI } from './chart-app.js';
import { callableInExplore } from './explore/discovery.js';
import { type AnyToolDefinition, TOOLS } from './tools.js';

export const McpToolsEnvironment = z.object({
  OCMGR_MCP_TOOLS: z.enum(['full', 'act']).optional(),
});
export type ToolListMode = 'compact' | 'full' | 'act';
/** Absence selects compact; explicit values select another profile. */
export function parseToolListMode(value: string | undefined): ToolListMode {
  if (value === undefined) return 'compact';
  if (value === 'full' || value === 'act') return value;
  throw new Error('MCP tools must be full, act or omitted for the compact default');
}

/**
 * Thirteen reads: identity lookup, member history and outcomes; Events context/ownership; setup progress,
 * configured sources, available connector kinds and workspace health/counts;
 * get_metric and run_report; and list_my_workspaces, because a client (Claude
 * Data, Claude.ai) treats a tool absent from tools/list as absent, whatever the
 * instructions say about calling it. run_report is how a chart reaches the user
 * as Datum renders it: an MCP Apps view, or a PNG image block.
 * list_my_workspaces answers "what about my other workspace?" with that
 * workspace's own MCP address, since a connection reads one workspace only.
 * Keep write/admin schemas discrete for confirmation and audit.
 */
export const ESSENTIAL_READS: readonly string[] = Object.freeze([
  'search_members',
  'get_member',
  'list_member_timeline',
  'list_outcomes',
  'get_event_context',
  'list_event_subscriptions',
  'get_setup_status',
  'list_connections',
  'list_connectors',
  'workspace_stats',
  'get_metric',
  'run_report',
  'list_my_workspaces',
]);
export function listedInMode(tool: AnyToolDefinition, mode: ToolListMode): boolean {
  // Operator diagnostics stay callable by name and visible in full discovery only.
  if (mode !== 'full' && ['get_db_statements', 'reset_db_statements'].includes(tool.name))
    return false;
  return (
    mode === 'full' ||
    tool.name === 'explore' ||
    tool.name === 'act' ||
    // Every connection can report a problem, so every listing shows how.
    tool.name === 'submit_feedback' ||
    (mode === 'compact' && (!!tool.write || !!tool.adminOnly)) ||
    ESSENTIAL_READS.includes(tool.name)
  );
}

/** Discovery metadata only: handlers and the HTTP scope pre-check still authorize calls. */
export function hostedToolScope(tool: AnyToolDefinition): 'read' | 'write' | 'admin' {
  return tool.adminOnly ? 'admin' : tool.write ? 'write' : 'read';
}

export function listedForScopes(tool: AnyToolDefinition, scopes: readonly string[]): boolean {
  // Match the HTTP own-subscription exception, including admin-only live consent.
  if (tool.name === 'list_event_subscriptions') return grants(scopes, 'read');
  // No hosted token may mint an API key, even with admin scope.
  return (
    tool.name !== 'create_api_key' &&
    tool.name !== 'set_sso_provider' &&
    tool.name !== 'create_scim_connection' &&
    tool.name !== 'rotate_scim_token' &&
    tool.name !== 'rotate_enterprise_client_secret' &&
    scopes.includes(hostedToolScope(tool)) &&
    scopes.includes(tool.write ? 'write' : 'read')
  );
}

/**
 * True when a pattern uses only syntax that every common regex engine reads.
 * ChatGPT appears to refuse the whole tool list over one pattern it cannot
 * compile, and its engine is not documented. `\p{…}`, `\u{…}`, lookarounds, named
 * groups and inline flags each fail in at least one common engine.
 */
export function portablePattern(pattern: string): boolean {
  const rest = pattern.replace(
    /\\(?:[dDsSwWbBnrtfv]|x[\da-fA-F]{2}|u[\da-fA-F]{4}|[^a-zA-Z\d])/g,
    '',
  );
  return !/\\|\(\?(?!:)/.test(rest);
}

/** Say a pattern clients may not compile in words. The Zod schema still enforces it. */
function portableSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(portableSchema);
  if (node === null || typeof node !== 'object') return node;
  const copy = Object.fromEntries(
    Object.entries(node).map(([key, value]) => [key, portableSchema(value)]),
  );
  // A property that happens to be named "pattern" holds a schema, not a string.
  if (typeof copy.pattern !== 'string' || portablePattern(copy.pattern)) return copy;
  const { pattern, ...rest } = copy;
  const rule = `Must match the JavaScript pattern /${pattern}/u.`;
  return { ...rest, description: rest.description ? `${rest.description} ${rule}` : rule };
}

function objectJsonSchema(schema: AnyToolDefinition['input'], direction: 'input' | 'output') {
  return portableSchema(rawJsonSchema(schema, direction));
}

function rawJsonSchema(schema: AnyToolDefinition['input'], direction: 'input' | 'output') {
  const object = normalizeObjectSchema(schema);
  if (object) return toJsonSchemaCompat(object, { strictUnions: true, pipeStrategy: direction });
  // MCP requires an object root; a union of object variants still has one.
  // Keep the alternatives intact rather than flattening protocol-specific fields.
  if (
    schema instanceof z.ZodDiscriminatedUnion &&
    schema.options.every((option) => normalizeObjectSchema(option))
  ) {
    return {
      ...toJsonSchemaCompat(schema, { strictUnions: true, pipeStrategy: direction }),
      type: 'object',
    };
  }
  throw new Error('MCP tool schemas must be objects');
}

function listedInput(input: AnyToolDefinition['input'], mode: ToolListMode) {
  const schema = objectJsonSchema(input, 'input') as Tool['inputSchema'];
  // Change only this discovery copy. submit_feedback also has an expected
  // field, but it describes what the caller thought would happen.
  if (
    mode === 'compact' &&
    input instanceof z.ZodObject &&
    isExpectedFields(input.shape.expected) &&
    schema.properties
  ) {
    schema.properties.expected = {
      type: 'object',
      description:
        'Optional. Current values of the fields you are changing; the edit is refused if one has changed.',
    };
  }
  return schema;
}

/** Use the same converter and options as McpServer's tools/list handler. */
export function toolList(
  scopes?: readonly string[],
  mode: ToolListMode = 'compact',
  chartView = true,
): { tools: Tool[] } {
  return {
    tools: TOOLS.filter(
      (tool) => (scopes === undefined || listedForScopes(tool, scopes)) && listedInMode(tool, mode),
    ).map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: listedInput(tool.input, mode),
      annotations: tool.annotations,
      ...(chartView && TOOL_UI[tool.name]
        ? { _meta: { ui: { resourceUri: TOOL_UI[tool.name] } } }
        : {}),
      // registerTool defaults to no task support in the SDK.
      execution: { taskSupport: 'forbidden' },
      ...(mode === 'full'
        ? {
            outputSchema: objectJsonSchema(tool.output, 'output') as NonNullable<
              Tool['outputSchema']
            >,
          }
        : {}),
    })),
  };
}

export function compactDiscoveryInstructions(scopes?: readonly string[]): string {
  const unlisted = TOOLS.filter(
    (tool) =>
      tool.annotations.readOnlyHint &&
      !tool.adminOnly &&
      !listedInMode(tool, 'compact') &&
      (scopes === undefined || listedForScopes(tool, scopes)),
  );
  return `Compact tools/list is the default: explore, thirteen essential reads, submit_feedback, and permitted write/admin tools. Output schemas are available through explore's ocmgr.help(name) or ?tools=full (OCMGR_MCP_TOOLS=full for stdio). Results still include structuredContent and JSON text; the server validates outputs. Unlisted reads remain directly callable by name. Check callableInExplore on search results and annotations in ocmgr.help(name) before calling. Use explore with ocmgr.search(query), ocmgr.help(name), and ocmgr.call(name,args) for these reads: ${
    unlisted
      .filter(callableInExplore)
      .map((t) => t.name)
      .join(', ') || 'none'
  }.\nThese unlisted reads are outside the sandbox allowlist; discover with ocmgr.search and ocmgr.help, then call directly: ${
    unlisted
      .filter((t) => !callableInExplore(t))
      .map((t) => t.name)
      .join(', ') || 'none'
  }.\nFor charts: show the user Datum's own render with run_report. Reuse a report from list_reports, or save one with create_report (SQL from describe_analytics, get_metric or run_query, plus a Vega-Lite spec), then call run_report. Clients that support MCP Apps display the chart under the call; do not redraw it or explain how it was drawn. Other clients receive the PNG in the same result. Draw a chart yourself only without write access to save a report, styled with chart_style or run_report's vega config, not client defaults. Exclude team unless asked and never chart personal data.\nFor the full scope-allowed list use ?tools=full on the hosted URL or OCMGR_MCP_TOOLS=full for stdio. No permission changes.\nIf a Datum tool fails, confuses you or is missing something you need, report it with submit_feedback and tell the user the submission id.`;
}

export function actDiscoveryInstructions(): string {
  return "This connection uses the act profile for agent workflows: explore, thirteen essential reads, submit_feedback, and act when write access is enabled. Use explore with ocmgr.search, ocmgr.help and ocmgr.call for reads. Use act for vendor calls through registered gateway servers: write the data into the script, inspect dry_run, then submit the returned plan_hash with the same code when review is required. Use a normal connection (omit ?tools=act or unset OCMGR_MCP_TOOLS), REST or the CLI for administration. All permitted tools remain callable by name; scope-withheld calls remain FORBIDDEN. Output schemas are available through explore's ocmgr.help(name) or ?tools=full (OCMGR_MCP_TOOLS=full for stdio). Results still include structuredContent and JSON text; the server validates outputs.";
}

export function hostedDiscoveryInstructions(scopes: readonly string[]): string {
  const withheld = TOOLS.filter((tool) => !listedForScopes(tool, scopes));
  const groups = (['read', 'write', 'admin'] as const).map((scope) => {
    const names = withheld
      .filter(
        (tool) =>
          tool.name !== 'create_api_key' &&
          tool.name !== 'set_sso_provider' &&
          tool.name !== 'create_scim_connection' &&
          tool.name !== 'rotate_scim_token' &&
          tool.name !== 'rotate_enterprise_client_secret' &&
          hostedToolScope(tool) === scope,
      )
      .map((tool) => tool.name);
    return `${scope} scope unlocks ${names.length} withheld tool${names.length === 1 ? '' : 's'}: ${names.join(', ') || 'none'}.`;
  });
  return `Hosted tools/list shows only tools allowed by your live scopes (${scopes.join(', ') || 'none'}). ${withheld.length} tool${withheld.length === 1 ? '' : 's'} withheld; these exist but are not permitted here. Writes also require write scope. Input-specific admin checks still apply to listed tools.\n${groups.join('\n')}\n5 tools are unavailable to all hosted scopes: create_api_key, set_sso_provider, create_scim_connection, rotate_scim_token, rotate_enterprise_client_secret. add_enterprise_client accepts only private_key_jwt over hosted MCP. Ask a workspace owner to use Settings → API keys for a key or Settings → Security for SSO. Direct calls retain their permission refusals, never a tool-not-found error merely because a tool was withheld. Reconnect after changing access to refresh these instructions.`;
}
