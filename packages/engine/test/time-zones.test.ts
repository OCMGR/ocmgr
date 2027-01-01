import { schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { scheduleSummaries } from '../src/attention-job.js';
import { classifyError } from '../src/errors.js';
import { readPreferences, savePreferences } from '../src/notifications.js';
import { operationsAccess } from '../src/operations-access.js';
import { activityDaily } from '../src/query.js';
import { databaseTimeZone } from '../src/time-zones.js';

const seedOpenItem = (tx: TenantTx, assignee: string) =>
  tx.insert(schema.attentionItems).values({
    principal: 'workspace',
    kind: 'failure',
    source: 'delivery',
    sourceKey: assignee,
    service: 'webhook',
    reason: 'failed',
    assignee,
  });

/** Chrome reports these names, which Debian's Postgres image does not have. */
describe.skipIf(databaseUrl() === null)('zone names a browser reports', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('counts activity by day in every zone the runtime knows', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const identity = await seedIdentity(tx, connection, { activity: 0 });
      await tx.insert(schema.activityEvents).values({
        connectionId: connection,
        identityId: identity.id,
        externalId: 'late',
        type: 'issue',
        // 01:30 on the 3rd in India.
        occurredAt: new Date('2026-09-02T20:00:00Z'),
      });
      const asOf = new Date('2026-09-03T06:00:00Z');
      expect(await activityDaily(tx, { tz: 'Asia/Calcutta', days: 2 }, asOf)).toEqual([
        { date: '2026-09-02', count: 0 },
        { date: '2026-09-03', count: 1 },
      ]);
      for (const tz of Intl.supportedValuesOf('timeZone'))
        expect(await activityDaily(tx, { tz, days: 1 }, asOf), tz).toHaveLength(1);
    });
  });

  it('counts both occurrences of midnight even at the start of the chart', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const identity = await seedIdentity(tx, connectionId);
      const times = [
        '2024-11-03T03:59:59Z',
        '2024-11-03T04:30:00Z',
        '2024-11-03T05:30:00Z',
        '2024-11-04T05:00:00Z',
      ];
      await tx.insert(schema.activityEvents).values(
        times.map((at) => ({
          identityId: identity.id,
          connectionId,
          externalId: at,
          type: 'issue',
          occurredAt: new Date(at),
        })),
      );
      const daily = (days: number) =>
        activityDaily(tx, { tz: 'America/Havana', days }, new Date('2024-11-03T12:00:00Z'));
      const today = { date: '2024-11-03', count: 2 };
      expect(await daily(1)).toEqual([today]);
      expect(await daily(2)).toEqual([{ date: '2024-11-02', count: 1 }, today]);
    });
  });

  it('rejects enabled workspace summaries but lets an owner repair old settings', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const access = operationsAccess({ type: 'user', id: 'asha' }, true, true);
      const target = 'workspace' as const;
      const settings = {
        target,
        connection: await seedConnection(tx, 'slack'),
        destination: 'CTEAM',
        events: [],
        summary: true,
        enabled: true,
        time: '09:00',
        timezone: 'Asia/Calcutta',
      };
      for (const input of [settings, { ...settings, daily: [] }]) {
        await expect(savePreferences(tx, access, input)).rejects.toThrow(/summaries are personal/);
      }
      expect((await readPreferences(tx, access, { target })).configured).toBe(false);
      // Personal summaries still accept the legacy zone and reach account validation.
      await expect(
        savePreferences(tx, access, { ...settings, target: 'personal' }),
      ).rejects.toThrow(/verified team account/);
      await tx.insert(schema.attentionPreferences).values({ recipient: 'workspace', settings });
      expect((await readPreferences(tx, access, { target })).settings).toEqual(settings);
      await savePreferences(tx, access, { ...settings, enabled: false });
      expect((await readPreferences(tx, access, { target })).settings).toMatchObject({
        enabled: false,
        timezone: 'Asia/Kolkata',
      });
      await savePreferences(tx, access, {
        ...settings,
        summary: false,
        events: ['opened'],
        expected: { summary: true },
      });
      expect((await readPreferences(tx, access, { target })).settings).toMatchObject({
        enabled: true,
        summary: false,
        events: ['opened'],
      });
    });
  });

  it('keeps a single ISO key across DateStyle changes and respects earlier non-ISO keys', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const settings = { enabled: true, summary: true, time: '09:00', timezone: 'UTC', events: [] };
      for (const recipient of ['user:asha', 'user:bo']) {
        await tx.insert(schema.attentionPreferences).values({ recipient, settings });
        await seedOpenItem(tx, recipient);
      }
      await tx.insert(schema.attentionNotifications).values({
        recipient: 'user:bo',
        key: 'summary:01/06/2026',
        kind: 'summary',
        state: 'sent',
      });
      // A delayed sweep must not make a February 6 key suppress June 2.
      await tx.insert(schema.attentionNotifications).values({
        recipient: 'user:bo',
        key: 'summary:02/06/2026',
        kind: 'summary',
        state: 'sent',
        createdAt: sql`now() - interval '15 days'`,
      });
      for (const style of ['German, DMY', 'SQL, MDY', 'SQL, DMY', 'Postgres, MDY', 'ISO, MDY']) {
        await tx.execute(sql`select set_config('DateStyle',${style},true)`);
        await scheduleSummaries(tx, new Date('2026-06-01T10:00:00Z'));
      }
      await scheduleSummaries(tx, new Date('2026-06-02T09:00:00Z'));
      const n = schema.attentionNotifications;
      expect(
        await tx.select({ recipient: n.recipient, key: n.key }).from(n).orderBy(n.recipient, n.key),
      ).toEqual([
        { recipient: 'user:asha', key: 'summary:2026-06-01' },
        { recipient: 'user:asha', key: 'summary:2026-06-02' },
        { recipient: 'user:bo', key: 'summary:01/06/2026' },
        { recipient: 'user:bo', key: 'summary:02/06/2026' },
        { recipient: 'user:bo', key: 'summary:2026-06-02' },
      ]);
    });
  });

  it.each([
    ['America/Havana', '2026-11-02T13:35:00Z', '2026-11-02'],
    ['Africa/Casablanca', '2026-11-02T13:35:00Z', '2026-11-02'],
    ['Pacific/Kiritimati', '2026-01-04T10:00:00Z', '2026-01-05'],
  ] as const)(
    'uses the worker clock at the weekday cutoff in %s',
    async (timezone, instant, day) => {
      const ws = await seedWorkspace(t.system);
      const at = new Date(instant);
      const time = new Intl.DateTimeFormat('en-GB', {
        timeZone: timezone,
        timeStyle: 'short',
      }).format(at);
      await t.db.tenant(ws, async (tx) => {
        const recipient = 'user:asha';
        await tx.insert(schema.attentionPreferences).values({
          recipient,
          settings: { enabled: true, summary: true, time, timezone, events: [] },
        });
        await seedOpenItem(tx, recipient);
        await scheduleSummaries(tx, new Date(at.getTime() - 1000));
        expect(await tx.select().from(schema.attentionNotifications)).toHaveLength(0);
        await scheduleSummaries(tx, at);
        expect(await tx.select().from(schema.attentionNotifications)).toMatchObject([
          { key: `summary:${day}` },
        ]);
      });
    },
  );

  it('keeps fixed-offset summaries on database time when Chicago observes summer time', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const recipient = 'user:asha';
      await tx.insert(schema.attentionPreferences).values({
        recipient,
        settings: { enabled: true, summary: true, time: '00:00', timezone: 'CST', events: [] },
      });
      await seedOpenItem(tx, recipient);
      await scheduleSummaries(tx, new Date('2026-07-06T05:30:00Z'));
      expect(await tx.select().from(schema.attentionNotifications)).toHaveLength(0);
      await scheduleSummaries(tx, new Date('2026-07-06T06:00:00Z'));
      expect(await tx.select().from(schema.attentionNotifications)).toMatchObject([
        { key: 'summary:2026-07-06' },
      ]);
    });
  });

  it('reads a summary saved under a name the database no longer knows', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(
        sql`insert into attention_preferences(recipient,settings) values('user:asha','{"enabled":true,"summary":true,"time":"09:00","timezone":"Asia/Calcutta","events":[]}')`,
      );
      await seedOpenItem(tx, 'user:asha');
      await scheduleSummaries(tx, new Date('2026-12-21T05:00:00Z'));
      expect(await tx.select().from(schema.attentionNotifications)).toMatchObject([
        { recipient: 'user:asha', key: 'summary:2026-12-21', kind: 'summary' },
      ]);
    });
  });

  it('leaves out only the summaries in a zone nobody knows', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      for (const [who, zone] of [
        ['asha', 'Asia/Kolkata'],
        ['bo', 'Mars/Olympus_Mons'],
      ])
        await tx.execute(
          sql`insert into attention_preferences(recipient,settings) values(${`user:${who}`},${JSON.stringify({ enabled: true, summary: true, time: '09:00', timezone: zone, events: [] })}::jsonb)`,
        );
      await seedOpenItem(tx, 'user:asha');
      await seedOpenItem(tx, 'user:bo');
      await scheduleSummaries(tx, new Date('2026-12-21T05:00:00Z'));
      const scheduled = await tx.select().from(schema.attentionNotifications);
      expect(scheduled.map((n) => n.recipient)).toEqual(['user:asha']);
    });
  });

  it('says a zone the database does not know is not supported', async () => {
    const refused = await t.system
      .execute(sql`select now() at time zone ${'Mars/Olympus_Mons'}`)
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(classifyError(refused)).toMatchObject({ code: 'USAGE', kind: 'invalid_input' });
  });

  it('keeps every abbreviation Postgres reads for itself', async () => {
    const { rows } = await t.system.execute<{ abbrev: string }>(
      sql`select abbrev from pg_timezone_abbrevs where abbrev not in ('GMT','UCT','UTC','Z','ZULU')`,
    );
    for (const { abbrev } of rows) {
      let read: string;
      try {
        read = databaseTimeZone(abbrev);
      } catch {
        continue;
      }
      expect(read).toBe(abbrev);
    }
  });

  it('reads an abbreviation as the fixed offset Postgres gives it', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const identity = await seedIdentity(tx, connection, { activity: 0 });
      await tx.insert(schema.activityEvents).values({
        connectionId: connection,
        identityId: identity.id,
        externalId: 'summer',
        type: 'issue',
        // 23:30 at UTC-6, and 00:30 the next day in Chicago's summer time.
        occurredAt: new Date('2026-07-02T05:30:00Z'),
      });
      const asOf = new Date('2026-07-02T18:00:00Z');
      expect(await activityDaily(tx, { tz: 'CST', days: 2 }, asOf)).toEqual([
        { date: '2026-07-01', count: 1 },
        { date: '2026-07-02', count: 0 },
      ]);
    });
  });
});
