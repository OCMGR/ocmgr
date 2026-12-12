import { randomUUID } from 'node:crypto';
import { scimAccess } from '@ocmgr/auth';
import { schema } from '@ocmgr/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspaceWithOrganisation,
  type TestDatabase,
} from '../../db/test/harness.js';
import { openHandles } from '../src/context.js';
import { openServerAuth } from '../src/system/auth.js';

const LOCK = 'select pg_advisory_xact_lock(20260910, 1)';

describe.skipIf(databaseUrl() === null)('served Postgres sessions', () => {
  let t: TestDatabase;
  let url: string;
  beforeAll(async () => {
    t = await freshDatabase();
    url = t.url;
  });
  afterAll(async () => {
    await t.close();
  });

  it.each(['api', 'worker'] as const)(
    '%s sessions bound an orphaned transaction',
    async (purpose) => {
      const h = openHandles({ DATABASE_URL: url }, purpose);
      try {
        const { rows } = await h.pool.query(
          `select current_setting('idle_in_transaction_session_timeout') as idle,
                current_setting('tcp_keepalives_idle') as keepalive`,
        );
        expect(rows[0].idle).toBe('5min');
        expect(rows[0].keepalive).toBe('60');
      } finally {
        await h.close();
      }
    },
  );

  it('provisions a SCIM member with one available auth connection', async () => {
    const publicUrl = 'https://datum.test';
    const server = openServerAuth(url, t.db, {
      publicUrl,
      env: { OCMGR_AUTH_SECRET: randomUUID() },
    });
    expect.assert(server);
    const { auth } = server;
    const reserved: pg.PoolClient[] = [];
    try {
      await auth.ready;
      const workspaceId = await seedWorkspaceWithOrganisation(t.system, 'Directory');
      const domain = 'directory.test';
      await auth.db.insert(schema.authSsoDomain).values({
        id: randomUUID(),
        organizationId: workspaceId,
        domain,
        domainVerified: true,
        domainVerificationToken: 'test',
      });
      await auth.db.insert(schema.authSsoProvider).values({
        id: randomUUID(),
        organizationId: workspaceId,
        providerId: randomUUID(),
        domain,
        domainVerified: true,
        enabled: true,
        issuer: 'https://idp.example.test',
      });
      const { token } = await scimAccess(auth, { workspaceId, operator: true }).create();
      const pool = auth.db.$client;
      for (let i = 1; i < (pool.options.max ?? 10); i++) reserved.push(await pool.connect());
      const response = await auth.handler(
        new Request(`${publicUrl}/auth/scim/v2/Users`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/scim+json' },
          body: JSON.stringify({
            schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
            userName: 'new@directory.test',
            emails: [{ value: 'new@directory.test', primary: true }],
          }),
        }),
      );
      expect(response.status).toBe(201);
    } finally {
      for (const client of reserved) client.release();
      await server.close();
    }
  });

  it('leaves terminal commands unbounded, as a person may pause a transaction', async () => {
    const h = openHandles({ DATABASE_URL: url }, 'cli');
    try {
      const { rows } = await h.pool.query(`show idle_in_transaction_session_timeout`);
      expect(rows[0].idle_in_transaction_session_timeout).toBe('0');
    } finally {
      await h.close();
    }
  });

  it('frees the vault lock when a holder goes idle past the limit', async () => {
    const holder = new pg.Client({
      connectionString: url,
      idle_in_transaction_session_timeout: 200,
    });
    holder.on('error', () => {});
    const waiter = new pg.Client({ connectionString: url });
    await Promise.all([holder.connect(), waiter.connect()]);
    try {
      await holder.query('begin');
      await holder.query(LOCK);
      await waiter.query(`set statement_timeout = '10s'`);
      await waiter.query('begin');
      await expect(waiter.query(LOCK)).resolves.toBeDefined();
      await waiter.query('rollback');
    } finally {
      await Promise.allSettled([holder.end(), waiter.end()]);
    }
  });
});
