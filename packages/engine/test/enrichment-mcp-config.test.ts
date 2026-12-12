import { schema, type TenantTx } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { enrichmentConnector } from '../../connectors/registry/src/enrichment.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  createConnection,
  prepareConnectionCreate,
  prepareConnectionUpdate,
  type UpdateConnectionInput,
  updateConnection,
} from '../src/connections.js';

const config = {
  provider: 'mcp',
  url: 'https://people.example/mcp',
  tool: 'lookup',
  argument: 'key',
  keyKinds: ['email'],
  mapping: 'mcp-example',
  costRank: 5,
  auth: 'secret',
};
describe.skipIf(databaseUrl() === null)('MCP enrichment mapping writes', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('rejects unknown mappings on create and update while legacy configs remain repairable', async () => {
    const ws = await seedWorkspace(t.system);
    // The surfaces prepare outside the tenant transaction and write inside it;
    // an unknown mapping is refused at the prepare step, before any row.
    const create = async (config: Record<string, unknown>) => {
      const prepared = await prepareConnectionCreate(
        { kind: 'enrichment', config },
        enrichmentConnector,
      );
      return t.db.tenant(ws, (tx) => createConnection(tx, prepared, enrichmentConnector));
    };
    const update = async (input: UpdateConnectionInput) => {
      const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
      const prepared = await prepareConnectionUpdate(run, input);
      return run((tx) => updateConnection(tx, prepared));
    };
    const invalid = { ...config, mapping: 'no-such-map' };
    const issue = {
      issues: [
        expect.objectContaining({
          path: ['mapping'],
          message: expect.stringMatching(/no-such-map.*mcp-example/),
        }),
      ],
    };
    await expect(create(invalid)).rejects.toMatchObject(issue);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.connections))).toEqual([]);
    const row = await create(config);
    for (const replace of [false, true]) {
      await expect(
        update({
          connectionId: row.id,
          config: replace ? invalid : { mapping: 'no-such-map' },
          replace,
          connectorFor: () => enrichmentConnector,
        }),
      ).rejects.toMatchObject(issue);
    }
    expect(
      (await t.db.tenant(ws, (tx) => tx.select().from(schema.connections)))[0]?.config,
    ).toEqual(row.config);
    const legacy = { ...invalid, connector: 'enrichment' };
    expect(enrichmentConnector.configSchema.parse(legacy)).toMatchObject(legacy);
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ config: legacy })
        .where(eq(schema.connections.id, row.id)),
    );
    expect(
      await update({
        connectionId: row.id,
        config: { mapping: 'mcp-example' },
        connectorFor: () => enrichmentConnector,
      }),
    ).toMatchObject({ config: row.config });
  });
});
