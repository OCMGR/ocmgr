import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
  upgradeThroughPublicationsBackfill,
} from './harness.js';

describe.skipIf(databaseUrl() === null)('organisation erasure hold upgrade', () => {
  it('recovers interrupted affiliations and leaves completed and unrelated workspaces alone', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-organisation-erasure-upgrade-'));
    let t: TestDatabase | undefined;
    try {
      await cp(MIGRATIONS_FOLDER, dir, {
        recursive: true,
        filter: (path) => !path.endsWith('_snapshot.json'),
      });
      const path = join(dir, 'meta', '_journal.json');
      const journal = JSON.parse(await readFile(path, 'utf8')) as {
        entries: { idx: number; tag: string }[];
      };
      const migration = journal.entries.find((e) =>
        e.tag.endsWith('_organisation_membership_erasure_hold'),
      );
      if (!migration) throw new Error('Missing organisation erasure hold migration');
      journal.entries = journal.entries.filter((e) => e.idx < migration.idx);
      await writeFile(path, JSON.stringify(journal));
      t = await freshDatabase({ migrationsFolder: dir });
      const workspaces = [await seedWorkspace(t.system), await seedWorkspace(t.system)];
      const organisations: string[] = [];
      for (const workspace of workspaces) {
        const memberId = randomUUID();
        const holder = randomUUID();
        const org = randomUUID();
        organisations.push(org);
        await t.db.tenant(workspace, async (tx) => {
          await tx.execute(sql`insert into members (id) values (${memberId}), (${holder})`);
          await tx.execute(sql`insert into organisations (id, key, kind, name)
            values (${org}, 'domain:example.test', 'email_domain', 'Example')`);
          await tx.execute(
            sql`insert into organisation_members (member_id, organisation_id) values (${holder}, ${org})`,
          );
          await tx.execute(sql`insert into audit_events (action, actor_type, subjects, created_at)
            values ('member.redacted', 'system', ${JSON.stringify({ memberId, twinMemberIds: [holder] })}::jsonb, '2026-01-01')`);
          if (workspace === workspaces[1])
            await tx.execute(sql`insert into outbound_events (topic, payload, occurred_at)
            values ('member.redacted', ${JSON.stringify({ member_id: memberId })}::jsonb, '2026-01-02')`);
        });
      }
      await upgradeThroughPublicationsBackfill(t);
      await runMigrations(t.pool);
      for (const [index, workspace] of workspaces.entries()) {
        const rows = await t.db.tenant(
          workspace,
          async (tx) =>
            (
              await tx.execute(
                sql`select organisation_id from analytics_private.organisations_pending_erasure`,
              )
            ).rows,
        );
        expect(rows).toEqual(index === 0 ? [{ organisation_id: organisations[0] }] : []);
      }
      if (process.env.DATABASE_PERFORMANCE_BENCHMARK === '1') {
        // A workspace list reads only outstanding holds as its affiliation table grows.
        const ws = workspaces[0] as string;
        const org = organisations[0] as string;
        await t.db.tenant(ws, (tx) =>
          tx.execute(sql`with people as (
          insert into members (workspace_id) select ${ws} from generate_series(1, 10000) returning id
        ) insert into organisation_members(member_id, organisation_id) select id, ${org} from people`),
        );
        await t.superuser.query('analyze public.organisation_members');
        const plan = await t.db.tenant(ws, (tx) =>
          tx.execute(sql`explain (analyze, buffers, format json)
          select id from organisations where id not in (
            select organisation_id from analytics_private.organisations_pending_erasure
          )`),
        );
        expect(JSON.stringify(plan.rows)).toContain('organisation_members_erasure_pending_idx');
      }
    } finally {
      await t?.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
