import { randomBytes, randomUUID } from 'node:crypto';
import { schema, type TenantDb } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  pauseHosting,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  setHosting,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest } from '../src/ingest.js';
import { rebuildKeys } from '../src/keys.js';
import { matchIdentities } from '../src/match.js';
import { migrationJobs } from '../src/migration/jobs.js';
import { normalizeMigrationRecord } from '../src/migration/normalize.js';
import { listMigrationRecords, migrationRuntime } from '../src/migration/operations.js';
import {
  changeMigrationState,
  migrationHash,
  migrationStatus,
  stageMigrationPage,
  startMigration,
} from '../src/migration/state.js';
import {
  type MigrationDataset,
  MigrationPage,
  MigrationRecord,
  MigrationSourceError,
} from '../src/migration/types.js';
import {
  commitMigrationPage,
  expireMigrationPages,
  migrationReport,
  previewMigrationStep,
  runMigrationStep,
} from '../src/migration/worker.js';
import { getOrganisation } from '../src/organisations.js';
import { redactMember } from '../src/redact.js';
import { teamMemberIds } from '../src/team-state.js';
import { unmergeLink } from '../src/unmerge.js';

const time = '2026-09-11T10:00:00.000Z';
const contact = () =>
  normalizeMigrationRecord(
    {
      id: 'c_1',
      fullName: 'Ada',
      primaryEmail: 'ada@example.test',
      contact_tokens: 'one,two',
      profiles: 'https://github.com/ada,https://www.linkedin.com/in/ada',
      tags: 'champion,speaker',
      segment_names: 'Advocates',
      customFields: { consent: { type: 'boolean', value: false } },
    },
    { dataset: 'contacts', dialect: 's3', extractedAt: time, fallbackId: 'unused' },
  );
const page = (
  records: MigrationRecord[],
  nextCursor: string | null = null,
  total: number | null = records.length,
): MigrationPage => ({ records, nextCursor, total, rejected: 0, warnings: [] });

describe.skipIf(databaseUrl() === null)('Common Room migration persistence', () => {
  let t: TestDatabase, oldKey: string | undefined;
  beforeAll(async () => {
    oldKey = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    t = await freshDatabase();
    // Run this process's clock behind the database's, as a Docker VM's or
    // another host's can be: a new run must be steppable at once whichever
    // clock is ahead (CI flake 2026-12-13/14, every step answered `busy`).
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 200, shouldAdvanceTime: true });
  });
  afterAll(async () => {
    vi.useRealTimers();
    if (oldKey === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = oldKey;
    await t?.close();
  });
  async function setup(datasets: MigrationDataset[] = ['contacts', 'activities']) {
    const ws = await seedWorkspace(t.system);
    const connectionId = await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx, 'csv');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'commonroom', sourceWorkspace: 'room' } })
        .where(eq(schema.connections.id, id));
      return id;
    });
    const run = await t.db.tenant(ws, (tx) =>
      startMigration(tx, {
        connectionId,
        sourceWorkspace: 'room',
        datasets: datasets.map((dataset) => ({ dataset, transport: 'bundle' })),
      }),
    );
    return { ws, connectionId, run };
  }
  it.each(['bundle', 'direct'])('cleans %s records before storage and retry', async (path) => {
    const { ws, run } = await setup(['contacts']);
    const input = {
      id: run.id,
      dataset: 'contacts' as const,
      cursor: null,
      page: page([{ ...contact(), id: 'c\0_1', name: 'Ada\ud800', aliases: ['token:o\0ne'] }]),
    };
    const clean = { ...contact(), name: 'Ada�', aliases: ['token:one'] };
    if (path === 'bundle') {
      await t.db.tenant(ws, (tx) => stageMigrationPage(tx, input));
      expect(
        await t.db.tenant(ws, (tx) => stageMigrationPage(tx, { ...input, page: page([clean]) })),
      ).toMatchObject({ duplicate: true });
      expect(await runMigrationStep(t.db, ws, run.id)).toMatchObject({ status: 'processed' });
    } else {
      await t.db.tenant(ws, (tx) => commitMigrationPage(tx, input));
    }
    await t.db.tenant(ws, async (tx) => {
      const [row] = await tx.select().from(schema.migrationRecords);
      expect(row?.externalId).toBe('c_1');
      expect(row?.data).toMatchObject({ name: 'Ada�', aliases: ['token:one'] });
    });
  });
  it('keeps discrepancies even after two pages of distinct column names', async () => {
    const { ws, run } = await setup(['contacts']);
    for (let i = 0; i < 3; i++) {
      const columns = Array.from(
        { length: 50 },
        (_, j) =>
          `Column not imported: field-${i}-${j}. Add it to customColumns in manifest.json to keep it.`,
      );
      const data = page([], i === 2 ? null : String(i + 1), 0);
      if (i < 2) data.warnings = columns;
      else data.warnings = ['Incomplete export.'];
      await t.db.tenant(ws, (tx) =>
        commitMigrationPage(tx, {
          id: run.id,
          dataset: 'contacts',
          cursor: i ? String(i) : null,
          page: data,
        }),
      );
      if (i === 0) {
        const [receipt] = await t.db.tenant(ws, (tx) => tx.select().from(schema.migrationPages));
        expect(receipt?.digest).toBe(migrationHash(JSON.stringify(MigrationPage.parse(data))));
      }
    }
    const status = await t.db.tenant(ws, (tx) => migrationStatus(tx, run.id));
    expect(status.datasets[0]?.warnings).toHaveLength(100);
    expect(status.datasets[0]?.warnings[0]).toBe('Incomplete export.');
    expect(status.datasets[0]?.warnings.at(-1)).toMatch(/^More columns were not imported/);
  });
  it('skips reserved imported tags from normalized names, dictionary IDs and membership rows', async () => {
    const { ws, run } = await setup(['tags', 'contacts', 'memberships']);
    const record = (dataset: MigrationDataset, id: string, fields: Partial<MigrationRecord>) =>
      MigrationRecord.parse({ version: 1, dataset, id, extractedAt: time, ...fields });
    const pages: [MigrationDataset, MigrationRecord[]][] = [
      ['tags', [record('tags', 'l1', { name: ' TeAm ' })]],
      [
        'contacts',
        [
          record('contacts', 'literal', { tags: [' TEAM '] }),
          record('contacts', 'dictionary', { tagIds: ['l1'] }),
          record('contacts', 'relationship', {}),
        ],
      ],
      [
        'memberships',
        [
          record('memberships', 'membership', {
            contactId: 'relationship',
            membership: { kind: 'tag', targetId: 'l1' },
          }),
        ],
      ],
    ];
    for (const [dataset, records] of pages) {
      await t.db.tenant(ws, (tx) =>
        stageMigrationPage(tx, {
          id: run.id,
          dataset,
          cursor: null,
          page: page(records),
        }),
      );
      expect(await runMigrationStep(t.db, ws, run.id)).toMatchObject({
        status: 'processed',
        dataset,
      });
    }
    await t.db.tenant(ws, async (tx) => {
      const assigned = await tx
        .select({ id: schema.memberTags.memberId, name: schema.tags.name })
        .from(schema.memberTags)
        .innerJoin(schema.tags, eq(schema.tags.id, schema.memberTags.tagId));
      expect(assigned).toEqual([]);
      const ids = assigned.map((r) => r.id);
      expect(new Set(ids).size).toBe(0);
      expect(await teamMemberIds(tx, ids)).toEqual(new Set());
      const status = await migrationStatus(tx, run.id);
      for (const dataset of status.datasets)
        expect(dataset.warnings).toContain(
          'Reserved team tag skipped; staff classification requires workspace administration.',
        );
    });
  });
  it('applies segments from repeated contacts within and across pages without replaying profile data', async () => {
    const { ws, run } = await setup(['segments', 'contacts']);
    const commit = (
      dataset: MigrationDataset,
      records: MigrationRecord[],
      cursor: string | null = null,
      nextCursor: string | null = null,
    ) =>
      t.db.tenant(ws, (tx) =>
        commitMigrationPage(tx, {
          id: run.id,
          dataset,
          cursor,
          page: page(records, nextCursor, dataset === 'contacts' ? 4 : 1),
        }),
      );
    await commit('segments', [
      MigrationRecord.parse({
        dataset: 'segments',
        version: 1,
        id: 's_1',
        name: 'Readers',
        extractedAt: time,
      }),
    ]);
    const first = MigrationRecord.parse({
      version: 1,
      id: 'c_1',
      dataset: 'contacts',
      name: 'Ada',
      segments: ['Speakers'],
      extractedAt: time,
    });
    const repeat = {
      ...first,
      name: 'Later',
      tags: ['Ignored'],
      segments: ['Mentors', 'Speakers'],
    };
    await commit('contacts', [first, repeat], null, 'second');
    const later = '2026-09-12T10:00:00.000Z';
    const rest = [
      { ...repeat, segments: [], segmentIds: ['s_1'] },
      { ...repeat, segments: ['Writers'], extractedAt: later },
    ];
    await commit('contacts', rest, 'second');
    expect(await commit('contacts', rest, 'second')).toMatchObject({ duplicate: true });
    await t.db.tenant(ws, async (tx) => {
      const rows = await tx
        .select({ name: schema.segments.name, member: schema.segmentMembers.memberId })
        .from(schema.segmentMembers)
        .innerJoin(schema.segments, eq(schema.segmentMembers.segmentId, schema.segments.id));
      expect(rows.map((r) => r.name).sort()).toEqual(
        ['Mentors', 'Readers', 'Speakers', 'Writers'].map((name) => `Common Room: ${name}`),
      );
      expect(new Set(rows.map((r) => r.member)).size).toBe(1);
      const history = await tx
        .select({ name: schema.segments.name, at: schema.segmentMemberships.enteredAt })
        .from(schema.segmentMemberships)
        .innerJoin(schema.segments, eq(schema.segmentMemberships.segmentId, schema.segments.id));
      expect(history).toHaveLength(4);
      for (const row of history)
        expect(row.at.toISOString()).toBe(row.name === 'Common Room: Writers' ? later : time);
      const snapshots = await tx
        .select()
        .from(schema.migrationRecords)
        .where(eq(schema.migrationRecords.dataset, 'contacts'));
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]?.data?.name).toBe('Ada');
      expect(await tx.select().from(schema.tags)).toHaveLength(0);
      expect(await tx.select().from(schema.outboundEvents)).toHaveLength(0);
      const status = await migrationStatus(tx, run.id);
      expect(status.datasets.find((d) => d.dataset === 'contacts')).toMatchObject({
        imported: 1,
        duplicates: 3,
        retrieved: 4,
        unresolved: 0,
      });
    });
  });
  it('stores the email, company, bio and website of a contact exported with column labels', async () => {
    const { ws, run } = await setup(['contacts']);
    const record = normalizeMigrationRecord(
      {
        ID: 'c_1',
        Name: 'Ada',
        'Primary Email': 'ada@example.test',
        Email: 'other@example.test',
        'Organization Name': 'Engines',
        Bio: 'Mathematician',
        Website: 'ada.example',
      },
      { dataset: 'contacts', dialect: 'product', extractedAt: time, fallbackId: 'unused' },
    );
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: run.id,
        dataset: 'contacts',
        cursor: null,
        page: page([record]),
      }),
    );
    const observed = await t.db.tenant(ws, (tx) => tx.select().from(schema.observations));
    expect(observed.map(({ field, value }) => [field, value])).toEqual(
      expect.arrayContaining([
        ['name', 'Ada'],
        ['email', 'ada@example.test'],
        ['email', 'other@example.test'],
        ['company', 'Engines'],
        ['bio', 'Mathematician'],
        ['url', 'https://ada.example/'],
      ]),
    );
    expect(observed.every((o) => !o.verified)).toBe(true);
  });
  it('keeps precise coverage endpoints and imports one event per Activity ID', async () => {
    const { ws, run } = await setup();
    const oldest = '2026-09-01T12:34:56.123Z';
    const newest = '2026-09-01T12:34:56.123000001Z';
    const activity = (id: string, date: string) =>
      normalizeMigrationRecord(
        {
          'Activity ID': id,
          'Contact ID': 'c_1',
          'Activity Type': 'message',
          'Activity Timestamp': date,
        },
        { dataset: 'activities', dialect: 'product', extractedAt: time, fallbackId: randomUUID() },
      );
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: run.id,
        dataset: 'contacts',
        cursor: null,
        page: page([contact()]),
      }),
    );
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: run.id,
        dataset: 'activities',
        cursor: null,
        page: page([activity('a_1', newest), activity('a_2', oldest), activity('a_1', newest)]),
      }),
    );
    const report = await t.db.tenant(ws, (tx) => migrationReport(tx, run.id));
    expect(report.coverage).toMatchObject([{ records: 2, oldest, newest }]);
    expect(report.datasets.find((d) => d.dataset === 'activities')).toMatchObject({
      imported: 2,
      duplicates: 1,
      retrieved: 3,
    });
  });
  it('reports the exact activity range when the source writes long fractional seconds', async () => {
    const { ws, run } = await setup(['activities']);
    // `Date` alone reads this fraction as .640 (see `instantMillis`).
    const activity = normalizeMigrationRecord(
      {
        activityId: 'a_1',
        contactId: 'c_1',
        activityTime: '2026-09-01T00:15:00.06405700001Z',
        type: 'SlackPost',
      },
      { dataset: 'activities', dialect: 'api', extractedAt: time, fallbackId: 'unused' },
    );
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: run.id,
        dataset: 'activities',
        cursor: null,
        page: page([activity]),
      }),
    );
    const status = await t.db.tenant(ws, (tx) => migrationStatus(tx, run.id));
    expect(status.datasets).toMatchObject([
      { oldestAt: '2026-09-01T00:15:00.064Z', newestAt: '2026-09-01T00:15:00.064Z' },
    ]);
  });
  it('erases unresolved snapshots through later contact aliases without attributing activity', async () => {
    const { ws, connectionId, run } = await setup(['activities']);
    const activity = MigrationRecord.parse({
      version: 1,
      dataset: 'activities',
      id: 'early',
      contactId: 'token:two',
      occurredAt: time,
      activityType: 'message',
      extractedAt: time,
      url: 'https://example.test/private/ada',
    });
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: run.id,
        dataset: 'activities',
        cursor: null,
        page: page([activity, { ...activity, id: 'unrelated', contactId: 'other' }]),
      }),
    );
    await runMigrationStep(t.db, ws, run.id);
    const later = await t.db.tenant(ws, (tx) =>
      startMigration(tx, {
        connectionId,
        sourceWorkspace: 'room',
        datasets: [{ dataset: 'contacts', transport: 'bundle' }],
      }),
    );
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: later.id,
        dataset: 'contacts',
        cursor: null,
        page: page([contact()]),
      }),
    );
    const [identity] = await t.db.tenant(ws, (tx) => tx.select().from(schema.identities));
    if (!identity) throw new Error('missing contact');
    const [before] = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.migrationRecords)
        .where(eq(schema.migrationRecords.externalId, 'early')),
    );
    if (!before) throw new Error('missing unresolved activity');
    expect(before).toMatchObject({ identityId: null, status: 'unresolved' });
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.activityEvents))).toHaveLength(0);
    await redactMember(t.db, ws, { memberId: identity.memberId, reason: 'erase late contact' });
    const [after] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.migrationRecords).where(eq(schema.migrationRecords.id, before.id)),
    );
    expect(after).toMatchObject({
      data: null,
      externalId: '[erased]',
      identityId: null,
      status: 'unresolved',
    });
    expect(after?.redactedAt).not.toBeNull();
    const [unrelated] = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.migrationRecords)
        .where(eq(schema.migrationRecords.externalId, 'unrelated')),
    );
    expect(unrelated?.data).not.toBeNull();
    expect(unrelated?.redactedAt).toBeNull();
  });
  it.each([true, false])(
    'holds staged migration ingest only while hosting is paused (hosted: %s)',
    async (hosted) => {
      const { ws, run } = await setup(['contacts']);
      await t.db.tenant(ws, (tx) =>
        stageMigrationPage(tx, {
          id: run.id,
          dataset: 'contacts',
          cursor: null,
          page: page([contact()]),
        }),
      );
      await pauseHosting(t);
      const job = migrationJobs('http://localhost:3000', hosted).process;
      const ctx: JobContext = {
        db: t.db,
        now: () => new Date(),
        log: vi.fn(),
        enqueue: vi.fn(),
        jobId: randomUUID(),
        jobName: job.name,
      };
      const records = () => t.db.tenant(ws, (tx) => tx.select().from(schema.migrationRecords));
      await job.run({ workspaceId: ws, id: run.id }, ctx);
      expect(await records()).toHaveLength(hosted ? 0 : 1);
      if (hosted) {
        const [held] = await t.db.tenant(ws, (tx) => tx.select().from(schema.migrationPages));
        expect(held?.appliedAt).toBeNull();
        expect(held?.payload).not.toBeNull();
        await setHosting(t, null);
        await t.db.tenant(ws, (tx) =>
          tx.update(schema.migrationRuns).set({ nextAttemptAt: new Date(0) }),
        );
        await job.run({ workspaceId: ws, id: run.id }, ctx);
        expect(await records()).toHaveLength(1);
      }
    },
  );

  it('validates real domain writes with rollback and keeps source data opt-in', async () => {
    const { ws, run } = await setup(['contacts']);
    await t.db.tenant(ws, (tx) =>
      stageMigrationPage(tx, {
        id: run.id,
        dataset: 'contacts',
        cursor: null,
        page: page([contact()]),
      }),
    );
    const runtime = migrationRuntime(t.db, ws, 'http://localhost:3000');
    expect((await runtime.step(run.id, { dryRun: true })).status).toBe('processed');
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.identities))).toHaveLength(0);
    expect(
      (await t.db.tenant(ws, (tx) => migrationStatus(tx, run.id))).datasets[0]?.retrieved,
    ).toBe(0);
    await runtime.step(run.id);
    const minimal = await t.db.tenant(ws, (tx) =>
      listMigrationRecords(tx, { id: run.id, limit: 10, includeData: false }),
    );
    expect(minimal.records[0]).not.toHaveProperty('data');
    const expanded = await t.db.tenant(ws, (tx) =>
      listMigrationRecords(tx, { id: run.id, limit: 10, includeData: true }),
    );
    expect(expanded.records[0]?.data?.emails).toContain('ada@example.test');
  });
  it('expires staging at 30 days using restricted sweeper grants, retaining receipts', async () => {
    const { ws, run } = await setup(['contacts']);
    await t.db.tenant(ws, (tx) =>
      stageMigrationPage(tx, {
        id: run.id,
        dataset: 'contacts',
        cursor: null,
        page: page([contact()], 'second'),
      }),
    );
    await t.db.tenant(ws, (tx) =>
      stageMigrationPage(tx, { id: run.id, dataset: 'contacts', cursor: 'second', page: page([]) }),
    );
    // Age the page from the sweep’s frozen clock. Using the wall clock would
    // change its apparent age on each run and eventually stop it expiring.
    const frozen = new Date(Date.UTC(2026, 8, 14, 4, 0));
    await t.superuser.query(
      "update migration_pages set created_at=$3::timestamptz-interval '31 days' where run_id=$1 and cursor_key=$2",
      [
        run.id,
        (await import('../src/migration/state.js')).migrationCursorKey(null),
        frozen.toISOString(),
      ],
    );
    const sweepAt = (minute: number): JobContext => ({
      db: t.db,
      jobId: randomUUID(),
      jobName: 'migration.sweep',
      now: () => new Date(frozen.getTime() + minute * 60_000),
      log: () => {},
      enqueue: async () => randomUUID(),
    });
    const sweep = migrationJobs('http://localhost:3000').sweep;
    // The sweeper holds UPDATE on `payload` and no SELECT of it, so a cleared
    // row is excluded using its nonsecret expiry marker instead.
    const versions = async () =>
      (
        await t.superuser.query<{ id: string; v: string }>(
          'select id, xmin::text v from migration_pages order by id',
        )
      ).rows;
    await sweep.run({}, sweepAt(37));
    const untouched = await versions();
    expect(
      (await t.db.tenant(ws, (tx) => tx.select().from(schema.migrationPages))).filter(
        (p) => p.payload === null,
      ),
    ).toHaveLength(0);
    await sweep.run({}, sweepAt(0));
    const pages = await t.db.tenant(ws, (tx) => tx.select().from(schema.migrationPages));
    expect(pages).toHaveLength(2);
    expect(pages.filter((p) => p.payload === null)).toHaveLength(1);
    const cleared = await versions();
    expect(cleared.filter((r, i) => r.v !== untouched[i]?.v)).toHaveLength(1);
    // A later minute sweep leaves the already-cleared row alone.
    await sweep.run({}, sweepAt(41));
    expect(await versions()).toEqual(cleared);
    const beforePreview = await t.db.tenant(ws, (tx) => migrationStatus(tx, run.id));
    await expect(
      migrationRuntime(t.db, ws, 'http://localhost:3000').step(run.id, { dryRun: true }),
    ).rejects.toThrow('Recreate the export');
    expect(await t.db.tenant(ws, (tx) => migrationStatus(tx, run.id))).toEqual(beforePreview);
    expect((await runMigrationStep(t.db, ws, run.id)).status).toBe('paused');
    expect((await t.db.tenant(ws, (tx) => migrationStatus(tx, run.id))).error).toContain(
      'Recreate the export',
    );
  });
  it.each(['erasure', 'expiry'])(
    'refuses a staged page cleared by %s between the worker read and commit',
    async (operation) => {
      const { ws, run } = await setup(['contacts']);
      const input = {
        id: run.id,
        dataset: 'contacts' as const,
        cursor: null,
        page: page([contact()]),
      };
      const staged = await t.db.tenant(ws, (tx) => stageMigrationPage(tx, input));
      const db: TenantDb = {
        ...t.db,
        tenant: async (workspaceId, work) => {
          const result = await t.db.tenant(workspaceId, work);
          if (MigrationPage.safeParse(result).success) {
            if (operation === 'erasure') {
              const member = await t.db.tenant(ws, async (tx) =>
                seedIdentity(tx, await seedConnection(tx)),
              );
              await redactMember(t.db, ws, { memberId: member.memberId, reason: 'clear staging' });
            } else {
              await t.superuser.query('update migration_pages set created_at=$1 where id=$2', [
                '2000-01-01',
                staged.id,
              ]);
              expect(
                await t.db.sweeper((tx) => expireMigrationPages(tx, new Date('2000-02-01'))),
              ).toBe(1);
            }
          }
          return result;
        },
      };
      expect((await runMigrationStep(db, ws, run.id)).status).toBe('paused');
      const status = await t.db.tenant(ws, (tx) => migrationStatus(tx, run.id));
      expect(status.error).toContain('Recreate the export');
      expect(status.datasets[0]?.retrieved).toBe(0);
      await t.db.tenant(ws, (tx) => changeMigrationState(tx, run.id, 'resume'));
      expect((await runMigrationStep(t.db, ws, run.id)).status).toBe('paused');
      expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.migrationRecords))).toHaveLength(
        0,
      );
    },
  );
  it('expires beyond the first thousand receipts and never revisits cleared pages', async () => {
    const { ws, run } = await setup(['contacts']);
    const old = new Date(Date.now() - 31 * 86400000);
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.migrationPages).values(
        Array.from({ length: 1005 }, (_, i) => ({
          runId: run.id,
          dataset: 'contacts',
          cursorKey: `expiry-${i}`,
          digest: `digest-${i}`,
          createdAt: old,
          payload: i === 0 ? null : { records: [] },
        })),
      );
      await tx.insert(schema.migrationPages).values({
        runId: run.id,
        dataset: 'contacts',
        cursorKey: 'recent',
        digest: 'recent',
        payload: {},
      });
    });
    expect(await t.db.sweeper((tx) => expireMigrationPages(tx))).toBe(1000);
    expect(await t.db.sweeper((tx) => expireMigrationPages(tx))).toBe(5);
    expect(await t.db.sweeper((tx) => expireMigrationPages(tx))).toBe(0);
    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.migrationPages));
    expect(rows.filter((r) => r.payloadExpiredAt !== null)).toHaveLength(1005);
    expect(rows.filter((r) => r.payload !== null)).toHaveLength(1);
    const expired = rows.find((r) => r.payloadExpiredAt !== null);
    expect(expired).toBeDefined();
    await expect(
      t.superuser.query('update migration_pages set payload = $1 where id = $2', [
        { restored: true },
        expired?.id,
      ]),
    ).rejects.toThrow('expired migration payload');

    await expect(
      t.db.sweeper((tx) =>
        tx.select({ payload: schema.migrationPages.payload }).from(schema.migrationPages),
      ),
    ).rejects.toThrow();
  });

  it('pauses expired credentials, respects rate-limit clocks and resumes the committed cursor', async () => {
    const { ws, run } = await setup(['contacts']);
    await t.superuser.query("update migration_streams set transport='rest' where run_id=$1", [
      run.id,
    ]);
    const factory = async () => ({
      transport: 'rest' as const,
      workspace: async () => 'room',
      page: async () => {
        throw new MigrationSourceError('auth');
      },
    });
    await runMigrationStep(t.db, ws, run.id, factory);
    expect((await t.db.tenant(ws, (tx) => migrationStatus(tx, run.id))).status).toBe(
      'needs_reauth',
    );
    await t.db.tenant(ws, (tx) => changeMigrationState(tx, run.id, 'resume'));
    await runMigrationStep(t.db, ws, run.id, async () => ({
      ...(await factory()),
      page: async () => {
        throw new MigrationSourceError('rate_limit', 90);
      },
    }));
    const status = await t.db.tenant(ws, (tx) => migrationStatus(tx, run.id));
    expect(status.status).toBe('pending');
    expect(Date.parse(status.nextAttemptAt) - Date.now()).toBeGreaterThan(80000);
    const previewSource = vi.fn(factory);
    expect((await previewMigrationStep(t.db, ws, run.id, previewSource)).status).toBe('busy');
    expect(previewSource).not.toHaveBeenCalled();
    expect(await t.db.tenant(ws, (tx) => migrationStatus(tx, run.id))).toEqual(status);
    expect((await runMigrationStep(t.db, ws, run.id, factory)).status).toBe('busy');
    await t.db.tenant(ws, (tx) => changeMigrationState(tx, run.id, 'resume'));
    expect(
      (
        await runMigrationStep(t.db, ws, run.id, async () => ({
          ...(await factory()),
          page: async (_dataset, cursor) => {
            // Even after the backoff is cleared, preview respects this live page's lease.
            expect((await previewMigrationStep(t.db, ws, run.id, previewSource)).status).toBe(
              'busy',
            );
            expect(previewSource).not.toHaveBeenCalled();
            expect(cursor).toBeNull();
            return page([contact()]);
          },
        }))
      ).status,
    ).toBe('processed');
  });
  it('does not commit a vendor page returned after cancellation', async () => {
    const { ws, run } = await setup(['contacts']);
    await t.superuser.query("update migration_streams set transport='rest' where run_id=$1", [
      run.id,
    ]);
    await runMigrationStep(t.db, ws, run.id, async () => ({
      transport: 'rest',
      workspace: async () => 'room',
      page: async () => {
        await t.db.tenant(ws, (tx) => changeMigrationState(tx, run.id, 'cancel'));
        return page([contact()]);
      },
    }));
    expect((await t.db.tenant(ws, (tx) => migrationStatus(tx, run.id))).status).toBe('cancelled');
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.identities))).toHaveLength(0);
  });
  it('resolves dictionary IDs, typed fields and explicit memberships without replacing derived organization counts', async () => {
    const { ws, run } = await setup([
      'tags',
      'customFields',
      'organizations',
      'contacts',
      'memberships',
    ]);
    const normalize = (raw: unknown, dataset: MigrationDataset) =>
      normalizeMigrationRecord(raw, {
        dataset,
        dialect: 'api',
        extractedAt: time,
        fallbackId: 'unused',
      });
    for (const [dataset, records] of [
      ['tags', [normalize({ id: 'l_7', name: 'Champion' }, 'tags')]],
      [
        'customFields',
        [
          normalize(
            { id: 'cf_8', name: 'Joined program', valueType: 'date', entityTypes: ['contact'] },
            'customFields',
          ),
        ],
      ],
      [
        'organizations',
        [
          normalize(
            {
              id: 'o_1',
              name: 'Acme',
              primaryDomain: 'acme.test',
              employees: 100,
              contactsCount: 40,
            },
            'organizations',
          ),
        ],
      ],
      [
        'contacts',
        [
          normalize(
            {
              id: 'c_1',
              fullName: 'Ada',
              primaryEmail: 'ada@acme.test',
              tags: ['l_7'],
              customFields: { cf_8: { type: 'date', value: time } },
            },
            'contacts',
          ),
        ],
      ],
      [
        'memberships',
        [
          MigrationRecord.parse({
            version: 1,
            dataset: 'memberships',
            id: 'm_1',
            contactId: 'c_1',
            membership: { kind: 'organization', targetId: 'o_1' },
            extractedAt: time,
          }),
        ],
      ],
    ] as [MigrationDataset, MigrationRecord[]][])
      await t.db.tenant(ws, (tx) =>
        commitMigrationPage(tx, { id: run.id, dataset, cursor: null, page: page(records) }),
      );
    const tags = await t.db.tenant(ws, (tx) => tx.select().from(schema.tags));
    expect(tags.map((t) => t.name)).toEqual(['Champion']);
    const fields = await t.db.tenant(ws, (tx) => tx.select().from(schema.customFields));
    expect(fields[0]).toMatchObject({
      key: 'commonroom:cf_8',
      name: 'Joined program',
      valueType: 'date',
    });
    const org = await t.db.tenant(ws, (tx) => getOrganisation(tx, 'domain:acme.test'));
    expect(org.members).toBe(1);
    expect(org.employees).toBeUndefined();
    expect(org.sourceAssertions[0]).toMatchObject({
      reportedEmployees: 100,
      reportedContacts: 40,
      matchedBy: 'exact_domain',
    });
    const memberships = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.migrationRecords)
        .where(eq(schema.migrationRecords.dataset, 'memberships')),
    );
    expect(memberships[0]?.identityId).toBeTruthy();
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.outboundEvents))).toHaveLength(0);
  });
  it('resolves subsequent activity-only extracts against the original vendor mapping', async () => {
    const { ws, connectionId, run } = await setup(['contacts']);
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: run.id,
        dataset: 'contacts',
        cursor: null,
        page: page([contact()]),
      }),
    );
    await runMigrationStep(t.db, ws, run.id);
    const next = await t.db.tenant(ws, (tx) =>
      startMigration(tx, {
        connectionId,
        sourceWorkspace: 'room',
        datasets: [{ dataset: 'activities', transport: 'bundle' }],
      }),
    );
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: next.id,
        dataset: 'activities',
        cursor: null,
        page: page([
          MigrationRecord.parse({
            version: 1,
            dataset: 'activities',
            id: 'later',
            contactId: 'token:two',
            occurredAt: time,
            activityType: 'message',
            extractedAt: time,
          }),
        ]),
      }),
    );
    expect((await t.db.tenant(ws, (tx) => migrationStatus(tx, next.id))).datasets[0]).toMatchObject(
      { imported: 1, unresolved: 0 },
    );
  });
  it('imports reversible account groups and activity through any S3 alias without automation', async () => {
    const { ws, run } = await setup();
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: run.id,
        dataset: 'contacts',
        cursor: null,
        page: page([contact()]),
      }),
    );
    const activity = normalizeMigrationRecord(
      {
        id: 'a_1',
        contact_token: 'two',
        activity_timestamp: time,
        activity_type: 'SlackPost',
        service_name: 'slack',
        content: 'PRIVATE',
      },
      { dataset: 'activities', dialect: 's3', extractedAt: time, fallbackId: 'unused' },
    );
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: run.id,
        dataset: 'activities',
        cursor: null,
        page: page([activity]),
      }),
    );
    await t.db.tenant(ws, async (tx) => {
      const links = await tx.select().from(schema.links);
      expect(links).toHaveLength(2);
      expect(links.every((l) => l.method === 'import' && !l.pinned)).toBe(true);
      expect(new Set((await tx.select().from(schema.identities)).map((i) => i.memberId)).size).toBe(
        1,
      );
      const obs = await tx.select().from(schema.observations);
      expect(obs.every((o) => !o.verified)).toBe(true);
      const events = await tx.select().from(schema.activityEvents);
      expect(events).toHaveLength(1);
      expect(JSON.stringify(events)).not.toContain('PRIVATE');
      expect(await tx.select().from(schema.outboundEvents)).toHaveLength(0);
      expect(await tx.select().from(schema.enrichmentRequests)).toHaveLength(0);
      expect(await tx.select().from(schema.segmentMemberships)).toHaveLength(1);
      expect((await migrationStatus(tx, run.id)).datasets.every((d) => d.imported === 1)).toBe(
        true,
      );
    });
  });
  it('commits domain changes and cursor atomically and makes page receipts idempotent', async () => {
    const { ws, run } = await setup(['contacts']);
    const input = {
      id: run.id,
      dataset: 'contacts' as const,
      cursor: null,
      page: page([contact()], 'next', 1),
    };
    await expect(
      t.db.tenant(ws, async (tx) => {
        await commitMigrationPage(tx, input);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.identities))).toHaveLength(0);
    await t.db.tenant(ws, (tx) => commitMigrationPage(tx, input));
    expect(await t.db.tenant(ws, (tx) => commitMigrationPage(tx, input))).toEqual({
      duplicate: true,
    });
    await expect(
      t.db.tenant(ws, (tx) =>
        commitMigrationPage(tx, { ...input, cursor: 'next', page: page([], 'next', 1) }),
      ),
    ).rejects.toMatchObject({ kind: 'contract' });
    expect(
      (await t.db.tenant(ws, (tx) => migrationStatus(tx, run.id))).datasets[0]?.retrieved,
    ).toBe(1);
  });
  it('keeps a repaired link removed on a new extraction of the same source', async () => {
    const { ws, run, connectionId } = await setup(['contacts']);
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: run.id,
        dataset: 'contacts',
        cursor: null,
        page: page([contact()]),
      }),
    );
    const [link] = await t.db.tenant(ws, (tx) => tx.select().from(schema.links));
    if (!link) throw new Error('missing link');
    await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, link.id, { by: { type: 'user' }, reason: 'These are different people' }),
    );
    expect((await runMigrationStep(t.db, ws, run.id)).status).toBe('ready');
    const next = await t.db.tenant(ws, (tx) =>
      startMigration(tx, {
        connectionId,
        sourceWorkspace: 'room',
        datasets: [{ dataset: 'contacts', transport: 'bundle' }],
      }),
    );
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: next.id,
        dataset: 'contacts',
        cursor: null,
        page: page([contact()]),
      }),
    );
    expect(
      await t.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.links)
          .where(
            and(
              eq(schema.links.aIdentityId, link.aIdentityId),
              eq(schema.links.bIdentityId, link.bIdentityId),
              isNull(schema.links.removedAt),
            ),
          ),
      ),
    ).toHaveLength(0);
  });
  it('does not rebuild a corrected grouping when the vendor changes the primary token', async () => {
    const { ws, run, connectionId } = await setup(['contacts']);
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: run.id,
        dataset: 'contacts',
        cursor: null,
        page: page([contact()]),
      }),
    );
    const [removed] = await t.db.tenant(ws, (tx) => tx.select().from(schema.links));
    if (!removed) throw new Error('missing link');
    await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, removed.id, { by: { type: 'user' }, reason: 'Different people' }),
    );
    await runMigrationStep(t.db, ws, run.id);
    const next = await t.db.tenant(ws, (tx) =>
      startMigration(tx, {
        connectionId,
        sourceWorkspace: 'room',
        datasets: [{ dataset: 'contacts', transport: 'bundle' }],
      }),
    );
    const changed = MigrationRecord.parse({
      ...contact(),
      id: 'token:two',
      aliases: ['token:two', 'token:one'],
    });
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: next.id,
        dataset: 'contacts',
        cursor: null,
        page: page([changed]),
      }),
    );
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.links))).toHaveLength(2);
    expect(
      (await t.db.tenant(ws, (tx) => migrationStatus(tx, next.id))).datasets[0]?.unresolved,
    ).toBe(1);
  });
  it('counts repeated vendor activities as duplicates across extraction runs', async () => {
    const { ws, run, connectionId } = await setup();
    const activity = MigrationRecord.parse({
      version: 1,
      dataset: 'activities',
      id: 'a_1',
      contactId: 'c_1',
      occurredAt: time,
      activityType: 'message',
      extractedAt: time,
    });
    await t.db.tenant(ws, async (tx) => {
      await commitMigrationPage(tx, {
        id: run.id,
        dataset: 'contacts',
        cursor: null,
        page: page([contact()]),
      });
      await commitMigrationPage(tx, {
        id: run.id,
        dataset: 'activities',
        cursor: null,
        page: page([activity]),
      });
    });
    await runMigrationStep(t.db, ws, run.id);
    const next = await t.db.tenant(ws, (tx) =>
      startMigration(tx, {
        connectionId,
        sourceWorkspace: 'room',
        datasets: [{ dataset: 'activities', transport: 'bundle' }],
      }),
    );
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: next.id,
        dataset: 'activities',
        cursor: null,
        page: page([activity]),
      }),
    );
    expect((await t.db.tenant(ws, (tx) => migrationStatus(tx, next.id))).datasets[0]).toMatchObject(
      { imported: 0, duplicates: 1, retrieved: 1 },
    );
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.activityEvents))).toHaveLength(1);
  });
  it('clears staged copies in later runs and rejects erased aliases under a new primary token', async () => {
    const { ws, run, connectionId } = await setup(['contacts']);
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: run.id,
        dataset: 'contacts',
        cursor: null,
        page: page([contact()]),
      }),
    );
    await runMigrationStep(t.db, ws, run.id);
    const next = await t.db.tenant(ws, (tx) =>
      startMigration(tx, {
        connectionId,
        sourceWorkspace: 'room',
        datasets: [{ dataset: 'contacts', transport: 'bundle' }],
      }),
    );
    const changed = MigrationRecord.parse({ ...contact(), id: 'token:two' });
    await t.db.tenant(ws, (tx) =>
      stageMigrationPage(tx, {
        id: next.id,
        dataset: 'contacts',
        cursor: null,
        page: page([changed]),
      }),
    );
    const [identity] = await t.db.tenant(ws, (tx) => tx.select().from(schema.identities));
    if (!identity) throw new Error('missing identity');
    await redactMember(t.db, ws, { memberId: identity.memberId, reason: 'Customer erasure' });
    expect(
      (await t.db.tenant(ws, (tx) => tx.select().from(schema.migrationPages))).every(
        (p) => p.payload === null,
      ),
    ).toBe(true);
    expect((await runMigrationStep(t.db, ws, next.id)).status).toBe('paused');
    // A recreated export still cannot restore the erased person's old alias.
    const fresh = await t.db.tenant(ws, async (tx) => {
      await changeMigrationState(tx, next.id, 'cancel');
      return startMigration(tx, {
        connectionId,
        sourceWorkspace: 'room',
        datasets: [{ dataset: 'contacts', transport: 'bundle' }],
      });
    });
    await t.db.tenant(ws, (tx) =>
      stageMigrationPage(tx, {
        id: fresh.id,
        dataset: 'contacts',
        cursor: null,
        page: page([changed]),
      }),
    );
    expect((await runMigrationStep(t.db, ws, fresh.id)).status).toBe('processed');
    expect(
      (await t.db.tenant(ws, (tx) => migrationStatus(tx, fresh.id))).datasets[0],
    ).toMatchObject({ imported: 0, rejected: 1 });
  });
  it('records changing totals and refuses a multi-page cursor cycle', async () => {
    const { ws, run } = await setup(['contacts']);
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: run.id,
        dataset: 'contacts',
        cursor: null,
        page: page([contact()], 'a', 3),
      }),
    );
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: run.id,
        dataset: 'contacts',
        cursor: 'a',
        page: page([], 'b', 4),
      }),
    );
    await expect(
      t.db.tenant(ws, (tx) =>
        commitMigrationPage(tx, {
          id: run.id,
          dataset: 'contacts',
          cursor: 'b',
          page: page([], 'a', 4),
        }),
      ),
    ).rejects.toMatchObject({ kind: 'contract' });
    expect(
      (await t.db.tenant(ws, (tx) => migrationStatus(tx, run.id))).datasets[0]?.warnings.join(' '),
    ).toContain('Source total changed');
  });
  it('forces migration-to-native verified email matches into review', async () => {
    const { ws, run } = await setup(['contacts']);
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: run.id,
        dataset: 'contacts',
        cursor: null,
        page: page([contact()]),
      }),
    );
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const [ingestRun] = await tx
        .insert(schema.ingestRuns)
        .values({ connectionId, kind: 'backfill' })
        .returning();
      if (!ingestRun) throw new Error('missing native run');
      const result = await ingest(tx, {
        connectionId,
        ingestRunId: ingestRun.id,
        fragments: [
          {
            connectionId,
            ingestRunId: ingestRun.id,
            externalId: 'native-ada',
            source: 'github',
            field: 'email',
            value: 'ada@example.test',
            verified: true,
            observedAt: time,
          },
        ],
        activities: [],
      });
      await rebuildKeys(tx, result.touchedIdentityIds);
      const report = await matchIdentities(tx, 'all');
      expect(report.links.total).toBe(0);
      expect(report.review.created).toBeGreaterThan(0);
    });
  });
  it('cancels in-flight work and refuses stale page commits', async () => {
    const { ws, run } = await setup(['contacts']);
    await t.db.tenant(ws, (tx) => changeMigrationState(tx, run.id, 'cancel'));
    await expect(
      t.db.tenant(ws, (tx) =>
        commitMigrationPage(tx, {
          id: run.id,
          dataset: 'contacts',
          cursor: null,
          page: page([contact()]),
        }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await runMigrationStep(t.db, ws, run.id)).status).toBe('cancelled');
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.identities))).toHaveLength(0);
    // The import run the migration opened ends with it, rather than reading
    // `running` on the ops report for ever.
    const [ingestRun] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.ingestRuns).where(eq(schema.ingestRuns.id, run.ingestRunId)),
    );
    expect(ingestRun).toMatchObject({ status: 'failed', error: 'Migration cancelled.' });
    expect(ingestRun?.finishedAt).not.toBeNull();
  });
  it('names a connection that is not in the workspace as NOT_FOUND, not a source failure', async () => {
    const ws = await seedWorkspace(t.system);
    const missing = randomUUID();
    await expect(
      t.db.tenant(ws, (tx) =>
        startMigration(tx, {
          connectionId: missing,
          sourceWorkspace: 'room',
          datasets: [{ dataset: 'contacts', transport: 'bundle' }],
        }),
      ),
    ).rejects.toMatchObject({ name: 'ConnectionNotFoundError' });
    await expect(
      migrationRuntime(t.db, ws, 'http://localhost:3000').inspect({
        connectionId: missing,
        transport: 'rest',
      }),
    ).rejects.toMatchObject({ name: 'ConnectionNotFoundError' });
  });
  it('keeps staged payloads tenant-scoped and refuses a changed page at the same cursor', async () => {
    const { ws, run } = await setup(['contacts']),
      other = await seedWorkspace(t.system);
    const input = {
      id: run.id,
      dataset: 'contacts' as const,
      cursor: null,
      page: page([contact()]),
    };
    await t.db.tenant(ws, (tx) => stageMigrationPage(tx, input));
    const warning =
      'Column not imported: NPS. Add it to customColumns in manifest.json to keep it.';
    await expect(
      t.db.tenant(ws, (tx) =>
        stageMigrationPage(tx, { ...input, page: { ...input.page, warnings: [warning] } }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      t.db.tenant(ws, (tx) => stageMigrationPage(tx, { ...input, page: page([]) })),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await t.db.tenant(other, (tx) => tx.select().from(schema.migrationPages))).toHaveLength(
      0,
    );
    await expect(t.db.tenant(other, (tx) => migrationStatus(tx, run.id))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect((await runMigrationStep(t.db, ws, run.id)).status).toBe('processed');
    const status = await t.db.tenant(ws, (tx) => migrationStatus(tx, run.id));
    expect(status.datasets[0]?.imported).toBe(1);
    expect(status.datasets[0]?.warnings).not.toContain(warning);
    expect((await runMigrationStep(t.db, ws, run.id)).status).toBe('ready');
  });
  it('retains organizations independently and counts unresolved activity references', async () => {
    const { ws, run } = await setup(['organizations', 'activities']);
    const org = MigrationRecord.parse({
      version: 1,
      dataset: 'organizations',
      id: 'o_1',
      name: 'Acme',
      domain: 'acme.test',
      extractedAt: time,
      customFields: { reported_employees: 20 },
    });
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: run.id,
        dataset: 'organizations',
        cursor: null,
        page: page([org]),
      }),
    );
    const activity = MigrationRecord.parse({
      version: 1,
      dataset: 'activities',
      id: 'a_1',
      contactId: 'missing',
      occurredAt: time,
      activityType: 'SlackPost',
      extractedAt: time,
    });
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: run.id,
        dataset: 'activities',
        cursor: null,
        page: page([activity]),
      }),
    );
    const status = await t.db.tenant(ws, (tx) => migrationStatus(tx, run.id));
    expect(status.datasets.find((d) => d.dataset === 'activities')?.unresolved).toBe(1);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.organisations))).toHaveLength(0);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.migrationRecords))).toHaveLength(
      2,
    );
  });
  it('erases source snapshots and staged copies, including an account split from its group', async () => {
    const { ws, run } = await setup();
    await t.db.tenant(ws, (tx) =>
      commitMigrationPage(tx, {
        id: run.id,
        dataset: 'contacts',
        cursor: null,
        page: page([contact()]),
      }),
    );
    await t.db.tenant(ws, (tx) =>
      stageMigrationPage(tx, { id: run.id, dataset: 'activities', cursor: null, page: page([]) }),
    );
    const [link] = await t.db.tenant(ws, (tx) => tx.select().from(schema.links));
    if (!link) throw new Error('missing link');
    await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, link.id, { by: { type: 'user' }, reason: 'different account' }),
    );
    const [child] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.identities).where(eq(schema.identities.id, link.bIdentityId)),
    );
    if (!child) throw new Error('missing child');
    await redactMember(t.db, ws, { memberId: child.memberId, reason: 'erasure test' });
    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.migrationRecords));
    expect(rows[0]?.data).toBeNull();
    expect(rows[0]?.externalId).toBe('[erased]');
    expect(
      (await t.db.tenant(ws, (tx) => tx.select().from(schema.migrationPages))).every(
        (p) => p.payload === null,
      ),
    ).toBe(true);
    await expect(
      t.db.tenant(ws, (tx) =>
        tx
          .update(schema.migrationRecords)
          .set({ data: { name: 'restore' } })
          .where(eq(schema.migrationRecords.id, rows[0]?.id ?? randomUUID())),
      ),
    ).rejects.toThrow();
  });
});
