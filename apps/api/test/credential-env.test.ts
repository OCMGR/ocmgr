import { randomBytes } from 'node:crypto';
import { lookupConnector } from '@ocmgr/connectors';
import { createConnection } from '@ocmgr/engine';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('served connection credentials', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('REST verification and setup ignore process secrets and still accept vault credentials', async () => {
    vi.stubEnv('DISCOURSE_API_KEY', 'instance-key');
    vi.stubEnv('DISCOURSE_API_USERNAME', 'instance-user');
    vi.stubEnv('OCMGR_ENV_CREDENTIALS', '1');
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${randomBytes(32).toString('base64')}`);
    const connector = lookupConnector('discourse');
    if (!connector) throw new Error('Discourse is missing');
    const probe = vi.spyOn(connector, 'verify').mockImplementation(async (ctx) => ({
      ok: !!ctx.credentials.apiKey,
      message: 'checked',
      details: {},
    }));
    const cases: Record<string, string>[] = [
      {},
      { apiKey: 'vault-key', apiUsername: 'vault-user' },
    ];
    for (const credentials of cases) {
      const row = await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          {
            kind: 'discourse',
            config: { baseUrl: 'https://tenant-controlled.test' },
            credentials,
          },
          connector,
        ),
      );
      const result = await h.json(`/v1/connections/${row.id}/verify`, {
        method: 'POST',
        body: '{}',
      });
      expect(result).toMatchObject({ ok: !!credentials.apiKey });
      if (credentials.apiKey) {
        // Creating a Discourse connection also generates its receiver URL secret.
        const { webhookUrlSecret, ...stored } = probe.mock.calls.at(-1)?.[0].credentials ?? {};
        expect(stored).toEqual(credentials);
        expect(webhookUrlSecret).toMatch(/^[0-9a-f]{64}$/);
      } else {
        expect(probe).not.toHaveBeenCalled();
        expect(result).toMatchObject({ details: { missing: ['apiKey', 'apiUsername'] } });
      }
      const setup = await h.json<{ connections: { id: string; missing: string[] }[] }>('/v1/setup');
      const missing = setup.connections.find((connection) => connection.id === row.id)?.missing;
      if (credentials.apiKey) expect(missing).not.toContain('apiKey');
      else expect(missing).toContain('apiKey');
    }
  });
});
