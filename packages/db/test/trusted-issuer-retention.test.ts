import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import * as schema from '../src/schema/index.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspaceWithOrganisation,
  type TestDatabase,
} from './harness.js';

describe.skipIf(databaseUrl() === null)('trusted issuer replay receipts', () => {
  let t: TestDatabase;
  let issuerId: string;
  beforeAll(async () => {
    t = await freshDatabase();
    const organizationId = await seedWorkspaceWithOrganisation(t.system, randomUUID());
    issuerId = randomUUID();
    await t.system.insert(schema.authTrustedIssuer).values({
      id: issuerId,
      organizationId,
      issuer: 'https://idp.example.com',
      jwksUri: 'https://idp.example.com/jwks',
      acceptedAudiences: ['https://datum.example.com'],
      allowedGrants: ['jwt_bearer'],
    });
  });
  afterAll(async () => {
    await t?.close();
  });
  async function prune() {
    return t.db.sweeper(
      async (tx) =>
        (
          await tx.execute<{ deleted: number }>(
            sql`select public.prune_trusted_issuer_jtis() as deleted`,
          )
        ).rows[0]?.deleted,
    );
  }

  it('atomically refuses duplicate jtis within the issuer and permits a different issuer', async () => {
    const receipt = { issuerId, jti: 'single-use', expiresAt: new Date(Date.now() + 3600_000) };
    const results = await Promise.allSettled([
      t.system.insert(schema.authTrustedIssuerJti).values(receipt),
      t.system.insert(schema.authTrustedIssuerJti).values(receipt),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const organizationId = await seedWorkspaceWithOrganisation(t.system, randomUUID());
    const other = randomUUID();
    await t.system.insert(schema.authTrustedIssuer).values({
      id: other,
      organizationId,
      issuer: 'https://other.example.com',
      jwksUri: 'https://idp.example.com/jwks',
      acceptedAudiences: ['https://datum.example.com'],
      allowedGrants: ['token_exchange'],
    });
    await t.system.insert(schema.authTrustedIssuerJti).values({ ...receipt, issuerId: other });
  });

  it('prunes at most 1,000 expired receipts oldest first, retaining live receipts', async () => {
    await t.system.execute(sql`insert into auth_trusted_issuer_jti (issuer_id, jti, expires_at)
      select ${issuerId}, 'expired-' || n, now() - n * interval '1 second' from generate_series(1, 1001) n`);
    expect(await prune()).toBe(1000);
    const remaining = await t.system.execute<{ jti: string }>(
      sql`select jti from auth_trusted_issuer_jti where jti like 'expired-%'`,
    );
    expect(remaining.rows).toEqual([{ jti: 'expired-1' }]);
    expect(await prune()).toBe(1);
    expect(await prune()).toBe(0);
    expect(
      (await t.system.select().from(schema.authTrustedIssuerJti)).every(
        (row) => row.jti === 'single-use',
      ),
    ).toBe(true);
  });

  it('uses database time, retaining the exact expiry boundary and validation-skew window', async () => {
    await t.system.transaction(async (tx) => {
      await tx.execute(sql`insert into auth_trusted_issuer_jti (issuer_id, jti, expires_at)
        select ${issuerId}, 'boundary-' || ord, now() + delta
        from unnest(array[interval '-1 microsecond', interval '0', interval '60 seconds']) with ordinality as d(delta, ord)`);
      await tx.execute(sql`set local role ocmgr_sweeper`);
      expect(
        (
          await tx.execute<{ deleted: number }>(
            sql`select public.prune_trusted_issuer_jtis() as deleted`,
          )
        ).rows[0]?.deleted,
      ).toBe(1);
      expect(
        (
          await tx.execute<{ deleted: number }>(
            sql`select public.prune_trusted_issuer_jtis() as deleted`,
          )
        ).rows[0]?.deleted,
      ).toBe(0);
    });
  });

  it('grants the sweeper only the bounded function, and denies the app all auth table access', async () => {
    for (const statement of [
      sql`select * from auth_trusted_issuer_jti`,
      sql`delete from auth_trusted_issuer_jti`,
      sql`update auth_trusted_issuer_jti set expires_at = now()`,
    ])
      await expect(t.db.sweeper((tx) => tx.execute(statement))).rejects.toThrow();
    const workspaceId = await seedWorkspaceWithOrganisation(t.system, randomUUID());
    for (const statement of [
      sql`select * from auth_trusted_issuer`,
      sql`select * from auth_trusted_issuer_jti`,
      sql`select public.prune_trusted_issuer_jtis()`,
    ])
      await expect(t.db.tenant(workspaceId, (tx) => tx.execute(statement))).rejects.toThrow();
    const { rows } = await t.pool.query(`select prosecdef, proconfig,
      has_function_privilege('ocmgr_sweeper', oid, 'EXECUTE') as sweeper,
      has_function_privilege('ocmgr_auth', oid, 'EXECUTE') as auth
      from pg_proc where oid = 'public.prune_trusted_issuer_jtis()'::regprocedure`);
    expect(rows[0]).toMatchObject({
      prosecdef: true,
      proconfig: ['search_path=pg_catalog'],
      sweeper: true,
      auth: false,
    });
  });
});

it.skipIf(databaseUrl() === null)(
  'upgrades duplicate receipts using the latest expiry across workspaces',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'ocmgr-replay-upgrade-'));
    let t: TestDatabase | undefined;
    try {
      await cp(MIGRATIONS_FOLDER, folder, { recursive: true });
      const path = join(folder, 'meta/_journal.json');
      const journal = JSON.parse(await readFile(path, 'utf8')) as {
        entries: { idx: number; tag: string }[];
      };
      const migration = journal.entries.find((e) => e.tag.endsWith('_issuer_replay_scope'));
      if (!migration) throw new Error('Missing issuer replay scope migration');
      journal.entries = journal.entries.filter((e) => e.idx < migration.idx);
      await writeFile(path, JSON.stringify(journal));
      t = await freshDatabase({ migrationsFolder: folder });
      const ids = [];
      for (const expiresAt of ['2030-01-01', '2031-01-01']) {
        const organizationId = await seedWorkspaceWithOrganisation(t.system, randomUUID());
        const id = randomUUID();
        ids.push(id);
        await t.system.insert(schema.authTrustedIssuer).values({
          id,
          organizationId,
          issuer: 'https://issuer.example',
          jwksUri: 'https://issuer.example/jwks',
          acceptedAudiences: ['app'],
          allowedGrants: ['jwt_bearer'],
        });
        await t.pool.query(
          "insert into auth_trusted_issuer_jti(issuer_id,jti,expires_at) values ($1,'shared',$2)",
          [id, expiresAt],
        );
      }
      await runMigrations(t.pool);
      const { rows } = await t.pool.query(
        "select issuer_id, expires_at from auth_trusted_issuer_jti where jti='shared'",
      );
      expect(rows).toEqual([{ issuer_id: ids[1], expires_at: new Date('2031-01-01T00:00:00Z') }]);
      await t.pool.query('delete from auth_trusted_issuer where id=$1', [ids[1]]);
      const retry = await t.pool.query(
        "insert into auth_trusted_issuer_jti(issuer_id,jti,expires_at) values ($1,'shared','2031-01-01') on conflict do nothing",
        [ids[0]],
      );
      expect(retry.rowCount).toBe(0);
    } finally {
      await t?.close();
      await rm(folder, { recursive: true, force: true });
    }
  },
);
