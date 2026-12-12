/** ChatGPT's MCP Events profile. Keep draft protocol changes confined here. */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpError, type ServerCapabilities } from '@modelcontextprotocol/sdk/types.js';
import {
  type EventsClient,
  McpEventError,
  type McpEventPrincipal,
  mcpEventCatalogue,
  mcpSubscriptions,
  mcpWorkspaceVolumes,
  type TenantRunner,
} from '@ocmgr/events';
import { z } from 'zod';

export interface HostedEventsOptions {
  run: TenantRunner;
  workspaceId: string;
  principal: McpEventPrincipal;
  client: EventsClient | null;
  publicUrl?: string;
}

export interface DiscoverIdentity {
  /** The same text `initialize` returns; a 2026-07-28 client may never call it. */
  instructions?: string;
  serverInfo: { name: string; title?: string; version: string };
}

// Outpost gap: it delivers webhooks but does not implement MCP discovery or requests.
export function registerEventsProtocol(
  server: McpServer,
  options: HostedEventsOptions,
  identity: DiscoverIdentity = { serverInfo: { name: 'datum', title: 'Datum', version: '0.1.0' } },
) {
  const enabled = options.client?.upsertMcpDestination !== undefined;
  if (enabled) server.server.registerCapabilities({ events: {} } as ServerCapabilities);
  const request = (method: string) =>
    z.object({ method: z.literal(method), params: z.unknown().optional() });
  // 2026-07-28's DiscoverResult: supportedVersions, capabilities, instructions,
  // with identity in `_meta` (the body `serverInfo` supports ChatGPT Events
  // draft clients). Cache hints are added by hostedProtocolResponse
  // with every other cacheable result.
  server.server.setRequestHandler(request('server/discover'), async () => ({
    resultType: 'complete',
    supportedVersions: ['2026-07-28'],
    serverInfo: identity.serverInfo,
    capabilities: { tools: {}, resources: {}, prompts: {}, ...(enabled ? { events: {} } : {}) },
    ...(identity.instructions ? { instructions: identity.instructions } : {}),
    _meta: { 'io.modelcontextprotocol/serverInfo': identity.serverInfo },
  }));
  if (!enabled || !options.client) return;
  const subscriptions = mcpSubscriptions({ ...options, client: options.client });
  const call = async (method: string, fn: () => Promise<object>) => {
    try {
      return await fn();
    } catch (err) {
      logEventsFailure(method, err);
      if (err instanceof McpEventError) throw new McpError(err.code, err.message, err.data);
      throw new McpError(-32603, 'The event subscription could not be processed');
    }
  };
  server.server.setRequestHandler(request('events/list'), async ({ params }) => {
    const parsed = z
      .object({ cursor: z.string().optional(), _meta: z.unknown().optional() })
      .strict()
      .safeParse(params ?? {});
    if (!parsed.success || parsed.data.cursor)
      throw new McpError(-32602, 'Invalid catalogue cursor');
    // The wire shape is exactly the draft's event descriptor. OCMGR's own
    // additions (recommended, this workspace's 7-day volume) travel in `_meta`,
    // MCP's extension slot, so a strict client never sees unknown fields; the
    // same values stay top-level on OCMGR's own `list_event_triggers` tool.
    const catalogue = mcpEventCatalogue(
      await mcpWorkspaceVolumes(options.run, options.workspaceId),
    );
    return {
      events: catalogue.map(
        ({ label, recommended, eventsLast7Days, highVolume, ...descriptor }) => ({
          ...descriptor,
          _meta: {
            'io.ocmgr/label': label,
            'io.ocmgr/recommended': recommended,
            'io.ocmgr/eventsLast7Days': eventsLast7Days,
            'io.ocmgr/highVolume': highVolume,
          },
        }),
      ),
      nextCursor: null,
    };
  });
  server.server.setRequestHandler(request('events/subscribe'), ({ params }) =>
    call('events/subscribe', () => subscriptions.subscribe(params)),
  );
  server.server.setRequestHandler(request('events/unsubscribe'), ({ params }) =>
    call('events/unsubscribe', () => subscriptions.unsubscribe(params)),
  );
}

/** SDK 1.x uses the stateful protocol. The hosted bridge accepts the stateless
 * 2026-07-28 revision while retaining the SDK's tool/resource/prompt handlers
 * and authenticated request context. Local stdio uses the SDK protocol. */
export function hostedProtocolRequest(request: Request): Request {
  if (request.headers.get('mcp-protocol-version') !== '2026-07-28') return request;
  const headers = new Headers(request.headers);
  headers.set('mcp-protocol-version', '2025-11-25');
  // The authorization guard already consumed the body; the transport receives
  // parsedBody separately. Cloning a consumed Request would throw.
  return new Request(request.url, { method: request.method, headers, signal: request.signal });
}
/**
 * 2026-07-28 results that MUST carry caching hints (`CacheableResult`). Without
 * `ttlMs` and `cacheScope` a strict client refuses the result, even if its
 * 2025-11-25 `initialize` path accepts the same tools.
 */
export const CACHEABLE_METHODS: ReadonlySet<string> = new Set([
  'server/discover',
  'tools/list',
  'prompts/list',
  'resources/list',
  'resources/templates/list',
  'resources/read',
]);

export async function hostedProtocolResponse(
  request: Request,
  response: Response,
  method?: string,
): Promise<Response> {
  if (
    request.headers.get('mcp-protocol-version') !== '2026-07-28' ||
    !response.headers.get('content-type')?.includes('application/json')
  )
    return response;
  const body = (await response.json()) as { result?: Record<string, unknown> };
  if (body.result) {
    body.result.resultType = 'complete';
    if (method !== undefined && CACHEABLE_METHODS.has(method)) {
      // Immediately stale, and only for this caller: tools/list follows the
      // caller's live scopes on every request, so no other authorization
      // context may reuse it and nothing should be served from a stale copy.
      body.result.ttlMs ??= 0;
      body.result.cacheScope ??= 'private';
    }
  }
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  return new Response(JSON.stringify(body), { status: response.status, headers });
}

/**
 * One line per failed events/* call, so an operator can see why a client's
 * subscription did not take: the JSON-RPC code, the draft's failure `reason`
 * when there is one, and for an unexpected error its class and code. Never the
 * params, the callback URL, the secret or an error message (which can echo
 * them).
 */
export function logEventsFailure(method: string, err: unknown): void {
  const data =
    err instanceof McpEventError ? (err.data as Record<string, unknown> | undefined) : undefined;
  const line = {
    event: 'mcp.events.failed',
    method,
    code: err instanceof McpEventError ? err.code : -32603,
    // For the opaque -32603 only: OCMGR's own fixed text naming the failing
    // step. Other codes' messages can carry request values, so they never log.
    ...(err instanceof McpEventError && err.code === -32603 ? { message: err.message } : {}),
    ...(err instanceof McpEventError && err.diagnostic ? { cause: err.diagnostic } : {}),
    ...(typeof data?.reason === 'string' ? { reason: data.reason } : {}),
    ...(err instanceof McpEventError
      ? {}
      : {
          errorClass: err instanceof Error ? err.constructor.name : typeof err,
          ...(typeof (err as { code?: unknown })?.code === 'string'
            ? { errorCode: (err as { code: string }).code }
            : {}),
        }),
  };
  process.stderr.write(`${JSON.stringify(line)}\n`);
}
