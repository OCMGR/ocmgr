/**
 * The closed analytics SQL vocabulary, checked without a database: the guard
 * is a parser over text, so none of this needs Docker. What a
 * query does once it runs is in `analytics.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { METRIC_NAMES } from '../src/analytics.js';
import {
  AnalyticsQueryError,
  boundQuery,
  validateBindings,
  validateQuery,
} from '../src/analytics-guard.js';
import { validateChart } from '../src/charts.js';
import { DEFAULT_REPORTS } from '../src/default-reports.js';

const denied = [
  'select * from pg_class where exists (with pg_class as (select * from analytics.members) select * from pg_class)',
  'update analytics.members set is_team=true',
  'delete from analytics.members',
  'copy analytics.members to stdout',
  'set role ocmgr_app',
  'do $$ begin end $$',
  'select pg_sleep(1)',
  "select pg_read_file('/etc/passwd')",
  "select dblink('x','y')",
  'select lo_get(1)',
  "select set_config('app.workspace_id','x',true)",
  'select * from pg_catalog.pg_class',
  'select * from public.members',
  'select * from members',
  'select * from analytics_private.daily_activity',
  'select 1; select 2',
  'with a as (delete from analytics.members returning *) select * from a',
  "select 'public.members'::regclass",
  'select public.count(*) from analytics.members',
  'select * into foo from analytics.members',
  'select * from analytics.members for update',
  "select concat('x', 'x')",
  "select 'x' || 'x'",
  'select array_agg(member_id) from analytics.members',
  "select string_agg(name, ',') from analytics.tags",
  'select array(select member_id from analytics.members)',
  'with a as (select 1 as v) select array[v,v] from a',
  'with a as (select 1 as v), b as (select a as v from a) select b::text from b',
  'select x::text from (select 1 as n) x',
  'select array[$1,$1]',
  "select ('a','b')::text",
  'with a as (select $1::text as v) select (v,v)::text from a',
  "select length(coalesce(('a','b')::text, ''))",
  'select (1,2) in ((1,2),(3,4))',
  'select 1 in (((1,2)::text)::int,2)',
  'with t as (select 1 as v) select (t.*)::text from t',
  'with t as (select 1 as v) select coalesce(t.*,t.*)::text from t',
  'select count(t.*) from analytics.members t',
];
it.each(denied)('refuses %s', (source) => expect(() => validateQuery(source)).toThrow());

/**
 * The constructs test/fixtures/site/analytics.md tells a reader are refused, keyed by the
 * name that page gives each one.
 *
 * `test/docs-claims.test.ts` checks these keys against the documented list,
 * so the vocabulary and its documentation cannot drift apart.
 */
const DOC_REFUSED: Record<string, string> = {
  EXCEPT: 'select 1 as a from analytics.members except select 2 as a from analytics.members',
  INTERSECT: 'select 1 as a from analytics.members intersect select 2 as a from analytics.members',
  EXISTS:
    'select 1 from analytics.members m where exists (select 1 from analytics.activity a where a.member_id = m.member_id)',
  '= ANY(…)': "select member_id from analytics.members where member_id = any(array['x'])",
  '->': "select sources->'0' as a from analytics.members",
  '->>': "select sources->>'0' as a from analytics.members",
  "substring(value from 'pattern')":
    "select substring(member_id from 'x') as a from analytics.members",
};
it.each(Object.entries(DOC_REFUSED))('refuses %s, which the documentation promises', (_, source) =>
  expect(() => validateQuery(source)).toThrow(AnalyticsQueryError),
);
it('allows read-only CTEs and standard aggregate SQL', () =>
  expect(() =>
    validateQuery(
      'with a as (select member_id from analytics.members where not is_team) select count(*) from a',
    ),
  ).not.toThrow());
it.each([
  "select member_id from analytics.members where member_id in ('one','two')",
  "select member_id from analytics.members where member_id not in ('one',lower($1))",
  'select member_id from analytics.members where member_id in (select member_id from analytics.activity)',
  'select t.* from analytics.members t',
  'select * from analytics.members',
  'select count(*) from analytics.members',
])('preserves scalar comparisons: %s', (source) =>
  expect(() => validateQuery(source)).not.toThrow(),
);
/*
 * A name shared by a relation and an output alias, or by a relation and one of
 * its own columns, is not a whole row. ORDER BY and GROUP BY
 * resolve a bare name to the SELECT's output column first; `x.x` is column x
 * of relation x. The whole-row forms beside them stay refused.
 */
it.each([
  'select source, count(*) as activity from analytics.activity group by source order by activity desc',
  'select x.x from (select 1 as x) x',
  'select source as activity, count(*) as n from analytics.activity group by activity',
])('accepts a column or output alias that shares a relation’s name: %s', (source) =>
  expect(() => validateQuery(source)).not.toThrow(),
);
it.each([
  'select activity from analytics.activity',
  'select count(*) as n from analytics.activity where activity is not null',
  'select count(*) as activity from analytics.activity order by activity::text',
  'select count(*) as n from analytics.activity order by activity',
])('still refuses a bare whole-row reference: %s', (source) =>
  expect(() => validateQuery(source)).toThrow(/Whole-row/),
);
/*
 * PostgreSQL reads a qualified name `t.c` whose c is not a column of t as the
 * function c called on t's whole row: `m.to_json` is `to_json(m)`. A qualified
 * name must be a column of a relation in scope; otherwise a chain of CTEs
 * joining and re-wrapping pairs can double a row per level while passing the
 * function allowlist and whole-row rule at a low estimated cost.
 */
const doubling = [
  'with a0 as (select m.to_jsonb j from analytics.members m)',
  'a1 as (select z.to_jsonb j from (select x.j a, y.j b from a0 x, a0 y) z)',
  'a2 as (select z.to_jsonb j from (select x.j a, y.j b from a1 x, a1 y) z)',
].join(', ');
it.each([
  'select m.to_json from analytics.members m',
  'select m.to_jsonb from analytics.members m',
  'select m.row_to_json from analytics.members m',
  'select m.pg_column_size from analytics.members m',
  'select members.to_json from analytics.members',
  'select z.to_jsonb from (select member_id from analytics.members) z',
  `${doubling} select count(*) from a2`,
  'with t as (select member_id from analytics.members) select t.nope from t',
  'with t as (select member_id from analytics.members) select t.to_json from t',
  'with t as (select member_id as id from analytics.members) select t.member_id from t',
  'select m.member_id from analytics.members m where exists_nothing.x = 1',
  'select * from (select member_id from analytics.members) z(a) where z.member_id is null',
  'select a.to_json from analytics.members m join analytics.activity a on a.member_id = m.member_id',
  'select count(*) from analytics.members m join analytics.activity a on a.to_json is null',
  'select member_id from analytics.members m where member_id in (select a.to_json from analytics.activity a)',
  'select m.member_id from analytics.members m where m.member_id in (select m.to_json from analytics.activity a)',
  'select count(*) from analytics.members m, analytics.activity a join analytics.tags t on m.member_id is null',
])('refuses functional notation and names that are not columns: %s', (source) =>
  expect(() => validateQuery(source)).toThrow(AnalyticsQueryError),
);
/*
 * PostgreSQL resolves `analytics.v.c` against the FROM items that name the
 * view v *without an alias*, innermost query first, and refuses it when v is
 * only there under an alias. The guard must resolve schema-qualified columns
 * the same way, and require c to be a column of v, because
 * `analytics.members.to_json` is `to_json(members)` to PostgreSQL.
 */
it.each([
  'select analytics.members.member_id from analytics.members',
  'select analytics.members.* from analytics.members',
  'select count(*) from analytics.members join analytics.activity on analytics.members.member_id = analytics.activity.member_id',
  'select analytics.members.is_team from analytics.members, analytics.members x',
  'select 1 as n from analytics.members order by analytics.members.first_seen',
  'with members as (select 1 as z) select (select analytics.members.member_id from members) from analytics.members',
  'select (select analytics.members.first_seen from analytics.members m limit 1) from analytics.members',
  'select f.f from analytics.members, lower(analytics.members.display_name) f',
])('accepts a schema-qualified column of an unaliased view: %s', (source) =>
  expect(() => validateQuery(source)).not.toThrow(),
);
it.each([
  [
    'select analytics.members.to_json from analytics.members',
    /Column to_json is not a column of analytics\.members/,
  ],
  [
    'select analytics.members.to_jsonb from analytics.members',
    /is not a column of analytics\.members/,
  ],
  ['select analytics.members.member_id from analytics.members m', /not in scope without an alias/],
  [
    'select analytics.members.member_id from analytics.members as members',
    /not in scope without an alias/,
  ],
  ['select analytics.members.member_id from analytics.activity', /not in scope without an alias/],
  [
    'with members as (select 1 as member_id) select analytics.members.member_id from members',
    /not in scope without an alias/,
  ],
  [
    'select analytics.members.member_id from (select member_id from analytics.members) members',
    /not in scope without an alias/,
  ],
  ['select public.members.member_id from analytics.members', /not in scope/],
  ['select analytics.nope.member_id from analytics.members', /not in scope/],
])('refuses a schema-qualified name PostgreSQL refuses or reads as a call: %s', (source, reason) =>
  expect(() => validateQuery(source)).toThrow(reason),
);
it('names the columns of a schema-qualified wildcard', () =>
  expect(validateQuery('select analytics.tags.* from analytics.tags').columns).toEqual([
    'tag_id',
    'name',
    'description',
  ]));
it('names the column it refuses and why', () =>
  expect(() => validateQuery('select m.to_json from analytics.members m')).toThrow(
    /Column to_json is not a column of m; qualified names must name a column/,
  ));
it.each([
  'select m.member_id from analytics.members m',
  'select members.member_id from analytics.members',
  'with t as (select member_id as id from analytics.members) select t.id from t',
  'with t as (select member_id from analytics.members) select t.member_id from t',
  'with t as (select m.member_id from analytics.members m) select t.member_id from t',
  'with t as (select count(*) from analytics.members) select t.count from t',
  'with t as (select coalesce(display_name, member_id::text) from analytics.members) select t.coalesce from t',
  'with t as (select date_trunc($1, first_seen) from analytics.members) select t.date_trunc from t',
  'with t as (select first_seen::date from analytics.members) select t.first_seen from t',
  'with t as (select $1::date from analytics.members) select t.date from t',
  'with t as (select * from analytics.members) select t.is_team from t',
  'with t as (select m.* from analytics.members m) select t.display_name from t',
  'with t as (select m.*, a.activity_id from analytics.members m join analytics.activity a on a.member_id = m.member_id) select t.activity_id, t.tags from t',
  'with t as (select * from analytics.members m join analytics.activity a using (member_id)) select t.member_id, t.title from t',
  'select m.member_id from analytics.members m where m.member_id in (select a.member_id from analytics.activity a where a.member_id = m.member_id)',
  'select count(*) from analytics.members m join analytics.activity a on a.member_id = m.member_id join analytics.tags t on m.member_id is not null',
  'with u as (select member_id as id from analytics.members union select member_id from analytics.activity) select u.id from u',
  'with u as (select member_id as id from analytics.members union all select member_id from analytics.activity) select u.id from u',
  'select z.a, z.is_team from (select member_id, is_team from analytics.members) z(a)',
  'select m.q from analytics.members m(q)',
  'with t as (select case when is_team then 1 else 0 end from analytics.members) select t."case" from t',
  'with t as (select extract(year from first_seen) from analytics.members) select t.extract from t',
  'with a as (select member_id from analytics.members), b as (select a.member_id from a) select b.member_id from b',
  'select x.n from analytics.members m, lateral (select m.member_id as n) x',
])('accepts a qualified name that is a column: %s', (source) =>
  expect(() => validateQuery(source)).not.toThrow(),
);
/*
 * PostgreSQL treats a function in FROM as implicitly LATERAL: its arguments
 * see the FROM items before it. The guard must resolve inner aliases before
 * outer ones, just as PostgreSQL does: `x.to_json` below is `to_json(x)` on
 * the inner relation's whole row, and re-wrapping joined pairs this way can
 * double their size at each level.
 */
it.each([
  'select q.f from (select 1 as to_json) x, lateral (select f.f from analytics.members x, lower(x.to_json::text) f) q',
  'select m.member_id, (select f.f from analytics.tags x, lower(x.to_json::text) f limit 1) from analytics.members m, (select 1 as to_json) x',
  'select q.f from (select 1 as to_json) x, lateral (select f.f from analytics.tags x join lower(x.to_json::text) f on true) q',
])('resolves a function in FROM against the items before it, as PostgreSQL does: %s', (source) =>
  expect(() => validateQuery(source)).toThrow(/Column to_json is not a column of x/),
);
it.each([
  'select f.f from analytics.members m, lower(m.display_name) f',
  'select f.f from analytics.members m join lower(m.display_name) f on true',
])('accepts a function in FROM that reads an earlier item: %s', (source) =>
  expect(() => validateQuery(source)).not.toThrow(),
);
/*
 * A scalar subquery is named by its first column even when that column is
 * `?column?`, and it names at full strength, so a cast or CASE around it
 * keeps `?column?` rather than falling back to the type name or `case`.
 * Falling back would invent names: accepting `t.int4` would let PostgreSQL
 * read it as a function call on t's whole row.
 */
it.each([
  'with t as (select (select 1 + 1)::int) select t.int4 from t',
  'with t as (select (select 1 + 1)::text) select t.text from t',
  'with t as (select case when true then 1 else (select 1 + 1) end from analytics.members) select t."case" from t',
])('adds no name PostgreSQL does not give a scalar subquery: %s', (source) =>
  expect(() => validateQuery(source)).toThrow(/is not a column of t/),
);
it('names a cast of an unnamed scalar subquery ?column?', () =>
  expect(
    validateQuery(
      'select (select 1 + 1)::int, case when true then 1 else (select 1 + 1) end, (select member_id from analytics.members limit 1)::text',
    ).columns,
  ).toEqual([null, null, 'member_id']));
it('derives the output names PostgreSQL gives a CTE’s columns', () => {
  expect(
    validateQuery(
      "select member_id, m.is_team, count(*), 1 + 1, now()::date, $1::int, lower('x'), trim('x') as t from analytics.members m group by 1, 2",
    ).columns,
  ).toEqual(['member_id', 'is_team', 'count', null, 'now', 'int4', 'lower', 't']);
});
/*
 * Multi-word cast types must retain the parser's full name, such as
 * `double precision`, rather than splitting it into separate words. The same
 * spelling double-quoted is an identifier naming no type, and stays refused,
 * as do near misses.
 */
it.each([
  ['select 1::double precision', 'float8'],
  ['select cast(1 as double precision)', 'float8'],
  ["select '2026-01-01'::timestamp with time zone", 'timestamptz'],
  ["select '2026-01-01'::timestamp(3) with time zone", 'timestamptz'],
  ["select '2026-01-01'::timestamp without time zone", 'timestamp'],
  ['select now()::timestamp with time zone', 'now'],
  ['select now()::timestamptz', 'now'],
  ["select '2026-01-01'::timestamptz", 'timestamptz'],
  ['select 1::float8', 'float8'],
])('accepts the documented cast %s', (source, name) =>
  expect(validateQuery(source).columns).toEqual([name]),
);
it.each([
  'select 1::"double precision"',
  'select now()::"timestamp with time zone"',
  'select 1::double',
  'select now()::time with time zone',
  'select 1::double precision[]',
])('refuses a cast outside the listed types: %s', (source) =>
  expect(() => validateQuery(source)).toThrow(AnalyticsQueryError),
);
/*
 * The parser hangs a union's trailing ORDER BY / LIMIT / OFFSET on its last
 * arm. Parenthesising that arm in regenerated SQL would apply the clause to
 * one arm instead of the union. `… union all (select … order by 1)` has the
 * same tree, so both are refused; the subquery form is exact and accepted.
 */
it.each([
  'select 2 as x union all select 1 order by 1',
  'select 2 as x union all select 1 order by x desc',
  'select 1 as x union all select 2 limit 1',
  'select 1 as x union all select 2 offset 1',
  'select 1 as x union all select 2 fetch first 1 rows only',
  'select 1 as x union select 2 union select 3 order by 1 limit 2',
  'select 2 as x union all (select 1 order by 1)',
  'with a as (select 1 as x) select x from a union all select 2 order by 1',
  'select * from (select 2 as x union all select 1 order by 1) q',
  'with u as (select 2 as x union all select 1 limit 1) select u.x from u',
])('refuses an ORDER BY, LIMIT or OFFSET the parser hangs on a union’s last arm: %s', (source) =>
  expect(() => validateQuery(source)).toThrow(/wrap the union in a subquery/),
);
it.each([
  'select * from (select 2 as x union all select 1) u order by x',
  'select * from (select 2 as x union all select 1 union all select 3) u order by 1 desc limit 2',
  '(select 2 as x order by 1 limit 1) union all select 1',
  'with a as (select 1 as x) select * from (select x from a union all select 2) u order by u.x offset 1',
])('accepts ordering a union from outside it: %s', (source) =>
  expect(() => validateQuery(source)).not.toThrow(),
);
/*
 * The parser nests a union chain to the right and gives a grouped right arm
 * the same tree, and the regenerated SQL is always the flat reading, so
 * `a union all (b union c)` would run as `(a union all b) union c`.
 * A right-hand union of the other kind is refused, grouped or not; one of the
 * same kind, a grouped left arm and the subquery form are exact.
 */
it.each([
  'select 1 union all (select 1 union select 2)',
  'select 1 union all select 1 union select 2',
  'select 1 union (select 1 union all select 2)',
  'select 1 union select 1 union all select 2',
  'select 1 union select 2 union select 3 union all select 4',
  'select 1 union all select 2 union all (select 3 union select 4)',
  'select 1 union (select 1 union all select 2) union all select 3',
  'select * from (select 1 as x union all (select 1 union select 2)) u',
  'with u as (select 1 as x union all (select 1 union select 2)) select u.x from u',
])('refuses a union whose right arm is a union of the other kind: %s', (source) =>
  expect(() => validateQuery(source)).toThrow(/Mixing UNION and UNION ALL is ambiguous/),
);
it.each([
  '(select 1 union all select 1) union select 2',
  '((select 1 union select 2) union all select 3) union select 4',
  'select 1 union all select * from (select 1 union select 2) u',
  'select 1 union all (select 1 union all select 2)',
  'select 1 union (select 1 union select 2)',
  'select 1 union all select 1 union all select 2',
  'select 1 union all (select 1 union select 2) union all select 3',
])('accepts a union the regenerated SQL groups as written: %s', (source) =>
  expect(() => validateQuery(source)).not.toThrow(),
);
/*
 * The parser binds IS NULL / IS TRUE / IS FALSE tighter than = and <>, and
 * PostgreSQL looser, so `false = null is not true` is true in PostgreSQL and
 * would run as false when regenerated as `false = (null is not true)`. The tree
 * is the same with or without parentheses, so it is refused; an IS test on the
 * left, a grouped comparison and the other comparison operators read alike.
 */
it.each([
  'select false = null::boolean is not true as x',
  'select m.member_id from analytics.members m where m.is_team = false is not true',
  'select 1 = 1 is null as x',
  'select 1 <> 1 is false as x',
  'select true = (null::boolean is true) as x',
])('refuses a comparison whose right side is an IS test: %s', (source) =>
  expect(() => validateQuery(source)).toThrow(/IS TRUE or IS FALSE is ambiguous/),
);
it.each([
  'select (false = null::boolean) is not true as x',
  'select (null::boolean is not true) = false as x',
  'select 1 < 2 is true as x',
  'select m.member_id from analytics.members m where m.is_team is not true and m.member_id = $1',
])('accepts an IS test both readers group alike: %s', (source) =>
  expect(() => validateQuery(source)).not.toThrow(),
);
it('names the operator it refuses', () => {
  expect(() => validateQuery("select 'x' || 'x'")).toThrow(
    'Operator || is outside the analytics vocabulary',
  );
});

const recipeRoot = new URL(
  '../../../deploy/claude-plugin/skills/community-metrics/',
  import.meta.url,
);
it.each(METRIC_NAMES)('parses the shipped %s recipe', (name) =>
  expect(() =>
    validateQuery(
      readFileSync(new URL(`sql/${name.replaceAll(' ', '-')}.sql`, recipeRoot), 'utf8'),
    ),
  ).not.toThrow(),
);
it.each(DEFAULT_REPORTS)('$key SQL and chart pass the closed validators', (report) => {
  expect(() => boundQuery(report.sql, report.params, { allowArraySelect: true })).not.toThrow();
  expect(() => validateChart(report.chart)).not.toThrow();
});

it('only clears direct date parameters for saved reports and leaves the input intact', () => {
  const sql = `select cast(($1) as timestamp(3) with time zone) as first,
    ($2)::"date" as second, lower($3)::date as third,
    $4::text as "$4::date", '$4::timestamp' as example /* $4::date */`;
  const params = { 1: '', 2: '', 3: '', 4: '' };
  expect(validateBindings(sql, params, { blankDatesAsNull: true }).params).toEqual({
    1: null,
    2: null,
    3: '',
    4: '',
  });
  expect(validateBindings(sql, params).params).toEqual({ 1: '', 2: '', 3: '', 4: '' });
  expect(params).toEqual({ 1: '', 2: '', 3: '', 4: '' });
});

it('allows calendar series under the existing analyst cost, time and row budgets', () => {
  const result = validateQuery(
    "with buckets as (select generate_series(date_trunc('week', $1::timestamptz), $2::timestamptz, interval '1 week')::date as period) select period from buckets where period < $2::timestamptz",
  );
  expect(result.columns).toEqual(['period']);
  expect(result.parameters).toEqual(['1', '2']);
  expect(() => validateQuery('select public.generate_series(1, 2)')).toThrow();
});

it.each([
  "select set_config('ocmgr.agent_pseudonymous', 'off', true)",
  "select current_setting('ocmgr.agent_pseudonymous')",
  "select pg_catalog.set_config('ocmgr.agent_pseudonymous', 'off', true)",
])('analyst SQL cannot inspect or disable agent privacy: %s', (sql) => {
  expect(() => validateQuery(sql)).toThrow(/not allowed|schema/i);
});

it('emits a real quantified comparison and preserves the parsed tree', async () => {
  const { parse } = await import('pgsql-ast-parser');
  const source = `with candidates as (select thread_id from analytics.thread_firsts)
    select p.thread_id from analytics.thread_firsts p
    where p.thread_id = any(array(select c.thread_id from candidates c))`;
  expect(() => validateQuery(source)).toThrow(/ARRAY subqueries are reserved/);
  const checked = validateQuery(source, { allowArraySelect: true });
  expect(checked.sql).toContain('any(array(');
  expect(checked.sql).not.toContain('"any"(');
  expect(parse(checked.sql)).toEqual(parse(source));
  expect(validateQuery(checked.sql, { allowArraySelect: true }).sql).toBe(checked.sql);
  // The emitter must leave strings and unrelated identifiers alone.
  const quoted = validateQuery(
    `select '"any"(' as "any", '__ocmgr_quantified_any__' as marker
    from analytics.thread_firsts p where p.thread_id = any(array(select thread_id from analytics.thread_firsts))`,
    { allowArraySelect: true },
  );
  expect(quoted.sql).toContain(`'"any"('`);
  expect(quoted.sql).toContain('AS "any"');
});

it.each([
  ['select member_id from public.members', /analytics view/],
  ['select pg_sleep(1)', /Function pg_sleep/],
  ['select m.to_json from analytics.members m', /not a column/],
  ['select m from analytics.members m', /Whole-row/],
  ["select 'x'::regclass", /scalar casts/],
  ['select c.thread_id from analytics.members c', /not a column/],
  ['with c as (select 1 as v) select c.to_json from c', /not a column/],
  ['select member_id, first_seen from analytics.members', /exactly one column/],
])('recursively checks the trusted array subquery: %s', (inner, reason) => {
  expect(() =>
    validateQuery(
      `select p.thread_id from analytics.thread_firsts p
    where p.thread_id = any(array(${inner}))`,
      { allowArraySelect: true },
    ),
  ).toThrow(reason);
});

it.each([
  'select array(select member_id from analytics.members)',
  'select any(array(select member_id from analytics.members))',
  'select 1 = any(array[1])',
  'select 1 = any(array(select array[member_id] from analytics.members))',
])('retains other array restrictions on the trusted path: %s', (source) => {
  expect(() => validateQuery(source, { allowArraySelect: true })).toThrow(AnalyticsQueryError);
});

it('round-trips shipped and compiled responsiveness, including nested bindings', async () => {
  const { parse } = await import('pgsql-ast-parser');
  const { metricQuery } = await import('../src/metrics/query.js');
  const report = DEFAULT_REPORTS.find((r) => r.key === 'responsiveness');
  if (!report) throw new Error('missing responsiveness');
  const texts = [report.sql];
  for (const team of [false, true])
    for (const grain of [undefined, 'day', 'week', 'month'] as const)
      texts.push(
        metricQuery({
          name: 'responsiveness',
          period: { start: '2026-01-01', end: '2026-02-01' },
          team,
          grain,
        }).query.sql,
      );
  for (const source of texts) {
    const checked = validateQuery(source, { allowArraySelect: true });
    expect(parse(checked.sql)).toEqual(parse(source));
    expect(checked.sql).not.toMatch(/"any"\s*\(/);
    expect(checked.sql).toMatch(/= any\(array\(/);
  }
  const nested = 'select 1 = any(array(select $1::int where 2 = any(array(select $2::int))))';
  const checked = validateQuery(nested, { allowArraySelect: true });
  expect(parse(checked.sql)).toEqual(parse(nested));
  expect(checked.parameters).toEqual(['1', '2']);
  expect(() => boundQuery(nested, { 1: 1 }, { allowArraySelect: true })).toThrow(
    'Missing parameter 2',
  );
  expect(() => boundQuery(nested, { 1: 1, 2: 2 }, { allowArraySelect: true })).not.toThrow();
});

it('refuses a NUL character, which Postgres would answer by ending the connection', () => {
  expect(() => validateQuery('select 1 \0')).toThrow(/NUL character/);
});

/*
 * The parser reads each of these as something else than PostgreSQL does and says
 * nothing: `1e2` as a 1 named `e2`, `interval '1' day` as one second named `day`.
 */
it.each([
  ['select 1e2', /1e2 in plain digits/],
  ['select -  1_000', /1_000 in plain digits/],
  ['select 0x1F', /0x1F in plain digits/],
  ['select 1.5e3 as n', /1.5e3 in plain digits/],
  ['select 9007199254740993 as n', /'9007199254740993'::numeric/],
  ['select 1.00000000000000001 = 1 as n', /more than 15 digits/],
  ['select 0.1234567890123456789 as n', /more than 15 digits/],
  ["select now() - interval '1' day", /interval '1 day'/],
  ["select now() - INTERVAL /* one */ '1' Month", /interval '1 Month'/],
  ["select interval E'1' day", /interval '1 day'/],
  ["select interval e'1' /* one */ hour", /interval '1 hour'/],
  ["select interval N'1' year", /interval '1 year'/],
  ['select interval $$1$$ day', /interval '1 day'/],
  ["select 'it''s' as a, 1e2", /1e2 in plain digits/],
  ["select E'it\\'s' as a, 1e2", /1e2 in plain digits/],
  ['select 1 /* the rest', /must end with/],
])('refuses %s, which would run as a different query', (source, reason) => {
  expect(() => validateQuery(source)).toThrow(AnalyticsQueryError);
  expect(() => validateQuery(source)).toThrow(reason);
});

it('ends a comment where Postgres does, at a carriage return', () => {
  expect(validateQuery('select 1 as n -- scope\rwhere false').sql).toMatch(/where/i);
});

it('still allows the same characters where they are not numbers or units', () => {
  for (const source of [
    'select 9007199254740991 as big, 999999999999999 as n, 0.000000000000001 as tiny, 1.50 as m',
    'select \'1e2\' as a, "1e2" from (select 1 as "1e2") t /* 1e2 /* 0x1F */ it\'s */ -- 1_000',
    "select interval '1' as day, interval '1 day' as month",
    'select t1.n1e2 from (select 1 as n1e2) t1',
  ])
    expect(() => validateQuery(source)).not.toThrow();
});

it.each([
  ['a deep sum', `select ${'1+'.repeat(2_400)}1 as n`],
  ['too many symbols', `select ${'('.repeat(16_000)}`],
])('refuses %s as a query, not as a fault of the server', (_, source) =>
  expect(() => validateQuery(source)).toThrow(AnalyticsQueryError),
);
