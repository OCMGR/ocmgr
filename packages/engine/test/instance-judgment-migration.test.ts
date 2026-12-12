import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATIONS_FOLDER, runMigrations, schema } from '@ocmgr/db';
import { keyAad, wrapDek } from '@ocmgr/vault';
import { sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { readCredentials, setCredentials } from '../src/credentials.js';
import { getWorkspaceSettings } from '../src/team.js';

describe.skipIf(databaseUrl() === null)('instance judgment upgrade', () => {
  it('enables both legacy states, disconnects only judgment rows and retains inaccessible ciphertext', async () => {
    const journal = JSON.parse(
      await readFile(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'),
    );
    const first = journal.entries.findIndex((e: { tag: string }) =>
      e.tag.endsWith('_instance_judgment_enabled'),
    );
    expect(first).toBeGreaterThan(0);
    const entries = journal.entries.slice(0, first);
    const folder = await mkdtemp(join(tmpdir(), 'ocmgr-instance-upgrade-'));
    let t: TestDatabase | undefined;
    const master = { id: 'upgrade', key: randomBytes(32) };
    vi.stubEnv('OCMGR_MASTER_KEYS', `${master.id}:${master.key.toString('base64')}`);
    try {
      await mkdir(join(folder, 'meta'));
      for (const entry of entries)
        await copyFile(
          join(MIGRATIONS_FOLDER, `${entry.tag}.sql`),
          join(folder, `${entry.tag}.sql`),
        );
      await writeFile(join(folder, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
      t = await freshDatabase({ migrationsFolder: folder });
      const legacy: { ws: string; id: string; other: string; ciphertext: Buffer | null }[] = [];
      for (const provider of ['jev', 'off']) {
        const ws = await seedWorkspace(t.system);
        const seeded = await t.db.tenant(ws, async (tx) => {
          await tx.execute(
            sql`insert into workspace_settings (workspace_id, judgment_provider, judgment_cap_calls) values (${ws}, ${provider}, 5) on conflict (workspace_id) do update set judgment_provider=excluded.judgment_provider`,
          );
          // Seed the historical schema explicitly: today's Drizzle INSERT and
          // RETURNING enumerate columns that did not exist before this upgrade.
          const [row] = (
            await tx.execute<{ id: string }>(sql`
              insert into connections (name, kind, config)
              values ('Legacy key', 'enrichment', '{"connector":"judgment"}'::jsonb)
              returning id`)
          ).rows;
          const [other] = (
            await tx.execute<{ id: string }>(sql`
              insert into connections (name, kind, config)
              values ('Still enrichment', 'enrichment', '{"connector":"enrichment","provider":"pdl"}'::jsonb)
              returning id`)
          ).rows;
          if (!row || !other) throw new Error('seed failed');
          // Provision the historical key directly. Today's empty-workspace
          // vault scan includes secret tables added after this checkpoint.
          const wrapped = wrapDek(master, randomBytes(32), keyAad(ws));
          await tx
            .insert(schema.workspaceKeys)
            .values({ masterKeyId: wrapped.keyId, wrappedDek: wrapped.wrapped });
          // A new connection has no sinks or gateways to invalidate, and the
          // historical schema has no gateway_servers table to look in.
          await setCredentials(
            tx,
            row.id,
            { apiKey: 'test-only-retained-key' },
            { preserveSinkVerification: true },
          );
          const [stored] = await tx
            .select({ credentialsEnc: schema.connections.credentialsEnc })
            .from(schema.connections)
            .where(sql`id=${row.id}`);
          return { ws, id: row.id, other: other.id, ciphertext: stored?.credentialsEnc ?? null };
        });
        legacy.push(seeded);
      }
      await runMigrations(t.pool);
      const columns = await t.superuser.query<{ column_name: string }>(
        "select column_name from information_schema.columns where table_name='workspace_settings'",
      );
      for (const name of [
        'judgment_provider',
        'judgment_cap_calls',
        'tone_provider',
        'tone_cap_calls',
      ])
        expect(columns.rows.map((r) => r.column_name)).not.toContain(name);
      expect(columns.rows.map((r) => r.column_name)).toContain('tone_evaluated_at');
      for (const row of legacy)
        await t.db.tenant(row.ws, async (tx) => {
          expect((await getWorkspaceSettings(tx)).judgmentEnabled).toBe(true);
          const rows = await tx.select().from(schema.connections);
          expect(rows.find((c) => c.id === row.id)?.status).toBe('disconnected');
          expect(rows.find((c) => c.id === row.id)?.credentialsEnc).toEqual(row.ciphertext);
          expect(row.ciphertext).not.toBeNull();
          expect(rows.find((c) => c.id === row.other)?.status).toBe('active');
          expect(await readCredentials(tx, row.id)).toEqual({});
        });
    } finally {
      await t?.close();
      vi.unstubAllEnvs();
      await rm(folder, { recursive: true, force: true });
    }
  });
});
