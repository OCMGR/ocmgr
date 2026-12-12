/**
 * Turning `crmClears` off, on a community too big to rebuild in a request
 * (ADR 0045). The list of who still has to catch up is durable, so
 * neither a restart, a paused connection nor an archived contact leaves a record
 * disagreeing with the setting for good.
 */
import { randomBytes } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { createPieceConnector, mapHubSpotRecords, pieceMapping } from '@ocmgr/pieces-host';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection, updateConnection } from '../src/connections.js';
import {
  CRM_CLEAR_REBUILD_PAGE,
  crmClearJobs,
  rebuildCrmClearPage,
} from '../src/crm-clear-jobs.js';
import { ingest } from '../src/ingest.js';
import { recomputeProfiles } from '../src/profiles.js';

const hubspot = pieceMapping('hubspot');
const iso = (day: number) => `2026-09-${String(day).padStart(2, '0')}T12:00:00.000Z`;
const BULK = 501;

describe.skipIf(databaseUrl() === null)('crm_clears.rebuild', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `crmrebuild:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function read(ws: string, connectionId: string, row: unknown) {
    const page = mapHubSpotRecords(hubspot, 'contact', row, {
      connectionId,
      ingestRunId: 'run',
      config: { enabled: true },
      credentials: {},
      now: () => iso(28),
    });
    await t.db.tenant(ws, async (tx) => {
      const run = await seedIngestRun(tx, connectionId);
      const applied = await ingest(tx, {
        connectionId,
        ingestRunId: run,
        fragments: page.fragments.map((f) => ({ ...f, ingestRunId: run })),
        activities: [],
        crmAssertions: page.crmAssertions,
      });
      const members = await tx
        .select({ id: schema.identities.memberId })
        .from(schema.identities)
        .where(
          sql`${schema.identities.id} = any(${sql.param(applied.touchedIdentityIds)}::uuid[])`,
        );
      await recomputeProfiles(tx, [...new Set(members.map((m) => m.id))]);
    });
  }

  it('finishes after a restart, for 501 members, a paused connection and an archived contact', async () => {
    const ws = await seedWorkspace(t.system);
    const connector = createPieceConnector(hubspot, {}) as unknown as Connector;
    const { id: connectionId } = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:hubspot',
          config: { connector: 'piece:hubspot', crmClears: 'retract' },
          credentials: { access_token: 'ht-test' },
        },
        connector,
      ),
    );
    // One contact through the real path, cleared and then archived in HubSpot,
    // so no read will ever come back for it.
    const email = 'archived@acme.io';
    await read(ws, connectionId, {
      id: '1',
      updatedAt: iso(1),
      properties: { email },
      propertiesWithHistory: { email: [{ value: email, timestamp: iso(1) }] },
    });
    await read(ws, connectionId, {
      id: '1',
      updatedAt: iso(2),
      properties: { email: null },
      propertiesWithHistory: { email: [{ value: '', timestamp: iso(2) }] },
    });
    await read(ws, connectionId, {
      id: '1',
      updatedAt: iso(3),
      archived: true,
      properties: { email: null },
    });
    // The rest seeded directly: each has a corporate address and a standing clear.
    await t.db.tenant(ws, async (tx) => {
      const run = await seedIngestRun(tx, connectionId);
      await tx.execute(
        sql`insert into members(id) select gen_random_uuid() from generate_series(2,${BULK}::int)`,
      );
      await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
        select ${connectionId}::uuid,'generic','id:bulk-' || row_number() over (order by m.id),m.id
        from members m where not exists (select 1 from identities i where i.member_id = m.id)`);
      await tx.execute(sql`insert into observations(identity_id,field,value,value_norm,verified,observed_at,ingest_run_id)
        select i.id,'email',i.external_id || '@acme.io',substr(i.external_id,4) || '@acme.io',false,
          ${iso(1)}::timestamptz,${run}::uuid
        from identities i where i.external_id like 'id:bulk-%'`);
      await tx.execute(sql`insert into crm_field_states(connection_id,identity_id,field,state,cleared_at,fetched_at)
        select ${connectionId}::uuid,i.id,'email','CLEARED',${iso(2)}::timestamptz,${iso(28)}::timestamptz
        from identities i where i.external_id like 'id:bulk-%'`);
      await recomputeProfiles(tx, 'all');
      await tx
        .update(schema.connections)
        .set({ status: 'paused' })
        .where(eq(schema.connections.id, connectionId));
    });
    const withEmail = () =>
      t.db.tenant(ws, async (tx) => {
        const { rows } = await tx.execute<{ n: number }>(
          sql`select count(*)::int n from member_profiles where attrs ? 'email'`,
        );
        return rows[0]?.n;
      });
    const pending = () =>
      t.db.tenant(ws, async (tx) => (await tx.select().from(schema.crmClearRebuilds)).length);
    expect(await withEmail()).toBe(0);

    // The request does no rebuilding: it swaps the rows for a list, and returns.
    await t.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId,
        connectorFor: () => connector,
        config: { crmClears: 'retain' },
      }),
    );
    expect(await withEmail()).toBe(0);
    expect(await pending()).toBe(BULK);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.crmFieldStates))).toEqual([]);

    const jobs = crmClearJobs(t.db);
    const queued: { workspaceId: string }[] = [];
    const ctx: JobContext = {
      db: t.db,
      jobId: 'job',
      jobName: jobs.rebuild.name,
      now: () => new Date(),
      log: () => {},
      enqueue: async (_job, payload) => {
        queued.push(payload as { workspaceId: string });
        return null;
      },
    };
    await jobs.sweep.run({}, ctx);
    expect(queued).toEqual([{ workspaceId: ws }]);
    queued.length = 0;
    await jobs.rebuild.run({ workspaceId: ws }, ctx);
    expect(queued).toEqual([{ workspaceId: ws }]);
    expect(await pending()).toBe(BULK - CRM_CLEAR_REBUILD_PAGE);
    expect(await withEmail()).toBe(CRM_CLEAR_REBUILD_PAGE);

    // Killed partway through a page: its rebuild and its list removal go together.
    await expect(
      t.db.tenant(ws, async (tx) => {
        await rebuildCrmClearPage(tx);
        throw new Error('worker restarted');
      }),
    ).rejects.toThrow('worker restarted');
    expect(await pending()).toBe(BULK - CRM_CLEAR_REBUILD_PAGE);
    expect(await withEmail()).toBe(CRM_CLEAR_REBUILD_PAGE);

    // The queue lost the follow-up too. The sweep finds the list again.
    queued.length = 0;
    await jobs.sweep.run({}, ctx);
    expect(queued).toEqual([{ workspaceId: ws }]);
    for (let n = 0; queued.length > 0 && n < 20; n += 1) {
      queued.length = 0;
      await jobs.rebuild.run({ workspaceId: ws }, ctx);
    }
    expect(await pending()).toBe(0);
    expect(await withEmail()).toBe(BULK);
    const organisation = await t.db.tenant(ws, (tx) =>
      tx
        .select({ members: schema.organisations.memberCount })
        .from(schema.organisations)
        .where(eq(schema.organisations.key, 'domain:acme.io')),
    );
    expect(organisation[0]?.members).toBe(BULK);

    // Nothing left means nothing queued.
    queued.length = 0;
    await jobs.sweep.run({}, ctx);
    expect(queued).toEqual([]);
  }, 120_000);
});
