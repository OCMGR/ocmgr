/** PostgreSQL counterpart to intake-accept.unit: actual BEGINs and pg-boss SQL. */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { genericConnector } from '@ocmgr/connector-generic';
import { githubConnector } from '@ocmgr/connector-github';
import { createConnection } from '@ocmgr/engine';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildWorker, createRelabelRouter } from '../../../packages/cli/src/worker.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../../packages/db/test/harness.js';
import { createApp } from '../src/app.js';

describe.skipIf(databaseUrl() === null)('webhook receipt transaction boundary', () => {
  let t: TestDatabase;
  let workspaceId: string;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `intake:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
    workspaceId = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  it.each(['generic', 'github'] as const)(
    '%s warm acceptance has one BEGIN and passes its group to the real queue',
    async (kind) => {
      const secret = 'a-webhook-secret-with-at-least-32-characters';
      const connection = await t.db.tenant(workspaceId, (tx) =>
        createConnection(
          tx,
          {
            kind,
            config: kind === 'github' ? { org: 'example' } : {},
            credentials: kind === 'github' ? { webhook_secret: secret } : { secret },
          },
          kind === 'github' ? githubConnector : genericConnector,
        ),
      );
      const handles = buildWorker({ db: t.db, connectionString: t.url, work: false, env: {} });
      const router = createRelabelRouter({
        db: t.db,
        connectionString: t.url,
        buildWorker: () => handles,
      });
      const app = createApp({ db: t.db, enqueueInbound: router.inboundReceived });
      const post = () => {
        const raw = JSON.stringify({
          users: [{ id: randomUUID() }],
          sender: { id: 42 },
          organization: { login: 'example' },
        });
        return app.request(`/webhooks/${kind}/${connection.id}`, {
          method: 'POST',
          body: raw,
          headers: {
            [kind === 'github' ? 'x-hub-signature-256' : 'x-ocmgr-signature']:
              `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
            ...(kind === 'github' ? { 'x-github-event': 'ping' } : {}),
          },
        });
      };
      try {
        expect((await post()).status).toBe(202); // warm connection and queue caches
        let begins = 0;
        const original = pg.Client.prototype.query;
        const query = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
          this: pg.Client,
          ...args: unknown[]
        ) {
          const first = args[0];
          const text =
            typeof first === 'string' ? first : ((first as { text?: string })?.text ?? '');
          if (/^begin\b/i.test(text)) begins++;
          return Reflect.apply(original, this, args);
        });
        const queueSql = vi.spyOn(handles.worker.boss.getDb(), 'executeSql');
        try {
          expect((await post()).status).toBe(202);
          console.log(
            `${kind}: API BEGIN=${begins}; pg-boss statements=${queueSql.mock.calls.length}`,
          );
          expect(begins).toBe(1);
          // Existing sendInbound preflight + INSERT are separate autocommit transactions.
          expect(queueSql.mock.calls).toHaveLength(2);
        } finally {
          query.mockRestore();
          queueSql.mockRestore();
        }
      } finally {
        await router.close();
      }
    },
  );

  it('records whether the tenant role can use or insert into pg-boss', async () => {
    const handles = buildWorker({ db: t.db, connectionString: t.url, work: false, env: {} });
    try {
      await handles.worker.start();
      const result = await t.pool.query(`select
        has_schema_privilege('ocmgr_app', 'pgboss', 'USAGE') as schema_usage,
        has_table_privilege('ocmgr_app', 'pgboss.job', 'INSERT') as job_insert,
        has_table_privilege('ocmgr_app', 'pgboss.queue', 'SELECT') as queue_select`);
      expect(result.rows).toEqual([
        { schema_usage: false, job_insert: false, queue_select: false },
      ]);
    } finally {
      await handles.worker.stop();
    }
  });
});
