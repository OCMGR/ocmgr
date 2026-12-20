import { readFileSync } from 'node:fs';
import type { RequestListener } from 'node:http';
import { createServer } from 'node:https';
import { join } from 'node:path';
import type { ApiHarness } from '../harness.js';

const hosts = { Hermes: '/webhooks/mcp-', OpenClaw: '/plugins/mcp-events/callback/' };
type Host = keyof typeof hosts;
function host(path: string) {
  return (Object.keys(hosts) as Host[]).find((k) => path.startsWith(hosts[k]));
}

// Terminate local TLS without changing the signed bytes or teaching either
// host to trust unsigned events. Replay captures stay in memory only.
export function bridge(h: ApiHarness, dir: string) {
  const tls = {
    key: readFileSync(join(dir, 'key.pem')),
    cert: readFileSync(join(dir, 'leaf.pem')),
  };
  const subs: Partial<Record<Host, string>> = {};
  const replay = new Map<Host, () => Promise<Response>>();
  const offline = new Set<Host>();
  const reports: string[] = [];
  const reporting = { refuse: false, refused: 0 };
  const callback: RequestListener = async (req, res) => {
    const path = req.url ?? '';
    const name = host(path);
    if (!name || req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers))
        if ((k.startsWith('webhook-') || k === 'content-type') && typeof v === 'string')
          headers.set(k, v);
      const forward = () =>
        fetch(`http://127.0.0.1:${name === 'Hermes' ? 19897 : 19896}${path}`, {
          method: 'POST',
          headers,
          body,
          redirect: 'error',
        });
      const event = JSON.parse(body).type !== 'verification';
      if (event && offline.delete(name)) {
        res.writeHead(503).end();
        return;
      }
      const r = await forward();
      if (event && r.ok) replay.set(name, forward);
      res
        .writeHead(r.status, {
          'content-type': r.headers.get('content-type') ?? 'application/json',
        })
        .end(await r.text());
    } catch {
      res.writeHead(503).end();
    }
  };
  const makeProxy = () => createServer(tls, callback);
  const api = createServer(tls, async (req, res) => {
    try {
      const path = req.url ?? '';
      if (
        req.headers.authorization !== `Bearer ${h.token}` ||
        ![`/mcp/${h.workspaceId}`, '/v1/workflow-runs'].includes(path)
      ) {
        res.writeHead(401).end();
        return;
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      if (path === '/v1/workflow-runs' && reporting.refuse) {
        reporting.refused++;
        res.writeHead(403).end();
        return;
      }
      const msg = body ? JSON.parse(body) : {};
      const delivery = msg.method === 'events/subscribe' ? msg.params.delivery : null;
      let name: Host | undefined;
      if (delivery) {
        // OpenClaw requires a public-looking callback origin. Route both
        // subscriptions to this test server before verification or delivery.
        const { pathname } = new URL(delivery.url);
        name = host(pathname);
        if (!name) throw Error('Unexpected callback');
        delivery.url = `https://host.docker.internal:19894${pathname}`;
        body = JSON.stringify(msg);
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers))
        if (
          typeof v === 'string' &&
          !['host', 'connection', 'content-length', 'accept-encoding'].includes(k)
        )
          headers.set(k, v);
      const r = await h.request(path, {
        method: req.method ?? 'POST',
        headers,
        token: null,
        origin: null,
        ...(body ? { body } : {}),
      });
      const text = await r.text();
      if (name && r.ok) {
        const id = JSON.parse(text).result?.id;
        if (id) subs[name] = id;
      }
      if (path === '/v1/workflow-runs' && r.ok) {
        // Lose the first acknowledgement *after* Datum commits the update.
        reports.push(body);
        if (reports.length === 1) {
          res.writeHead(503).end();
          return;
        }
      }
      res.writeHead(r.status, Object.fromEntries(r.headers)).end(text);
    } catch {
      res.writeHead(500).end();
    }
  });
  return { api, makeProxy, subs, offline, reports, replay, reporting };
}
