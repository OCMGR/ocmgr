import { lookupConnector } from '@ocmgr/connectors';
import type { TenantDb } from '@ocmgr/db';
import { type SetupRuntime, setupStatus, verifyConnection } from '@ocmgr/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { directContext, type ToolContext } from '../src/context.js';
import { createMcpServer } from '../src/server.js';
import { startStdioServer } from '../src/stdio.js';
import { TOOLS_BY_NAME } from '../src/tools.js';

// Capture the runtime at the engine boundary; no database or vendor is needed.
vi.mock('@ocmgr/engine', async (original) => ({
  ...(await original<typeof import('@ocmgr/engine')>()),
  verifyConnection: vi.fn(),
  setupStatus: vi.fn(),
}));
vi.mock('../src/server.js', () => ({ createMcpServer: vi.fn() }));
const workspaceId = '11111111-1111-4111-8111-111111111111';
const db = { tenant: vi.fn(async (_id, fn) => fn({})) } as unknown as TenantDb;
function credentials(runtime: SetupRuntime) {
  const connector = lookupConnector('discourse');
  if (!connector) throw new Error('Discourse is missing');
  return runtime.credentialsFor(connector, { webhookSecret: 'vault-secret' });
}
async function checkTools(ctx: ToolContext, expected: Record<string, string>) {
  await TOOLS_BY_NAME.get('verify_connection')?.handler(ctx, { id: workspaceId });
  const runtime = vi.mocked(verifyConnection).mock.calls.at(-1)?.[2];
  expect(runtime).toBeDefined();
  expect(credentials(runtime as SetupRuntime)).toEqual(expected);
  await TOOLS_BY_NAME.get('get_setup_status')?.handler(ctx, {});
  const setup = vi.mocked(setupStatus).mock.calls.at(-1)?.[1];
  expect(setup).toBeDefined();
  expect(credentials(setup as SetupRuntime)).toEqual(expected);
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
describe('connector credentials at the MCP boundary', () => {
  it('defaults direct contexts to vault-only even with process secrets and the instance flag set', async () => {
    vi.stubEnv('DISCOURSE_API_KEY', 'instance-key');
    vi.stubEnv('OCMGR_ENV_CREDENTIALS', '1');
    const ctx = directContext({ db, workspaceId });
    expect(ctx.credentialEnv).toEqual({});
    await checkTools(ctx, { webhookSecret: 'vault-secret' });
  });
  it('stdio passes its local operator environment into both tool runtimes', async () => {
    vi.stubEnv('DISCOURSE_API_KEY', 'unrelated-process-key');
    const env = {
      DATABASE_URL: 'postgres://unused/unused',
      OCMGR_WORKSPACE: workspaceId,
      DISCOURSE_API_KEY: 'stdio-key',
    };
    vi.mocked(createMcpServer).mockReturnValue({
      server: {},
      connect: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createMcpServer>);
    const running = await startStdioServer({ env, log: () => {} });
    try {
      expect(vi.mocked(createMcpServer).mock.calls[0]?.[1]?.agentPrivacy).toBe('standard');
      const ctx = vi.mocked(createMcpServer).mock.calls[0]?.[0];
      expect(ctx?.credentialEnv).toBe(env);
      if (!ctx) throw new Error('No stdio context');
      // Replace only the database execution capability to keep this a unit test.
      await checkTools(
        { ...ctx, run: directContext({ db, workspaceId }).run },
        {
          apiKey: 'stdio-key',
          webhookSecret: 'vault-secret',
        },
      );
    } finally {
      await running.close();
    }
  });
});
