import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TenantDb } from '@ocmgr/db';
import { configureEgress } from '@ocmgr/egress';
import { createOutpostClient } from '@ocmgr/events';
import { expect, it, vi } from 'vitest';
import { type RunningServer, startServer } from '../src/server.js';

const nativeRequest = globalThis.Request;

/** `/healthz?deep=1` from the real Node server, whose start replaces the global `Request`. */
async function deepCheck(answer: number | 'refuse connections') {
  configureEgress('allow');
  const paths: (string | undefined)[] = [];
  const outpost = createServer((req, res) => {
    paths.push(req.url);
    res.writeHead(Number(answer), { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        status: answer === 200 ? 'healthy' : 'failed',
        timestamp: new Date().toISOString(),
        workers: {},
      }),
    );
  });
  outpost.listen(0, '127.0.0.1');
  await once(outpost, 'listening');
  const { port } = outpost.address() as AddressInfo;
  const stop = async () => {
    outpost.closeAllConnections();
    outpost.close();
    await once(outpost, 'close');
  };
  if (answer === 'refuse connections') await stop();
  const requestLog = vi.fn();
  let server: RunningServer | undefined;
  try {
    server = await startServer({
      db: { keyResolution: async () => {} } as unknown as TenantDb,
      port: 0,
      eventsClient: () =>
        createOutpostClient({ url: `http://127.0.0.1:${port}`, apiKey: 'SECRET-MARKER' }),
      requestLog,
    });
    expect(globalThis.Request).not.toBe(nativeRequest);
    const response = await fetch(`${server.url}/healthz?deep=1`);
    expect(response.status).toBe(200);
    const { outpost: reported } = (await response.json()) as { outpost: unknown };
    const logged = requestLog.mock.calls.filter(([message]) => message.includes('outpost'));
    return { paths, reported, logged, port };
  } finally {
    await server?.close();
    if (answer !== 'refuse connections') await stop();
  }
}

it('reports a healthy delivery service as healthy', async () => {
  const { paths, reported, logged } = await deepCheck(200);
  expect(reported).toEqual({ ok: true });
  expect(paths).toEqual(['/api/v1/healthz']);
  expect(logged).toEqual([]);
});

it.each([
  [503, 'InternalServerError'],
  ['refuse connections', 'ECONNREFUSED'],
] as const)('reports and logs a real failure once: %s', async (answer, error) => {
  const { reported, logged, port } = await deepCheck(answer);
  expect(reported).toMatchObject({ ok: false });
  expect(logged).toEqual([
    [
      'healthz outpost failing',
      { req_id: expect.any(String), error: expect.stringContaining(error) },
    ],
  ]);
  expect(JSON.stringify([reported, logged])).not.toMatch(new RegExp(`SECRET-MARKER|${port}`));
});
