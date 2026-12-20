import { createDb, schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { addIdentityFragment } from '../src/fragments.js';
import { listConnections } from '../src/unmerge.js';
import { measurePool } from './measure-pool.js';

describe.skipIf(databaseUrl() === null)('enrichment connection summaries', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each(['pdl', 'apollo', 'mcp'])(
    'summarizes only the matching %s provenance and leaves stored rows intact',
    async (provider) => {
      const ws = await seedWorkspace(t.system);
      const at = '2026-09-26T12:00:00.000Z';
      await t.db.tenant(ws, async (tx) => {
        const [credential] = await tx
          .insert(schema.connections)
          .values({
            kind: 'enrichment',
            name: 'Enrichment',
            config: {
              connector: 'enrichment',
              provider,
              url: 'https://provider.example/mcp',
              tool: 'person',
            },
          })
          .returning();
        const anchor = await seedIdentity(tx, await seedConnection(tx));
        const source =
          provider === 'mcp' ? 'enrichment:mcp:provider.example' : `enrichment:${provider}`;
        const fragment = {
          memberId: anchor.memberId,
          source,
          field: 'title' as const,
          value: 'private title',
          now: new Date(at),
          ...(provider === 'mcp'
            ? { enrichment: { server: 'provider.example', tool: 'person' } }
            : {}),
        };
        const result = await addIdentityFragment(tx, fragment);
        await addIdentityFragment(tx, {
          ...fragment,
          value: 'private newer title',
          now: new Date('2026-09-26T12:03:00.000Z'),
        });
        // A different provider has a newer run and must not win the summary.
        await addIdentityFragment(tx, {
          memberId: anchor.memberId,
          source: 'enrichment:other',
          field: 'title',
          value: 'private other title',
          now: new Date('2026-09-26T13:00:00.000Z'),
        });
        const rows = await listConnections(tx);
        expect(rows.find((r) => r.id === credential?.id)).toMatchObject({
          name: 'Enrichment',
          provider,
          internal: false,
          identityCount: 1,
          lastRun: { kind: 'import', status: 'succeeded', finishedAt: '2026-09-26T12:03:00.000Z' },
        });
        expect(rows.find((r) => r.id === result.connectionId)).toMatchObject({
          internal: true,
          identityCount: 1,
        });
        expect(rows.find((r) => r.id === result.connectionId)).not.toHaveProperty('provider');
        expect(JSON.stringify(rows)).not.toContain('private');
        expect(rows.find((r) => r.id === credential?.id)).not.toHaveProperty('config');
      });
      const other = await seedWorkspace(t.system);
      expect(await t.db.tenant(other, (tx) => listConnections(tx))).toEqual([]);
    },
  );

  it('folds every MCP provenance row into the one MCP credential, counting people once', async () => {
    // A credential whose tool or URL changes has history under its earlier name
    // (enrichment.ts names MCP provenance by host and tool). Fold that history
    // into the summary so it still reports the people enriched.
    const ws = await seedWorkspace(t.system);
    const meter = measurePool(t.pool);
    const db = createDb(meter.pool);
    await db.tenant(ws, async (tx) => {
      const [credential] = await tx
        .insert(schema.connections)
        .values({
          kind: 'enrichment',
          name: 'Enrichment',
          config: {
            connector: 'enrichment',
            provider: 'mcp',
            url: 'https://now.example/mcp',
            tool: 'person',
          },
        })
        .returning();
      const source = await seedConnection(tx);
      const ada = await seedIdentity(tx, source);
      const grace = await seedIdentity(tx, source);
      const fragment = (memberId: string, server: string, tool: string, at: string) =>
        addIdentityFragment(tx, {
          memberId,
          source: `enrichment:mcp:${server}`,
          enrichment: { server, tool },
          field: 'title',
          value: `title ${server} ${tool}`,
          now: new Date(at),
        });
      await fragment(ada.memberId, 'before.example', 'lookup', '2026-09-20T09:00:00.000Z');
      await fragment(grace.memberId, 'before.example', 'lookup', '2026-09-20T09:05:00.000Z');
      await fragment(ada.memberId, 'now.example', 'person', '2026-09-25T10:00:00.000Z');
      // Compare both read modes over the same rolling seven-day window.
      const now = new Date('2026-09-26T12:00:00.000Z');
      const rows = await listConnections(tx, undefined, { now });
      meter.statements.length = 0;
      const summaries = await listConnections(tx, undefined, { now, counts: false });
      expect(summaries).toEqual(
        rows.map(({ identityCount: _count, matching: _matching, ...summary }) => summary),
      );
      expect(meter.statements.some((q) => /\b(identities|observations)\b/.test(q.text))).toBe(
        false,
      );
      expect(
        rows
          .filter((r) => r.internal)
          .map((r) => r.name)
          .sort(),
      ).toEqual(['enrichment:mcp:before.example (lookup)', 'enrichment:mcp:now.example (person)']);
      expect(rows.find((r) => r.id === credential?.id)).toMatchObject({
        provider: 'mcp',
        identityCount: 2,
        runs7d: { total: 3, failed: 0 },
        lastRun: { finishedAt: '2026-09-25T10:00:00.000Z' },
      });
    });
  });

  it('names an MCP connection from its catalogue mapping, and nothing else', async () => {
    const mcp = (mapping: string) => ({
      kind: 'enrichment' as const,
      name: 'Enrichment',
      config: {
        connector: 'enrichment',
        provider: 'mcp',
        url: 'https://provider.example/mcp',
        tool: 'person',
        argument: 'email',
        keyKinds: ['email'],
        costRank: 1,
        mapping,
      },
    });
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const [named, pdl] = await tx
        .insert(schema.connections)
        .values([
          mcp('mcp-example'),
          {
            kind: 'enrichment',
            name: 'Enrichment',
            config: { connector: 'enrichment', provider: 'pdl' },
          },
        ])
        .returning();
      const rows = await listConnections(tx);
      expect(rows.find((r) => r.id === named?.id)).toMatchObject({
        provider: 'mcp',
        providerName: 'Example MCP people and company lookup',
      });
      expect(rows.find((r) => r.id === pdl?.id)).not.toHaveProperty('providerName');
      // Still no config, and nothing from it but the title.
      expect(JSON.stringify(rows)).not.toContain('provider.example');
    });
    // A mapping that does not resolve names nothing rather than failing the list.
    const other = await seedWorkspace(t.system);
    await t.db.tenant(other, async (tx) => {
      await tx.insert(schema.connections).values(mcp('no-such-mapping'));
      const [row] = await listConnections(tx);
      expect(row).toMatchObject({ provider: 'mcp' });
      expect(row).not.toHaveProperty('providerName');
    });
  });

  it("names nobody else's history: a PDL key and an Apollo key read their own rows", async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const credentials = await tx
        .insert(schema.connections)
        .values(
          (['pdl', 'apollo'] as const).map((provider) => ({
            kind: 'enrichment' as const,
            name: 'Enrichment',
            config: { connector: 'enrichment', provider },
          })),
        )
        .returning();
      const anchor = await seedIdentity(tx, await seedConnection(tx));
      await addIdentityFragment(tx, {
        memberId: anchor.memberId,
        source: 'enrichment:pdl',
        field: 'title',
        value: 'a title',
        now: new Date('2026-09-26T08:00:00.000Z'),
      });
      const rows = await listConnections(tx);
      expect(rows.find((r) => r.id === credentials[0]?.id)).toMatchObject({
        provider: 'pdl',
        identityCount: 1,
        lastRun: { finishedAt: '2026-09-26T08:00:00.000Z' },
      });
      const apollo = rows.find((r) => r.id === credentials[1]?.id);
      expect(apollo).toMatchObject({ provider: 'apollo', identityCount: 0 });
      expect(apollo).not.toHaveProperty('lastRun');
    });
  });

  it('has no run before enrichment and never lifts provider from an unrelated kind', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.connections).values([
        {
          kind: 'enrichment',
          name: 'Empty',
          config: { connector: 'enrichment', provider: 'apollo' },
        },
        { kind: 'generic', name: 'Other', config: { connector: 'generic', provider: 'pdl' } },
      ]);
      const rows = await listConnections(tx);
      expect(rows.find((r) => r.name === 'Empty')).toMatchObject({
        provider: 'apollo',
        identityCount: 0,
      });
      expect(rows.find((r) => r.name === 'Empty')).not.toHaveProperty('lastRun');
      expect(rows.find((r) => r.name === 'Other')).not.toHaveProperty('provider');
    });
  });
});
