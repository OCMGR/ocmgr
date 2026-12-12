/**
 * A backfill failure marks its source unhealthy only while nothing newer has
 * happened to the connection. The run's own OAuth refresh stamps
 * the connection's clock too, and that stamp is not a newer change: a source
 * whose token was refreshed and whose provider then refused the page must still
 * say `error` and announce `connection.unhealthy`.
 */
import { randomBytes } from 'node:crypto';
import type { Connector, OAuth2Auth } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackfill } from '../src/backfill.js';
import { createConnection } from '../src/connections.js';
import { readCredentials, setCredentials } from '../src/credentials.js';

const { tokenRequest } = vi.hoisted(() => ({ tokenRequest: vi.fn() }));
vi.mock('@ocmgr/egress', async (original) => ({
  ...(await original<typeof import('@ocmgr/egress')>()),
  policyFetch: tokenRequest,
}));

const auth: OAuth2Auth = {
  kind: 'oauth2',
  authorizeUrl: 'https://provider.example/authorize',
  tokenUrl: 'https://provider.example/token',
  scopes: [],
  refresh: 'standard',
  pkce: 'none',
  tokenAuth: 'body',
};

describe.skipIf(databaseUrl() === null)('backfill health after an OAuth refresh', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });
  beforeEach(() => {
    tokenRequest.mockReset();
    tokenRequest.mockImplementation(async () =>
      Response.json({ access_token: 'fresh', refresh_token: 'next', expires_in: 3600 }),
    );
  });

  function refusing(pages: { ok: number }): Connector {
    let read = 0;
    return {
      name: 'gradual',
      source: 'gradual',
      identityScopeKeys: ['baseUrl'],
      setup: { inputs: [], humanSteps: [], verify: { description: 'fixture' }, auth },
      configSchema: z.object({}),
      cursorSchema: z.unknown(),
      verify: async () => ({ ok: true, message: 'fixture', details: {} }),
      discover: async () => ({}),
      backfill: async () => {
        if (read++ < pages.ok)
          return { fragments: [], activities: [], stats: {}, nextCursor: `page-${read}` };
        throw Object.assign(new Error('Group not found'), { status: 404 });
      },
    } as unknown as Connector;
  }

  async function expiredSource(ws: string, connector: Connector) {
    return t.db.tenant(ws, async (tx) => {
      const source = await createConnection(tx, { kind: 'gradual', config: {} }, connector);
      await setCredentials(tx, source.id, {
        clientId: 'client',
        clientSecret: 'secret',
        access_token: 'old',
        refresh_token: 'refresh',
        expires_at: '2020-01-01T00:00:00Z',
      });
      return source;
    });
  }

  async function health(ws: string, id: string) {
    return t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ status: schema.connections.status })
        .from(schema.connections)
        .where(eq(schema.connections.id, id));
      const events = await tx
        .select({ id: schema.outboundEvents.id })
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'connection.unhealthy'));
      return { status: row?.status, unhealthy: events.length };
    });
  }

  it('marks the source unhealthy when the first page fails after a refresh', async () => {
    const ws = await seedWorkspace(t.system);
    const connector = refusing({ ok: 0 });
    const source = await expiredSource(ws, connector);
    await expect(runBackfill(t.db, ws, source.id, connector, {})).rejects.toThrow();
    expect(tokenRequest).toHaveBeenCalled();
    expect((await t.db.tenant(ws, (tx) => readCredentials(tx, source.id)))?.access_token).toBe(
      'fresh',
    );
    expect(await health(ws, source.id)).toEqual({ status: 'error', unhealthy: 1 });
  });

  it('marks the source unhealthy when a later page fails after a refresh between pages', async () => {
    const ws = await seedWorkspace(t.system);
    const connector = refusing({ ok: 1 });
    const source = await expiredSource(ws, connector);
    // Expire the token again once the first page has committed, so the run
    // refreshes between pages.
    tokenRequest.mockImplementationOnce(async () =>
      Response.json({ access_token: 'first', refresh_token: 'r1', expires_in: 0 }),
    );
    await expect(runBackfill(t.db, ws, source.id, connector, {}, { pages: 2 })).rejects.toThrow();
    expect(tokenRequest).toHaveBeenCalledTimes(2);
    expect(await health(ws, source.id)).toEqual({ status: 'error', unhealthy: 1 });
  });
});
