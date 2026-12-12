/**
 * One admitted operator origin for one call site.
 *
 * Under deny the events client may reach exactly the origin `OUTPOST_URL`
 * named at boot — scheme, host and port — and nothing else private; redirects
 * from it stay refused; and the admission belongs to that call site, so a
 * tenant path handed the very same origin is still refused.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  admittedOrigin,
  assertPublicDestination,
  configureEgress,
  egressFetch,
  isAdmitted,
  policyFetch,
} from '../src/index.js';

let admitted: Server;
let other: Server;
let origin: string;
let otherOrigin: string;
const hits: string[] = [];

async function listen(handler: Parameters<typeof createServer>[1]): Promise<[Server, string]> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return [server, `http://127.0.0.1:${(server.address() as AddressInfo).port}`];
}

beforeAll(async () => {
  [other, otherOrigin] = await listen((req, res) => {
    hits.push(`other ${req.url}`);
    res.end('second private host');
  });
  [admitted, origin] = await listen((req, res) => {
    hits.push(`admitted ${req.url}`);
    if (req.url === '/redirect') {
      res.writeHead(302, { location: `${otherOrigin}/after-redirect` });
      res.end();
      return;
    }
    res.end('delivery service');
  });
});
afterAll(async () => {
  await new Promise((r) => admitted.close(r));
  await new Promise((r) => other.close(r));
});
afterEach(() => {
  configureEgress('allow');
  hits.length = 0;
});

it('admits exactly the configured origin for the events site under deny', async () => {
  configureEgress('deny', { admit: { events: `${origin}/some/path` } });
  expect(admittedOrigin('events')).toBe(origin);
  const events = egressFetch('deny', globalThis.fetch, { site: 'events' });
  const response = await events(`${origin}/api/v1/healthz`);
  expect(await response.text()).toBe('delivery service');
  expect(hits).toEqual(['admitted /api/v1/healthz']);
});

it('refuses a second private host, another port and another scheme on the same site', async () => {
  configureEgress('deny', { admit: { events: origin } });
  const native = vi.fn(globalThis.fetch);
  const events = egressFetch('deny', native, { site: 'events' });
  for (const url of [
    `${otherOrigin}/`,
    'http://10.0.0.5:3333/',
    'http://[fdaa::3]:3333/',
    origin.replace('http:', 'https:'),
    origin.replace('127.0.0.1', 'localhost'),
  ])
    await expect(events(url), url).rejects.toThrow('denied');
  expect(native).not.toHaveBeenCalled();
  expect(hits).toEqual([]);
});

it('refuses a redirect from the admitted origin to a private host', async () => {
  configureEgress('deny', { admit: { events: origin } });
  const events = egressFetch('deny', globalThis.fetch, { site: 'events' });
  await expect(events(`${origin}/redirect`)).rejects.toThrow();
  expect(hits).toEqual(['admitted /redirect']);
});

it('never lets a tenant path use the admission, even for the identical origin', async () => {
  configureEgress('deny', { admit: { events: origin } });
  expect(isAdmitted(origin, undefined)).toBe(false);
  await expect(assertPublicDestination(origin)).rejects.toThrow('denied');
  await expect(policyFetch(`${origin}/`)).rejects.toThrow('denied');
  await expect(egressFetch('deny', globalThis.fetch)(`${origin}/`)).rejects.toThrow('denied');
  expect(hits).toEqual([]);
});

it('replaces the whole configuration on every call, withdrawing an earlier admission', async () => {
  configureEgress('deny', { admit: { events: origin } });
  configureEgress('deny');
  expect(admittedOrigin('events')).toBeUndefined();
  await expect(egressFetch('deny', globalThis.fetch, { site: 'events' })(origin)).rejects.toThrow(
    'denied',
  );
});

it('admits only HTTP(S) origins and leaves the previous configuration on a bad one', () => {
  configureEgress('deny', { admit: { events: origin } });
  expect(() => configureEgress('allow', { admit: { events: 'amqp://rabbitmq:5672' } })).toThrow(
    'HTTP(S)',
  );
  expect(admittedOrigin('events')).toBe(origin);
});
