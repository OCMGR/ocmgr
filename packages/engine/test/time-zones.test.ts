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
import { savePreferences } from '../src/notifications.js';
import type { OperationsAccess } from '../src/operations-access.js';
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

  it('saves the zone of a daily summary under the name the database knows', async () => {
    const ws = await seedWorkspace(t.system);
    const access = { human: true, owner: true, principal: 'user:asha' } as OperationsAccess;
    const settings = {
      target: 'workspace' as const,
      connection: crypto.randomUUID(),
      destination: 'C1',
      events: [],
      summary: true,
      time: '09:00',
      timezone: 'Asia/Calcutta',
    };
    await t.db.tenant(ws, async (tx) => {
      await savePreferences(tx, access, { ...settings, enabled: false });
      const [row] = await tx.select().from(schema.attentionPreferences);
      expect(row?.settings).toMatchObject({ timezone: 'Asia/Kolkata' });
    });
    // Turned on, it gets as far as the channel this workspace has not connected.
    const refused: Error = await t.db
      .tenant(ws, (tx) => savePreferences(tx, access, { ...settings, enabled: true }))
      .then(
        () => new Error('saved'),
        (error) => error,
      );
    expect(refused.message).not.toMatch(/time zone|saved/);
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
