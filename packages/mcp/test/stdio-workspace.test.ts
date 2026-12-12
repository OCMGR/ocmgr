/**
 * `OCMGR_WORKSPACE` is read case-insensitively and served lower-case.
 *
 * The CLI lower-cases the same variable. Keeping an upper-case id in stdio
 * would make the events tools ask Outpost for a different tenant than
 * `ocmgr events` at the same terminal.
 */
import { createServer, type Socket } from 'node:net';
import { sql } from 'drizzle-orm';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({
  // No real pipe: the test's own stdout is not a JSON-RPC transport.
  StdioServerTransport: class {
    onclose?: () => void;
    async start() {}
    async send() {}
    async close() {
      this.onclose?.();
    }
  },
}));

const { startStdioServer } = await import('../src/stdio.js');

const UPPER = '0A1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D';
let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

it('serves the workspace the CLI would name, whatever case it was given in', async () => {
  const logged: string[] = [];
  const tenants: string[] = [];
  const running = await startStdioServer({
    // Unreachable guidance must not prevent the stdio transport from starting.
    env: { DATABASE_URL: 'postgres://nobody@127.0.0.1:1/none', OCMGR_WORKSPACE: UPPER },
    log: (m) => logged.push(m),
    createRelabel: ({ workspaceId }) => {
      tenants.push(workspaceId);
      return { relabel: async () => {}, close: async () => {} };
    },
  });
  close = running.close;
  expect(running.workspaceId).toBe(UPPER.toLowerCase());
  expect(tenants).toEqual([UPPER.toLowerCase()]);
  expect(logged.join('\n')).toContain(UPPER.toLowerCase());
});

it.each(['', 'compact', 'FULL', 'no'])(
  'refuses invalid OCMGR_MCP_TOOLS=%s before connecting',
  async (value) => {
    await expect(
      startStdioServer({ env: { OCMGR_MCP_TOOLS: value }, log: () => {} }),
    ).rejects.toThrow('OCMGR_MCP_TOOLS must be full, act or unset');
  },
);

it('bounds a database startup stall so a stdio call and shutdown can finish', async () => {
  const sockets = new Set<Socket>();
  const listener = createServer((socket) => {
    sockets.add(socket);
    // Drain startup bytes without replying, so the peer FIN is observable.
    socket.resume();
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('missing listener');
  let work: Promise<unknown> = Promise.resolve('not started');
  const startedAt = performance.now();
  const running = await startStdioServer({
    env: {
      DATABASE_URL: `postgres://test:test@127.0.0.1:${address.port}/test`,
      OCMGR_WORKSPACE: UPPER,
    },
    log: () => {},
    createRelabel: ({ db, workspaceId }) => {
      // Use the actual tenant handle given to tools, against a real socket
      // that accepts startup but never completes PostgreSQL authentication.
      work = db
        .tenant(workspaceId, (tx) => tx.execute(sql`select 1`))
        .then(
          () => 'connected',
          (error) => error,
        );
      return { relabel: async () => {}, close: async () => {} };
    },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Guidance (1.5 s) has a shorter budget than the real tool's 5 s
    // connection timeout, so a stalled database delays startup by about that.
    expect(performance.now() - startedAt).toBeLessThan(2500);
    const outcome = await Promise.race([
      work,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve('stalled'), 6500);
      }),
    ]);
    expect(outcome).toMatchObject({ message: expect.stringMatching(/timeout/i) });
    await running.close();
    await expect.poll(() => sockets.size, { timeout: 1000 }).toBe(0);
  } finally {
    clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    await work;
    await running.close();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
}, 10000);
