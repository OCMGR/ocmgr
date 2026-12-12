import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { type OcmgrAuth, resolveSession } from '@ocmgr/auth';
import type { TenantDb } from '@ocmgr/db';
import { ConnectorError, MemberNotFoundError } from '@ocmgr/engine';
import { createMcpServer, directContext, publicError, ToolAccessError } from '@ocmgr/mcp';
import { DrizzleQueryError, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { type ConsentOptions, recordGrant } from '../src/consent.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const PRIVATE = 'private-server-side-parameter';
const CREDENTIAL = 'provider-secret-sentinel';

describe.skipIf(databaseUrl() === null)('remote error disclosure', () => {
  let h: ApiHarness;
  let databaseError: unknown;
  beforeAll(async () => {
    h = await apiHarness();
    // Capture the actual driver's failure, including Drizzle's SQL/parameter
    // wrapper. A stored value used by a query must not become a public error.
    try {
      await h.t.db.tenant(h.workspaceId, (tx) => tx.execute(sql`select ${PRIVATE}::integer`));
    } catch (error) {
      databaseError = error;
    }
    expect(databaseError).toBeInstanceOf(DrizzleQueryError);
    expect(String(databaseError)).toContain(PRIVATE);
  });
  afterAll(async () => h?.close());

  function failures() {
    return [
      databaseError,
      Object.assign(new Error(`Upstream failed: Authorization: Bearer ${CREDENTIAL}`), {
        hint: `Retry https://provider.example?key=${CREDENTIAL}`,
      }),
      new ConnectorError('github', 'discover', new Error(`Provider echoed ${CREDENTIAL}`)),
      { toString: () => `Unexpected thrown value ${CREDENTIAL}` },
    ];
  }
  function failingDb(error: unknown): TenantDb {
    return {
      ...h.t.db,
      tenant: async () => {
        throw error;
      },
    };
  }

  it('keeps SQL, bound parameters and upstream credentials out of every REST envelope', async () => {
    for (const failure of failures().filter((error) => error instanceof Error)) {
      const log = vi.fn();
      const app = createApp({ db: failingDb(failure), requestLog: log });
      for (const path of ['/v1/stats', '/community/v1/tags', '/api/v2/contacts']) {
        const response = await app.request(path, {
          headers: { authorization: `Bearer ${h.readToken}` },
        });
        expect(response.status, path).toBeGreaterThanOrEqual(500);
        expect(await response.text()).not.toMatch(
          /private-server-side-parameter|provider-secret-sentinel|Failed query|params:|Authorization:/,
        );
      }
      expect(JSON.stringify(log.mock.calls)).not.toMatch(
        /private-server-side-parameter|provider-secret-sentinel|Failed query|params:|Authorization:/,
      );
    }
  });

  it('still logs enough to diagnose a database failure: class, SQLSTATE and frames', async () => {
    const log = vi.fn();
    const app = createApp({ db: failingDb(databaseError), requestLog: log });
    await app.request('/v1/stats', { headers: { authorization: `Bearer ${h.readToken}` } });
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).toContain('"pg_code":"22P02"');
    expect(logged).toContain('DrizzleQueryError');
    expect(logged).not.toMatch(/private-server-side-parameter|Failed query|params:/);
  });

  it('does not log session-lookup query parameters', async () => {
    const log = vi.fn();
    const auth = {
      api: {
        getSession: async () => {
          throw databaseError;
        },
      },
      log,
    } as unknown as OcmgrAuth;
    expect(await resolveSession(auth, new Headers())).toBeNull();
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).not.toContain(PRIVATE);
  });

  /*
   * `create_tag` is idempotent on a name (it returns the tag already there), so
   * the collision a caller can actually cause is a rename onto a taken name.
   * The refusal names the field, never the stored value.
   */
  it('names the colliding field of a unique violation over REST, not the value', async () => {
    const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) });
    await h.json('/v1/tags', post({ name: 'collide-a' }));
    await h.json('/v1/tags', post({ name: 'collide-b' }));
    const response = await h.request('/v1/tags/collide-a', {
      method: 'PATCH',
      body: JSON.stringify({ name: 'COLLIDE-B' }),
    });
    expect(response.status).toBe(409);
    const body = (await response.json()) as {
      error: { code: string; message: string; details?: unknown };
    };
    expect(body.error.code).toBe('CONFLICT');
    expect(body.error.message).toMatch(/\bname\b/);
    expect(body.error.details).toEqual({
      table: 'tags',
      constraint: 'tags_workspace_name_key',
      columns: 'name',
    });
    expect(JSON.stringify(body)).not.toMatch(/collide-b|workspace_id/i);
  });

  it('keeps the same diagnostics out of real MCP tool results', async () => {
    for (const failure of failures()) {
      const server = createMcpServer(
        directContext({ db: failingDb(failure), workspaceId: h.workspaceId }),
      );
      const client = new Client({ name: 'error-security-test', version: '1' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      try {
        const result = await client.callTool({ name: 'get_workspace_settings', arguments: {} });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).not.toMatch(
          /private-server-side-parameter|provider-secret-sentinel|Failed query|params:|Authorization:/,
        );
      } finally {
        await client.close();
        await server.close();
      }
    }
  });
});

describe('best-effort audit logs', () => {
  it('logs a failed agent.authorised audit write as structure, not the driver message', async () => {
    const log = vi.fn();
    const failure = Object.assign(
      new Error(`insert into audit_events values ($1) -- params: ["${CREDENTIAL}"]`),
      { cause: Object.assign(new Error('refused'), { code: '42501' }) },
    );
    await recordGrant(
      {
        db: { tenant: () => Promise.reject(failure) } as unknown as TenantDb,
        log,
      } as unknown as ConsentOptions,
      { workspaceId: 'ws', userId: 'u', clientId: 'c', kind: 'cimd', scopes: ['read'] },
    );
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).not.toContain(CREDENTIAL);
    expect(log.mock.calls[0]?.[1]).toMatchObject({
      action: 'agent.authorised',
      failure: { pg_code: '42501' },
    });
  });
});

describe('actionable public failures', () => {
  it('preserves typed missing-resource and authorization explanations', () => {
    expect(publicError(new MemberNotFoundError('missing-id'))).toMatchObject({
      code: 'NOT_FOUND',
      message: expect.stringContaining('missing-id'),
    });
    expect(publicError(new ToolAccessError('FORBIDDEN', 'An owner must do this.'))).toMatchObject({
      code: 'FORBIDDEN',
      message: 'An owner must do this.',
    });
  });

  it('carries a provider code and HTTP status in closed shapes, never provider text', () => {
    const slack = Object.assign(new Error(`Slack conversations.list failed: ${CREDENTIAL}`), {
      code: 'missing_scope',
      status: 200,
    });
    const refused = publicError(new ConnectorError('slack', 'discover', slack));
    expect(refused).toMatchObject({
      code: 'CONNECTOR',
      message: 'slack discover failed (missing_scope, HTTP 200). Check the connection and retry.',
      details: {
        connector: 'slack',
        stage: 'discover',
        providerCode: 'missing_scope',
        status: 200,
      },
    });
    const http = Object.assign(new Error('refused'), { status: 401 });
    expect(publicError(new ConnectorError('github', 'backfill', http))).toMatchObject({
      message: 'github backfill failed (HTTP 401). Check the connection and retry.',
      details: { connector: 'github', stage: 'backfill', status: 401 },
    });
    // A code that is prose, a URL or a credential is not a code.
    for (const code of [`Bearer ${CREDENTIAL}`, 'https://x.example/?token=1', 'Invalid auth!']) {
      const result = publicError(
        new ConnectorError('slack', 'discover', Object.assign(new Error('x'), { code })),
      );
      expect(result.details).toEqual({ connector: 'slack', stage: 'discover' });
      expect(JSON.stringify(result)).not.toMatch(/provider-secret|token=|Invalid auth/);
    }
  });

  it('does not return a raw unique-constraint value or the query wrapper', () => {
    const cause = Object.assign(new Error('duplicate'), {
      code: '23505',
      detail: `Key (internal_secret)=(${CREDENTIAL}) already exists.`,
    });
    const error = new DrizzleQueryError('insert into private_table values ($1)', [PRIVATE], cause);
    const result = publicError(error);
    expect(result.code).toBe('CONFLICT');
    expect(JSON.stringify(result)).not.toMatch(/private_table|private-server|provider-secret/);
  });
});
