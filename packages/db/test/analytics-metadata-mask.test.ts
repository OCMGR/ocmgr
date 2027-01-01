import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from './harness.js';

const mailbox = 'private.analytics.member@example.test';
const masked = 'p***@example.test';
const views = [
  'members',
  'activity',
  'segment_memberships',
  'organisations',
  'segments',
  'tags',
  'connections',
  'daily_activity',
  'member_months',
  'usage_days',
  'events',
  'presence',
  'threads',
];

describe.skipIf(databaseUrl() === null).each(['pre-mask', 'pre-registration', 'fresh'] as const)(
  'analytics masks source metadata before expressions (%s)',
  (start) => {
    let t: TestDatabase;
    let folder: string;
    let ws: string;
    let other: string;
    let staffWorkspace: string;
    let before: Awaited<ReturnType<typeof signatures>>;
    let expectedThread: string;
    async function signatures() {
      return (
        await t.superuser.query(`select c.oid, c.relname, c.relowner, c.relacl, c.reloptions,
      a.attnum, a.attname, a.atttypid, a.atttypmod, a.attcollation
      from pg_class c join pg_namespace n on n.oid=c.relnamespace
      join pg_attribute a on a.attrelid=c.oid and a.attnum>0 and not a.attisdropped
      where n.nspname='analytics' and c.relkind='v' order by c.relname, a.attnum`)
      ).rows;
    }
    beforeAll(async () => {
      folder = await mkdtemp(join(tmpdir(), 'cf-analytics-mask-upgrade-'));
      await cp(MIGRATIONS_FOLDER, folder, { recursive: true });
      const journalPath = join(folder, 'meta', '_journal.json');
      const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
        entries: { idx: number; tag: string }[];
      };
      if (start !== 'fresh') {
        const suffix =
          start === 'pre-mask' ? '_analytics_metadata_mask' : '_circle_event_registrations';
        const migration = journal.entries.find((entry) => entry.tag.endsWith(suffix));
        if (!migration) throw new Error(`migration missing: ${suffix}`);
        journal.entries = journal.entries.filter((entry) => entry.idx < migration.idx);
      }
      await writeFile(journalPath, JSON.stringify(journal));
      t = await freshDatabase({ migrationsFolder: folder });
      ws = await seedWorkspace(t.system);
      other = await seedWorkspace(t.system);
      staffWorkspace = await seedWorkspace(t.system);
      await t.db.tenant(staffWorkspace, async (tx) => {
        const connection = await seedConnection(tx, 'github');
        const identity = await seedIdentity(tx, connection);
        await tx.execute(sql`update workspace_settings set team_domains = ARRAY['staff.example｡']`);
        await tx.insert(schema.observations).values({
          identityId: identity.id,
          ingestRunId: await seedIngestRun(tx, connection),
          field: 'email',
          value: 'member@staff。example.',
          valueNorm: 'member@staff。example.',
          verified: true,
          observedAt: new Date(),
        });
      });
      await t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx);
        expectedThread = createHash('md5').update(`${c}:${mailbox}`).digest('hex');
        const identity = await seedIdentity(tx, c);
        await tx.execute(
          sql`update workspace_settings set privacy='{"events_include_personal_data":true}'::jsonb`,
        );
        await tx.execute(
          sql`update connections set name=${mailbox}, config=jsonb_build_object('connector',${mailbox}::text) where id=${c}::uuid`,
        );
        await tx
          .insert(schema.memberProfiles)
          .values({ memberId: identity.memberId, attrs: { name: mailbox } });
        await tx.insert(schema.activityEvents).values({
          connectionId: c,
          identityId: identity.id,
          externalId: 'mail-title',
          threadRef: mailbox,
          type: mailbox,
          payload: { title: mailbox },
          occurredAt: new Date(),
        });
        await tx.insert(schema.communityEvents).values({
          connectionId: c,
          externalId: 'event',
          threadRef: mailbox,
          title: mailbox,
          startsAt: new Date(),
          venue: 'online',
          platform: mailbox,
          status: 'scheduled',
        });
        await tx.insert(schema.threadFacts).values({
          connectionId: c,
          rootIdentityId: identity.id,
          threadRef: mailbox,
          title: mailbox,
          postedAt: new Date(),
          origin: 'site',
          source: 'tightknit',
        });
        await tx.insert(schema.presenceDays).values({
          connectionId: c,
          identityId: identity.id,
          day: '2026-10-25',
          basis: 'daily_active',
        });
        for (const name of ['aZZ@a.test', 'aAA@z.test']) {
          const [tag] = await tx
            .insert(schema.tags)
            .values({ name, description: mailbox })
            .returning();
          if (!tag) throw new Error('tag missing');
          // This database is at an older migration: name only the columns that it has.
          await tx.execute(sql`insert into member_tags (member_id, tag_id)
            values (${identity.memberId}::uuid, ${tag.id}::uuid)`);
        }
        const [segment] = await tx
          .insert(schema.segments)
          .values({ name: mailbox, description: mailbox })
          .returning();
        const [org] = await tx
          .insert(schema.organisations)
          .values({ key: 'github:masked-test', kind: 'github_org', name: mailbox })
          .returning();
        if (!segment || !org) throw new Error('labels missing');
        // Seed the columns shared by every migration point exercised here.
        await tx.execute(sql`insert into segment_memberships (member_id, segment_id)
          values (${identity.memberId}::uuid, ${segment.id}::uuid)`);
        await tx.execute(sql`insert into organisation_members (member_id, organisation_id)
          values (${identity.memberId}::uuid, ${org.id}::uuid)`);
        await tx.execute(sql`select analytics_private.refresh()`);
      });
      await t.superuser.query(
        "insert into usage_days(workspace_id,day,metric,count) values ($1,current_date,'events_in',1)",
        [ws],
      );
      before = await signatures();
      const raw = await t.db.analyst(ws, (tx) =>
        tx.execute(sql`select title from analytics.activity`),
      );
      expect(raw.rows).toEqual([{ title: start === 'pre-mask' ? mailbox : masked }]);
      const staff = await t.db.analyst(staffWorkspace, (tx) =>
        tx.execute(sql`select is_team from analytics.members`),
      );
      expect(staff.rows).toEqual([{ is_team: start === 'fresh' }]);
      await runMigrations(t.pool);
    });
    afterAll(async () => {
      await t?.close();
      if (folder) await rm(folder, { recursive: true, force: true });
    });

    it('recognises a verified address on an existing rooted staff domain after migration', async () => {
      const result = await t.db.analyst(staffWorkspace, (tx) =>
        tx.execute(sql`select is_team from analytics.members`),
      );
      expect(result.rows).toEqual([{ is_team: true }]);
    });

    it('preserves existing view signatures and security, appending the registration and conversation booleans', async () => {
      const lastActivity = before.filter((column) => column.relname === 'activity').at(-1);
      if (!lastActivity) throw new Error('activity view missing');
      const expected = before.flatMap((column) =>
        start !== 'fresh' && column === lastActivity
          ? [
              column,
              ...['is_event_registration', 'is_thread_post'].map((attname, offset) => ({
                ...column,
                attnum: column.attnum + 1 + offset,
                attname,
                atttypid: 16, // PostgreSQL boolean
                atttypmod: -1,
                attcollation: 0,
              })),
            ]
          : [column],
      );
      // A view added since the point these upgrades start from is not one they preserve.
      const existing = async () =>
        (await signatures()).filter((column) => before.some((b) => b.relname === column.relname));
      expect(await existing()).toEqual(expected);
      await runMigrations(t.pool);
      expect(await existing()).toEqual(expected);
      const rights =
        await t.superuser.query(`select p.prosecdef, p.proisstrict, p.provolatile, p.proparallel, p.proleakproof,
      pg_get_userbyid(p.proowner) as owner,
      has_function_privilege('ocmgr_analyst',p.oid,'EXECUTE') as analyst,
      has_function_privilege('ocmgr_app',p.oid,'EXECUTE') as app,
      has_schema_privilege('ocmgr_analytics','analytics','CREATE') as owner_create
      from pg_proc p where p.oid='analytics.mask_metadata(text)'::regprocedure`);
      expect(rights.rows).toEqual([
        {
          prosecdef: false,
          proisstrict: true,
          provolatile: 'i',
          proparallel: 's',
          proleakproof: false,
          owner: 'ocmgr_analytics',
          analyst: true,
          app: false,
          owner_create: false,
        },
      ]);
    });

    it('combines registration classification with masked expression inputs in the actual view', async () => {
      const registrationWorkspace = await seedWorkspace(t.system);
      await t.db.tenant(registrationWorkspace, async (tx) => {
        const connectionId = await seedConnection(tx, 'circle');
        const [member] = await tx.insert(schema.members).values({}).returning();
        if (!member) throw new Error('member missing');
        const [identity] = await tx
          .insert(schema.identities)
          .values({
            connectionId,
            sourceKind: 'circle',
            externalId: 'registration-owner',
            memberId: member.id,
          })
          .returning();
        if (!identity) throw new Error('identity missing');
        for (const [externalId, type, rsvpStatus] of [
          ['yes', 'event_rsvp', 'yes'],
          ['no', 'event_rsvp', 'no'],
          ['unknown', 'event_rsvp', null],
          ['registered', 'event_registered', null],
          ['private-type', mailbox, null],
        ] as const) {
          await tx.insert(schema.activityEvents).values({
            connectionId,
            identityId: identity.id,
            externalId,
            type,
            payload: { title: mailbox, rsvpStatus },
            occurredAt: new Date(),
          });
        }
      });
      const result = await t.db.analyst(registrationWorkspace, (tx) =>
        tx.execute(sql`select source, type, substring(title,1,24) || substring(title,25) as rebuilt,
          upper(type) as transformed_type, is_event_registration from analytics.activity
          order by type collate "C", is_event_registration`),
      );
      expect(result.rows).toEqual([
        {
          source: 'circle',
          type: 'event_registered',
          rebuilt: masked,
          transformed_type: 'EVENT_REGISTERED',
          is_event_registration: true,
        },
        {
          source: 'circle',
          type: 'event_rsvp',
          rebuilt: masked,
          transformed_type: 'EVENT_RSVP',
          is_event_registration: false,
        },
        {
          source: 'circle',
          type: 'event_rsvp',
          rebuilt: masked,
          transformed_type: 'EVENT_RSVP',
          is_event_registration: false,
        },
        {
          source: 'circle',
          type: 'event_rsvp',
          rebuilt: masked,
          transformed_type: 'EVENT_RSVP',
          is_event_registration: true,
        },
        {
          source: 'circle',
          type: masked,
          rebuilt: masked,
          transformed_type: masked.toUpperCase(),
          is_event_registration: false,
        },
      ]);
    });

    it('handles Unicode, quotes, multiple addresses, nulls and ordinary metadata without regex', async () => {
      const cases: [string | null, string | null][] = [
        [null, null],
        ['', ''],
        ['Ordinary community title', 'Ordinary community title'],
        [mailbox, masked],
        ['Élodie@example.test', 'É***@example.test'],
        ['😀person@example.test', '😀***@example.test'],
        ['"quoted person"@example.test', 'q***@example.test'],
        ['alice@one.test and bob@two.test', 'a***@two.test'],
        ['Meet @alice', 'M***@alice'],
      ];
      await t.db.analyst(ws, async (tx) => {
        for (const [input, expected] of cases) {
          const r = await tx.execute(sql`select analytics.mask_metadata(${input}::text) as value,
          analytics.mask_metadata(analytics.mask_metadata(${input}::text)) as again`);
          expect(r.rows).toEqual([{ value: expected, again: expected }]);
        }
      });
    });

    it('masks all free-text view projections and array elements, leaving stored data intact', async () => {
      for (const view of views) {
        const r = await t.db.analyst(ws, (tx) =>
          tx.execute(sql.raw(`select * from analytics.${view}`)),
        );
        expect(r.rows.length, view).toBeGreaterThan(0);
        expect(JSON.stringify(r.rows), view).not.toContain(mailbox);
        const foreign = await t.db.analyst(other, (tx) =>
          tx.execute(sql.raw(`select * from analytics.${view}`)),
        );
        expect(foreign.rows, view).toEqual([]);
      }
      const member = await t.db.analyst(ws, (tx) =>
        tx.execute(sql`select display_name, tags from analytics.members`),
      );
      expect(member.rows).toEqual([{ display_name: masked, tags: ['a***@a.test', 'a***@z.test'] }]);
      for (const [view, columns] of Object.entries({
        activity: ['title', 'type'],
        threads: ['title'],
        events: ['title', 'platform', 'connector'],
        connections: ['name', 'connector'],
        organisations: ['name'],
        segments: ['name', 'description'],
        tags: ['description'],
      })) {
        const r = await t.db.analyst(ws, (tx) =>
          tx.execute(sql.raw(`select ${columns.join(',')} from analytics.${view}`)),
        );
        for (const row of r.rows)
          expect(Object.values(row), view).toEqual(columns.map(() => masked));
      }
      // The presence_days_guard trigger rejects unknown bases before storage.
      const presence = await t.db.analyst(ws, (tx) =>
        tx.execute(sql`select basis from analytics.presence`),
      );
      expect(presence.rows).toEqual([{ basis: 'daily_active' }]);
      for (const view of ['activity', 'events', 'threads']) {
        const keys = await t.db.analyst(ws, (tx) =>
          tx.execute(sql.raw(`select thread_id from analytics.${view}`)),
        );
        expect(keys.rows, view).toEqual([{ thread_id: expectedThread }]);
      }
      const stored = await t.db.tenant(ws, (tx) =>
        tx.execute(sql`select payload->>'title' as title from activity_events`),
      );
      expect(stored.rows).toEqual([{ title: mailbox }]);
    });

    it('evaluates filters, transformations and ordering against masked values', async () => {
      const r = await t.db.analyst(ws, (tx) =>
        tx.execute(sql`select substring(title,1,24) || substring(title,25) as rebuilt,
      length(title) as size, case when title=${mailbox} then true else false end as matches,
      row_number() over(order by title) as rank from analytics.activity`),
      );
      expect(r.rows).toEqual([{ rebuilt: masked, size: masked.length, matches: false, rank: '1' }]);
      const unmaskedFilter = await t.db.analyst(ws, (tx) =>
        tx.execute(sql`select title from analytics.activity where title like 'private.analytics%'`),
      );
      expect(unmaskedFilter.rows).toEqual([]);
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`update workspace_settings set privacy='{}'::jsonb`),
      );
      const hidden = await t.db.analyst(ws, (tx) =>
        tx.execute(sql`select display_name from analytics.members`),
      );
      expect(hidden.rows).toEqual([{ display_name: null }]);
      await t.db.tenant(other, async (tx) => {
        const c = await seedConnection(tx);
        await seedIdentity(tx, c);
      });
      const empty = await t.db.analyst(other, (tx) =>
        tx.execute(sql`select tags from analytics.members`),
      );
      expect(empty.rows).toEqual([{ tags: [] }]);
    });
  },
);
