/**
 * Migration 0016 drains `pushed_attributes` into the label tables and 0017
 * drops it, so this is the only chance to be sure the data actually moved.
 *
 * The suite migrates a database to 0015, writes the rows a Common Room push
 * would have left there, then applies 0016 and 0017 exactly as the migrator
 * does — as the non-superuser table owner, subject to FORCE ROW LEVEL SECURITY.
 * That last clause is the whole point: a drain that reads a tenant table with
 * no `app.workspace_id` set sees zero rows and silently drops everything.
 */
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { MIGRATIONS_FOLDER } from '../src/migrate.js';
import * as schema from '../src/schema/index.js';
import { createWorkspace } from '../src/system.js';
import type { TenantTx } from '../src/tenant.js';
import { databaseUrl, freshDatabase, type TestDatabase } from './harness.js';

/** A 0017 database does not have the columns that later migrations added. */
const TAG_COLUMNS = {
  memberId: schema.memberTags.memberId,
  createdByType: schema.memberTags.createdByType,
};
const VALUE_COLUMNS = {
  memberId: schema.memberCustomValues.memberId,
  value: schema.memberCustomValues.value,
};

// The current Drizzle table includes columns added after this historical schema.
async function seedLegacyConnection(tx: TenantTx): Promise<string> {
  const result = await tx.execute<{ id: string }>(
    sql`insert into connections (kind, name) values ('github', 'legacy-drain') returning id`,
  );
  const id = result.rows[0]?.id;
  if (!id) throw new Error('no legacy connection');
  return id;
}

const migrationDirs: string[] = [];

/** Copy the migrations folder, keeping only journal entries up to `lastIdx`. */
async function migrationsUpTo(lastIdx: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'cf-migrations-'));
  migrationDirs.push(dir);
  await cp(MIGRATIONS_FOLDER, dir, { recursive: true });
  const journalPath = join(dir, 'meta', '_journal.json');
  const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
    entries: { idx: number }[];
  };
  journal.entries = journal.entries.filter((e) => e.idx <= lastIdx);
  await writeFile(journalPath, JSON.stringify(journal, null, 2));
  return dir;
}

/** Apply one migration file the way the migrator does: as the table owner. */
async function applyFile(t: TestDatabase, tag: string): Promise<void> {
  const body = await readFile(join(MIGRATIONS_FOLDER, `${tag}.sql`), 'utf8');
  const client = await t.pool.connect();
  try {
    await client.query('begin');
    for (const statement of body.split('--> statement-breakpoint')) {
      if (statement.trim() === '') continue;
      await client.query(statement);
    }
    await client.query('commit');
  } catch (err) {
    await client.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

describe.skipIf(databaseUrl() === null)('0016 drains pushed_attributes', () => {
  let t: TestDatabase;
  let workspaceId: string;
  let otherWorkspaceId: string;
  let memberId: string;
  let secondMemberId: string;

  beforeAll(async () => {
    // freshDatabase() applies every migration; this suite needs to stop at 0015,
    // so it borrows the fixture's database creation and migrates by hand.
    t = await freshDatabase({ migrationsFolder: await migrationsUpTo(15) });
    workspaceId = await createWorkspace(t.system, { name: 'drain', slug: `drain-${Date.now()}` });

    await t.db.tenant(workspaceId, async (tx) => {
      const connectionId = await seedLegacyConnection(tx);
      const mk = async () => {
        // A 0015 database: insert by hand, naming only columns 0015 has, so
        // the current table's later ones (`last_seen`, `initial_matched_at`)
        // are never named.
        const [m] = (
          await tx.execute<{ id: string }>(sql`insert into members default values returning id`)
        ).rows;
        if (m === undefined) throw new Error('no member');
        const [i] = (
          await tx.execute<{ id: string }>(
            sql`insert into identities (connection_id, source_kind, external_id, member_id)
                values (${connectionId}, 'github', ${`ext-${m.id}`}, ${m.id}) returning id`,
          )
        ).rows;
        if (i === undefined) throw new Error('no identity');
        return { memberId: m.id, identityId: i.id };
      };
      const first = await mk();
      const second = await mk();
      memberId = first.memberId;
      secondMemberId = second.memberId;
      // `identities.member_id` is NOT NULL, so there is no memberless identity
      // for the drain's join to drop on the floor.

      const rows: [string, string, string, string | null, string | null][] = [
        [first.identityId, 'tag', 'Champion', null, null],
        [second.identityId, 'tag', 'champion', null, null],
        [first.identityId, 'custom', 'language', 'Python', 'string'],
        [first.identityId, 'profile', 'companyDomain', 'acme.test', 'string'],
      ];
      for (const [identityId, namespace, key, value, valueType] of rows) {
        await tx.execute(sql`
          insert into pushed_attributes (identity_id, namespace, key, value, value_type)
          values (${identityId}, ${namespace}, ${key}, ${value}, ${valueType})`);
      }
    });

    // A second workspace, because the drain reads the source table with FORCE
    // dropped: without an explicit `workspace_id = ws` filter every workspace
    // would inherit every other workspace's tags.
    otherWorkspaceId = await createWorkspace(t.system, {
      name: 'other',
      slug: `other-${Date.now()}`,
    });
    await t.db.tenant(otherWorkspaceId, async (tx) => {
      const connectionId = await seedLegacyConnection(tx);
      const [m] = (
        await tx.execute<{ id: string }>(sql`insert into members default values returning id`)
      ).rows;
      if (m === undefined) throw new Error('no member');
      const [i] = (
        await tx.execute<{ id: string }>(
          sql`insert into identities (connection_id, source_kind, external_id, member_id)
              values (${connectionId}, 'github', 'ext-other', ${m.id}) returning id`,
        )
      ).rows;
      if (i === undefined) throw new Error('no identity');
      await tx.execute(sql`
        insert into pushed_attributes (identity_id, namespace, key, value, value_type)
        values (${i.id}, 'tag', 'Neighbour', null, null)`);
    });

    await applyFile(t, '0016_drain_pushed_attributes');
    await applyFile(t, '0017_drop_pushed_attributes');
  });

  afterAll(async () => {
    try {
      await t?.close();
    } finally {
      await Promise.all(migrationDirs.map((dir) => rm(dir, { recursive: true, force: true })));
    }
  });

  it('moves tags to tags + member_tags', async () => {
    await t.db.tenant(workspaceId, async (tx) => {
      const tags = await tx.select().from(schema.tags);
      // `Champion` and `champion` are one tag: the unique index is on lower(name).
      expect(tags.map((r) => r.name.toLowerCase())).toEqual(['champion']);
      const assignments = await tx.select(TAG_COLUMNS).from(schema.memberTags);
      expect(assignments.map((r) => r.memberId).sort()).toEqual([memberId, secondMemberId].sort());
      expect(assignments.every((r) => r.createdByType === 'api')).toBe(true);
    });
  });

  it('moves custom and profile attributes to custom_fields + member_custom_values', async () => {
    await t.db.tenant(workspaceId, async (tx) => {
      // Only the columns this historical migration owned; later schema
      // additions (such as subject) do not exist in a 0017 database.
      const fields = await tx
        .select({ key: schema.customFields.key, providedBy: schema.customFields.providedBy })
        .from(schema.customFields);
      const byKey = new Map(fields.map((f) => [f.key, f]));
      expect([...byKey.keys()].sort()).toEqual(['companyDomain', 'language']);
      expect(byKey.get('companyDomain')?.providedBy).toBe('commonroom-compat');
      expect(byKey.get('language')?.providedBy).toBe(null);
      const values = await tx.select(VALUE_COLUMNS).from(schema.memberCustomValues);
      expect(values.map((v) => v.value).sort()).toEqual(['Python', 'acme.test']);
      expect(values.every((v) => v.memberId === memberId)).toBe(true);
    });
  });

  it('drops nothing silently: every row reached a label table', async () => {
    await t.db.tenant(workspaceId, async (tx) => {
      const assignments = await tx.select(TAG_COLUMNS).from(schema.memberTags);
      const values = await tx.select(VALUE_COLUMNS).from(schema.memberCustomValues);
      // Four pushed rows in, four label rows out: two tag assignments (one tag,
      // two members), one custom value and one profile-turned-custom value.
      expect(assignments.length + values.length).toBe(4);
    });
  });

  it("does not leak another workspace's labels", async () => {
    await t.db.tenant(workspaceId, async (tx) => {
      const tags = await tx.select().from(schema.tags);
      expect(tags.map((r) => r.name)).not.toContain('Neighbour');
    });
    await t.db.tenant(otherWorkspaceId, async (tx) => {
      const tags = await tx.select().from(schema.tags);
      expect(tags.map((r) => r.name)).toEqual(['Neighbour']);
      expect(await tx.select(TAG_COLUMNS).from(schema.memberTags)).toHaveLength(1);
    });
  });

  it('leaves the table dropped', async () => {
    const { rows } = await t.superuser.query(
      "select 1 from pg_class where relname = 'pushed_attributes'",
    );
    expect(rows).toEqual([]);
  });
});
