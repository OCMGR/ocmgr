/**
 * The guard's output-column names, checked against PostgreSQL's over a
 * generated grid of projections.
 *
 * The guard accepts `t.c` only when c is a column of t, and it knows a CTE's
 * or subquery's columns by deriving their names itself. A name
 * it derives that PostgreSQL does not give is the dangerous direction: `t.c`
 * then passes the guard while PostgreSQL reads it as the function c called on
 * t's whole row. The generator compares every sampled function, type, cast
 * name or call name with PostgreSQL automatically, including casts of scalar
 * subqueries that hand-picked cases can miss.
 *
 * Every projection is built from an atom, one or two wrappers and an outer
 * query shape. For each one the guard accepts and PostgreSQL can plan, the
 * names the guard derives must equal the names PostgreSQL reports for
 * `select * from (<query>) q limit 0`, `?column?` for the guard's null.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { refreshAnalytics } from '../src/analytics.js';
import { AnalyticsQueryError, validateQuery } from '../src/analytics-guard.js';

/** Expressions over `analytics.members` (unaliased) and constants. */
const ATOMS = [
  'member_id',
  'members.first_seen',
  'analytics.members.display_name',
  'is_team',
  'sources',
  '1',
  '1.5',
  "'x'",
  "'2026-01-01'",
  'true',
  'null',
  'current_date',
  'current_timestamp',
  'now()',
  'count(*)',
  '1 + 1',
  '-1',
  'not is_team',
  'member_id is null',
  '1 between 0 and 2',
  '(select 1 + 1)',
  '(select max(day) from analytics.daily_activity)',
  '(select count(*) as n from analytics.tags)',
  '(select t.name from analytics.tags t limit 1)',
  "array['a']",
  'extract(year from first_seen)',
  'case when is_team then 1 else 2 end',
  'case when is_team then first_seen end',
  'coalesce(display_name, member_id::text)',
  "trim(' x ')",
  "substring('abc', 1, 2)",
  "date_trunc('month', last_seen)",
];

/** The cast targets the guard allows, in each spelling it accepts. */
const TYPES = [
  'text',
  'numeric',
  'numeric(10, 2)',
  'decimal',
  'integer',
  'int',
  'int4',
  'int8',
  'bigint',
  'float',
  'float4',
  'float8',
  'double precision',
  'real',
  'boolean',
  'bool',
  'date',
  'timestamp',
  'timestamp(3)',
  'timestamptz',
  'timestamp with time zone',
  'timestamp(3) with time zone',
  'timestamp without time zone',
  'interval',
  'uuid',
];

/** One step of wrapping around an expression `e`. */
const WRAPPERS: ((e: string) => string)[] = [
  (e) => e,
  (e) => `(${e})`,
  // Text functions take any operand through a cast, so more of the grid is
  // valid SQL; the others take it as it is.
  ...['lower', 'upper', 'length', 'trim'].map((f) => (e: string) => `${f}(${e}::text)`),
  ...[
    'lower',
    'trim',
    'abs',
    'round',
    'floor',
    'ceil',
    'ceiling',
    'coalesce',
    'count',
    'sum',
    'avg',
    'min',
    'max',
    'bool_or',
    'bool_and',
  ].map((f) => (e: string) => `${f}(${e})`),
  (e) => `coalesce(${e}, ${e})`,
  (e) => `nullif(${e}, ${e})`,
  (e) => `greatest(${e}, ${e})`,
  (e) => `least(${e}, ${e})`,
  (e) => `date_trunc('month', ${e})`,
  (e) => `date_part('year', ${e})`,
  (e) => `substring(${e}::text, 1, 2)`,
  (e) => `first_value(${e}) over ()`,
  (e) => `lag(${e}) over ()`,
  (e) => `rank() over (order by ${e})`,
  ...TYPES.map((type) => (e: string) => `${e}::${type}`),
  ...['text', 'int', 'double precision', 'timestamp with time zone'].map(
    (type) => (e: string) => `cast(${e} as ${type})`,
  ),
  (e) => `${e}::text::int`,
  (e) => `case when true then ${e} end`,
  (e) => `case when true then 1 else ${e} end`,
  (e) => `case ${e} when ${e} then 1 end`,
  (e) => `case when ${e} is null then ${e} else ${e} end`,
  (e) => `extract(year from ${e})`,
  (e) => `extract(epoch from ${e})`,
  (e) => `(select ${e})`,
  (e) => `(select ${e} as v)`,
  (e) => `array[${e}]`,
  (e) => `${e} + 1`,
  (e) => `${e} is null`,
  (e) => `${e} = ${e}`,
  (e) => `-${e}`,
  (e) => `not ${e}`,
  (e) => `${e} as a`,
  (e) => `${e} as "Mixed Case"`,
];

/** The query shapes whose column names the guard derives for `t.c`. */
const OUTER: ((q: string) => string)[] = [
  (q) => q,
  (q) => `with t as (${q}) select * from t`,
  (q) => `select z.* from (${q}) z`,
  (q) => `${q} union all ${q}`,
  (q) => `select (${q} limit 1) from analytics.tags`,
];

/** mulberry32: a fixed seed makes the sample the same on every run. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Every atom under every single wrapper, then a seeded sample of pairs, each in a seeded outer shape. */
function generate(): string[] {
  const next = random(20260930);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  const queries = new Set<string>();
  const add = (expression: string) =>
    queries.add(pick(OUTER)(`select ${expression} from analytics.members`));
  for (const atom of ATOMS) for (const wrap of WRAPPERS) add(wrap(atom));
  for (let i = 0; i < 1200; i++) add(pick(WRAPPERS)(pick(WRAPPERS)(pick(ATOMS))));
  return [...queries];
}

describe.skipIf(databaseUrl() === null)('analytics column names', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await seedIdentity(tx, await seedConnection(tx), { activity: 1 });
      await refreshAnalytics(tx);
    });
  });
  afterAll(async () => t?.close());

  it('derives the names PostgreSQL gives every generated projection it accepts', async () => {
    const queries = generate();
    let refused = 0;
    let unplannable = 0;
    let compared = 0;
    const mismatches: { query: string; guard: string[]; postgres: string[] }[] = [];
    await t.db.analyst(ws, async (tx) => {
      // One savepoint for the whole run. Each probe rolls back to it first,
      // in the same round trip: after a probe that failed that clears the
      // aborted transaction, after one that succeeded it does nothing, and
      // either way the savepoint stays.
      await tx.execute(sql.raw('savepoint probe'));
      for (const query of queries) {
        let validated: ReturnType<typeof validateQuery>;
        try {
          validated = validateQuery(query);
        } catch (error) {
          if (!(error instanceof AnalyticsQueryError)) throw error;
          refused++;
          continue;
        }
        // The SQL the guard executes is regenerated from the tree it named,
        // so that is the SQL PostgreSQL's names are read from. The two differ
        // only where the parser's precedence does: `-1::int` is `(-1)::int`
        // to the parser and so in the SQL that runs (named int4), where
        // PostgreSQL would read the original as `-(1::int)` (?column?).
        let postgres: string[];
        try {
          const results: unknown = await tx.execute(
            sql.raw(`rollback to savepoint probe; select * from (${validated.sql}) q limit 0`),
          );
          const last = (Array.isArray(results) ? results.at(-1) : results) as {
            fields: { name: string }[];
          };
          postgres = last.fields.map((f) => f.name);
        } catch {
          // A type error (lower(1), a nested aggregate): a query PostgreSQL
          // will not plan cannot put a name in front of a qualified reference.
          unplannable++;
          continue;
        }
        compared++;
        const guard = validated.columns.map((c) => c ?? '?column?');
        if (guard.join('\n') !== postgres.join('\n')) mismatches.push({ query, guard, postgres });
      }
    });
    expect(mismatches).toEqual([]);
    // Not vacuous: the seed is fixed, and 1,852 of the 3,653 are valid SQL
    // the guard accepts. Fewer means the grid stopped testing what it did.
    expect(compared).toBeGreaterThanOrEqual(1800);
    expect(refused + unplannable + compared).toBe(queries.length);
  }, 60000);
});
