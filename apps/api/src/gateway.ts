/** ADR 0047: one stateless MCP resource per registered upstream server. */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import {
  consentGrant,
  gatewayRegistrationInResource,
  insufficientScope,
  mcpResource,
  memberRole,
  oauthScopesForRole,
  protectedResourceMetadata,
} from '@ocmgr/auth';
import { grants, isApiKeyToken, resolveApiKey, touchApiKey, withAuditAttribution } from '@ocmgr/db';
import {
  gatewayCallTool,
  gatewayErrorText,
  gatewayListTools,
  gatewayServerBySlug,
  parseGatewayPolicy,
  RequestRefusedError,
  requireGatewayConnected,
} from '@ocmgr/engine';
import { hostedProtocolRequest, hostedProtocolResponse } from '@ocmgr/mcp';
import { Hono } from 'hono';
import { DEFAULT_MAX_BODY_BYTES, parseJsonBytes, readBodyBytes } from './body.js';
import { ApiError } from './errors.js';
import {
  canonicalWorkspace,
  challenge401,
  challenge403,
  claimScopes,
  countedResponse,
  jsonRpc,
  type McpRouterOptions,
  mcpRequestLogFields,
} from './mcp.js';
import { type ApiEnv, actorFor, bearerToken, type Principal } from './principal.js';
import { anonymousBucket, rateLimitHeaders } from './rate-limit.js';
import { clientIp } from './trusted-proxy.js';

export function gatewayRouter(deps: McpRouterOptions): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();
  // As on /mcp/<workspace>, discovery is syntactic and reveals no existence.
  // The authorization server checks the registration ID before minting a resource.
  app.get('/.well-known/oauth-protected-resource/mcp/:workspace/gateway/:slug', (c) => {
    const workspaceId = canonicalWorkspace(c.req.param('workspace'));
    const slug = c.req.param('slug');
    if (!workspaceId) return c.notFound();
    const resource = `${mcpResource(deps.publicUrl, workspaceId)}/gateway/${slug}`;
    if (!gatewayRegistrationInResource(deps.publicUrl, resource)) return c.notFound();
    return c.json(
      {
        ...protectedResourceMetadata({ publicUrl: deps.publicUrl, workspaceId }),
        resource,
      },
      200,
      { 'cache-control': 'public, max-age=15' },
    );
  });
  const logs = new WeakMap<Request, Record<string, unknown>>();
  app.use('/mcp/:workspace/gateway/:slug', async (c, next) => {
    const start = Date.now();
    await next();
    const fields = logs.get(c.req.raw);
    if (fields && deps.requestLog)
      c.res = countedResponse(c.res, (bytes) =>
        deps.requestLog?.('gateway request', {
          ...fields,
          status: c.res.status,
          bytes,
          ms: Date.now() - start,
        }),
      );
  });
  app.all('/mcp/:workspace/gateway/:slug', async (c) => {
    const workspace = canonicalWorkspace(c.req.param('workspace'));
    const segment = c.req.param('slug');
    if (!workspace) return c.notFound();
    const resource = `${mcpResource(deps.publicUrl, workspace)}/gateway/${segment}`;
    const registration = gatewayRegistrationInResource(deps.publicUrl, resource);
    if (!registration && !/^[a-z0-9-]{1,40}$/.test(segment)) return c.notFound();
    if (c.req.method !== 'POST')
      return jsonRpc(405, 'This stateless gateway accepts POST only.', { Allow: 'POST' });
    const anonymous = anonymousBucket(clientIp(c));
    const charge = (bucket: string): Response | null => {
      const verdict = deps.limiter.take(bucket);
      c.set('rateLimit', verdict);
      for (const [key, value] of Object.entries(rateLimitHeaders(verdict))) c.header(key, value);
      return verdict.allowed
        ? null
        : jsonRpc(429, 'Rate limit exceeded.', rateLimitHeaders(verdict) as Record<string, string>);
    };
    let body: unknown;
    try {
      body = parseJsonBytes(await readBodyBytes(c, deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES));
    } catch (error) {
      return (
        charge(anonymous) ??
        (error instanceof ApiError
          ? jsonRpc(413, 'Request exceeds the gateway body limit.')
          : jsonRpc(400, 'Invalid JSON request.', {}, -32700))
      );
    }
    logs.set(c.req.raw, mcpRequestLogFields(body, c.req.raw));
    if (Array.isArray(body))
      return charge(anonymous) ?? jsonRpc(400, 'MCP batches are not supported.', {}, -32600);
    const method = body && typeof body === 'object' && 'method' in body ? body.method : undefined;
    const needed = method === 'tools/call' ? 'write' : method === 'tools/list' ? 'read' : null;
    const serve = async (principal: Principal, request: Request): Promise<Response> => {
      c.set('principal', principal);
      // Scope has already been checked; neither this lookup nor the policy handler is an oracle for non-admin/unauthenticated callers.
      let row: Awaited<ReturnType<typeof gatewayServerBySlug>>;
      try {
        row = await deps.db.tenant(workspace, (tx) =>
          gatewayServerBySlug(tx, registration?.slug ?? segment, registration ?? undefined),
        );
      } catch (error) {
        if (error instanceof RequestRefusedError && error.code === 'NOT_FOUND')
          return jsonRpc(404, 'Gateway server not found.');
        return jsonRpc(503, 'Gateway lookup is temporarily unavailable.');
      }
      try {
        requireGatewayConnected(row);
      } catch (error) {
        const id =
          body &&
          typeof body === 'object' &&
          'id' in body &&
          (typeof body.id === 'string' || typeof body.id === 'number')
            ? body.id
            : null;
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            error: { code: -32000, message: gatewayErrorText(error) },
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      if (needed === 'write' && deps.hostingGate) {
        const access = await deps.hostingGate.access(workspace);
        if (!access.writes)
          return jsonRpc(
            402,
            'Writing is paused because the hosted subscription has ended. Check Settings → Usage.',
          );
      }
      const server = new Server(
        { name: `Datum gateway: ${row.displayName}`, version: '1.0.0' },
        {
          capabilities: { tools: {} },
          instructions:
            'Arguments accept whole-value {{datum:<member id>.<field>}} references. Datum resolves only fields and tools allowed by workspace policy. Known values in responses become references. ' +
            (row.policy.embed
              ? 'This gateway accepts references embedded in strings.'
              : 'Embedded references are refused by this gateway policy.'),
        },
      );
      server.setRequestHandler(ListToolsRequestSchema, async (req) => {
        try {
          const allowed = parseGatewayPolicy(row.policy).tools;
          if (!allowed.length) return { tools: [] };
          const page = await gatewayListTools(deps.db, workspace, row, req.params?.cursor);
          return { ...page, tools: page.tools.filter((t) => allowed.includes(t.name)) };
        } catch (error) {
          throw new McpError(-32603, gatewayErrorText(error));
        }
      });
      server.setRequestHandler(CallToolRequestSchema, async (req) => {
        try {
          const runId = req.params._meta?.['datum.work/run_id'];
          if (
            runId !== undefined &&
            (typeof runId !== 'string' ||
              !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(runId))
          )
            throw new McpError(-32602, 'Invalid run reference.');
          return await gatewayCallTool(
            deps.db,
            workspace,
            row,
            req.params.name,
            req.params.arguments ?? {},
            actorFor(principal),
            undefined,
            runId,
          );
        } catch (error) {
          return { isError: true, content: [{ type: 'text', text: gatewayErrorText(error) }] };
        }
      });
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      try {
        await server.connect(transport);
        return await hostedProtocolResponse(
          request,
          await transport.handleRequest(hostedProtocolRequest(request), { parsedBody: body }),
          typeof method === 'string' ? method : undefined,
        );
      } finally {
        await server.close().catch(() => undefined);
      }
    };
    const presented = bearerToken(c.req.header('authorization'));
    if (presented !== null && isApiKeyToken(presented)) {
      const resolved = await resolveApiKey(deps.db, presented);
      if (!resolved.ok || resolved.key.workspaceId !== workspace)
        return (
          charge(anonymous) ?? challenge401(resource, 'API key is not valid for this workspace.')
        );
      const key = resolved.key;
      const limited = charge(key.id);
      if (limited) return limited;
      if (needed !== null && !grants(key.scopes, needed)) return challenge403(resource, needed);
      await deps.db.tenant(workspace, (tx) => touchApiKey(tx, key.id)).catch(() => undefined);
      return serve(
        {
          kind: 'api_key',
          workspaceId: workspace,
          scopes: key.scopes,
          keyId: key.id,
          keyName: key.name,
          purpose: key.purpose,
        },
        c.req.raw,
      );
    }
    if (!registration)
      return (
        charge(anonymous) ??
        jsonRpc(
          401,
          'Use a workspace API key here, or reconnect OAuth using the gateway URL shown in Settings.',
          { 'www-authenticate': 'Bearer realm="gateway"' },
        )
      );
    const auth = deps.auth;
    if (!auth || !deps.guard)
      return (
        charge(anonymous) ??
        challenge401(
          resource,
          'Send a workspace API key; this instance has no authorization server.',
        )
      );
    if (!deps.limiter.peek(anonymous).allowed) return jsonRpc(429, 'Rate limit exceeded.');
    const response = await deps.guard.protect(resource, async (request, claims) => {
      const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      if (audiences.length !== 1 || audiences[0] !== resource)
        return challenge401(resource, 'Token audience must equal this gateway resource.');
      const userId = typeof claims.sub === 'string' ? claims.sub : null;
      const clientId = typeof claims.client_id === 'string' ? claims.client_id : null;
      if (!userId || !clientId) return challenge401(resource, 'Token subject or client is absent.');
      const consent = await consentGrant(auth, { clientId, userId, resource });
      if (!consent || claims.ocmgr_grant !== consent.id)
        return challenge401(resource, 'Authorization was withdrawn; connect the agent again.');
      const role = await memberRole(auth, userId, workspace);
      const ceiling = new Set<string>(oauthScopesForRole(role));
      const scopes = claimScopes(claims).filter(
        (scope) => ceiling.has(scope) && consent.scopes.includes(scope),
      );
      const limited = charge(`user:${userId}`);
      if (limited) return limited;
      if (!scopes.length) return jsonRpc(403, 'This account has no current workspace access.');
      if (needed !== null && !scopes.includes(needed)) throw insufficientScope(needed);
      return withAuditAttribution(
        {
          client: {
            id: `oauth:${clientId}`,
            ...(consent.clientName ? { name: consent.clientName } : {}),
          },
        },
        () => serve({ kind: 'oauth', workspaceId: workspace, scopes, userId, clientId }, request),
      );
    })(c.req.raw);
    if (response.status === 401) charge(anonymous);
    return response;
  });
  return app;
}
