import { randomBytes } from 'node:crypto';
import { CONNECTORS } from '@ocmgr/connectors';
import { createConnection, readCredentials } from '@ocmgr/engine';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const update = TOOLS_BY_NAME.get('update_connection');
const create = TOOLS_BY_NAME.get('create_connection');
if (!update || !create) throw new Error('Connection tools missing');
const id = '00000000-0000-4000-8000-000000000001';
it('uses a nullable update-only schema for REST and MCP credentials', () => {
  expect(update.input.safeParse({ id, credentials: { token: null } }).success).toBe(true);
  expect(create.input.safeParse({ kind: 'github', credentials: { token: null } }).success).toBe(
    false,
  );
  for (const credentials of [
    { token: '' },
    { token: 42 },
    { constructor: null },
    { prototype: null },
  ]) {
    expect(update.input.safeParse({ id, credentials }).success).toBe(false);
  }
  // Zod records discard __proto__ before validating keys; it cannot become a patch key.
  expect(update.input.parse({ id, credentials: JSON.parse('{"__proto__":null}') })).toMatchObject({
    credentials: {},
  });
});

describe.skipIf(databaseUrl() === null)('credential removal surface parity', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `surface:${randomBytes(32).toString('base64')}`);
    h = await apiHarness();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await h?.close();
  });
  it.each(['REST', 'MCP'])('%s removes one key without returning its value', async (surface) => {
    const github = CONNECTORS.github;
    if (!github) throw new Error('GitHub missing');
    const row = await h.t.db.tenant(h.workspaceId, (tx) =>
      createConnection(
        tx,
        {
          kind: 'github',
          config: { org: 'example' },
          credentials: { token: 'keep-private', webhook_secret: 'remove-private' },
        },
        github,
      ),
    );
    const input = { id: row.id, credentials: { webhook_secret: null } };
    let result: unknown;
    if (surface === 'REST') {
      const forbidden = await h.request(`/v1/connections/${row.id}`, {
        method: 'PATCH',
        body: JSON.stringify(input),
      });
      expect(forbidden.status).toBe(403);
      const response = await h.request(`/v1/connections/${row.id}`, {
        method: 'PATCH',
        token: h.adminToken,
        body: JSON.stringify(input),
      });
      expect(response.status).toBe(200);
      result = await response.json();
    } else {
      const parsed = update.input.parse(input);
      await expect(
        update.handler(
          directContext({
            db: h.t.db,
            workspaceId: h.workspaceId,
            writeEnabled: true,
            adminEnabled: false,
          }),
          parsed,
        ),
      ).rejects.toThrow('admin scope');
      result = await update.handler(
        directContext({
          db: h.t.db,
          workspaceId: h.workspaceId,
          writeEnabled: true,
          adminEnabled: true,
        }),
        parsed,
      );
    }
    expect(result).toMatchObject({ credentials: ['token'] });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, row.id))).toEqual({
      token: 'keep-private',
    });
  });
});
