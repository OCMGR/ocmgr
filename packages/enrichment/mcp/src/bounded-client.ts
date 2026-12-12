import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { egressFetch, readBytesBounded } from '@ocmgr/egress';
export interface BoundedMcpOptions {
  egress?: 'allow' | 'deny';
  fetch?: typeof fetch;
  timeoutMs?: number;
  clientName?: string;
}
/** Fixed diagnostic vocabulary: never retain a provider body or exception message. */
export class BoundedMcpError extends Error {
  constructor(
    readonly kind: 'network' | 'http' | 'rate_limit' | 'invalid_response',
    readonly status?: number,
    readonly retryAfterSeconds?: number,
    readonly beforeLookup = false,
    readonly reason = kind === 'invalid_response'
      ? 'invalid or oversized upstream response'
      : kind === 'network'
        ? 'upstream network or redirect failure'
        : 'upstream request refused',
  ) {
    super(reason);
    this.name = 'BoundedMcpError';
  }
}

const SESSION_CLOSE_MS = 1000;

/** Bound bytes before the SDK parses either JSON or SSE. No redirects or retries. */
export async function withBoundedMcpClient<T>(
  config: { url: string; auth: 'none' | 'secret' | 'oauth2' | 'cimd' },
  token: string,
  options: BoundedMcpOptions,
  operation: (client: Client, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (config.auth !== 'none' && !token) throw new BoundedMcpError('http', 401);
  const endpoint = new URL(config.url);
  const abort = new AbortController();
  const timeoutMs = options.timeoutMs ?? 30000;
  const deadline = Date.now() + timeoutMs;
  const fetchUpstream = egressFetch(options.egress, options.fetch, { kind: 'enrichment' });
  let issuedSession: string | null = null;
  let headersReceived = false;
  let operationStarted = false;
  let failure: BoundedMcpError | undefined;
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, timeoutMs);
  const client = new Client({ name: options.clientName ?? 'ocmgr-enrichment', version: '1.0.0' });
  const request: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.href !== endpoint.href) throw new BoundedMcpError('invalid_response');
    // The SDK opens a background SSE stream for notifications. No enrichment
    // operation needs it, and a refusal here must not replace the call outcome.
    if (init?.method === 'GET') return new Response(null, { status: 405 });
    // Terminating the negotiated session is separate from the completed lookup.
    // Even a timed-out lookup can release its session. Ignore the response body
    // and give the DELETE its own short budget on the same egress path.
    if (init?.method === 'DELETE') {
      const response = await fetchUpstream(input, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(SESSION_CLOSE_MS),
      });
      void response.body?.cancel().catch(() => {});
      return new Response(null, { status: response.status });
    }
    let response: Response;
    try {
      response = await fetchUpstream(input, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.any([abort.signal, ...(init?.signal ? [init.signal] : [])]),
      });
    } catch {
      // The SDK sends a cancellation notification after aborting a request.
      // Its failed fetch must not replace an oversize/body-timeout outcome
      // with a refundable network failure after lookup headers arrived.
      failure ??= new BoundedMcpError(headersReceived ? 'invalid_response' : 'network');
      throw failure;
    }
    headersReceived = true;
    if (response.status >= 300) {
      // Cancellation is cleanup, not part of classifying a known refusal: a
      // stream whose cancel never settles must not erase Retry-After at timeout.
      void response.body?.cancel().catch(() => {});
      const raw = response.headers.get('retry-after');
      const seconds =
        raw && /^\d+(?:\.\d+)?$/.test(raw)
          ? Number(raw)
          : raw
            ? (Date.parse(raw) - Date.now()) / 1000
            : 60;
      failure =
        response.status === 429
          ? new BoundedMcpError(
              'rate_limit',
              429,
              Number.isFinite(seconds) ? Math.max(1, Math.min(86400, Math.ceil(seconds))) : 60,
            )
          : new BoundedMcpError('http', response.status);
      throw failure;
    }
    // A stateful server may allocate a session before its initialize body is
    // read. If that body is invalid or oversized the SDK never sees the header.
    if (!operationStarted) issuedSession ??= response.headers.get('mcp-session-id');
    if (!response.body) return response;
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (contentType === 'application/json') {
      // The SDK calls Response.json(), whose own reader retains chunks. Hand it
      // one bounded buffer, not the provider's potentially tiny fragments.
      try {
        const bytes = await readBytesBounded(response, {
          maxBytes: 1024 * 1024,
          signal: abort.signal,
        });
        return new Response(new Uint8Array(bytes), {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      } catch {
        failure = new BoundedMcpError('invalid_response');
        throw failure;
      }
    }
    // SSE remains streaming: buffering until EOF would stall a healthy open stream.
    let size = 0;
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size > 1024 * 1024) {
            failure = new BoundedMcpError('invalid_response');
            controller.error(failure);
            abort.abort();
          } else controller.enqueue(chunk);
        },
      }),
    );
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
  const requestInit: RequestInit = token ? { headers: { authorization: `Bearer ${token}` } } : {};
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: request,
    requestInit,
    reconnectionOptions: {
      maxRetries: 0,
      initialReconnectionDelay: 1000,
      maxReconnectionDelay: 1000,
      reconnectionDelayGrowFactor: 1,
    },
  });
  try {
    await client.connect(transport as Parameters<Client['connect']>[0], {
      signal: abort.signal,
      timeout: timeoutMs,
    });
    // Only the operation's response boundary governs its reservation.
    headersReceived = false;
    failure = undefined;
    operationStarted = true;
    return await operation(client, abort.signal);
  } catch (error) {
    const outcome =
      failure ??
      (error instanceof BoundedMcpError
        ? error
        : error instanceof McpError && error.code !== -32001
          ? new BoundedMcpError('http')
          : new BoundedMcpError(headersReceived ? 'invalid_response' : 'network'));
    throw new BoundedMcpError(
      outcome.kind,
      outcome.status,
      outcome.retryAfterSeconds,
      !operationStarted || outcome.beforeLookup,
      timedOut ? 'upstream deadline exceeded' : outcome.reason,
    );
  } finally {
    clearTimeout(timeout);
    abort.abort();
    await client.close().catch(() => {});
    if (transport.sessionId || issuedSession) {
      const session =
        !transport.sessionId && issuedSession
          ? new StreamableHTTPClientTransport(endpoint, {
              fetch: request,
              requestInit,
              sessionId: issuedSession,
            })
          : transport;
      const ended = session.terminateSession().catch(() => {});
      // A hung cleanup must not extend the original deadline. If it has
      // already elapsed, allow the bounded DELETE to finish in the background.
      const waitMs = Math.min(SESSION_CLOSE_MS, deadline - Date.now());
      if (waitMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          ended,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, waitMs);
          }),
        ]);
        clearTimeout(timer);
      }
    }
  }
}
