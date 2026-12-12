import { schema } from '@ocmgr/db';
import { DbStatementsOutput } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('instance statements REST', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  const report = {
    database: 'ocmgr',
    trackIoTiming: false,
    statsSince: null,
    dealloc: 0,
    statements: [],
  };
  const get = vi.fn(async () => report);
  const reset = vi.fn(async () => ({
    database: 'ocmgr',
    message:
      'Cleared query statistics for this database only; no community data was changed.' as const,
  }));
  const request = (path: string, token: string, body?: unknown) =>
    createApp({ db: h.t.db, dbStatements: { get, reset } }).request(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  it('keeps both routes admin-only before accessing the instance pool', async () => {
    for (const token of [h.readToken, h.token]) {
      expect((await request('/v1/ops/statements', token)).status).toBe(403);
      expect((await request('/v1/ops/statements/reset', token, { confirm: true })).status).toBe(
        403,
      );
    }
    expect(get).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
  });
  it('parses GET parameters and validates bounds with the shared schema', async () => {
    const response = await request('/v1/ops/statements?top=7&sort=calls&minCalls=9', h.adminToken);
    expect(response.status).toBe(200);
    expect(DbStatementsOutput.parse(await response.json())).toEqual(report);
    expect(get).toHaveBeenLastCalledWith({ top: 7, sort: 'calls', minCalls: 9 });
    expect((await request('/v1/ops/statements?top=101', h.adminToken)).status).toBe(400);
  });
  it('requires explicit confirmation and persists actor-attributed reset audit', async () => {
    expect((await request('/v1/ops/statements/reset', h.adminToken, {})).status).toBe(400);
    expect(reset).not.toHaveBeenCalled();
    const response = await request('/v1/ops/statements/reset', h.adminToken, { confirm: true });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      message: expect.stringContaining('no community data'),
    });
    const audit = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.auditEvents));
    expect(audit).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'db.statements.reset_requested', actorType: 'api' }),
        expect.objectContaining({
          action: 'db.statements.reset',
          actorType: 'api',
          after: {
            database: 'ocmgr',
            message:
              'Cleared query statistics for this database only; no community data was changed.',
          },
        }),
      ]),
    );
  });
});
