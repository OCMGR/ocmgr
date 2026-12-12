import { randomUUID } from 'node:crypto';
import { BLOCKING_CAPS, emailSourceKey, keyId } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { inArray, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { chunk } from '../src/chunk.js';
import { emailCountsFromDb, loadCounts, loadKeys } from '../src/match.js';

const { identities, identityKeys, identityKeyCounts } = schema;
type Kind = keyof typeof BLOCKING_CAPS;
const KINDS = Object.keys(BLOCKING_CAPS) as Kind[];

/*
 * The oracles use one statement per 500-id slice, joining on (kind, value).
 * Production uses bounded reads because RLS and stale statistics can turn
 * those joins into nested whole-workspace scans. These counts decide which
 * pairs blocking drops and whether a deterministic email link passes the
 * shared-mailbox guard, so both forms must agree for every scope.
 */
async function oracleCounts(tx: TenantTx, scope: readonly string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (const slice of chunk(scope)) {
    const rows = await tx
      .select({
        kind: identityKeyCounts.kind,
        value: identityKeyCounts.value,
        n: identityKeyCounts.n,
      })
      .from(identityKeyCounts)
      .where(
        sql`(${identityKeyCounts.kind}, ${identityKeyCounts.value}) in (select kind, value from ${identityKeys} where ${inArray(identityKeys.identityId, slice)})`,
      );
    for (const r of rows) counts.set(keyId(r.kind, r.value), r.n);
  }
  return counts;
}

async function oracleEmail(
  tx: TenantTx,
  ids: readonly string[],
  populations: ReadonlyMap<string, string>,
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (ids.length === 0) return counts;
  const connectionText = sql`i.connection_id::text`;
  const population =
    populations.size === 0
      ? connectionText
      : sql`case ${connectionText} ${sql.join(
          [...populations].map(([id, key]) => sql`when ${id}::text then ${key}::text`),
          sql` `,
        )} else ${connectionText} end`;
  for (const slice of chunk(ids)) {
    const rows = await tx.execute<{ key: string; population: string; n: number }>(sql`
      select value as key, population, count(distinct account)::int as n
      from (
        select k.value as value,
               ${population} as population,
               i.source_kind || ':' || i.external_id as account
        from ${identityKeys} k
        join ${identities} i on i.id = k.identity_id
        where k.kind = 'email'
          and k.value in (
            select value from ${identityKeys}
            where kind = 'email' and identity_id in (${sql.join(
              slice.map((id) => sql`${id}::uuid`),
              sql`, `,
            )})
          )
      ) s
      group by value, population
    `);
    for (const r of rows.rows) {
      const esk = emailSourceKey(r.population, r.key);
      const n = Number(r.n);
      if (n > (counts.get(esk) ?? 0)) counts.set(esk, n);
    }
  }
  return counts;
}

/** Deterministic, so a failure reproduces. */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Values chosen to break a `kind:value` key, its array parameter or the
 * `source:external id` account: colons everywhere (including values that
 * spell another kind's prefix), array-literal metacharacters, null-ish
 * strings, whitespace and case that `=` keeps apart, Unicode forms and long
 * shared prefixes.
 */
const TRICKY = [
  '',
  ':',
  '::',
  ':lead',
  'trail:',
  'email:x',
  'name_key:bob',
  'null',
  'NULL',
  ' x',
  'x ',
  'x\n',
  'Bob',
  'bob',
  'José',
  'José',
  '山田太郎',
  'a"b',
  "a'b",
  'a\\b',
  '{a,b}',
  'a,b',
  '{}',
  'a%_b',
  `${'long-'.repeat(240)}x`,
  `${'long-'.repeat(240)}y`,
];

interface Row {
  id: string;
  connection: number;
  externalId: string;
}
interface Tenant {
  ws: string;
  ids: string[];
  keyless: string[];
  rows: Row[];
  connections: string[];
  /** Populations as `populationKeys` would hand them over: some pinned, one not. */
  populations: Map<string, string>;
  keys: { identityId: string; kind: Kind; value: string }[];
  counts: { kind: Kind; value: string; n: number }[];
}

/** Four connections: two Slack ones pinned to one population, GitHub and Discourse. */
const CONNECTION_KINDS = ['slack', 'slack', 'github', 'discourse'] as const;

async function seedTenant(t: TestDatabase, rand: () => number, size: number): Promise<Tenant> {
  const ws = await seedWorkspace(t.system);
  const rows: Row[] = [];
  const twinned = new Set<string>();
  for (let i = 0; i < size; i++) {
    const connection = Math.floor(rand() * CONNECTION_KINDS.length);
    // One Slack account in ten is read by both Slack connections: two
    // identity rows, one account, which counts once.
    if (connection < 2 && rand() < 0.1) {
      const twin = rows.find((r) => r.connection === 1 - connection && !twinned.has(r.externalId));
      if (twin !== undefined) {
        twinned.add(twin.externalId);
        rows.push({ id: randomUUID(), connection, externalId: twin.externalId });
        continue;
      }
    }
    rows.push({ id: randomUUID(), connection, externalId: `ext-${i}${rand() < 0.05 ? ':x' : ''}` });
  }
  const ids = rows.map((r) => r.id);
  const keyless = ids.slice(size - 30);
  const keyed = ids.slice(0, size - 30);
  const keys = new Map<string, { identityId: string; kind: Kind; value: string }>();
  const add = (identityId: string, kind: Kind, value: string) =>
    keys.set(JSON.stringify([identityId, kind, value]), { identityId, kind, value });
  const pick = (n: number): string[] => {
    const chosen = new Set<string>();
    while (chosen.size < Math.min(n, keyed.length))
      chosen.add(keyed[Math.floor(rand() * keyed.length)] as string);
    return [...chosen];
  };
  // Addresses on one to a hundred and fifty accounts: shared mailboxes are
  // the reason the email count exists.
  for (const holders of [1, 2, 3, 5, 9, 10, 11, 40, 150])
    for (let j = 0; j < 3; j++)
      for (const id of pick(holders)) add(id, 'email', `shared-${holders}-${j}@acme.example`);
  for (const [i, value] of TRICKY.entries()) {
    for (const id of pick(1 + (i % 6))) add(id, 'email', value);
    // The same value under another kind must not count as an address.
    for (const id of pick(2)) add(id, KINDS[i % KINDS.length] as Kind, value);
  }
  for (const id of keyed) {
    const n = Math.floor(rand() * 4);
    for (let j = 0; j < n; j++) {
      const kind = KINDS[Math.floor(rand() * KINDS.length)] as Kind;
      add(id, kind, `noise-${Math.floor(rand() * (keyed.length / 3))}`);
    }
  }
  // Count rows: mostly exact, some missing, some stale, some orphaned.
  const holderCount = new Map<string, number>();
  for (const k of keys.values()) {
    const key = JSON.stringify([k.kind, k.value]);
    holderCount.set(key, (holderCount.get(key) ?? 0) + 1);
  }
  const counts: Tenant['counts'] = [];
  for (const [key, n] of holderCount) {
    const [kind, value] = JSON.parse(key) as [Kind, string];
    const r = rand();
    if (r < 0.1) continue;
    counts.push({ kind, value, n: r < 0.8 ? n : r < 0.9 ? n + 50 : 0 });
  }
  for (const kind of KINDS) counts.push({ kind, value: `${kind}-orphan`, n: 3 });

  const connections: string[] = [];
  await t.db.tenant(ws, async (tx) => {
    for (const kind of CONNECTION_KINDS) connections.push(await seedConnection(tx, kind));
    for (const slice of chunk(rows, 1000)) {
      const members = (
        await tx.execute<{ id: string }>(
          sql`insert into members(id) select gen_random_uuid() from generate_series(1, ${slice.length}) returning id`,
        )
      ).rows;
      await tx.insert(identities).values(
        slice.map((r, i) => ({
          id: r.id,
          connectionId: connections[r.connection] as string,
          sourceKind: CONNECTION_KINDS[r.connection] as (typeof CONNECTION_KINDS)[number],
          externalId: r.externalId,
          memberId: (members[i] as { id: string }).id,
        })),
      );
    }
    for (const slice of chunk([...keys.values()], 2000))
      await tx.insert(identityKeys).values(slice);
    for (const slice of chunk(counts, 2000)) await tx.insert(identityKeyCounts).values(slice);
  });
  const populations = new Map<string, string>([
    [connections[0] as string, 'slack:T0123'],
    [connections[1] as string, 'slack:T0123'],
    [connections[3] as string, `forum:'quoted':"x"`],
  ]);
  return { ws, ids, keyless, rows, connections, populations, keys: [...keys.values()], counts };
}

/** Both answers worked out in memory from what was seeded: a third opinion. */
function expectation(tenant: Tenant) {
  const row = new Map(tenant.rows.map((r) => [r.id, r]));
  const countOf = new Map(tenant.counts.map((c) => [keyId(c.kind, c.value), c.n]));
  const byIdentity = new Map<string, typeof tenant.keys>();
  for (const k of tenant.keys) {
    const list = byIdentity.get(k.identityId) ?? [];
    byIdentity.set(k.identityId, list);
    list.push(k);
  }
  return {
    counts(scope: readonly string[]) {
      const out = new Map<string, number>();
      for (const id of scope)
        for (const k of byIdentity.get(id) ?? []) {
          const n = countOf.get(keyId(k.kind, k.value));
          if (n !== undefined) out.set(keyId(k.kind, k.value), n);
        }
      return out;
    },
    email(scope: readonly string[]) {
      const addresses = new Set<string>();
      for (const id of scope)
        for (const k of byIdentity.get(id) ?? []) if (k.kind === 'email') addresses.add(k.value);
      const accounts = new Map<string, Set<string>>();
      for (const k of tenant.keys) {
        if (k.kind !== 'email' || !addresses.has(k.value)) continue;
        const r = row.get(k.identityId) as Row;
        const connection = tenant.connections[r.connection] as string;
        const esk = emailSourceKey(tenant.populations.get(connection) ?? connection, k.value);
        const seen = accounts.get(esk) ?? new Set<string>();
        accounts.set(esk, seen);
        seen.add(`${CONNECTION_KINDS[r.connection]}:${r.externalId}`);
      }
      return new Map([...accounts].map(([esk, seen]) => [esk, seen.size]));
    },
  };
}

const sorted = (m: Map<string, number>) => [...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

async function current(tx: TenantTx, scope: readonly string[], populations: Map<string, string>) {
  const keys = await loadKeys(tx, [...new Set(scope)]);
  return {
    counts: await loadCounts(tx, keys),
    email: await emailCountsFromDb(tx, keys, populations),
  };
}

it.skipIf(databaseUrl() === null)(
  'reads exactly the counts and shared-mailbox counts the (kind, value) joins read, for every scope',
  async () => {
    const t = await freshDatabase();
    try {
      const rand = prng(20261003);
      const a = await seedTenant(t, rand, 1400);
      // A second tenant holding the same values: nothing of it may count.
      const b = await seedTenant(t, rand, 600);
      const expected = expectation(a);
      const sample = (n: number) => {
        const pool = [...a.ids];
        for (let i = pool.length - 1; i > 0; i--) {
          const j = Math.floor(rand() * (i + 1));
          [pool[i], pool[j]] = [pool[j] as string, pool[i] as string];
        }
        return pool.slice(0, n);
      };
      const holdersOf = (value: string) =>
        a.keys.filter((k) => k.kind === 'email' && k.value === value).map((k) => k.identityId);
      const scopes: [string, string[]][] = [
        ['empty', []],
        ['one keyless identity', [a.keyless[0] as string]],
        ['every keyless identity', a.keyless],
        ['an identity of the other tenant', [b.ids[0] as string]],
        ['an id nobody has', [randomUUID()]],
        ['duplicates', [...sample(30), ...sample(30)]],
      ];
      for (const n of [1, 2, 7, 64, 250, 499, 500, 501, 999, 1000, 1001, 1400])
        scopes.push([`random ${n}`, sample(n)]);
      for (const holders of [1, 10, 11, 150])
        scopes.push([
          `a holder of a ${holders}-account address`,
          holdersOf(`shared-${holders}-0@acme.example`).slice(0, 1),
        ]);
      for (const value of TRICKY)
        scopes.push([
          `a holder of ${JSON.stringify(value).slice(0, 40)}`,
          holdersOf(value).slice(0, 1),
        ]);
      scopes.push(['the whole tenant plus the other one', [...a.ids, ...b.ids]]);

      // Run production reads on statistics that have never seen these tenants,
      // then again after an ANALYZE beside the oracles.
      const stale = await t.db.tenant(a.ws, async (tx) => {
        const out = [];
        for (const [, scope] of scopes) out.push(await current(tx, scope, a.populations));
        return out;
      });
      await t.superuser.query(
        'analyze identities; analyze identity_keys; analyze identity_key_counts',
      );
      let shared = 0;
      for (const [i, [label, scope]] of scopes.entries()) {
        const { now, oldCounts, oldEmail } = await t.db.tenant(a.ws, async (tx) => ({
          now: await current(tx, scope, a.populations),
          oldCounts: await oracleCounts(tx, scope),
          oldEmail: await oracleEmail(tx, scope, a.populations),
        }));
        expect(sorted(now.counts), `${label} counts`).toEqual(sorted(oldCounts));
        expect(sorted(now.email), `${label} email`).toEqual(sorted(oldEmail));
        expect(sorted(stale[i]?.counts ?? new Map()), `${label} counts (stale)`).toEqual(
          sorted(oldCounts),
        );
        expect(sorted(stale[i]?.email ?? new Map()), `${label} email (stale)`).toEqual(
          sorted(oldEmail),
        );
        expect(sorted(now.counts), `${label} counts`).toEqual(sorted(expected.counts(scope)));
        expect(sorted(now.email), `${label} email`).toEqual(sorted(expected.email(scope)));
        if ([...now.email.values()].some((n) => n > 1)) shared++;
      }
      // Not vacuous: most scopes see an address on more than one account.
      expect(shared).toBeGreaterThan(scopes.length / 2);

      // No populations at all: the connection is the population.
      for (const n of [1, 500, 1400]) {
        const scope = a.ids.slice(0, n);
        const { now, old } = await t.db.tenant(a.ws, async (tx) => ({
          now: await current(tx, scope, new Map()),
          old: await oracleEmail(tx, scope, new Map()),
        }));
        expect(sorted(now.email), `no populations ${n}`).toEqual(sorted(old));
      }
      // The other tenant, from its own side, agrees with its own oracle.
      for (const n of [1, 50, 600]) {
        const scope = b.ids.slice(0, n);
        const { now, oldCounts, oldEmail } = await t.db.tenant(b.ws, async (tx) => ({
          now: await current(tx, scope, b.populations),
          oldCounts: await oracleCounts(tx, scope),
          oldEmail: await oracleEmail(tx, scope, b.populations),
        }));
        expect(sorted(now.counts), `tenant b ${n}`).toEqual(sorted(oldCounts));
        expect(sorted(now.email), `tenant b ${n}`).toEqual(sorted(oldEmail));
      }
    } finally {
      await t.close();
    }
  },
  300_000,
);

/*
 * Explicit boundaries complement the random tenant. `maxEmailPerSource` is
 * 2 per population: test two accounts, three accounts, and two accounts
 * read as three rows through shared-population connections. The email
 * blocking cap is 10, so stale counts sit on either side in both directions.
 * Every hand-written answer must also agree with the oracle.
 */
it.skipIf(databaseUrl() === null)(
  'agrees with the joins at the shared-mailbox and blocking caps, written out',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      const KIND = ['slack', 'slack', 'github', 'github'] as const;
      const accounts: [conn: number, external: string][] = [
        [0, 's1'], // 0: s1 through the first Slack connection
        [1, 's1'], // 1: the same account through the second (pinned together)
        [0, 's2'], // 2
        [1, 's3'], // 3
        [0, 's4'], // 4
        [2, 'g1'], // 5: GitHub, unpinned
        [3, 'g1'], // 6: the same login through a second, unpinned GitHub connection
        [0, 'with:colon'], // 7
      ];
      const ids = accounts.map(() => randomUUID());
      const keys: { identityId: string; kind: Kind; value: string }[] = [];
      const hold = (value: string, rows: number[], kind: Kind = 'email') => {
        for (const r of rows) keys.push({ identityId: ids[r] as string, kind, value });
      };
      hold('twin@x', [0, 1]); // one account, two rows: 1, under the cap
      hold('at-cap@x', [0, 2]); // two accounts: 2, at the cap
      hold('over-cap@x', [0, 2, 3]); // three accounts: 3, over it
      hold('two-as-three@x', [0, 1, 2]); // three rows, two accounts: 2, at it
      hold('unpinned@x', [5, 6]); // one login, two unpinned connections: 1 each
      hold('a:b@x', [7, 4]); // a colon in the address
      hold('a:b@x', [5], 'name_key'); // the same text under another kind
      hold('b@x', [3]); // what `a:b@x` would read as were the colon split wrongly
      const counts: { kind: Kind; value: string; n: number }[] = [
        // Stale either side of the email blocking cap (10).
        { kind: 'email', value: 'twin@x', n: 11 }, // truly 2 rows, recorded over the cap
        { kind: 'email', value: 'over-cap@x', n: 10 }, // recorded at the cap
        { kind: 'email', value: 'at-cap@x', n: 0 },
        { kind: 'email', value: 'a:b@x', n: 2 },
        { kind: 'name_key', value: 'a:b@x', n: 1 },
        { kind: 'email', value: 'b@x', n: 1 },
      ];
      let connections: string[] = [];
      await t.db.tenant(ws, async (tx) => {
        connections = [];
        for (const kind of KIND) connections.push(await seedConnection(tx, kind));
        const members = (
          await tx.execute<{ id: string }>(
            sql`insert into members(id) select gen_random_uuid() from generate_series(1, ${ids.length}) returning id`,
          )
        ).rows;
        await tx.insert(identities).values(
          accounts.map(([conn, external], i) => ({
            id: ids[i] as string,
            connectionId: connections[conn] as string,
            sourceKind: KIND[conn] as (typeof KIND)[number],
            externalId: external,
            memberId: (members[i] as { id: string }).id,
          })),
        );
        await tx.insert(identityKeys).values(keys);
        await tx.insert(identityKeyCounts).values(counts);
      });
      const pinned = 'slack:T0123';
      const populations = new Map([
        [connections[0] as string, pinned],
        [connections[1] as string, pinned],
      ]);
      const [, , gh1, gh2] = connections as [string, string, string, string];
      const cases: [string, number[], [string, number][], [string, number][]][] = [
        [
          'the twinned account',
          [1],
          [
            [emailSourceKey(pinned, 'twin@x'), 1],
            [emailSourceKey(pinned, 'two-as-three@x'), 2],
          ],
          [[keyId('email', 'twin@x'), 11]],
        ],
        [
          'the account on every Slack address',
          [0],
          [
            [emailSourceKey(pinned, 'twin@x'), 1],
            [emailSourceKey(pinned, 'at-cap@x'), 2],
            [emailSourceKey(pinned, 'over-cap@x'), 3],
            [emailSourceKey(pinned, 'two-as-three@x'), 2],
          ],
          [
            [keyId('email', 'twin@x'), 11],
            [keyId('email', 'at-cap@x'), 0],
            [keyId('email', 'over-cap@x'), 10],
          ],
        ],
        [
          'one unpinned GitHub login',
          [5],
          [
            [emailSourceKey(gh1, 'unpinned@x'), 1],
            [emailSourceKey(gh2, 'unpinned@x'), 1],
          ],
          [[keyId('name_key', 'a:b@x'), 1]],
        ],
        ['the colon', [7], [[emailSourceKey(pinned, 'a:b@x'), 2]], [[keyId('email', 'a:b@x'), 2]]],
        [
          'the account holding b@x',
          [3],
          [
            [emailSourceKey(pinned, 'over-cap@x'), 3],
            [emailSourceKey(pinned, 'b@x'), 1],
          ],
          [
            [keyId('email', 'over-cap@x'), 10],
            [keyId('email', 'b@x'), 1],
          ],
        ],
      ];
      const bySorted = (entries: [string, number][]) => sorted(new Map(entries));
      for (const [label, rows, email, keyCounts] of cases) {
        const scope = rows.map((r) => ids[r] as string);
        const { now, oldCounts, oldEmail } = await t.db.tenant(ws, async (tx) => ({
          now: await current(tx, scope, populations),
          oldCounts: await oracleCounts(tx, scope),
          oldEmail: await oracleEmail(tx, scope, populations),
        }));
        expect(sorted(now.email), `${label} email`).toEqual(bySorted(email));
        expect(sorted(oldEmail), `${label} email (oracle)`).toEqual(bySorted(email));
        expect(sorted(now.counts), `${label} counts`).toEqual(bySorted(keyCounts));
        expect(sorted(oldCounts), `${label} counts (oracle)`).toEqual(bySorted(keyCounts));
      }
    } finally {
      await t.close();
    }
  },
  120_000,
);
