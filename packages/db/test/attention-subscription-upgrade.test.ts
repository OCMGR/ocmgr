import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

// Workflow dispatches expire after 14 days; open attention items do not. The
// upgrade records each workflow and gateway_call item's subscription from a
// surviving dispatch or, for definition-keyed items, from the definition.
it.skipIf(databaseUrl() === null)(
  'backfills attention item subscriptions from live dispatches and definitions',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'ocmgr-attention-subscription-'));
    let t: TestDatabase | undefined;
    try {
      await cp(MIGRATIONS_FOLDER, folder, { recursive: true });
      const path = join(folder, 'meta/_journal.json');
      const journal = JSON.parse(await readFile(path, 'utf8')) as {
        entries: { idx: number; tag: string }[];
      };
      const migration = journal.entries.find((e) => e.tag.endsWith('_attention_item_subscription'));
      if (!migration) throw new Error('Missing attention item subscription migration');
      journal.entries = journal.entries.filter((e) => e.idx < migration.idx);
      await writeFile(path, JSON.stringify(journal));
      t = await freshDatabase({ migrationsFolder: folder });
      const ws = await seedWorkspace(t.system);
      const other = await seedWorkspace(t.system);
      const definition = randomUUID(),
        dispatch = randomUUID(),
        expired = randomUUID(),
        run = randomUUID();
      const item = {
        definitionKeyed: randomUUID(),
        runKeyed: randomUUID(),
        gatewayLive: randomUUID(),
        gatewayExpired: randomUUID(),
        sink: randomUUID(),
      };
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`insert into workflow_definitions(id,principal,client_id,subscription_id,revision,enabled,plan)
          values(${definition},'api:a','api:a','sub_a',1,true,'{}')`);
        await tx.execute(sql`insert into workflow_dispatches(id,definition_id,tenant,destination_id,event_key,transport_id)
          values(${dispatch},${definition},'tenant','sub_a','event','transport')`);
        await tx.execute(sql`insert into attention_items(id,principal,client_id,kind,source,source_key,service,reason) values
          (${item.definitionKeyed},'api:a','api:a','issue','workflow',${`${definition}:invite:failed`},'Welcome','workflow_failed'),
          (${item.runKeyed},'api:a','api:a','request','workflow',${`${run}:invite:1:request`},'Welcome','approval_required'),
          (${item.gatewayLive},'api:a','api:a','issue','gateway_call','live-hash','Protected action','unknown'),
          (${item.gatewayExpired},'api:a','api:a','issue','gateway_call','expired-hash','Protected action','unknown'),
          (${item.sink},'workspace','','issue','sink','crm','CRM','failed')`);
        // The definition-keyed item's only dispatch has already expired.
        await tx.execute(sql`insert into issue_occurrences(item_id,episode,operation,dispatch_id,run_id) values
          (${item.definitionKeyed},1,'failure',${expired},${run}),
          (${item.runKeyed},1,'request',${dispatch},${run}),
          (${item.gatewayLive},1,'call',${dispatch},${run}),
          (${item.gatewayExpired},1,'call',${expired},${run}),
          (${item.sink},1,'crm',${dispatch},null)`);
      });
      // Another tenant's definition with the same key shape must not leak across.
      await t.db.tenant(other, (tx) =>
        tx.execute(sql`insert into attention_items(principal,client_id,kind,source,source_key,service,reason)
          values('api:b','api:b','issue','workflow',${`${definition}:invite:failed`},'Welcome','workflow_failed')`),
      );
      await runMigrations(t.pool);
      const rows = await t.superuser.query<{ id: string; subscription_id: string | null }>(
        'select id, subscription_id from attention_items where workspace_id = $1',
        [ws],
      );
      expect(Object.fromEntries(rows.rows.map((r) => [r.id, r.subscription_id]))).toEqual({
        [item.definitionKeyed]: 'sub_a',
        [item.runKeyed]: 'sub_a',
        [item.gatewayLive]: 'sub_a',
        [item.gatewayExpired]: null,
        [item.sink]: null,
      });
      const foreign = await t.superuser.query(
        'select subscription_id from attention_items where workspace_id = $1',
        [other],
      );
      expect(foreign.rows).toEqual([{ subscription_id: null }]);
    } finally {
      await t?.close();
      await rm(folder, { recursive: true, force: true });
    }
  },
);
