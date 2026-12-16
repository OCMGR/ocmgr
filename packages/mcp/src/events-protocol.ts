/** Hosted MCP Events. ChatGPT uses the earlier webhook draft on both protocol revisions. */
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

const EVENTS_EXTENSION = 'io.modelcontextprotocol/events';
const VERSION = '2026-07-28';
const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const EXTENSION_ERRORS = new Map([
  [-32011, -32023], // NotFound
  [-32012, -32024], // Forbidden
  [-32013, -32025], // ResourceExhausted
  [-32014, -32026], // Unsupported
  [-32015, -32027], // CallbackEndpointError
]);

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

// The catalogue repeats the payload on every event. Advertise the field types
// here and keep exact validation in McpEventData and the full tool schema.
// Saved filters are recursive. No part of the subscription input is simplified.
function discoveryPayloadSchema(source: unknown) {
  const schema = fields(source);
  const properties = Object.fromEntries(
    Object.entries(fields(schema.properties)).map(([name, value]) => {
      const field = fields(value);
      if (name === 'segment_filter' || name === 'organisation_set_filter')
        return [name, { type: ['object', 'null'] }];
      if (name === 'counts')
        return [name, { type: 'object', additionalProperties: { type: 'integer', minimum: 0 } }];
      if (field.type === 'array') {
        const items = fields(field.items);
        if (items.type)
          return [name, { type: 'array', items: { type: items.type, format: items.format } }];
      }
      if (field.type === 'boolean') return [name, { type: 'boolean' }];
      if (field.type === 'string') return [name, { type: 'string', format: field.format }];
      return [name, value];
    }),
  );
  return {
    type: 'object',
    properties,
    required: schema.required,
    additionalProperties: schema.additionalProperties,
  };
}

function declaresEventsExtension(capabilities: Record<string, unknown>) {
  return Object.hasOwn(fields(capabilities.extensions), EVENTS_EXTENSION);
}

// Stateless: select the wire format for this request only. The extension
// declaration is optional on July 28. The version header alone is ambiguous:
// ChatGPT also sends it with draft requests lacking per-request metadata.
function usesEventsExtension(params: unknown) {
  const meta = fields(fields(params)._meta);
  const capabilities = fields(meta['io.modelcontextprotocol/clientCapabilities']);
  if (declaresEventsExtension(capabilities)) return true;
  const client = fields(meta['io.modelcontextprotocol/clientInfo']).name;
  return (
    meta[VERSION_KEY] === VERSION &&
    !Object.hasOwn(capabilities, 'events') &&
    client !== 'ChatGPT' &&
    client !== 'OpenAI'
  );
}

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
    supportedVersions: [VERSION],
    serverInfo: identity.serverInfo,
    capabilities: {
      tools: {},
      resources: {},
      prompts: {},
      ...(enabled ? { events: {}, extensions: { [EVENTS_EXTENSION]: {} } } : {}),
    },
    ...(identity.instructions ? { instructions: identity.instructions } : {}),
    _meta: { 'io.modelcontextprotocol/serverInfo': identity.serverInfo },
  }));
  if (!enabled || !options.client) return;
  const subscriptions = mcpSubscriptions({ ...options, client: options.client });
  const handle = (method: string, fn: (params: unknown, extension: boolean) => Promise<object>) =>
    server.server.setRequestHandler(request(method), async ({ params }) => {
      const extension = usesEventsExtension(params);
      try {
        return await fn(params, extension);
      } catch (err) {
        if (err instanceof McpEventError) {
          const code = extension ? (EXTENSION_ERRORS.get(err.code) ?? err.code) : err.code;
          logEventsFailure(method, err, code);
          throw new McpError(code, err.message, err.data);
        }
        logEventsFailure(method, err);
        throw new McpError(-32603, 'The event subscription could not be processed');
      }
    });
  handle('events/list', async (params, extension) => {
    const parsed = z
      .object({ cursor: z.string().optional(), _meta: z.unknown().optional() })
      .strict()
      .safeParse(params ?? {});
    if (
      !parsed.success ||
      (parsed.data.cursor !== undefined && (extension || parsed.data.cursor !== ''))
    )
      throw new McpEventError(-32602, 'Invalid catalogue cursor');
    // Only list_event_triggers exposes the workspace volume fields at the top level.
    const catalogue = mcpEventCatalogue(
      await mcpWorkspaceVolumes(options.run, options.workspaceId),
    );
    return {
      events: catalogue.map(
        ({ label, recommended, eventsLast7Days, highVolume, ...descriptor }) => ({
          ...descriptor,
          payloadSchema: discoveryPayloadSchema(descriptor.payloadSchema),
          _meta: {
            'io.ocmgr/label': label,
            'io.ocmgr/recommended': recommended,
            'io.ocmgr/eventsLast7Days': eventsLast7Days,
            'io.ocmgr/highVolume': highVolume,
          },
        }),
      ),
      ...(extension ? {} : { nextCursor: null }),
    };
  });
  handle('events/subscribe', async (params, extension) => {
    if (extension && fields(params).ttlMs === 0)
      throw new McpEventError(-32602, 'ttlMs must be positive or null');
    const result = await subscriptions.subscribe(params);
    if (!extension) return result;
    const { eventsLast7Days, highVolume, ...subscription } = result;
    return {
      ...subscription,
      _meta: { 'io.ocmgr/eventsLast7Days': eventsLast7Days, 'io.ocmgr/highVolume': highVolume },
    };
  });
  handle('events/unsubscribe', (params, extension) =>
    subscriptions.unsubscribe(params, { requireExisting: extension }),
  );
  // An enabled extension with an unsupported delivery mode is distinct from
  // a server without Events (-32601). No poll or push subscription is created.
  for (const [method, value] of [
    ['events/poll', 'poll'],
    ['events/stream', 'push'],
  ] as const) {
    handle(method, async (_params, extension) => {
      if (!extension) throw new McpEventError(-32601, 'Method not found');
      throw new McpEventError(-32014, 'Only webhook delivery is supported', {
        feature: 'deliveryMode',
        value,
      });
    });
  }
}

const NAMED_METHODS = new Set([
  'tools/call',
  'prompts/get',
  'events/subscribe',
  'events/unsubscribe',
  'events/poll',
  'events/stream',
]);

// OpenClaw and Hermes send July metadata and Mcp-Method but omit Mcp-Name
// for webhook operations. Keep July result shapes (notably no null catalogue
// cursor) and stop making this exception when they explicitly opt into Events.
function allowsMissingWebhookName(method: string, meta: Record<string, unknown>) {
  if (method !== 'events/subscribe' && method !== 'events/unsubscribe') return false;
  const client = fields(meta['io.modelcontextprotocol/clientInfo']).name;
  return (
    (client === 'openclaw' || client === 'hermes-agent') &&
    !declaresEventsExtension(fields(meta['io.modelcontextprotocol/clientCapabilities']))
  );
}

function matchesName(header: string, value: unknown) {
  if (typeof value !== 'string') return false;
  if (!header.startsWith('=?base64?') || !header.endsWith('?='))
    return header === value && /^[\t -~]+$/.test(header);
  // Compare the canonical encoding so malformed Base64 cannot silently decode
  // to the expected name. The transport encodes the UTF-8 bytes.
  return header === `=?base64?${Buffer.from(value).toString('base64')}?=`;
}

/** Check mirrored HTTP fields before rewriting the version for SDK 1.x.
 * Draft requests without per-request metadata may omit routing headers, but
 * a supplied mirror must still match. Never echo header or argument values. */
export function hostedHeaderError(request: Request, body: unknown): Response | undefined {
  const { method, params, id } = fields(body);
  const input = fields(params);
  const meta = fields(input._meta);
  const version = meta[VERSION_KEY];
  const header = request.headers.get('mcp-protocol-version');
  if (typeof method !== 'string') return;
  const eventMethod = method.startsWith('events/');
  const extension = eventMethod && usesEventsExtension(input);
  if (!extension && header !== VERSION && version !== VERSION) return;
  // The draft predates the Events routing headers, including when used
  // over the July transport. Always reject conflicting values if provided.
  const requireRouting = eventMethod ? extension : version !== undefined;
  const route = request.headers.get('mcp-method');
  const name = request.headers.get('mcp-name');
  const named = NAMED_METHODS.has(method) || method === 'resources/read';
  const expected = method === 'resources/read' ? input.uri : input.name;
  if (
    (extension && version !== VERSION) ||
    (version !== undefined && header !== version) ||
    ((requireRouting || route !== null) && route !== method) ||
    (extension && method === 'events/list' && name !== null) ||
    (named &&
      (name === null
        ? requireRouting && !allowsMissingWebhookName(method, meta)
        : !matchesName(name, expected)))
  ) {
    return Response.json(
      {
        jsonrpc: '2.0',
        id: typeof id === 'string' || typeof id === 'number' ? id : null,
        error: { code: -32020, message: 'Missing or mismatched MCP routing header' },
      },
      { status: 400 },
    );
  }
}

/** SDK 1.x uses the stateful protocol. The hosted bridge accepts the stateless
 * 2026-07-28 revision while retaining the SDK's tool/resource/prompt handlers
 * and authenticated request context. Local stdio uses the SDK protocol. */
export function hostedProtocolRequest(request: Request): Request {
  if (request.headers.get('mcp-protocol-version') !== VERSION) return request;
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
    request.headers.get('mcp-protocol-version') !== VERSION ||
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
export function logEventsFailure(
  method: string,
  err: unknown,
  code = err instanceof McpEventError ? err.code : -32603,
): void {
  const data =
    err instanceof McpEventError ? (err.data as Record<string, unknown> | undefined) : undefined;
  const line = {
    event: 'mcp.events.failed',
    method,
    code,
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
