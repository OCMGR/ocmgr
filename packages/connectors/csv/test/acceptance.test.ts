import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Connector } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import {
  ConnectionConfigChangedError,
  createConnection,
  prepareConnectionCreate,
  prepareConnectionUpdate,
  runBackfill,
  updateConnection,
} from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../../db/test/harness.js';
import { CsvConfig, createCsvConnector } from '../src/index.js';

describe.skipIf(databaseUrl() === null)('persisted CSV acceptance', () => {
  let t: TestDatabase;
  let ws: string;
  let dir: string;
  let path: string;
  let inTransaction = false;
  const csv = createCsvConnector() as Connector;
  const connector: Connector = {
    ...csv,
    prepareConfig: async (config) => {
      expect(inTransaction).toBe(false);
      if (!csv.prepareConfig) throw new Error('Missing preparation');
      return csv.prepareConfig(config);
    },
  };
  const run = <T>(fn: (tx: TenantTx) => Promise<T>) =>
    t.db.tenant(ws, async (tx) => {
      inTransaction = true;
      try {
        return await fn(tx);
      } finally {
        inTransaction = false;
      }
    });
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    dir = await mkdtemp(join(tmpdir(), 'csv-acceptance-'));
    path = join(dir, 'contacts.csv');
    await writeFile(
      path,
      'mail,Full Nme,Employer\nteam@example.test,Ada,Acme\nteam@example.test,Bea,Acme\nada@example.test,Ada,Acme\n',
    );
  });
  afterAll(async () => {
    await t?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  it('creates and edits the same saved plan through the shared engine; dry-run writes no graph', async () => {
    const input = await prepareConnectionCreate(
      { kind: 'csv', config: { path, mapping: 'auto' } },
      connector,
    );
    const created = await run((tx) => createConnection(tx, input, connector));
    const [stored] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, created.id)),
    );
    const config = CsvConfig.parse(stored?.config);
    expect(config.mapping).toBeUndefined();
    expect(config.columns?.[0]?.assignments[0]?.field).toBe('email');
    const report = await runBackfill(t.db, ws, created.id, connector, {}, { dryRun: true });
    expect(report.verification?.details).toMatchObject({
      rowsRead: 3,
      roleAddresses: 2,
      rowsWithNoUsableKey: 2,
    });
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.identities))).toEqual([]);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.ingestRuns))).toEqual([]);
    const columns = config.columns;
    const name = columns?.[0]?.assignments[1];
    if (!name) throw new Error('Missing name proposal');
    name.field = null;
    name.edited = true;
    const update = await prepareConnectionUpdate(run, {
      connectionId: created.id,
      config: { columns },
      connectorFor: () => connector,
    });
    await run((tx) => updateConnection(tx, update));
    const reportRun = await runBackfill(t.db, ws, created.id, connector, {});
    expect(reportRun.identitiesCreated).toBe(3); // Unmapped names remain custom data and distinguish role-only rows.
    const observations = await t.db.tenant(ws, (tx) => tx.select().from(schema.observations));
    expect(observations.some((o) => o.field === 'name')).toBe(false);
    expect(observations.filter((o) => o.field === 'email').every((o) => !o.verified)).toBe(true);
  });
  it('prepares a moved file outside transactions and refuses stale prepared updates', async () => {
    const input = await prepareConnectionCreate(
      { kind: 'csv', config: { path, mapping: 'auto' } },
      connector,
    );
    const created = await run((tx) => createConnection(tx, input, connector));
    const moved = join(dir, 'moved.csv');
    await writeFile(moved, 'mail,Full Name\nada@example.test,Ada\n');
    const updateInput = {
      connectionId: created.id,
      connectorFor: () => connector,
      config: { path: moved },
    };
    await expect(prepareConnectionUpdate(run, updateInput)).rejects.toThrow('CSV files changed');
    const prepared = await prepareConnectionUpdate(run, {
      ...updateInput,
      config: { path: moved, mapping: 'auto', columns: null },
    });
    const concurrent = await prepareConnectionUpdate(run, {
      ...updateInput,
      config: { rowsPerPage: 123 },
    });
    await run((tx) => updateConnection(tx, concurrent));
    await expect(run((tx) => updateConnection(tx, prepared))).rejects.toBeInstanceOf(
      ConnectionConfigChangedError,
    );
    const fresh = await prepareConnectionUpdate(run, {
      ...updateInput,
      config: { path: moved, mapping: 'auto', columns: null },
    });
    const updated = await run((tx) => updateConnection(tx, fresh));
    expect(updated.config).toMatchObject({
      path: moved,
      rowsPerPage: 123,
      columns: [{ file: 'moved.csv' }],
    });
    await expect(
      run((tx) => createConnection(tx, { kind: 'csv', config: { path } }, connector)),
    ).rejects.toThrow('before opening the tenant transaction');
  });
});
