import { randomUUID } from 'node:crypto';
import { BLOCKING_CAPS } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { chunk } from '../src/chunk.js';
import { neighbourhood } from '../src/match.js';

const { identityKeys, identityKeyCounts } = schema;
type Kind = keyof typeof BLOCKING_CAPS;
const KINDS = Object.keys(BLOCKING_CAPS) as Kind[];

/**
 * The oracle joins identity_keys to itself on (kind, value) and to
 * identity_key_counts for the cap, in 500-id slices. Production bounds its
 * reads to avoid costly joins under stale statistics. Both must return
 * exactly the same identities for every scope.
 */
async function oracle(tx: TenantTx, ids: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>(ids);
  const k1 = alias(identityKeys, 'k1');
  const k2 = alias(identityKeys, 'k2');
  const capOf = sql.join(
    Object.entries(BLOCKING_CAPS).map(
      ([kind, cap]) => sql`when ${kind} then ${sql.raw(String(cap))}`,
    ),
    sql` `,
  );
  for (const slice of chunk(ids)) {
    const rows = await tx
      .selectDistinct({ id: k2.identityId })
      .from(k1)
      .innerJoin(k2, and(eq(k1.kind, k2.kind), eq(k1.value, k2.value)))
      .leftJoin(
        identityKeyCounts,
        and(eq(identityKeyCounts.kind, k1.kind), eq(identityKeyCounts.value, k1.value)),
      )
      .where(
        and(
          inArray(k1.identityId, slice),
          or(
            isNull(identityKeyCounts.n),
            sql`${identityKeyCounts.n} <= (case ${k1.kind}::text ${capOf} end)`,
          ),
        ),
      );
    for (const r of rows) out.add(r.id);
  }
  return out;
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

interface Key {
  identityId: string;
  kind: Kind;
  value: string;
}
interface Count {
  kind: Kind;
  value: string;
  n: number;
}

/**
 * How a value's count row relates to its real holders. `none` is a value
 * ingested since the last refresh; the `stale-*` ones are a refresh that the
 * holders have since moved away from, in each direction across the cap.
 */
type CountShape =
  | 'exact'
  | 'none'
  | 'zero'
  | 'stale-says-over'
  | 'stale-says-under'
  | 'stale-says-at-cap';

/**
 * Values chosen to break a `kind || ':' || value` key or its array parameter:
 * colons in every position (and values that spell another kind's prefix),
 * array-literal metacharacters, the strings a null turns into, whitespace and
 * case variants that `=` keeps apart, Unicode normalisation forms, and long
 * values that share a prefix.
 */
const TRICKY = [
  '',
  ':',
  '::',
  ':lead',
  'trail:',
  'github:alice',
  'claim:github:alice',
  'email:x',
  'email_local:x',
  '_local:x',
  'url:github:alice',
  'name_key:bob',
  'null',
  'NULL',
  'undefined',
  ' x',
  'x ',
  'x\t',
  'x\n',
  'Bob',
  'bob',
  'BOB',
  'José',
  'José',
  '山田太郎',
  'مرحبا',
  '🙂‍↔️',
  'a​b',
  'a"b',
  "a'b",
  'a\\b',
  '{a,b}',
  'a,b',
  '{}',
  '"',
  '\\',
  'a%_b',
  `${'long-'.repeat(240)}x`,
  `${'long-'.repeat(240)}y`,
  `${'é'.repeat(500)}`,
];

interface Tenant {
  ws: string;
  ids: string[];
  /** Identities with no key at all. */
  keyless: string[];
  keys: Key[];
  counts: Count[];
}

async function seedTenant(
  t: TestDatabase,
  rand: () => number,
  size: number,
  options: { mirrorCounts?: 'invert' } = {},
): Promise<Tenant> {
  const ws = await seedWorkspace(t.system);
  const ids = Array.from({ length: size }, () => randomUUID());
  const keyless = ids.slice(size - 40);
  const keyed = ids.slice(0, size - 40);
  const pick = (n: number): string[] => {
    const chosen = new Set<string>();
    const want = Math.min(n, keyed.length);
    while (chosen.size < want) chosen.add(keyed[Math.floor(rand() * keyed.length)] as string);
    return [...chosen];
  };
  const keys = new Map<string, Key>();
  const add = (identityId: string, kind: Kind, value: string) =>
    keys.set(JSON.stringify([identityId, kind, value]), { identityId, kind, value });
  const shapes = new Map<string, { kind: Kind; value: string; shape: CountShape }>();
  const plan = (kind: Kind, value: string, holders: number, shape: CountShape) => {
    for (const id of pick(holders)) add(id, kind, value);
    shapes.set(JSON.stringify([kind, value]), { kind, value, shape });
  };

  for (const kind of KINDS) {
    const cap = BLOCKING_CAPS[kind];
    // Around the cap, with a count row that is right, missing or wrong.
    plan(kind, `${kind}-under`, 2, 'exact');
    plan(kind, `${kind}-at-cap`, cap, 'exact');
    plan(kind, `${kind}-over`, cap + 1, 'exact');
    plan(kind, `${kind}-far-over`, cap * 3, 'exact');
    plan(kind, `${kind}-uncounted-few`, 3, 'none');
    plan(kind, `${kind}-uncounted-many`, cap + 5, 'none');
    plan(kind, `${kind}-stale-over`, 2, 'stale-says-over');
    plan(kind, `${kind}-stale-under`, cap + 3, 'stale-says-under');
    plan(kind, `${kind}-stale-at-cap`, cap + 10, 'stale-says-at-cap');
    plan(kind, `${kind}-zero`, 2, 'zero');
    // The same value under every kind, under the cap in some and over it in
    // others: a holder through one kind must not come in through another.
    plan(kind, 'same-value-every-kind', kind.length % 2 ? 4 : cap + 2, 'exact');
    // The tricky values, each with a count row of a different shape.
    TRICKY.forEach((value, i) => {
      const shape = (['exact', 'none', 'stale-says-over', 'stale-says-under'] as const)[i % 4];
      const holders = i % 3 === 0 ? cap + 1 : 1 + (i % 4);
      plan(kind, value, holders, shape ?? 'exact');
    });
  }
  // Background noise: small per-kind pools, so holder counts land all over.
  for (const id of keyed) {
    const n = Math.floor(rand() * 5);
    for (let j = 0; j < n; j++) {
      const kind = KINDS[Math.floor(rand() * KINDS.length)] as Kind;
      const pool = Math.max(
        2,
        Math.floor((keyed.length * 4) / (BLOCKING_CAPS[kind] * KINDS.length)),
      );
      const value = `noise-${Math.floor(rand() * pool)}`;
      add(id, kind, value);
      const key = JSON.stringify([kind, value]);
      if (!shapes.has(key)) {
        const r = rand();
        const shape: CountShape =
          r < 0.6 ? 'exact' : r < 0.75 ? 'none' : r < 0.85 ? 'stale-says-over' : 'stale-says-under';
        shapes.set(key, { kind, value, shape });
      }
    }
  }

  const holders = new Map<string, number>();
  for (const k of keys.values()) {
    const key = JSON.stringify([k.kind, k.value]);
    holders.set(key, (holders.get(key) ?? 0) + 1);
  }
  const counts: Count[] = [];
  for (const [key, { kind, value, shape }] of shapes) {
    const real = holders.get(key) ?? 0;
    const cap = BLOCKING_CAPS[kind];
    let s = shape;
    if (options.mirrorCounts === 'invert') {
      // Another tenant whose counts say the opposite about the same values.
      s = shape === 'stale-says-over' ? 'stale-says-under' : 'stale-says-over';
    }
    if (s === 'none') continue;
    const n =
      s === 'exact'
        ? real
        : s === 'zero'
          ? 0
          : s === 'stale-says-over'
            ? cap + 1
            : s === 'stale-says-at-cap'
              ? cap
              : 1;
    counts.push({ kind, value, n });
  }
  // Count rows for values nobody holds any more.
  for (const kind of KINDS) counts.push({ kind, value: `${kind}-orphan`, n: 3 });

  await t.db.tenant(ws, async (tx) => {
    const conns = [await seedConnection(tx), await seedConnection(tx), await seedConnection(tx)];
    for (const slice of chunk(ids, 1000)) {
      const members = (
        await tx.execute<{ id: string }>(
          sql`insert into members(id) select gen_random_uuid() from generate_series(1, ${slice.length}) returning id`,
        )
      ).rows;
      await tx.insert(schema.identities).values(
        slice.map((id, i) => ({
          id,
          // Holders of one value spread across three connections.
          connectionId: conns[i % 3] as string,
          sourceKind: 'github' as const,
          externalId: id,
          memberId: (members[i] as { id: string }).id,
        })),
      );
    }
    for (const slice of chunk([...keys.values()], 2000))
      await tx.insert(identityKeys).values(slice);
    for (const slice of chunk(counts, 2000)) await tx.insert(identityKeyCounts).values(slice);
  });
  return { ws, ids, keyless, keys: [...keys.values()], counts };
}

/** The neighbourhood worked out in memory from what was seeded: a third opinion. */
function expectation(tenant: Tenant): (scope: readonly string[]) => Set<string> {
  const counts = new Map(tenant.counts.map((c) => [JSON.stringify([c.kind, c.value]), c.n]));
  const byIdentity = new Map<string, Key[]>();
  const byValue = new Map<string, string[]>();
  for (const k of tenant.keys) {
    const key = JSON.stringify([k.kind, k.value]);
    const mine = byIdentity.get(k.identityId) ?? [];
    byIdentity.set(k.identityId, mine);
    mine.push(k);
    const theirs = byValue.get(key) ?? [];
    byValue.set(key, theirs);
    theirs.push(k.identityId);
  }
  return (scope) => {
    const out = new Set(scope);
    for (const id of scope) {
      for (const k of byIdentity.get(id) ?? []) {
        const key = JSON.stringify([k.kind, k.value]);
        const n = counts.get(key);
        if (n === undefined || n <= BLOCKING_CAPS[k.kind]) {
          for (const h of byValue.get(key) ?? []) out.add(h);
        }
      }
    }
    return out;
  };
}

const sorted = (s: Set<string>) => [...s].sort();

it.skipIf(databaseUrl() === null)(
  'reads exactly the neighbourhood the single-statement self-join read, for every scope',
  async () => {
    const t = await freshDatabase();
    try {
      const rand = prng(20261003);
      const a = await seedTenant(t, rand, 1400);
      // A second tenant with the same values, its own holders and counts that
      // say the opposite: nothing of it may reach the first one's read.
      const b = await seedTenant(t, rand, 600, { mirrorCounts: 'invert' });
      const aIds = new Set(a.ids);
      const expectedA = expectation(a);
      const expectedB = expectation(b);

      const sample = (n: number) => {
        const pool = [...a.ids];
        for (let i = pool.length - 1; i > 0; i--) {
          const j = Math.floor(rand() * (i + 1));
          [pool[i], pool[j]] = [pool[j] as string, pool[i] as string];
        }
        return pool.slice(0, n);
      };
      const holdersOf = (kind: Kind, value: string) =>
        a.keys.filter((k) => k.kind === kind && k.value === value).map((k) => k.identityId);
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
      for (const kind of KINDS) {
        for (const suffix of ['at-cap', 'over', 'uncounted-many', 'stale-under', 'stale-at-cap']) {
          scopes.push([
            `one holder of ${kind}-${suffix}`,
            holdersOf(kind, `${kind}-${suffix}`).slice(0, 1),
          ]);
        }
        scopes.push([
          `a holder of ${kind} same-value-every-kind`,
          holdersOf(kind, 'same-value-every-kind').slice(0, 1),
        ]);
        for (const value of TRICKY) {
          scopes.push([
            `a holder of ${kind} ${JSON.stringify(value).slice(0, 40)}`,
            holdersOf(kind, value).slice(0, 1),
          ]);
        }
      }
      scopes.push(['the whole tenant plus the other one', [...a.ids, ...b.ids]]);

      // Run the production read on statistics that have never seen these tenants,
      // then again after an ANALYZE beside the oracle. Stale statistics can make
      // the oracle’s joins expensive.
      const stale = await t.db.tenant(a.ws, async (tx) => {
        const out: Set<string>[] = [];
        for (const [, scope] of scopes) out.push(await neighbourhood(tx, scope));
        return out;
      });
      await t.superuser.query('analyze identity_keys; analyze identity_key_counts');
      let nonTrivial = 0;
      for (const [i, [label, scope]] of scopes.entries()) {
        const { now, old } = await t.db.tenant(a.ws, async (tx) => ({
          now: await neighbourhood(tx, scope),
          old: await oracle(tx, scope),
        }));
        expect(sorted(now), label).toEqual(sorted(old));
        expect(sorted(stale[i] ?? new Set()), `${label} (stale statistics)`).toEqual(sorted(old));
        expect(sorted(now), label).toEqual(sorted(expectedA(scope)));
        const asked = new Set(scope);
        for (const id of now) expect(aIds.has(id) || asked.has(id), label).toBe(true);
        if (now.size > asked.size) nonTrivial++;
      }
      // The scopes above are not vacuous: most of them pull holders in.
      expect(nonTrivial).toBeGreaterThan(scopes.length / 2);

      // The other tenant, read from its own side, agrees with its own oracle.
      for (const n of [1, 50, 600]) {
        const scope = b.ids.slice(0, n);
        const { now, old } = await t.db.tenant(b.ws, async (tx) => ({
          now: await neighbourhood(tx, scope),
          old: await oracle(tx, scope),
        }));
        expect(sorted(now), `tenant b ${n}`).toEqual(sorted(old));
        expect(sorted(now), `tenant b ${n}`).toEqual(sorted(expectedB(scope)));
      }
    } finally {
      await t.close();
    }
  },
  300_000,
);

/**
 * A scope of tens of thousands, where one 500-id slice carries 20,000 values
 * in each array parameter: no parameter or statement limit is reached, and the
 * union over slices is the oracle's.
 */
it.skipIf(databaseUrl() === null)(
  'agrees with the self-join on a 20,000-identity scope with 20,000-value arrays',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      const size = 20_000;
      const ids = await t.db.tenant(ws, async (tx) => {
        const conn = await seedConnection(tx);
        await tx.execute(
          sql`insert into members(id) select gen_random_uuid() from generate_series(1, ${size})`,
        );
        await tx.execute(sql`insert into identities(connection_id, source_kind, external_id, member_id)
          select ${conn}::uuid, 'github', (row_number() over (order by id))::text, id from members`);
        // The first 500 identities hold 40 values each; everyone holds a
        // pair email, a name_phon in groups of 150 (under 200) and one shared
        // by all (over), and a uniquely held handle_stem.
        await tx.execute(sql`insert into identity_keys(identity_id, kind, value)
          select id, 'email'::blocking_key_kind, 'pair-' || (external_id::int / 2) || ':@x' from identities
          union all
          select id, 'name_phon'::blocking_key_kind, 'grp-' || (external_id::int / 150) from identities
          union all
          select id, 'name_phon'::blocking_key_kind, 'EVERYONE' from identities
          union all
          select id, 'handle_stem'::blocking_key_kind, 'h' || external_id from identities
          union all
          select i.id, 'url'::blocking_key_kind, 'site:' || i.external_id || '/' || g
            from identities i, generate_series(1, 40) g where i.external_id::int <= 500`);
        // Counts for most values; every seventh group uncounted, and the
        // pair emails of every eleventh pair counted as over the cap.
        await tx.execute(sql`insert into identity_key_counts(kind, value, n)
          select kind, value,
                 case when kind = 'email' and value like '%1:@x' then 11
                      else count(*)::int end
            from identity_keys
           where not (kind = 'name_phon'
                       and case when value like 'grp-%' then substring(value from 5)::int % 7 = 0
                                else false end)
           group by kind, value`);
        return (
          await tx.execute<{ id: string }>(sql`select id from identities order by external_id::int`)
        ).rows.map((r) => r.id);
      });
      await t.superuser.query('analyze identity_keys; analyze identity_key_counts');
      const scope = ids.filter((_, i) => i % 2 === 0 || i < 1000);
      const { now, old } = await t.db.tenant(ws, async (tx) => ({
        now: await neighbourhood(tx, scope),
        old: await oracle(tx, scope),
      }));
      expect(now.size).toBe(old.size);
      expect(sorted(now)).toEqual(sorted(old));
      expect(now.size).toBeGreaterThan(scope.length);
    } finally {
      await t.close();
    }
  },
  600_000,
);
