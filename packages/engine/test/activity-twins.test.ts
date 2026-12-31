import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest } from '../src/ingest.js';

type Kind = 'slack' | 'github' | 'discord' | 'discourse';
const AT = '2026-03-02T09:00:00.000Z';

describe.skipIf(databaseUrl() === null)('activity read through two connections', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  const connect = async (ws: string, kind: Kind, config: Record<string, unknown>) =>
    t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({ kind, name: JSON.stringify(config), config })
        .returning();
      const [run] = await tx
        .insert(schema.ingestRuns)
        .values({ connectionId: row?.id as string, kind: 'backfill' })
        .returning();
      return { id: row?.id as string, run: run?.id as string, kind };
    });
  const read = (
    tx: TenantTx,
    c: Awaited<ReturnType<typeof connect>>,
    ids: string[],
    occurredAt = AT,
  ) =>
    ingest(tx, {
      connectionId: c.id,
      ingestRunId: c.run,
      fragments: [],
      activities: ids.map((externalId) => ({
        source: c.kind,
        connectionId: c.id,
        externalId,
        identityExternalId: 'U1',
        type: 'message',
        occurredAt,
        payload: {},
        ingestRunId: c.run,
      })),
    });
  const stored = async (ws: string) =>
    t.db.tenant(ws, async (tx) =>
      (
        await tx.execute<{ id: string }>(
          sql`select external_id as id from activity_events order by external_id`,
        )
      ).rows.map((row) => row.id),
    );

  it('counts a message once when an export and the live connection both read it', async () => {
    const ws = await seedWorkspace(t.system);
    const live = await connect(ws, 'slack', { connector: 'slack', teamId: 'T1' });
    const file = await connect(ws, 'slack', { connector: 'slack-export', teamId: 'T1' });
    const recent = new Date(Date.now() - 3_600_000).toISOString();
    await t.db.tenant(ws, (tx) => read(tx, live, ['msg:C1:2', 'msg:C1:3'], recent));
    const result = await t.db.tenant(ws, (tx) =>
      read(tx, file, ['msg:C1:1', 'msg:C1:2', 'msg:C1:3'], recent),
    );
    expect(result).toMatchObject({ activityEvents: 1, activityEventsSkipped: 2 });
    expect(await stored(ws)).toEqual(['msg:C1:1', 'msg:C1:2', 'msg:C1:3']);
  });

  it.each<[Kind, Record<string, unknown>, Record<string, unknown>]>([
    ['github', { org: 'Acme' }, { org: 'acme' }],
    ['discord', { guildId: '7' }, { guildId: '7' }],
    ['discourse', { baseUrl: 'https://f.example' }, { baseUrl: 'https://f.example/' }],
  ])('stores %s activity once when the source is added again', async (kind, one, two) => {
    const ws = await seedWorkspace(t.system);
    const first = await connect(ws, kind, { connector: kind, ...one });
    const again = await connect(ws, kind, { connector: kind, ...two });
    for (const c of [first, again, first]) await t.db.tenant(ws, (tx) => read(tx, c, ['e:1']));
    expect(await stored(ws)).toEqual(['e:1']);
  });

  it.each<[Kind, Record<string, unknown>, Record<string, unknown>]>([
    ['slack', { teamId: 'T1' }, { teamId: 'T2' }],
    ['slack', {}, {}],
    ['github', { org: 'acme' }, { org: 'other' }],
    ['discourse', { baseUrl: 'https://f.example' }, { baseUrl: 'https://g.example' }],
  ])('keeps the same id from two %s places apart (%j, %j)', async (kind, one, two) => {
    const ws = await seedWorkspace(t.system);
    for (const config of [one, two]) {
      const c = await connect(ws, kind, { connector: kind, ...config });
      await t.db.tenant(ws, (tx) => read(tx, c, ['e:1']));
    }
    expect(await stored(ws)).toEqual(['e:1', 'e:1']);
  });

  it('stores it once when both connections import it at the same time', async () => {
    const ws = await seedWorkspace(t.system);
    const live = await connect(ws, 'slack', { connector: 'slack', teamId: 'T1' });
    const file = await connect(ws, 'slack', { connector: 'slack-export', teamId: 'T1' });
    // Queued imports share the workspace fence, so it does not keep them apart.
    await t.db.tenant(ws, (tx) => read(tx, live, ['msg:C1:8']));
    await t.db.tenant(ws, (tx) => read(tx, file, ['msg:C1:9']));
    let imported = () => {};
    const first = new Promise<void>((resolve) => {
      imported = resolve;
    });
    let finish = () => {};
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const one = t.db.tenant(ws, async (tx) => {
      await lockWorkspace(tx, 'shared');
      await read(tx, live, ['msg:C1:1']);
      imported();
      await held;
    });
    await Promise.race([first, one]);
    const two = t.db.tenant(ws, async (tx) => {
      await lockWorkspace(tx, 'shared');
      return read(tx, file, ['msg:C1:1']);
    });
    const early = await Promise.race([
      two.then(() => 'finished'),
      new Promise((resolve) => setTimeout(resolve, 300, 'waiting')),
    ]);
    finish();
    await Promise.all([one, two]);
    expect(early).toBe('waiting');
    expect(await stored(ws)).toEqual(['msg:C1:1', 'msg:C1:8', 'msg:C1:9']);
  });
});
