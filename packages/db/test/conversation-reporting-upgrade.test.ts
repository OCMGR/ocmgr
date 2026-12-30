import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
} from './harness.js';

it.skipIf(databaseUrl() === null)(
  'backfills existing thread starts and preserves pending rollup work',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'conversation-reporting-'));
    try {
      await cp(MIGRATIONS_FOLDER, folder, {
        recursive: true,
        filter: (path) => !path.endsWith('_snapshot.json'),
      });
      const path = join(folder, 'meta/_journal.json');
      const journal = JSON.parse(await readFile(path, 'utf8')) as { entries: { tag: string }[] };
      const upgrade = journal.entries.findIndex((e) => e.tag.endsWith('_conversation_reporting'));
      expect(upgrade).toBeGreaterThan(0);
      await writeFile(
        path,
        JSON.stringify({ ...journal, entries: journal.entries.slice(0, upgrade) }),
      );
      const t = await freshDatabase({ migrationsFolder: folder });
      try {
        const ws = await seedWorkspace(t.system);
        const { connectionId, identityId } = await t.db.tenant(ws, async (tx) => {
          const connectionId = await seedConnection(tx);
          const identityId = (await seedIdentity(tx, connectionId)).id;
          return { connectionId, identityId };
        });
        const add = (threadRef: string, type: string, day: number) =>
          t.db.tenant(ws, (tx) =>
            tx.insert(schema.activityEvents).values({
              connectionId,
              identityId,
              threadRef,
              type,
              externalId: `${threadRef}-${day}`,
              occurredAt: new Date(Date.UTC(2026, 8, day)),
            }),
          );
        const refresh = () =>
          t.db.tenant(ws, (tx) => tx.execute(sql`select analytics_private.refresh()`));
        await add('clean', 'reaction', 1);
        await add('clean', 'issue', 2);
        await add('passive', 'event_registered', 3);
        await add('dirty', 'issue', 6);
        await refresh();
        await add('dirty', 'comment', 4);
        // Hold the refresh lock until the upgrade waits for it and a refresh,
        // already running the previous body, waits behind the upgrade.
        const holder = await t.superuser.connect();
        const waiting = async (count: number) => {
          for (;;) {
            const { rows } = await holder.query<{ n: number }>(
              `select count(*)::int as n from pg_locks l join pg_database d on d.oid = l.database
               where l.locktype = 'advisory' and not l.granted and l.classid = 20260916
                 and d.datname = current_database()`,
            );
            if (rows[0]?.n === count) return;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        };
        try {
          await holder.query('begin');
          await holder.query('select pg_advisory_xact_lock(20260916, 0)');
          const upgraded = runMigrations(t.pool);
          await waiting(1);
          const waited = refresh().then(
            () => null,
            (error: unknown) => error,
          );
          await waiting(2);
          await holder.query('commit');
          await upgraded;
          // It must not fold a thread without the time of its first post.
          expect(await waited).toMatchObject({
            cause: { constraint: 'thread_firsts_first_post_at_named' },
          });
        } finally {
          holder.release();
        }
        for (const phase of ['upgraded', 'refreshed']) {
          if (phase === 'refreshed') await refresh();
          const { rows } = await t.db.analyst(ws, (tx) =>
            tx.execute(
              sql`select extract(day from first_at)::int as first,extract(day from first_post_at)::int as post from analytics.thread_firsts order by first_at`,
            ),
          );
          expect(rows, phase).toEqual([
            { first: 1, post: 2 },
            { first: 3, post: null },
            { first: 4, post: 4 },
          ]);
        }
      } finally {
        await t.close();
      }
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  },
  90000,
);
