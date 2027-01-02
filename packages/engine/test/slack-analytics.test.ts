/**
 * Slack's member analytics export becomes presence: readers counted,
 * nothing invented, nobody created.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { classifyError } from '../src/errors.js';
import { configurePresence, listPresence } from '../src/presence.js';
import { recomputeProfiles } from '../src/profiles.js';
import { redactMember } from '../src/redact.js';
import {
  importSlackAnalytics,
  mapSlackAnalyticsHeaders,
  readSlackAnalytics,
  SLACK_ANALYTICS_COLUMNS,
  slackAnalyticsDay,
} from '../src/slack-analytics.js';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const HEADER = [
  'Name',
  'What I do',
  'Account type',
  'Days active',
  'Days active (Desktop)',
  'Messages posted',
  'Last active (UTC)',
  'Last active (Desktop) (UTC)',
  'Username',
  'Display name',
  'Email',
  'User ID',
];
const row = (name: string, days: number | string, last: string, id: string) =>
  [
    `Private ${name}`,
    'Reads a lot',
    'Member',
    String(days),
    String(days),
    '0',
    last,
    last,
    name.toLowerCase(),
    name,
    `${name.toLowerCase()}@private.test`,
    id,
  ]
    .map((cell) => (cell.includes(',') ? `"${cell}"` : cell))
    .join(',');

describe.skipIf(databaseUrl() === null)("Slack's member analytics export as presence", () => {
  let t: TestDatabase;
  const dir = mkdtempSync(join(tmpdir(), 'ocmgr-slack-analytics-'));
  tempDirs.push(dir);
  const imports = join(dir, 'imports');
  const file = (name: string, lines: string[]) => {
    const path = join(dir, name);
    writeFileSync(path, `${lines.join('\n')}\n`);
    return path;
  };
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  async function setup() {
    const ws = await seedWorkspace(t.system);
    const ids = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'slack');
      const ada = await seedIdentity(tx, connectionId, { externalId: 'U0ADA' });
      const bo = await seedIdentity(tx, connectionId, { externalId: 'U0BO' });
      const cy = await seedIdentity(tx, connectionId, { externalId: 'U0CY' });
      await recomputeProfiles(tx, [ada.memberId, bo.memberId, cy.memberId]);
      await configurePresence(tx, { connectionId, enabled: true });
      return { connectionId, ada, bo, cy };
    });
    const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
    const presence = () =>
      t.db.tenant(ws, (tx) =>
        tx
          .select({
            identityId: schema.presenceDays.identityId,
            day: schema.presenceDays.day,
            basis: schema.presenceDays.basis,
            firstAt: schema.presenceDays.firstAt,
            lastAt: schema.presenceDays.lastAt,
          })
          .from(schema.presenceDays),
      );
    return { ws, run, presence, ...ids };
  }

  it('records one daily_active per active member for a one-day export', async () => {
    const s = await setup();
    const path = file('one-day.csv', [
      HEADER.join(','),
      row('Ada', 1, '2026-09-28', 'U0ADA'),
      row('Bo', 0, '2026-09-20', 'U0BO'),
    ]);
    const result = await importSlackAnalytics(s.run, {
      connectionId: s.connectionId,
      file: path,
      from: '2026-09-28',
      to: '2026-09-28',
    });
    expect(result).toMatchObject({
      rangeDays: 1,
      basis: 'daily_active',
      columns: { userId: 'User ID', daysActive: 'Days active', lastActive: 'Last active (UTC)' },
      rows: 2,
      active: 1,
      inactive: 1,
      received: 1,
      changed: 1,
      unknown: 0,
    });
    expect(await s.presence()).toEqual([
      {
        identityId: s.ada.id,
        day: '2026-09-28',
        basis: 'daily_active',
        firstAt: null,
        lastAt: null,
      },
    ]);
  });

  it('counts unreadable cells as invalid without losing valid visits in the same export', async () => {
    const path = file('bad-cells.csv', [
      HEADER.join(','),
      row('Ada', 1, '2026-09-26T23:59:00-05:00', 'U0ADA'),
      row('Bo', '2,,1', 'Sep 26, 2026', 'U0BO'),
      row('Cy', 2, '2026-09-27 TBD', 'U0CY'),
    ]);
    expect(await readSlackAnalytics(path, { from: '2026-09-21', to: '2026-09-28' })).toMatchObject({
      invalid: 2,
      records: [{ externalId: 'U0ADA', day: '2026-09-26', basis: 'last_seen' }],
    });
  });
  it('records one date-only last_seen per active member on the last-active day of a weekly export, and nothing else', async () => {
    const s = await setup();
    const path = file('week.csv', [
      HEADER.join(','),
      row('Ada', 4, '2026-09-26', 'U0ADA'),
      // Slack's own date style, with the comma quoted.
      row('Bo', 2, 'Sep 23, 2026', 'U0BO'),
      // Active in the week by count, but its last-active day is after it.
      row('Cy', 1, '2026-10-01', 'U0CY'),
      row('Nobody', 0, '2026-09-01', 'U0NONE'),
    ]);
    const result = await importSlackAnalytics(s.run, {
      connectionId: s.connectionId,
      file: path,
      from: '2026-09-21',
      to: '2026-09-27',
    });
    expect(result).toMatchObject({
      rangeDays: 7,
      basis: 'last_seen',
      rows: 4,
      active: 2,
      inactive: 1,
      outsideRange: 1,
      invalid: 0,
      changed: 2,
    });
    // An export taken late undercounts visitors; the result says so in words.
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/^1 active member's last-active day falls after 2026-09-27/);
    expect(result.warnings[0]).toContain('Export straight after the period closes');
    const rows = await s.presence();
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        {
          identityId: s.ada.id,
          day: '2026-09-26',
          basis: 'last_seen',
          firstAt: null,
          lastAt: null,
        },
        { identityId: s.bo.id, day: '2026-09-23', basis: 'last_seen', firstAt: null, lastAt: null },
      ]),
    );
    // The visited count for the week is exact even though the shape is not.
    const week = await s.run((tx) => listPresence(tx, { from: '2026-09-21', to: '2026-09-27' }));
    expect(new Set(week.days.map((d) => d.memberId)).size).toBe(2);
    expect(week.perDay?.map((d) => d.day)).toEqual(['2026-09-23', '2026-09-26']);
    // Importing it again adds no visit day.
    expect(
      await importSlackAnalytics(s.run, {
        connectionId: s.connectionId,
        file: path,
        from: '2026-09-21',
        to: '2026-09-27',
      }),
    ).toMatchObject({ received: 2, changed: 0 });
  });

  it('counts unknown ids and never creates an identity, member, observation or activity', async () => {
    const s = await setup();
    const before = await s.run(async (tx) => ({
      identities: (await tx.select().from(schema.identities)).length,
      members: (await tx.select().from(schema.members)).length,
    }));
    const path = file('unknown.csv', [
      HEADER.join(','),
      row('Stranger', 3, '2026-09-25', 'U0STRANGER'),
      row('Ada', 3, '2026-09-25', 'U0ADA'),
    ]);
    const result = await importSlackAnalytics(s.run, {
      connectionId: s.connectionId,
      file: path,
      from: '2026-09-21',
      to: '2026-09-27',
    });
    expect(result).toMatchObject({ received: 2, changed: 1, unknown: 1 });
    expect(result.warnings).toEqual([
      '1 user id is not an account of this connection and recorded nothing. Ingest the Slack connection first, then import again.',
    ]);
    // Said in the result's words, and not left as the source's
    // error: an export routinely names guests, bots and deactivated accounts.
    const [source] = await s.run((tx) =>
      tx
        .select({ lastError: schema.presenceSources.lastError })
        .from(schema.presenceSources)
        .where(eq(schema.presenceSources.connectionId, s.connectionId)),
    );
    expect(source?.lastError).toBeNull();
    await s.run(async (tx) => {
      expect((await tx.select().from(schema.identities)).length).toBe(before.identities);
      expect((await tx.select().from(schema.members)).length).toBe(before.members);
      expect(await tx.select().from(schema.observations)).toEqual([]);
      expect(await tx.select().from(schema.activityEvents)).toEqual([]);
      // No email, name or other column of the export was stored anywhere.
      const persisted = JSON.stringify({
        presence: await tx.select().from(schema.presenceDays),
        audit: await tx.select().from(schema.auditEvents),
        sources: await tx.select().from(schema.presenceSources),
      });
      expect(persisted).not.toContain('private.test');
      expect(persisted).not.toContain('Private');
      expect(persisted).not.toContain('Reads a lot');
    });
  });

  it('refuses an erased account, on that day and every later one', async () => {
    const s = await setup();
    await redactMember(t.db, s.ws, { memberId: s.bo.memberId, reason: 'Erasure test' });
    const path = file('erased.csv', [
      HEADER.join(','),
      row('Bo', 5, '2026-09-26', 'U0BO'),
      row('Ada', 5, '2026-09-26', 'U0ADA'),
    ]);
    const result = await importSlackAnalytics(s.run, {
      connectionId: s.connectionId,
      file: path,
      from: '2026-09-21',
      to: '2026-09-27',
    });
    expect(result).toMatchObject({ received: 2, changed: 1, erased: 1 });
    expect((await s.presence()).map((r) => r.identityId)).toEqual([s.ada.id]);
  });

  it('distinguishes visits before and after the selected range in import warnings', async () => {
    const s = await setup();
    const read = (lines: string[]) =>
      importSlackAnalytics(s.run, {
        connectionId: s.connectionId,
        file: file('outside.csv', [HEADER.join(','), ...lines]),
        from: '2026-09-21',
        to: '2026-09-27',
      });
    const early = row('Ada', 1, '2026-09-20', 'U0ADA');
    const before = await read([early]);
    expect(before).toMatchObject({ outsideRange: 1, received: 0 });
    expect(before.warnings).toHaveLength(1);
    expect(before.warnings[0]).toContain('before 2026-09-21');
    expect(before.warnings[0]).not.toContain('Export straight after');
    const mixed = await read([
      early,
      row('Bo', 1, '2026-09-28', 'U0BO'),
      row('Cy', 1, '2026-09-29', 'U0CY'),
    ]);
    expect(mixed).toMatchObject({ outsideRange: 3, received: 0 });
    expect(mixed.warnings).toEqual([
      expect.stringMatching(/^1 .*before 2026-09-21/),
      expect.stringMatching(/^2 .*after 2026-09-27/),
    ]);
    expect(await s.presence()).toEqual([]);
  });
  it('ignores a column it does not know: the same rows, the same counts', async () => {
    const plain = await setup();
    const extended = await setup();
    const lines = [row('Ada', 2, '2026-09-24', 'U0ADA'), row('Bo', 1, '2026-09-22', 'U0BO')];
    const a = await importSlackAnalytics(plain.run, {
      connectionId: plain.connectionId,
      file: file('plain.csv', [HEADER.join(','), ...lines]),
      from: '2026-09-21',
      to: '2026-09-27',
    });
    const b = await importSlackAnalytics(extended.run, {
      connectionId: extended.connectionId,
      file: file('extended.csv', [
        [...HEADER, 'Phone number', 'Huddles joined'].join(','),
        ...lines.map((l, i) => `${l},+44 7700 90000${i},${i}`),
      ]),
      from: '2026-09-21',
      to: '2026-09-27',
    });
    const { connectionId: _a, ...left } = a;
    const { connectionId: _b, ...right } = b;
    expect(right).toEqual(left);
    const days = (rows: Awaited<ReturnType<typeof plain.presence>>, ids: string[]) =>
      rows.map((r) => [ids.indexOf(r.identityId), r.day, r.basis]).sort();
    expect(days(await extended.presence(), [extended.ada.id, extended.bo.id])).toEqual(
      days(await plain.presence(), [plain.ada.id, plain.bo.id]),
    );
    expect(JSON.stringify(await extended.presence())).not.toContain('7700');
  });

  it('fails naming a missing required header, before writing anything', async () => {
    const s = await setup();
    const without = (drop: string) =>
      file(`no-${drop}.csv`, [
        HEADER.filter((h) => h !== drop).join(','),
        HEADER.filter((h) => h !== drop)
          .map(() => '1')
          .join(','),
      ]);
    const error = async (path: string, to = '2026-09-27') =>
      importSlackAnalytics(s.run, {
        connectionId: s.connectionId,
        file: path,
        from: '2026-09-21',
        to,
      }).then(
        () => null,
        (err: unknown) => classifyError(err),
      );
    expect(await error(without('User ID'))).toMatchObject({
      code: 'USAGE',
      message: expect.stringContaining('"User ID"'),
    });
    expect(await error(without('Days active'))).toMatchObject({
      message: expect.stringContaining('"Days active"'),
    });
    expect(await error(without('Last active (UTC)'))).toMatchObject({
      message: expect.stringContaining('"Last active (UTC)"'),
    });
    // A one-day export does not need the last-active column.
    expect(await error(without('Last active (UTC)'), '2026-09-21')).toBeNull();
    expect(await s.presence()).toEqual([]);
  });

  it('writes nothing on a dry run, and reports what it would have recorded', async () => {
    const s = await setup();
    const path = file('dry.csv', [HEADER.join(','), row('Ada', 1, '2026-09-28', 'U0ADA')]);
    const dry = await importSlackAnalytics(s.run, {
      connectionId: s.connectionId,
      file: path,
      from: '2026-09-28',
      to: '2026-09-28',
      dry_run: true,
    });
    expect(dry).toMatchObject({ dryRun: true, active: 1, received: 1, changed: 1 });
    expect(await s.presence()).toEqual([]);
  });

  it('refuses a served call whose file is outside the import directory', async () => {
    const s = await setup();
    const outside = file('outside.csv', [HEADER.join(','), row('Ada', 1, '2026-09-28', 'U0ADA')]);
    writeFileSync(join(dir, 'placeholder'), '');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(imports, { recursive: true });
    const refused = await importSlackAnalytics(
      s.run,
      { connectionId: s.connectionId, file: outside, from: '2026-09-28', to: '2026-09-28' },
      { importRoot: imports },
    ).then(
      () => null,
      (err: unknown) => classifyError(err),
    );
    expect(refused).toMatchObject({ code: 'USAGE' });
    expect(refused?.message).toContain('import directory');
    expect(refused?.message).toContain('cannot upload a Slack analytics CSV');
    expect(refused?.message).toContain('A CSV member source does not import Slack analytics');
    // `..` out of the directory is the same refusal.
    await expect(
      importSlackAnalytics(
        s.run,
        {
          connectionId: s.connectionId,
          file: join(imports, '..', 'outside.csv'),
          from: '2026-09-28',
          to: '2026-09-28',
        },
        { importRoot: imports },
      ),
    ).rejects.toThrow('import directory');
    const scoped = join(imports, s.ws);
    mkdirSync(scoped, { recursive: true });
    const sibling = join(imports, 'other-workspace');
    mkdirSync(sibling, { recursive: true });
    const siblingFile = join(sibling, 'analytics.csv');
    writeFileSync(siblingFile, `${HEADER.join(',')}\n${row('Ada', 1, '2026-09-28', 'U0ADA')}\n`);
    await expect(
      importSlackAnalytics(
        s.run,
        { connectionId: s.connectionId, file: siblingFile, from: '2026-09-28', to: '2026-09-28' },
        { importRoot: imports },
      ),
    ).rejects.toThrow('import directory');
    const inside = join(scoped, 'inside.csv');
    writeFileSync(inside, `${HEADER.join(',')}\n${row('Ada', 1, '2026-09-28', 'U0ADA')}\n`);
    expect(
      await importSlackAnalytics(
        s.run,
        { connectionId: s.connectionId, file: inside, from: '2026-09-28', to: '2026-09-28' },
        { importRoot: imports },
      ),
    ).toMatchObject({ changed: 1 });
    expect(await s.presence()).toHaveLength(1);
  });

  it('lets the database hold a date-only last_seen, and still refuses half a snapshot or an untimed visit', async () => {
    const s = await setup();
    const insert = (values: Record<string, unknown>) =>
      s
        .run((tx) =>
          tx.insert(schema.presenceDays).values({
            connectionId: s.connectionId,
            identityId: s.ada.id,
            day: '2026-09-26',
            ...values,
          } as typeof schema.presenceDays.$inferInsert),
        )
        .then(
          () => 'ok',
          (err: unknown) => String((err as { cause?: unknown }).cause ?? err),
        );
    expect(await insert({ basis: 'last_seen' })).toBe('ok');
    expect(
      await insert({
        basis: 'last_seen',
        day: '2026-09-25',
        firstAt: new Date('2026-09-25T10:00:00Z'),
      }),
    ).toContain('Invalid daily presence bounds');
    expect(await insert({ basis: 'event', day: '2026-09-24' })).toContain(
      'Invalid daily presence bounds',
    );
    expect(
      await insert({
        basis: 'last_seen',
        day: '2026-09-23',
        firstAt: new Date('2026-09-23T10:00:00Z'),
        lastAt: new Date('2026-09-23T11:00:00Z'),
      }),
    ).toBe('ok');
    // And push still requires a snapshot's timestamps.
    const { pushPresence } = await import('../src/presence.js');
    await expect(
      s.run((tx) =>
        pushPresence(tx, {
          connectionId: s.connectionId,
          records: [{ externalId: 'U0ADA', day: '2026-09-22', basis: 'last_seen' }],
        }),
      ),
    ).rejects.toThrow('Observed visits require firstAt and lastAt');
  });

  it('refuses a connection that is not Slack, and one presence is off for', async () => {
    const ws = await seedWorkspace(t.system);
    const { generic, slack } = await t.db.tenant(ws, async (tx) => ({
      generic: await seedConnection(tx, 'generic'),
      slack: await seedConnection(tx, 'slack'),
    }));
    const path = file('kinds.csv', [HEADER.join(','), row('Ada', 1, '2026-09-28', 'U0ADA')]);
    const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
    for (const connectionId of [generic, slack])
      expect(
        classifyError(
          await importSlackAnalytics(run, {
            connectionId,
            file: path,
            from: '2026-09-28',
            to: '2026-09-28',
          }).catch((e: unknown) => e),
        ),
      ).toMatchObject({ code: 'USAGE' });
  });
});

describe('the export header mapping', () => {
  it('lists the headers it assumes and matches them by alias', () => {
    expect(SLACK_ANALYTICS_COLUMNS.userId.aliases[0]).toBe('User ID');
    expect(SLACK_ANALYTICS_COLUMNS.daysActive.aliases[0]).toBe('Days active');
    expect(SLACK_ANALYTICS_COLUMNS.lastActive.aliases[0]).toBe('Last active (UTC)');
    expect(mapSlackAnalyticsHeaders(['user_id', 'DAYS ACTIVE', 'last active'], true).index).toEqual(
      { userId: 0, daysActive: 1, lastActive: 2 },
    );
    // A platform-specific column is a different column.
    expect(() => mapSlackAnalyticsHeaders(['User ID', 'Days active (Desktop)'], false)).toThrow(
      '"Days active"',
    );
  });
  it('reads ISO and Slack-style dates and refuses an ambiguous one', () => {
    expect(slackAnalyticsDay('2026-09-26')).toBe('2026-09-26');
    expect(slackAnalyticsDay('2026-09-26 23:59:00')).toBe('2026-09-26');
    expect(slackAnalyticsDay('Sep 26, 2026')).toBe('2026-09-26');
    expect(slackAnalyticsDay('September 26, 2026')).toBe('2026-09-26');
    expect(slackAnalyticsDay('09/10/2026')).toBeNull();
    expect(slackAnalyticsDay('2026-02-30')).toBeNull();
    expect(slackAnalyticsDay('')).toBeNull();
  });
  it.each([
    '2026-09-26 23:59',
    '2026-09-26 23:59:00 UTC',
    '2026-09-26 23:59:00+0000',
    '2026-09-26 11:59:00 PM',
    '2026-09-26T23:59:00-05:00',
  ])('keeps the day printed in %s', (value) => {
    expect(slackAnalyticsDay(value)).toBe('2026-09-26');
  });
  it.each(['Septemberish 26, 2026', '2026-09-26 TBD', '2026-09-26T25:65:00Z'])(
    'does not invent a visit for an unreadable last-active cell %s',
    (value) => {
      expect(slackAnalyticsDay(value)).toBeNull();
    },
  );
  it('refuses a file it cannot open instead of hanging on an unhandled stream error', async () => {
    // A served path can resolve inside the import directory without naming a
    // readable file. `pipe` does not forward the read stream's error to the
    // parser, so the import must handle it explicitly to avoid hanging and
    // leaving an unhandled error in the serving process.
    const dir = mkdtempSync(join(tmpdir(), 'ocmgr-slack-analytics-'));
    tempDirs.push(dir);
    const range = { from: '2026-09-28', to: '2026-09-28' };
    for (const file of [join(dir, 'missing.csv'), dir]) {
      const error = await readSlackAnalytics(file, range).catch((e: unknown) => e);
      expect(classifyError(error)).toMatchObject({ code: 'USAGE' });
      // The served-path rule: a filesystem error does not name the path.
      expect(String((error as Error).message)).not.toContain(dir);
    }
  });
});
