import { afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  mode: 'standard',
  error: undefined as Error | undefined,
  pools: [] as { options: Record<string, unknown>; end: ReturnType<typeof vi.fn> }[],
}));
vi.mock('pg', () => ({
  default: {
    Client: class {},
    Pool: class {
      end = vi.fn(async () => {});
      constructor(readonly options: Record<string, unknown>) {
        state.pools.push(this);
      }
    },
  },
}));
vi.mock('@ocmgr/db', async (original) => ({
  ...(await original<typeof import('@ocmgr/db')>()),
  createDb: vi.fn(() => ({
    tenant: async (_id: string, fn: (tx: unknown) => Promise<unknown>) => {
      if (state.error) throw state.error;
      return fn({
        select: () => ({ from: () => ({ limit: async () => [{ mode: state.mode }] }) }),
      });
    },
  })),
}));
vi.mock('../src/server.js', () => ({
  createMcpServer: vi.fn(() => ({
    server: {},
    connect: vi.fn(),
    close: vi.fn(async () => {}),
  })),
}));
vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: class {} }));

import { createMcpServer } from '../src/server.js';
import { startStdioServer } from '../src/stdio.js';

afterEach(() => {
  state.error = undefined;
  state.pools.length = 0;
  vi.clearAllMocks();
});
it.each(['standard', 'masked', 'pseudonymous'])(
  'reads %s guidance with its own bounded pool',
  async (mode) => {
    state.mode = mode;
    const running = await startStdioServer({
      env: {
        DATABASE_URL: 'postgres://unused/unused',
        OCMGR_WORKSPACE: '11111111-1111-4111-8111-111111111111',
      },
      log: () => {},
    });
    try {
      expect(vi.mocked(createMcpServer).mock.calls[0]?.[1]?.agentPrivacy).toBe(mode);
      expect(state.pools).toHaveLength(2);
      expect(state.pools[0]?.options.connectionTimeoutMillis).toBe(5000);
      expect(state.pools[0]?.end).not.toHaveBeenCalled();
      expect(state.pools[1]?.options).toMatchObject({
        connectionTimeoutMillis: 1500,
        query_timeout: 1500,
      });
      expect(state.pools[1]?.end).toHaveBeenCalledOnce();
    } finally {
      await running.close();
    }
    expect(state.pools[0]?.end).toHaveBeenCalledOnce();
  },
);
it.each(['connection timeout', 'query timeout', 'missing column'])(
  'falls back to standard guidance and closes the lookup after %s',
  async (message) => {
    state.error = new Error(message);
    const running = await startStdioServer({
      env: {
        DATABASE_URL: 'postgres://unused/unused',
        OCMGR_WORKSPACE: '11111111-1111-4111-8111-111111111111',
      },
      log: () => {},
    });
    try {
      expect(vi.mocked(createMcpServer).mock.calls[0]?.[1]?.agentPrivacy).toBe('standard');
      expect(state.pools[1]?.end).toHaveBeenCalledOnce();
    } finally {
      await running.close();
    }
  },
);
