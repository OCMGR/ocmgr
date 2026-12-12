import { blockingKeys, companyDomainParents, employerDomainsFromKeys } from '@ocmgr/core';
import { lockMatcher, lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ident } from '../../core/test/helpers.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { analyticsRefreshJob } from '../src/analytics-jobs.js';
import {
  invalidateEmployerCounts,
  moveEmployerCounts,
  prepareEmployerCounts,
  rebuildEmployerCounts,
} from '../src/employer-counts.js';
import { rebaselineKeyCounts, rebuildStaleKeys } from '../src/key-version.js';
import { rebuildKeys, refreshKeyCounts } from '../src/keys.js';
import { employerDomainsFromDb, matchIdentities } from '../src/match.js';
import { enqueueBehindKeyRebuilds } from '../src/pipeline-jobs.js';
import { redactMember } from '../src/redact.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

describe.skipIf(databaseUrl() === null)('workspace employer sites', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('moves distinct-domain counts with writes, rollback, recount and erasure', async () => {
    const ws = await seedWorkspace(t.system);
    const read = () =>
      t.db.tenant(ws, async (tx) => {
        const domains = await employerDomainsFromDb(tx, ['acme.com']);
        const expected = new Map<string, number>();
        for (const row of (
          await tx.execute<{ value: string }>(sql`
        select value from identity_key_counts where kind = 'email' and n > 0`)
        ).rows)
          for (const domain of companyDomainParents(row.value))
            expected.set(domain, (expected.get(domain) ?? 0) + 1);
        const actual = await tx.select().from(schema.employerDomainCounts);
        expect(Object.fromEntries(actual.map((r) => [r.domain, r.n]))).toEqual(
          Object.fromEntries(expected),
        );
        return domains;
      });
    const account = async (tx: TenantTx, email: string) => {
      const connectionId = await seedConnection(tx, 'slack');
      const ingestRunId = await seedIngestRun(tx, connectionId);
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (member === undefined) throw new Error('no member');
      const [identity] = await tx
        .insert(schema.identities)
        .values({
          connectionId,
          sourceKind: 'slack',
          externalId: crypto.randomUUID(),
          memberId: member.id,
        })
        .returning();
      if (identity === undefined) throw new Error('no identity');
      await tx.insert(schema.observations).values({
        identityId: identity.id,
        field: 'email',
        value: email,
        valueNorm: email,
        observedAt: new Date(),
        ingestRunId,
      });
      await rebuildKeys(tx, [identity.id]);
      return member.id;
    };
    expect(await read()).toEqual(new Set()); // initialize before any writer
    const a = await t.db.tenant(ws, (tx) => account(tx, 'ada@eng.acme.com'));
    const copy = await t.db.tenant(ws, (tx) => account(tx, 'ada@eng.acme.com'));
    expect(await read()).toEqual(new Set());
    await expect(
      t.db.tenant(ws, async (tx) => {
        await account(tx, 'grace@sales.acme.com');
        expect(await employerDomainsFromDb(tx, ['acme.com'])).toEqual(new Set(['acme.com']));
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await read()).toEqual(new Set());
    const colleague = await t.db.tenant(ws, (tx) => account(tx, 'grace@sales.acme.com'));
    expect(await read()).toEqual(new Set(['acme.com']));
    await t.db.tenant(ws, (tx) => refreshKeyCounts(tx));
    await rebaselineKeyCounts((run) => t.db.tenant(ws, run), 1);
    expect(await read()).toEqual(new Set(['acme.com']));
    await redactMember(t.db, ws, { memberId: a, reason: 'test erasure of a copy' });
    expect(await read()).toEqual(new Set(['acme.com']));
    await redactMember(t.db, ws, { memberId: copy, reason: 'test last holder erasure' });
    expect(await read()).toEqual(new Set());
    await redactMember(t.db, ws, { memberId: colleague, reason: 'test final address erasure' });
    await t.db.tenant(ws, async (tx) => {
      expect(await tx.select().from(schema.employerDomainCounts)).toEqual([]);
    });
  });

  it('keeps legacy JSON snapshots cold when old and new writers overlap', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await rebuildEmployerCounts(tx);
      // The old writer rebuilds and publishes a numeric version on a table-marker miss.
      await tx.execute(sql`insert into workspace_settings (matching)
        values ('{"employerDomainCounts":{"version":6,"counts":{"acme.com":1}},"keep":true}'::jsonb)
        on conflict (workspace_id) do update set matching = workspace_settings.matching || excluded.matching`);
      await tx.execute(sql`insert into identity_key_counts (kind, value, n)
        values ('email', 'first@acme.com', 1), ('email', 'second@acme.com', 1)`);
      await moveEmployerCounts(tx, [{ kind: 'email', value: 'second@acme.com', n: 1, delta: 1 }]);
      const { rows } = await tx.execute(sql`select matching from workspace_settings`);
      expect(rows[0]?.matching).toMatchObject({
        keep: true,
        employerDomainCounts: { version: 'cold' },
      });
      expect(await employerDomainsFromDb(tx, ['acme.com'])).toEqual(new Set(['acme.com']));
      expect(await tx.select().from(schema.employerDomainCounts)).toEqual([
        { workspaceId: ws, domain: 'acme.com', n: 2 },
      ]);
    });
  });

  it('keeps cold shared reads and writes read-only until an exclusive bootstrap', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, invalidateEmployerCounts);
    // Keep the match open across an unrelated ingest. A settings write by the
    // matcher would either block that ingest or lose the first domain transition.
    await t.db.tenant(ws, async (tx) => {
      await lockMatcher(tx);
      expect(await employerDomainsFromDb(tx, ['acme.com'])).toEqual(new Set());
      const cached = await tx.execute(
        sql`select 1 from workspace_settings where matching ? 'employerDomainCounts'`,
      );
      expect(cached.rows).toHaveLength(0);
      await Promise.all(
        ['a', 'b'].map((local) =>
          t.db.tenant(ws, async (writer) => {
            await writer.execute(sql`set local lock_timeout = '5s'`);
            await lockWorkspace(writer, 'shared', 'employer.domains');
            const value = `${local}@acme.com`;
            await writer.execute(
              sql`insert into identity_key_counts (kind, value, n) values ('email', ${value}, 1)`,
            );
            await moveEmployerCounts(writer, [{ kind: 'email', value, n: 1, delta: 1 }]);
          }),
        ),
      );
      expect(await tx.select().from(schema.employerDomainCounts)).toEqual([]);
      expect(await employerDomainsFromDb(tx, ['acme.com'])).toEqual(new Set(['acme.com']));
    });
    // Publish only after the shared matcher/writers have released their fences.
    await t.db.tenant(ws, async (tx) => {
      expect(await employerDomainsFromDb(tx, ['acme.com'])).toEqual(new Set(['acme.com']));
      expect(await tx.select().from(schema.employerDomainCounts)).toEqual([
        { workspaceId: ws, domain: 'acme.com', n: 2 },
      ]);
      await invalidateEmployerCounts(tx);
      expect(await tx.select().from(schema.employerDomainCounts)).toEqual([]);
      await rebuildEmployerCounts(tx);
      expect(await employerDomainsFromDb(tx, ['acme.com'])).toEqual(new Set(['acme.com']));
    });
  });

  it('bootstraps in maintenance without queueing an exclusive waiter behind a writer', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (writer) => {
      await lockWorkspace(writer, 'shared');
      await writer.execute(sql`insert into identity_key_counts (kind, value, n)
        values ('email', 'ada@acme.com', 1), ('email', 'grace@acme.com', 1)`);
      await t.db.tenant(ws, async (reader) => {
        await reader.execute(sql`set local lock_timeout = '1s'`);
        await prepareEmployerCounts(reader);
        expect(await reader.select().from(schema.employerDomainCounts)).toEqual([]);
      });
    });
    // Even current keys get their projection in a separate committed transaction.
    const report = await rebuildStaleKeys((fn) => t.db.tenant(ws, fn));
    expect(report.rebuilt).toBe(false);
    await t.db.tenant(ws, async (reader) => {
      expect(await reader.select().from(schema.employerDomainCounts)).toEqual([
        { workspaceId: ws, domain: 'acme.com', n: 2 },
      ]);
    });
  });

  it('retries a cold projection at worker start and in the hourly refresh', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`insert into identity_key_counts (kind, value, n)
        values ('email', 'ada@acme.com', 1), ('email', 'grace@acme.com', 1)`),
    );
    const projected = () => t.db.tenant(ws, (tx) => tx.select().from(schema.employerDomainCounts));
    await t.db.tenant(ws, invalidateEmployerCounts);
    const started = await enqueueBehindKeyRebuilds(t.db, async () => {});
    expect(started.countsDeferred).toBe(0);
    expect(await projected()).toEqual([{ workspaceId: ws, domain: 'acme.com', n: 2 }]);
    await t.db.tenant(ws, invalidateEmployerCounts);
    await analyticsRefreshJob(t.db).run({}, { log: () => {} } as never);
    expect(await projected()).toEqual([{ workspaceId: ws, domain: 'acme.com', n: 2 }]);
  });

  it('commits a different company domain while the first writer remains open', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, rebuildEmployerCounts);
    const add = async (tx: TenantTx, value: string) => {
      await lockWorkspace(tx, 'shared', 'employer.domains');
      await tx.execute(sql`set local lock_timeout = '1s'`);
      await tx.execute(
        sql`insert into identity_key_counts (kind, value, n) values ('email', ${value}, 1)`,
      );
      await moveEmployerCounts(tx, [{ kind: 'email', value, n: 1, delta: 1 }]);
    };
    await t.db.tenant(ws, async (first) => {
      await add(first, 'ada@acme.com');
      await t.db.tenant(ws, (second) => add(second, 'grace@other.com'));
      // second's tenant() has committed; first's new domain is still uncommitted.
      await t.db.tenant(ws, async (observer) => {
        expect(await observer.select().from(schema.employerDomainCounts)).toEqual([
          { workspaceId: ws, domain: 'other.com', n: 1 },
        ]);
      });
    });
  });

  it('bounds repeated employer lookups with unrelated count rows', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into identity_key_counts (kind, value, n)
        select case when n <= 100000 then 'email'::blocking_key_kind else 'name_key'::blocking_key_kind end,
          case when n <= 100000 then 'person' || n || '@dept' || (n % 10000) || '.acme.com' else 'name' || n end, 1
        from generate_series(1, ${benchmark ? 1000000 : 1000}) n`);
    });
    await t.superuser.query('analyze identity_key_counts');
    await t.db.tenant(ws, async (tx) => {
      // Initialization may walk the existing rows once; subsequent jobs must not.
      await employerDomainsFromDb(tx, ['acme.com', 'adalovelace.dev']);
      const spy = vi.spyOn(tx, 'execute');
      expect(await employerDomainsFromDb(tx, ['acme.com', 'adalovelace.dev'])).toEqual(
        new Set(['acme.com']),
      );
      const queries = spy.mock.calls.map(([query]) => query);
      spy.mockRestore();
      expect(queries).toHaveLength(1);
      if (benchmark) {
        let cost = 0;
        let ms = 0;
        let buffers = 0;
        const nodes: string[] = [];
        for (const query of queries) {
          const result = await tx.execute<{
            'QUERY PLAN': { Plan: Record<string, unknown>; 'Execution Time': number }[];
          }>(sql`explain (analyze, buffers, format json) ${query}`);
          const plan = result.rows[0]?.['QUERY PLAN'][0];
          if (plan === undefined) throw new Error('missing plan');
          cost += Number(plan.Plan['Total Cost']);
          buffers +=
            Number(plan.Plan['Shared Hit Blocks'] ?? 0) +
            Number(plan.Plan['Shared Read Blocks'] ?? 0);
          ms += plan['Execution Time'];
          nodes.push(JSON.stringify(plan.Plan));
        }
        console.info('employer lookup EXPLAIN', { cost, ms, buffers });
        expect(nodes.join(' ')).toContain('employer_domain_counts_workspace_id_domain_pk');
        expect(nodes.join(' ')).not.toMatch(
          /"Node Type":"Seq Scan"[^}]*"Relation Name":"identity_key_counts"/,
        );
        expect(cost).toBeLessThan(200);
        expect(buffers).toBeLessThan(200);
      }
    });
  });

  it.each([false, true, 'subdomains', 'long-site', 'long-xref'] as const)(
    'counts distinct addresses outside a scoped match: colleague=%s',
    async (colleague) => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const accounts =
          typeof colleague === 'string'
            ? [
                ident('a', 'slack', [
                  ['name', 'John Smith'],
                  ['location_city', 'London'],
                  ['email', 'john@eng.acme.com'],
                  [
                    colleague === 'long-xref' ? 'xref' : 'url',
                    colleague === 'long-xref'
                      ? `site:acme.com/${'a'.repeat(600)}`
                      : colleague === 'long-site'
                        ? `https://acme.com/${'a'.repeat(600)}`
                        : 'https://acme.com',
                  ],
                ]),
                ident('b', 'discourse', [
                  ['name', 'John Smith'],
                  ['location_city', 'London'],
                  ['email', 'john.smith@sales.acme.com'],
                  [
                    colleague === 'long-xref' ? 'xref' : 'url',
                    colleague === 'long-xref'
                      ? `site:acme.com/${'a'.repeat(600)}`
                      : colleague === 'long-site'
                        ? `https://acme.com/${'a'.repeat(600)}`
                        : 'https://acme.com',
                  ],
                ]),
              ]
            : [
                ident('a', 'slack', [
                  ['name', 'Ada Lovelace'],
                  ['email', 'ada@adalovelace.dev'],
                  ['url', 'https://adalovelace.dev'],
                ]),
                ident('b', 'discourse', [
                  ['name', 'Ada Lovelace'],
                  ['url', 'https://adalovelace.dev'],
                ]),
                // Same address on a third account is still only one address.
                ident('copy', 'github', [['email', 'ada@adalovelace.dev']]),
                ...(colleague
                  ? [
                      ident('c', 'github', [
                        ['name', 'Grace Hopper'],
                        ['email', 'grace@adalovelace.dev'],
                      ]),
                    ]
                  : []),
              ];
        const ids: string[] = [];
        for (const a of accounts) {
          const connectionId = await seedConnection(tx, a.sourceKind);
          const ingestRunId = await seedIngestRun(tx, connectionId);
          const [member] = await tx.insert(schema.members).values({}).returning();
          if (member === undefined) throw new Error('no member');
          const [identity] = await tx
            .insert(schema.identities)
            .values({
              connectionId,
              sourceKind: a.sourceKind,
              externalId: a.id,
              memberId: member.id,
            })
            .returning();
          if (identity === undefined) throw new Error('no identity');
          ids.push(identity.id);
          await tx.insert(schema.observations).values(
            a.observations.map((o) => ({
              identityId: identity.id,
              field: o.field,
              value: o.value,
              valueNorm: o.valueNorm,
              observedAt: new Date(o.observedAt),
              ingestRunId,
            })),
          );
        }
        await rebuildKeys(tx, ids);
        const expected =
          typeof colleague === 'string'
            ? new Set(['acme.com'])
            : colleague
              ? new Set(['adalovelace.dev'])
              : new Set();
        // Scoping to the account with no address does not load Grace's account.
        await matchIdentities(tx, [ids[1] as string]);
        const rows = await tx.select().from(schema.identities);
        const a = rows.find((r) => r.id === ids[0]);
        const b = rows.find((r) => r.id === ids[1]);
        if (a === undefined || b === undefined) throw new Error('missing pair');
        expect(a.memberId === b.memberId).toBe(!colleague);
        expect(await employerDomainsFromDb(tx, ['acme.com', 'adalovelace.dev'])).toEqual(expected);
        expect(employerDomainsFromKeys(accounts.flatMap((a) => blockingKeys(a)))).toEqual(expected);
      });
      // A different tenant cannot supply a second address.
      const other = await seedWorkspace(t.system);
      expect(
        await t.db.tenant(other, (tx) =>
          employerDomainsFromDb(tx, ['acme.com', 'adalovelace.dev']),
        ),
      ).toEqual(new Set());
    },
  );
});
