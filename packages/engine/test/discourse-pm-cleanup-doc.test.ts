import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
} from '../../db/test/harness.js';

it.skipIf(databaseUrl() === null)(
  'runs the documented PM cleanup with the narrow redactor role',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      const id = await t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx, 'discourse');
        const i = await seedIdentity(tx, c);
        const [a] = await tx
          .insert(schema.activityEvents)
          .values({
            connectionId: c,
            identityId: i.id,
            externalId: 'post:1',
            type: 'post_created',
            occurredAt: new Date(),
            threadRef: 'discourse:topic:1',
            ref: 'https://forum/t/private/1',
            payload: { title: 'Private' },
          })
          .returning();
        await tx.insert(schema.threadFacts).values({
          connectionId: c,
          threadRef: 'discourse:topic:1',
          title: 'Private',
          url: 'https://forum/t/private/1',
          origin: 'site',
          postedAt: new Date(),
          source: 'tightknit',
        });
        await tx.execute(sql`insert into outbound_events (topic,payload) values ('activity.created',
        jsonb_build_object('activity_id', ${a?.id}::text, 'ref', 'private'))`);
        return a?.id ?? '';
      });
      const docs = readFileSync(
        new URL('../../../packages/mcp/resources/connectors.md', import.meta.url),
        'utf8',
      );
      const script = docs.match(/```sql\n( {2}\\set ON_ERROR_STOP on[\s\S]*?)\n {2}```/)?.[1];
      if (!script) throw new Error('cleanup script not found');
      const url = new URL(t.url);
      execFileSync(
        existsSync('/opt/homebrew/opt/libpq/bin/psql')
          ? '/opt/homebrew/opt/libpq/bin/psql'
          : 'psql',
        ['-X', '-v', `workspace=${ws}`, '-v', `activity_ids=${id}`],
        {
          input: script.replace(/^ {2}/gm, ''),
          encoding: 'utf8',
          env: {
            ...process.env,
            PGHOST: url.hostname,
            PGPORT: url.port,
            PGDATABASE: url.pathname.slice(1),
            PGUSER: decodeURIComponent(url.username),
            PGPASSWORD: decodeURIComponent(url.password),
          },
        },
      );
      await t.db.tenant(ws, async (tx) => {
        const [a] = await tx.select().from(schema.activityEvents);
        expect(a?.payload).toBeNull();
        expect(a?.ref).toBeNull();
        const [fact] = await tx.select().from(schema.threadFacts);
        expect(fact?.title).toBeNull();
        expect(fact?.redactedAt).not.toBeNull();
        expect(
          (await tx.select().from(schema.auditEvents)).some(
            (a) => a.action === 'privacy.discourse_pm_cleanup',
          ),
        ).toBe(true);
      });
    } finally {
      await t.close();
    }
  },
  120_000,
);
