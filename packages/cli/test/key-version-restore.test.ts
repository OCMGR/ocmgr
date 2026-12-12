/**
 * A restore cannot make stale keys look current.
 *
 * `workspace_settings` is a decision table: `ocmgr restore --decisions`
 * overlays an hourly archive's copy onto the nightly it restores. The key
 * version belongs on the key rows, so it comes back with the nightly's keys.
 * Otherwise a newer decision archive could mark stale keys current and let
 * the matcher link accounts using incomplete blocking counts.
 */
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import * as engine from '@ocmgr/engine';
import { and, eq, inArray, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { backupAndRecord } from '../src/commands/backup.js';
import { pgRestore, resolveDump } from '../src/commands/restore.js';
import { overlayDecisions } from '../src/commands/restore-decisions.js';
import { backupTools } from './backup-tools.js';

const tools = backupTools();
/** Backup files are named to the second; two in one second would collide. */
const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1100));

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

function urlOf(name: string): string {
  const url = new URL(databaseUrl() as string);
  url.pathname = `/${name}`;
  return url.toString();
}

async function account(
  tx: TenantTx,
  connectionId: string,
  sourceKind: 'slack' | 'discourse',
  run: string,
  obs: ['handle' | 'name', string][],
): Promise<string> {
  const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
  const [i] = await tx
    .insert(schema.identities)
    .values({
      connectionId,
      sourceKind,
      externalId: crypto.randomUUID(),
      memberId: m?.id as string,
    })
    .returning({ id: schema.identities.id });
  await tx.insert(schema.observations).values(
    obs.map(([field, value]) => ({
      identityId: i?.id as string,
      field,
      value,
      valueNorm: value.toLowerCase(),
      verified: false,
      observedAt: new Date('2026-01-01T00:00:00Z'),
      ingestRunId: run,
    })),
  );
  return i?.id as string;
}

/** Whatever this release does to bring a workspace's keys current before it matches. */
async function upgrade(db: TenantDb, ws: string): Promise<void> {
  const e = engine as Record<string, unknown>;
  if (typeof e.rebuildStaleKeys === 'function') {
    await engine.rebuildStaleKeys((fn) => db.tenant(ws, fn));
    return;
  }
  const ensure = e.ensureKeysCurrent as (tx: TenantTx) => Promise<unknown>;
  await db.tenant(ws, (tx) => ensure(tx));
}

/** Match as the queue would: refused while behind, then after the rebuild the queue runs. */
async function matchAsTheQueueWould(db: TenantDb, ws: string, ids: string[]): Promise<boolean> {
  try {
    await db.tenant(ws, (tx) => engine.matchIdentities(tx, ids));
    return false;
  } catch (err) {
    if (!(err instanceof Error) || err.name !== 'KeysBehindError') throw err;
  }
  await upgrade(db, ws);
  await db.tenant(ws, (tx) => engine.matchIdentities(tx, ids));
  return true;
}

describe.skipIf(databaseUrl() === null || !tools.all)(
  'key version across restore --decisions',
  () => {
    it('rebuilds a restored nightly whose keys predate the hourly archive laid over it', async () => {
      const source = await freshDatabase();
      cleanups.push(() => source.close());
      const dir = await mkdtemp(join(tmpdir(), 'ocmgr-keyver-'));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));
      const sourceUrl = urlOf(source.name);
      const ws = await seedWorkspace(source.system);
      const backup = async (decisions: boolean) => {
        await nextSecond();
        const outcome = await backupAndRecord(
          sourceUrl,
          { dir, recipient: null, s3: null, ...(decisions ? { decisions: true } : {}) },
          {},
        );
        if (outcome.result === null) throw new Error('backup was not created');
        return outcome.result.path;
      };

      // Before the upgrade: thirty accounts whose `pixelio` was keyed `pixel`,
      // by a release that wrote no key version.
      const ids = await source.db.tenant(ws, async (tx) => {
        const sl = await seedConnection(tx, 'slack');
        const dc = await seedConnection(tx, 'discourse');
        const dcRun = await seedIngestRun(tx, dc);
        const old: string[] = [];
        for (let n = 0; n < 30; n += 1)
          old.push(
            await account(tx, dc, 'discourse', dcRun, [
              ['handle', 'pixelio'],
              ['name', `Old User ${n}`],
            ]),
          );
        await engine.rebuildKeys(tx, old);
        await tx
          .update(schema.identityKeys)
          .set({ value: 'pixel' })
          .where(
            and(
              inArray(schema.identityKeys.identityId, old),
              eq(schema.identityKeys.kind, 'handle_stem'),
              eq(schema.identityKeys.value, 'pixelio'),
            ),
          );
        // Absent on the release that wrote these rows; NULL is what it leaves.
        await tx.execute(sql`update identity_keys set key_version = null`);
        await engine.refreshKeyCounts(tx);
        return { sl, dc, dcRun };
      });
      const nightlyDomains = await source.db.tenant(ws, async (tx) => ({
        marker: (
          await tx.execute(
            sql`select matching -> 'employerDomainCounts' as counts from workspace_settings`,
          )
        ).rows[0]?.counts,
        rows: (await tx.execute(sql`select domain, n from employer_domain_counts order by domain`))
          .rows,
      }));
      const nightly = await backup(false);
      // An hourly archive taken after the key upgrade.
      await upgrade(source.db, ws);
      await source.db.tenant(ws, (tx) =>
        tx.execute(sql`update workspace_settings
        set matching = matching || '{"employerDomainCounts":{"version":"table:6"}}'::jsonb`),
      );
      await source.db.tenant(ws, (tx) =>
        tx.execute(sql`insert into employer_domain_counts (domain, n) values ('newer.example', 2)`),
      );
      const hourly = await backup(true);

      const name = `cf_keyver_${randomBytes(6).toString('hex')}`;
      await source.superuser.query(`create database "${name}"`);
      cleanups.push(() => source.superuser.query(`drop database if exists "${name}" with (force)`));
      const url = urlOf(name);
      await pgRestore(url, await resolveDump(nightly, {}), null);
      await overlayDecisions(url, await resolveDump(hourly, {}), null);
      const pool = new pg.Pool({ connectionString: url, max: 2 });
      pool.on('error', () => {});
      cleanups.push(() => pool.end());
      const target = createDb(pool);
      // Derived counts belong to the restored keys, not the newer decision archive.
      await target.tenant(ws, async (tx) => {
        const rows = await tx.execute<{ counts: unknown }>(
          sql`select matching -> 'employerDomainCounts' as counts from workspace_settings`,
        );
        expect(rows.rows[0]?.counts).toEqual(nightlyDomains.marker);
        expect(
          (await tx.execute(sql`select domain, n from employer_domain_counts order by domain`))
            .rows,
        ).toEqual(nightlyDomains.rows);
        expect(
          (
            await tx.execute(
              sql`select 1 from employer_domain_counts where domain = 'newer.example'`,
            )
          ).rows,
        ).toEqual([]);
      });

      // Two different people, ingested after the restore.
      const pair = await target.tenant(ws, async (tx) => {
        const slRun = await seedIngestRun(tx, ids.sl);
        const who: ['handle' | 'name', string][] = [
          ['handle', 'pixelio'],
          ['name', 'Maria Lopez'],
        ];
        const x = await account(tx, ids.sl, 'slack', slRun, who);
        const y = await account(tx, ids.dc, 'discourse', ids.dcRun, who);
        await engine.rebuildKeys(tx, [x, y]);
        await engine.refreshKeyCounts(tx);
        return [x, y];
      });
      const deferred = await matchAsTheQueueWould(target, ws, pair);
      const out = await target.tenant(ws, async (tx) => {
        const members = await tx
          .select({ m: schema.identities.memberId })
          .from(schema.identities)
          .where(inArray(schema.identities.id, pair));
        const [count] = await tx
          .select({ n: schema.identityKeyCounts.n })
          .from(schema.identityKeyCounts)
          .where(
            and(
              eq(schema.identityKeyCounts.kind, 'handle_stem'),
              eq(schema.identityKeyCounts.value, 'pixelio'),
            ),
          );
        return { sameMember: new Set(members.map((r) => r.m)).size === 1, pixelio: count?.n };
      });
      // An overlay must not auto-link these strangers on an incomplete count of 2.
      expect(out.sameMember).toBe(false);
      expect(out.pixelio).toBe(32);
      // The restored keys are the nightly's: behind, so the match waited.
      expect(deferred).toBe(true);
    }, 300_000);
  },
);
