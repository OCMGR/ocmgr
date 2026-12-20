/** A real HTTP contract double; no database or Docker required. */
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { TOPICS } from '../src/catalogue.js';
import { MCP_TOPICS } from '../src/mcp-catalogue.js';
import { SIGNAL_TOPICS } from '../src/outpost.js';

export async function fakeDeliveryServer() {
  const tenants = new Map<string, Map<string, Record<string, unknown>>>();
  const events = new Map<string, Record<string, unknown>>();
  const attempts: Record<string, unknown>[] = [];
  const calls: { method: string; path: string }[] = [];
  let stall: ((path: string, url: URL) => boolean) | undefined;
  let failure = 0;
  let attemptFailure = 0;
  let retryFailure: { status: number; message: string } | undefined;
  /** Fail everything but the health check, which still answers. */
  let apiFailure = 0;
  /** Answer an unknown tenant with a plain-text 404, as a proxy's page would. */
  let plainNotFound = false;
  let mergeHeaders = false;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname.replace('/api/v1', '');
    calls.push({ method: req.method ?? '', path });
    if (stall?.(path, url)) return; // A slow log store; socket stays open until cancellation.
    const send = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (failure) return send({ message: 'Outpost leaked credential SECRET-MARKER' }, failure);
    if (path === '/healthz')
      return send({ status: 'healthy', timestamp: new Date().toISOString(), workers: {} });
    if (apiFailure) return send({ message: 'Outpost leaked credential SECRET-MARKER' }, apiFailure);
    if (req.headers.authorization !== 'Bearer test-key') return send({}, 401);
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    if (path === '/healthz')
      return send({ status: 'healthy', timestamp: new Date().toISOString(), workers: {} });
    if (path === '/destination-types')
      return send([
        {
          type: 'webhook',
          label: 'Webhook',
          config_fields: [
            { key: 'url', label: 'URL', type: 'text', required: true },
            {
              key: 'custom_headers',
              label: 'Custom headers',
              type: 'key_value_map',
              required: false,
              sensitive: true,
            },
          ],
          credential_fields: mergeHeaders
            ? [{ key: 'custom_headers', type: 'key_value_map', required: false, sensitive: true }]
            : [],
        },
        {
          type: 'rabbitmq',
          label: 'RabbitMQ',
          config_fields: [
            {
              key: 'server_url',
              label: 'Server URL',
              type: 'text',
              required: true,
              sensitive: true,
            },
            { key: 'exchange', label: 'Exchange', type: 'text', required: false },
          ],
          credential_fields: [
            { key: 'username', type: 'text', required: true },
            { key: 'password', type: 'text', required: true, sensitive: true },
          ],
        },
        {
          // A queue transport the delivery egress boundary does not cover.
          type: 'aws_sqs',
          label: 'Amazon SQS',
          config_fields: [{ key: 'queue_url', label: 'Queue URL', type: 'text', required: true }],
          credential_fields: [
            { key: 'key', type: 'text', required: true },
            { key: 'secret', type: 'text', required: true, sensitive: true },
          ],
        },
      ]);
    if (path === '/publish') {
      if (![...TOPICS, ...MCP_TOPICS, ...SIGNAL_TOPICS].includes(body.topic)) return send({}, 400);
      const duplicate = events.has(body.id);
      if (!duplicate) {
        events.set(body.id, body);
        for (const d of tenants.get(body.tenant_id)?.values() ?? []) {
          if (
            (!body.destination_id || body.destination_id === d.id) &&
            !d.disabled_at &&
            (d.topics === '*' || (d.topics as string[]).includes(body.topic))
          ) {
            attempts.unshift({
              id: randomUUID(),
              tenant_id: body.tenant_id,
              event_id: body.id,
              destination_id: d.id,
              status: 'success',
              code: '200',
              time: new Date().toISOString(),
              attempt_number: 1,
            });
          }
        }
      }
      return send({ id: body.id, duplicate, destination_ids: [] }, 202);
    }
    if (path === '/retry') {
      if (retryFailure) return send(retryFailure, retryFailure.status);
      const event = events.get(body.event_id);
      if (!event) return send({}, 404);
      attempts.unshift({
        id: body.id ?? randomUUID(),
        tenant_id: event.tenant_id,
        event_id: body.event_id,
        destination_id: body.destination_id,
        status: 'success',
        code: '200',
        time: new Date().toISOString(),
        manual: true,
      });
      return send({ success: true }, 202);
    }
    if (path.startsWith('/events/')) {
      const event = events.get(path.split('/')[2] ?? '');
      return event?.tenant_id === url.searchParams.get('tenant_id') ? send(event) : send({}, 404);
    }
    if (path === '/metrics/attempts') {
      if (attemptFailure) return send({ message: 'Unavailable' }, attemptFailure);
      const start = Date.parse(url.searchParams.get('time[start]') ?? '');
      const end = Date.parse(url.searchParams.get('time[end]') ?? '');
      const rows = new Map<
        string,
        {
          time_bucket: string;
          dimensions: Record<string, string>;
          metrics: { count: number };
        }
      >();
      for (const attempt of attempts) {
        const at = Date.parse(String(attempt.time));
        if (
          attempt.tenant_id !== url.searchParams.get('filters[tenant_id]') ||
          at < start ||
          at >= end
        )
          continue;
        const day = new Date(at).toISOString().slice(0, 10);
        const dimensions = {
          destination_id: String(attempt.destination_id),
          status: String(attempt.status),
          code: String(attempt.code ?? ''),
        };
        const key = JSON.stringify([day, dimensions]);
        const row = rows.get(key) ?? {
          time_bucket: `${day}T00:00:00Z`,
          dimensions,
          metrics: { count: 0 },
        };
        row.metrics.count++;
        rows.set(key, row);
      }
      return send({
        data: [...rows.values()],
        metadata: { truncated: false, row_count: rows.size, row_limit: 100000, granularity: '1d' },
      });
    }
    if (path === '/attempts') {
      if (attemptFailure) return send({ message: 'Unavailable' }, attemptFailure);
      if (url.searchParams.get('next') === 'invalid')
        return send({ status: 400, message: 'invalid cursor SECRET-MARKER' }, 400);
      const filtered = attempts.filter(
        (a) =>
          a.tenant_id === url.searchParams.get('tenant_id') &&
          (!url.searchParams.has('time[gte]') ||
            Date.parse(String(a.time)) >= Date.parse(url.searchParams.get('time[gte]') ?? '')) &&
          ['destination_id', 'event_id', 'status'].every(
            (k) => !url.searchParams.has(k) || a[k] === url.searchParams.get(k),
          ),
      );
      return send({
        models: filtered.slice(
          url.searchParams.has('next') ? 20 : 0,
          url.searchParams.has('next') ? 40 : 20,
        ),
        pagination: {
          next: filtered.length > 20 && !url.searchParams.has('next') ? 'page2' : null,
        },
      });
    }
    if (path.startsWith('/attempts/')) {
      const a = attempts.find(
        (a) => a.id === path.split('/')[2] && a.tenant_id === url.searchParams.get('tenant_id'),
      );
      return a ? send({ ...a, response_data: { body: 'SECRET-MARKER' } }) : send({}, 404);
    }
    const [, , ws, resource, id, action] = path.split('/');
    if (!ws) return send({}, 404);
    if (!resource && req.method === 'DELETE') {
      tenants.delete(ws);
      return send({ success: true });
    }
    if (!resource && req.method === 'PUT') {
      if (!tenants.has(ws)) tenants.set(ws, new Map());
      return send({ id: ws, created_at: new Date().toISOString() });
    }
    if (!tenants.has(ws)) {
      if (!plainNotFound) return send({}, 404);
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('404 page not found');
    }
    if (resource === 'portal') return send({ redirect_url: 'https://portal.test/signed' });
    if (resource === 'token') return send({ token: 'test-token' });
    const destinations = tenants.get(ws) as Map<string, Record<string, unknown>>;
    if (resource !== 'destinations') return send({}, 404);
    if (!id && req.method === 'GET') return send([...destinations.values()]);
    if (!id && req.method === 'POST') {
      const d = {
        ...body,
        id: body.id ?? randomUUID(),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        disabled_at: null,
        credentials:
          body.type === 'webhook'
            ? { secret: randomBytes(24).toString('base64') }
            : (body.credentials ?? {}),
      };
      destinations.set(d.id, d);
      return send(d, 201);
    }
    const d = destinations.get(id ?? '');
    if (!d) return send({}, 404);
    if (action === 'enable' || action === 'disable')
      d.disabled_at = action === 'enable' ? null : new Date().toISOString();
    if (req.method === 'PATCH') {
      if (body.topics) d.topics = body.topics;
      if (body.metadata) {
        const merged: Record<string, string> = { ...((d.metadata as object) ?? {}) };
        for (const [k, v] of Object.entries(body.metadata as Record<string, string | null>))
          if (v === null) delete merged[k];
          else merged[k] = v;
        d.metadata = merged;
      }
      if (body.config) d.config = { ...(d.config as object), ...body.config };
      if (body.credentials?.rotate_secret)
        d.credentials = { secret: randomBytes(24).toString('base64') };
      else if (body.credentials)
        d.credentials = { ...(d.credentials as object), ...body.credentials };
    }
    if (req.method === 'DELETE') {
      destinations.delete(id ?? '');
      return send({ success: true });
    }
    return send(d);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    stallReads(predicate?: (path: string, url: URL) => boolean) {
      stall = predicate;
    },
    failRetry(status: number, message: string) {
      retryFailure = { status, message };
    },
    url: `http://127.0.0.1:${address.port}`,
    calls,
    attempts,
    tenants,
    useWebhookHeaderMerging() {
      mergeHeaders = true;
    },
    failAttempts: (status: number) => {
      attemptFailure = status;
    },
    fail: (status: number) => {
      failure = status;
    },
    failApi: (status: number) => {
      apiFailure = status;
    },
    plainNotFound: (on: boolean) => {
      plainNotFound = on;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
