/**
 * Populations (ADR 0006's amendment): which connections the matcher reads
 * as one *place*.
 *
 * `loadIdentities` is the only thing that knows, because a connector emits
 * fragments and knows its own connection — whether two connections are one
 * workspace is a fact about how this workspace was configured, and only the
 * engine can see the configuration.
 */
import { emailSourceCounts, emailSourceKey, populationOf } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { loadIdentities, populationKeyForConnection } from '../src/load.js';

describe('populationKeyForConnection', () => {
  it('is the team a connection names, scoped by its source kind', () => {
    expect(populationKeyForConnection({ kind: 'slack', config: { teamId: 'T0123' } })).toBe(
      'slack:T0123',
    );
    // The same id under another source kind is another population: `teamId` is
    // a name in Slack's namespace, not a global one.
    expect(populationKeyForConnection({ kind: 'discourse', config: { teamId: 'T0123' } })).toBe(
      'discourse:T0123',
    );
  });

  it('is null for a connection that names nothing', () => {
    expect(populationKeyForConnection({ kind: 'slack', config: {} })).toBeNull();
    expect(populationKeyForConnection({ kind: 'slack', config: { teamId: '' } })).toBeNull();
    expect(populationKeyForConnection({ kind: 'slack', config: { teamId: 42 } })).toBeNull();
    expect(populationKeyForConnection({ kind: 'github', config: null })).toBeNull();
  });
});

describe.skipIf(databaseUrl() === null)('loadIdentities populations', () => {
  let t: TestDatabase;
  let ws: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
  });

  const connection = async (
    tx: Parameters<typeof seedIdentity>[0],
    config: Record<string, unknown>,
  ): Promise<string> => {
    const [row] = await tx
      .insert(schema.connections)
      .values({ kind: 'slack', name: `conn-${JSON.stringify(config)}`, config })
      .returning({ id: schema.connections.id });
    if (row === undefined) throw new Error('no connection row');
    return row.id;
  };

  it('gives the export and the API connection of one workspace one population', async () => {
    const loaded = await t.db.tenant(ws, async (tx) => {
      // The pair AGENTS.md tells an operator to run together, both pinned to
      // the workspace `verify` reported.
      const api = await connection(tx, { teamId: 'T0123' });
      const zip = await connection(tx, { connector: 'slack-export', teamId: 'T0123' });
      const other = await connection(tx, { teamId: 'T0999' });
      const unpinned = await connection(tx, {});
      const ids = {
        api: (await seedIdentity(tx, api)).id,
        zip: (await seedIdentity(tx, zip)).id,
        other: (await seedIdentity(tx, other)).id,
        unpinned: (await seedIdentity(tx, unpinned)).id,
      };
      const rows = await loadIdentities(tx, 'all');
      const byId = new Map(rows.map((r) => [r.id, r]));
      return {
        api: byId.get(ids.api),
        zip: byId.get(ids.zip),
        other: byId.get(ids.other),
        unpinned: byId.get(ids.unpinned),
        unpinnedConnection: unpinned,
      };
    });

    expect(populationOf(loaded.api as never)).toBe('slack:T0123');
    expect(populationOf(loaded.zip as never)).toBe('slack:T0123');
    // A second workspace is a second population, however it is read.
    expect(populationOf(loaded.other as never)).toBe('slack:T0999');
    // An unpinned connection is its own population, which is the default.
    expect(loaded.unpinned?.populationKey).toBeUndefined();
    expect(populationOf(loaded.unpinned as never)).toBe(loaded.unpinnedConnection);
  });

  /**
   * The fixture and the engine apply the same guard, but its *input* is
   * assembled by the database on one side and by the generator on the other.
   * This is the database half: `connections.config.teamId` → `populationKey`
   * → `populationOf` → the counts, on rows Postgres actually holds.
   *
   * One workspace read by two connections is the shape that matters. Every
   * account in it is two identity rows — the unique index is on
   * `(connection_id, external_id)`, so the Web API connection and the ZIP
   * export each hold their own row for Slack user `U1` — and `maxEmailPerSource`
   * is 2, so counting rows would put an ordinary account at the cap before
   * anybody shared a mailbox.
   */
  it('counts an address per population and per account, not per row', async () => {
    const counts = await t.db.tenant(ws, async (tx) => {
      const api = await connection(tx, { teamId: 'T7' });
      const zip = await connection(tx, { connector: 'slack-export', teamId: 'T7' });
      const run = await seedIngestRun(tx, api);
      const withEmail = async (conn: string, externalId: string): Promise<void> => {
        const i = await seedIdentity(tx, conn, { externalId });
        await tx.insert(schema.observations).values({
          identityId: i.id,
          field: 'email',
          value: 'jane@acme.com',
          valueNorm: 'jane@acme.com',
          verified: true,
          observedAt: new Date(),
          ingestRunId: run,
        });
      };
      // One account, read twice.
      await withEmail(api, 'U1');
      await withEmail(zip, 'U1');
      return emailSourceCounts(await loadIdentities(tx, 'all'));
    });
    expect(counts.get(emailSourceKey('slack:T7', 'jane@acme.com'))).toBe(1);
  });
});
