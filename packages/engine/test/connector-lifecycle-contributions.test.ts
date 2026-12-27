import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ActivityEvent } from '@ocmgr/core';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { BevyConfig } from '../../connectors/bevy/src/config.js';
import { parseRow } from '../../connectors/bevy/src/parse.js';
import { GradualConfig } from '../../connectors/gradual/src/config.js';
import { parseGradualEvent } from '../../connectors/gradual/src/events.js';
import { MIGRATIONS_FOLDER, runMigrations } from '../../db/src/migrate.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { refreshAnalytics, runQuery } from '../src/analytics.js';
import { getMetric } from '../src/metrics/index.js';
import { liveMetricQuery } from './helpers/live-metric-query.js';

async function seedHistoricalActivities(t: TestDatabase, ws: string, at: string) {
  await t.db.tenant(ws, async (tx) => {
    // The upgrade starts on the historical schema. Seed the rows those connectors
    // produced without making today's ingestion code write to that schema.
    const identities = new Map<string, string>();
    const store = async (activities: ActivityEvent[]) => {
      for (const activity of activities) {
        const { connectionId, externalId, identityExternalId, source, type, occurredAt } = activity;
        const key = JSON.stringify([connectionId, identityExternalId]);
        let identityId = identities.get(key);
        if (!identityId) {
          const [row] = (
            await tx.execute<{ id: string }>(sql`
            with m as (insert into members default values returning id)
            insert into identities(connection_id, source_kind, external_id, member_id)
            select ${connectionId}, ${source}::source_kind, ${identityExternalId}, m.id from m returning id`)
          ).rows;
          if (!row) throw new Error('Failed to seed historical identity');
          identityId = row.id;
          identities.set(key, identityId);
        }
        await tx.execute(sql`insert into activity_events(connection_id, identity_id, external_id, type, occurred_at)
          values (${connectionId}, ${identityId}, ${externalId}, ${type}, ${occurredAt})`);
      }
    };
    const setup = async (kind: 'gradual' | 'bevy') => {
      const connectionId = await seedConnection(tx, kind);
      return {
        connectionId,
        ingestRunId: await seedIngestRun(tx, connectionId),
        credentials: {},
        now: () => at,
      };
    };
    const gradual = {
      ...(await setup('gradual')),
      config: GradualConfig.parse({ baseUrl: 'https://community.example' }),
    };
    for (const event of [
      { type: 'newUserIsCreated', userId: 'visitor', dateOfSignUp: at },
      { type: 'newUserLogin', userId: 'visitor', dateOfLogin: at },
      {
        type: 'userAttendsEvent',
        userId: 'attendee',
        eventUrl: 'https://community.example/event',
        dateOfAttendance: at,
      },
    ]) {
      await store(parseGradualEvent(gradual, event).activities);
    }

    const bevy = {
      ...(await setup('bevy')),
      config: BevyConfig.parse({
        baseUrl: 'https://bevy.example',
        resourcePaths: {
          chapters: '/api/chapter/',
          chapterMembers: '/api/chapter/{chapterId}/members/',
          events: '/api/event/',
          attendees: '/api/event/{eventId}/attendees/',
        },
      }),
    };
    const user = parseRow(bevy, 'user', { id: 10, date_joined: at });
    const event = parseRow(bevy, 'event', { id: 42, published_by: { id: 20 }, publish_date: at });
    await store([...user.activities, ...event.activities]);

    await tx.execute(sql`with org as (
        insert into organisations (key, kind, name) values ('domain:example.org', 'email_domain', 'Example') returning id
      ) insert into organisation_members (organisation_id,member_id)
      select org.id, m.id from org cross join members m`);
  });
}

it.skipIf(databaseUrl() === null)(
  'reclassifies retained Gradual and Bevy lifecycle activity on upgrade and refresh',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'ocmgr-contribution-upgrade-'));
    let database: TestDatabase | undefined;
    try {
      await cp(MIGRATIONS_FOLDER, folder, { recursive: true });
      const path = join(folder, 'meta/_journal.json');
      const journal = JSON.parse(await readFile(path, 'utf8')) as {
        entries: { idx: number; tag: string }[];
      };
      const migration = journal.entries.find((e) =>
        e.tag.endsWith('_connector_lifecycle_contributions'),
      );
      if (!migration) throw new Error('Missing contribution migration');
      journal.entries = journal.entries.filter((e) => e.idx < migration.idx);
      await writeFile(path, JSON.stringify(journal));

      const t = await freshDatabase({ migrationsFolder: folder });
      database = t;
      const ws = await seedWorkspace(t.system);
      const at = new Date(Date.now() - 86_400_000).toISOString();
      const activeInput = {
        name: 'active_members',
        period: {
          start: at.slice(0, 10),
          end: new Date(Date.parse(at) + 86_400_000).toISOString().slice(0, 10),
        },
      } as const;
      const active = () => getMetric(t.db, ws, activeInput);
      // get_metric reads rollups that later migrations add. Before the upgrade,
      // count with the live definition the historical schema can answer.
      const activeBeforeUpgrade = () => runQuery(t.db, ws, liveMetricQuery(activeInput).query);
      const weeklyPeople = () =>
        t.db.tenant(
          ws,
          async (tx) =>
            (
              await tx.execute(
                sql`select distinct member_id from analytics_private.organisation_activity_weeks`,
              )
            ).rows,
        );

      await seedHistoricalActivities(t, ws, at);
      // The hourly member-view sizes read today's settings columns and table,
      // which this historical schema does not have yet; refresh the rollups only.
      await t.db.tenant(ws, (tx) => refreshAnalytics(tx, { memberViews: false }));
      expect((await activeBeforeUpgrade()).rows).toEqual([{ members: 4 }]);
      expect(await weeklyPeople()).toHaveLength(4);

      await runMigrations(t.pool);
      expect((await active()).rows).toEqual([{ members: 2 }]);
      expect(
        (
          await runQuery(t.db, ws, {
            sql: 'select type, is_contribution from analytics.activity order by type',
          })
        ).rows,
      ).toEqual([
        { type: 'community_joined', is_contribution: false },
        { type: 'event_published', is_contribution: true },
        { type: 'gradual.event_attended', is_contribution: true },
        { type: 'gradual.user_first_login', is_contribution: false },
        { type: 'gradual.user_signed_up', is_contribution: false },
      ]);
      expect(await weeklyPeople()).toHaveLength(2);
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`insert into activity_events(connection_id, identity_id, external_id, type, occurred_at)
        select connection_id,identity_id,'first-reaction','reaction',occurred_at from activity_events
        where type = 'gradual.user_signed_up'`);
      });
      await t.db.tenant(ws, refreshAnalytics);
      expect(await weeklyPeople()).toHaveLength(3);
      expect((await active()).rows).toEqual([{ members: 3 }]);
    } finally {
      await database?.close();
      await rm(folder, { recursive: true, force: true });
    }
  },
  120_000,
);

it.skipIf(databaseUrl() === null)(
  'stops counting a badge as a contribution on upgrade and refresh',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'ocmgr-badge-upgrade-'));
    let database: TestDatabase | undefined;
    try {
      await cp(MIGRATIONS_FOLDER, folder, { recursive: true });
      const path = join(folder, 'meta/_journal.json');
      const journal = JSON.parse(await readFile(path, 'utf8')) as {
        entries: { idx: number; tag: string }[];
      };
      const migration = journal.entries.find((e) => e.tag.endsWith('_badges_not_contributions'));
      if (!migration) throw new Error('Missing badges migration');
      journal.entries = journal.entries.filter((e) => e.idx < migration.idx);
      await writeFile(path, JSON.stringify(journal));

      const t = await freshDatabase({ migrationsFolder: folder });
      database = t;
      const ws = await seedWorkspace(t.system);
      const at = new Date(Date.now() - 86_400_000).toISOString();
      // One member only holds a badge; the other was given one for a post.
      await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx, 'generic');
        const lurker = await seedIdentity(tx, connection);
        const poster = await seedIdentity(tx, connection);
        for (const [identity, type] of [
          [lurker, 'badge_granted'],
          [poster, 'badge_granted'],
          [poster, 'post'],
        ] as const)
          await tx.execute(sql`insert into activity_events(connection_id, identity_id, external_id, type, occurred_at)
            values (${connection}, ${identity.id}, ${`${identity.id} ${type}`}, ${type}, ${at})`);
        await tx.execute(sql`with org as (
            insert into organisations (key, kind, name) values ('domain:example.org', 'email_domain', 'Example') returning id
          ) insert into organisation_members (organisation_id,member_id)
          select org.id, m.id from org cross join members m`);
      });
      const counts = async () => ({
        days: (
          await runQuery(t.db, ws, {
            sql: 'select contributions from analytics.contribution_days order by contributions',
          })
        ).rows.map((row) => row.contributions),
        weekly: (
          await t.db.tenant(ws, (tx) =>
            tx.execute(
              sql`select distinct member_id from analytics_private.organisation_activity_weeks`,
            ),
          )
        ).rows.length,
      });
      await t.db.tenant(ws, refreshAnalytics);
      expect(await counts()).toEqual({ days: [1, 2], weekly: 2 });

      await runMigrations(t.pool);
      expect(await counts()).toEqual({ days: [1], weekly: 1 });
      expect(
        (
          await runQuery(t.db, ws, {
            sql: 'select distinct type, is_contribution from analytics.activity order by type',
          })
        ).rows,
      ).toEqual([
        { type: 'badge_granted', is_contribution: false },
        { type: 'post', is_contribution: true },
      ]);
      await t.db.tenant(ws, refreshAnalytics);
      expect(await counts()).toEqual({ days: [1], weekly: 1 });
    } finally {
      await database?.close();
      await rm(folder, { recursive: true, force: true });
    }
  },
  120_000,
);
