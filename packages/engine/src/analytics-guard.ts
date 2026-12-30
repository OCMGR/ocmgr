/** Closed SQL vocabulary: no arbitrary functions, types, relations or statements. */
import { type SQL, sql } from 'drizzle-orm';
import { astMapper, parse, type Statement, toSql } from 'pgsql-ast-parser';
import { z } from 'zod';
import { AnalyticsQueryError } from './errors.js';

export const ANALYTICS_VIEWS = [
  'usage_days',
  'members',
  'activity',
  'events',
  'segment_memberships',
  'organisations',
  'segments',
  'tags',
  'connections',
  'daily_activity',
  'member_months',
  'presence',
  'threads',
  'event_rsvps',
  'event_attendance',
  'contribution_days',
  'thread_firsts',
] as const;
/**
 * Every column of every analytics view, in the order `select *` returns them.
 *
 * The guard resolves each qualified name `t.c` against the columns of the
 * relation `t` names, and refuses one that is not a column:
 * PostgreSQL reads `t.c` whose `c` is not a column of `t` as the function `c`
 * called on the whole row of `t`, so `m.to_json` is `to_json(m)`. These lists
 * are what that check knows about the views, so **a migration that adds,
 * drops, renames or reorders a column of an `analytics.*` view changes this
 * list in the same commit**. `analytics.test.ts` reads every view with
 * `select * … limit 0` and fails until the two agree.
 */
export const ANALYTICS_VIEW_COLUMNS: Record<(typeof ANALYTICS_VIEWS)[number], readonly string[]> = {
  usage_days: ['day', 'metric', 'count', 'billed_at', 'submitted_count', 'rolled_up_at'],
  members: [
    'member_id',
    'first_seen',
    'last_seen',
    'sources',
    'tags',
    'segments',
    'organisation_id',
    'is_team',
    'display_name',
  ],
  events: [
    'event_id',
    'connection_id',
    'source',
    'title',
    'starts_at',
    'ends_at',
    'venue',
    'platform',
    'status',
    'thread_id',
    'connector',
  ],
  activity: [
    'activity_id',
    'member_id',
    'source',
    'connection_id',
    'type',
    'title',
    'occurred_at',
    'is_team',
    'organisation_id',
    'thread_id',
    'is_contribution',
    'is_event_registration',
    'is_thread_post',
  ],
  segment_memberships: ['member_id', 'segment_id', 'entered_at', 'left_at', 'is_team'],
  organisations: ['organisation_id', 'name', 'kind', 'employees', 'first_seen', 'last_seen'],
  segments: ['segment_id', 'name', 'description'],
  tags: ['tag_id', 'name', 'description'],
  connections: ['connection_id', 'source', 'name', 'status', 'connector'],
  daily_activity: ['day', 'member_id', 'source', 'count', 'is_team'],
  member_months: ['member_id', 'first_month', 'active_month', 'is_team'],
  presence: ['day', 'member_id', 'connection_id', 'source', 'basis', 'is_team'],
  threads: [
    'thread_id',
    'connection_id',
    'source',
    'origin',
    'title',
    'posted_at',
    'answered',
    'is_team',
  ],
  event_attendance: ['thread_id', 'member_id', 'is_team'],
  event_rsvps: [
    'thread_id',
    'connection_id',
    'member_id',
    'is_team',
    'is_registered',
    'observed_at',
  ],
  contribution_days: [
    'day',
    'member_id',
    'source',
    'contributions',
    'first_at',
    'last_at',
    'first_seen',
    'is_team',
    'organisation_id',
  ],
  thread_firsts: ['thread_id', 'member_id', 'source', 'first_at', 'is_team', 'first_post_at'],
};
export const QueryInput = z.strictObject({
  include_non_persons: z
    .boolean()
    .default(false)
    .describe('Include classified bots; standard community queries leave this false.'),
  sql: z
    .string()
    .min(1)
    .max(32000)
    .describe(
      'Read-only SELECT over the views from describe_analytics. Bind positional parameters with $1, $2, …; params keys are "1", "2", ….',
    ),
  params: z
    .record(
      z.string(),
      z.union([z.string().max(10000), z.number().finite(), z.boolean(), z.null()]),
    )
    .default({})
    .describe(
      'Values for positional SQL parameters; use $1, $2, … in sql and keys "1", "2", … in params. Values are bound, never interpolated.',
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(10000)
    .default(10000)
    .describe('Maximum result rows; truncated reports whether the result exceeded this limit.'),
});
export const QueryResult = z.object({
  rows: z.array(z.record(z.string(), z.unknown())),
  columns: z.array(z.object({ name: z.string(), type: z.string() })),
  truncated: z.boolean(),
  duration_ms: z.number(),
  sql: z.string(),
});
const nodes = new Set([
  'INNER JOIN',
  'LEFT JOIN',
  'RIGHT JOIN',
  'FULL JOIN',
  'CROSS JOIN',
  'select',
  'with',
  'union',
  'union all',
  'table',
  'statement',
  'ref',
  'call',
  'binary',
  'unary',
  'integer',
  'numeric',
  'string',
  'boolean',
  'null',
  'parameter',
  'cast',
  'case',
  'list',
  'array',
  'extract',
  'keyword',
  'ternary',
]);
const functions = new Set(
  'generate_series count sum avg min max coalesce nullif greatest least abs round floor ceil ceiling date_trunc date_part now lower upper length substring trim bool_or bool_and row_number rank dense_rank lag lead first_value last_value percentile_cont percentile_disc'.split(
    ' ',
  ),
);
/**
 * The cast targets, each spelled the way pgsql-ast-parser names it. A
 * multi-word SQL type arrives as one `name` with single spaces
 * (`1::double precision` is `{name: 'double precision'}`, and
 * `timestamp(3) with time zone` adds `config: [3]`), so these are listed
 * whole: splitting on spaces would make every multi-word cast unreachable.
 * The same name double-quoted is an identifier, not the SQL type, and is
 * refused below.
 */
const types = new Set([
  'text',
  'numeric',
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
  'timestamptz',
  'timestamp with time zone',
  'timestamp without time zone',
  'interval',
  'uuid',
]);
const operators = new Set([
  '+',
  '-',
  '*',
  '/',
  '%',
  '^',
  '=',
  '!=',
  '<>',
  '<',
  '>',
  '<=',
  '>=',
  'AND',
  'OR',
  'LIKE',
  'NOT LIKE',
  'ILIKE',
  'NOT ILIKE',
  'IN',
  'NOT IN',
  'IS DISTINCT FROM',
  'IS NOT DISTINCT FROM',
  '@>',
  '<@',
  '&&',
  'NOT',
  'IS NULL',
  'IS NOT NULL',
  'IS TRUE',
  'IS FALSE',
  'IS NOT TRUE',
  'IS NOT FALSE',
]);
function refuse(reason: string): never {
  throw new AnalyticsQueryError(reason);
}
/**
 * A relation's output columns, in order. `null` is a column PostgreSQL names
 * `?column?` — an expression with no name of its own — which no qualified
 * name can reach, but which still holds its place for a column-alias list
 * such as `(select …) z(a, b)`.
 */
export type AnalyticsColumns = readonly (string | null)[];
/**
 * One FROM item as a qualified name sees it. `view` is set only for an
 * analytics view named in FROM without an alias: that is the one item a
 * schema-qualified name (`analytics.members.member_id`) can reach, because
 * PostgreSQL resolves `schema.relation.column` against the unaliased FROM
 * items for that relation and ignores every aliased one.
 */
type Relation = { columns: AnalyticsColumns; view?: string };
/** The relations one SELECT's FROM makes visible, by the name each is referenced by. */
type Scope = ReadonlyMap<string, Relation>;
/**
 * The name PostgreSQL gives a cast whose operand has none (`1::int` is
 * `int4`): the type's own name, not the spelling written. Every type the
 * guard allows is here; one missing would name its cast `null`, which is
 * safe (unreachable), not wrong.
 */
const castColumnNames: Record<string, string> = {
  text: 'text',
  numeric: 'numeric',
  decimal: 'numeric',
  integer: 'int4',
  int: 'int4',
  int4: 'int4',
  int8: 'int8',
  bigint: 'int8',
  float: 'float8',
  float4: 'float4',
  float8: 'float8',
  'double precision': 'float8',
  real: 'float4',
  boolean: 'bool',
  bool: 'bool',
  date: 'date',
  timestamp: 'timestamp',
  timestamptz: 'timestamptz',
  'timestamp with time zone': 'timestamptz',
  'timestamp without time zone': 'timestamp',
  interval: 'interval',
  uuid: 'uuid',
};
/** Functions whose grammar rewrites them to another function, which then names the column. */
const callColumnNames: Record<string, string> = { trim: 'btrim' };
/** Internal execution policy, never part of QueryInput or a caller-supplied schema. */
type GuardOptions = { allowArraySelect?: boolean };
type ValidatedQuery = {
  statement: Statement;
  sql: string;
  parameters: string[];
  /** Direct date/time casts, including CAST($1 AS date) and ($1)::date. */
  dateParameters: ReadonlySet<string>;
  /** The result's column names as the guard derives them; null is `?column?`. */
  columns: AnalyticsColumns;
};

/** The parser's time grows faster than the token count, and it holds the process. */
const MAX_TOKENS = 5_000;
const TOKEN =
  /--[^\n\r]*|\/\*|[eE]'(?:\\.|''|[^'\\])*'|'(?:''|[^'])*'|"(?:""|[^"])*"|\$\$.*?\$\$|\$\d+|\d[\d.]*|\.\d+|[\p{L}_][\p{L}\p{N}_$]*|\S/gsu;
const STRING_PART = /^(?:[eE]?'|\$\$|[nNbBxXuU]$|&$)/;
const INTERVAL_FIELD = /^(?:year|month|day|hour|minute|second)$/i;

/** The tokens, and the SQL with a space for each comment, whose end the parser can miss. */
function readTokens(source: string): { tokens: RegExpExecArray[]; code: string } {
  let code = '';
  let last = 0;
  const tokens: RegExpExecArray[] = [];
  const token = new RegExp(TOKEN);
  for (let found = token.exec(source); found; found = token.exec(source)) {
    if (found[0] === '/*') {
      const edge = /\/\*|\*\//g;
      edge.lastIndex = token.lastIndex;
      for (let depth = 1; depth > 0; ) {
        const mark = edge.exec(source);
        if (!mark) return refuse('A comment that starts with /* must end with */');
        depth += mark[0] === '/*' ? 1 : -1;
      }
      token.lastIndex = edge.lastIndex;
    }
    if (found[0] === '/*' || found[0].startsWith('--')) {
      code += `${source.slice(last, found.index)} `;
      last = token.lastIndex;
    } else tokens.push(found);
    if (tokens.length > MAX_TOKENS) refuse(`SQL is limited to ${MAX_TOKENS} words and symbols`);
  }
  return { tokens, code: code + source.slice(last) };
}

/** A whole number that JavaScript keeps exactly. */
const isWhole = (text: string): boolean => /^\d+$/.test(text) && Number.isSafeInteger(+text);

/**
 * Refuse the spellings that the parser reads as something else than Postgres
 * does. It takes a word straight after a value for the column's name, so
 * `1e2` is a 1 named `e2` and `interval '1' day` is one second named `day`,
 * and it rounds a number to the 15 or so digits that a JavaScript number keeps.
 * Returns the SQL without its comments.
 */
function checkedCode(source: string): string {
  const { tokens, code } = readTokens(source);
  tokens.forEach((token, i) => {
    const text = token[0];
    const next = tokens[i + 1];
    if (/^[\d.]*\d[\d.]*$/.test(text)) {
      if (next?.index === token.index + text.length && /^[\p{L}_]/u.test(next[0]))
        refuse(
          `Write the number ${text}${next[0]} in plain digits, with a space before the next word`,
        );
      if (text.replace('.', '').replace(/^0+/, '').length > 15 && !isWhole(text))
        refuse(`The number ${text} has more than 15 digits; write '${text}'::numeric`);
    }
    if (/^interval$/i.test(text)) {
      // The literal can have a prefix (`E'1'`) or go on in a second string.
      let end = i + 1;
      while (STRING_PART.test(tokens[end]?.[0] ?? '')) end += 1;
      const unit = tokens[end]?.[0] ?? '';
      if (end > i + 1 && INTERVAL_FIELD.test(unit))
        refuse(`Write the unit inside the quotes: interval '1 ${unit}'`);
    }
  });
  return code;
}

/** Unknown AST node types fail closed, including writable CTEs and SELECT INTO. */
export function validateQuery(source: string, options: GuardOptions = {}): ValidatedQuery {
  try {
    return readQuery(source, options);
  } catch (error) {
    if (error instanceof RangeError) return refuse('SQL is nested too deeply');
    throw error;
  }
}

function readQuery(source: string, options: GuardOptions): ValidatedQuery {
  // Postgres reads a NUL as the end of the message, which looks like a lost connection.
  if (source.includes('\0')) refuse('SQL contains a NUL character (U+0000); remove it');
  const code = checkedCode(source);
  let statements: Statement[];
  try {
    statements = parse(code);
  } catch {
    return refuse('SQL is outside the supported SELECT grammar');
  }
  if (statements.length !== 1) refuse('Exactly one SELECT is required');
  const statement = statements[0] as Statement;
  if (!['select', 'with', 'union', 'union all'].includes(statement.type))
    refuse('Only SELECT is allowed');
  const parameters = new Set<string>();
  const dateParameters = new Set<string>();
  const quantifiedCalls = new WeakSet<object>();
  const quantifiedArrays = new WeakSet<object>();
  // A whole-row reference can be cast to text, or nested into another CTE's
  // row, to achieve the same exponential growth as concat. Reserve relation
  // aliases against value references; select their named columns instead.
  const relationNames = new Set<string>();
  const projectionWildcards = new WeakSet<object>();
  // A bare name in ORDER BY or GROUP BY that matches one of its own SELECT's
  // output aliases is that output column (Postgres resolves it there before
  // any relation), so it is not a whole-row reference however the relation
  // it shares a name with is called.
  const outputAliasRefs = new WeakSet<object>();
  const findRelations = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) findRelations(item);
      return;
    }
    const n = value as Record<string, unknown>;
    // A qualified wildcard inside a scalar expression is a composite row,
    // rather than a projection. Permit only direct projection/count stars.
    if (n.type === 'select') {
      const aliases = new Set<string>();
      for (const column of (n.columns ?? []) as {
        expr: { type: string; name?: string };
        alias?: { name: string };
      }[]) {
        if (column.expr.type === 'ref' && column.expr.name === '*')
          projectionWildcards.add(column.expr);
        if (column.alias) aliases.add(column.alias.name);
      }
      type Ref = { type: string; name?: string; table?: unknown };
      const bare = [
        ...((n.orderBy ?? []) as { by: Ref }[]).map((item) => item.by),
        ...((n.groupBy ?? []) as Ref[]),
      ];
      for (const ref of bare)
        if (ref.type === 'ref' && !ref.table && aliases.has(String(ref.name)))
          outputAliasRefs.add(ref);
    }
    if (n.type === 'call' && (n.function as { name?: string }).name === 'count') {
      for (const argument of (n.args ?? []) as { type: string; name?: string; table?: unknown }[])
        if (argument.type === 'ref' && argument.name === '*' && !argument.table)
          projectionWildcards.add(argument);
    }
    if (n.type === 'table') {
      const name = n.name as { name: string; alias?: string };
      relationNames.add(name.alias ?? name.name);
    }
    if (n.type === 'statement' && typeof n.alias === 'string') relationNames.add(n.alias);
    for (const item of Object.values(n)) findRelations(item);
  };
  findRelations(statement);
  /*
   * Qualified names are resolved the way PostgreSQL resolves them. `t.c`
   * is column c of the relation t names only when t has a column c; otherwise
   * PostgreSQL reads it as *functional notation*, the
   * function c called on t's whole row — `m.to_json` is `to_json(m)`,
   * `m.pg_column_size` is `pg_column_size(m)`. That would pass both the
   * function allowlist and the whole-row rule below, and nested CTEs that
   * re-wrap two copies of the previous row double it per level at an
   * estimated cost of about 1, so the cost ceiling never sees it. So every
   * `t.c` must name a column of a relation in scope, and a `t` that names no
   * relation in scope fails closed.
   *
   * `ctes` maps each CTE visible here to its output columns; `scopes` is the
   * stack of FROM clauses, innermost last, so a correlated subquery reaches
   * its outer query's aliases.
   */
  type Context = { ctes: ReadonlyMap<string, AnalyticsColumns>; scopes: readonly Scope[] };
  const outputs = new WeakMap<object, AnalyticsColumns>();
  const outputOf = (value: unknown): AnalyticsColumns => {
    const n = value as { type?: string; left?: unknown; in?: unknown };
    // A set operation's columns are named by its leftmost SELECT.
    if (n.type === 'union' || n.type === 'union all') return outputOf(n.left);
    if (n.type === 'with') return outputOf(n.in);
    return outputs.get(n as object) ?? [];
  };
  /**
   * The columns of the relation a qualifier names. `t` is the innermost FROM
   * item referenced as t. `analytics.v` is the innermost *unaliased*
   * analytics view v: PostgreSQL skips any level whose only item called v is
   * a CTE, a subquery or an aliased view and keeps looking outwards, and
   * refuses the name outright when v is only in scope under an alias.
   */
  const lookup = (
    scopes: readonly Scope[],
    table: { schema?: string; name: string },
  ): AnalyticsColumns | undefined => {
    if (table.schema !== undefined && table.schema !== 'analytics') return undefined;
    for (let i = scopes.length - 1; i >= 0; i--) {
      const relation = scopes[i]?.get(table.name);
      if (relation && (table.schema === undefined || relation.view === table.name))
        return relation.columns;
    }
    return undefined;
  };
  type Named = { name: string | null; strength: number };
  const unnamed: Named = { name: null, strength: 0 };
  /**
   * PostgreSQL's FigureColname for the vocabulary the guard allows: a column
   * is named by its column, a call by its function, a keyword by itself, a
   * cast by its operand when that has a name and by its type otherwise, a
   * CASE by its ELSE when that has a name and `case` otherwise, a scalar
   * subquery by its first column. Everything else is `?column?` (null). A
   * name wrongly *omitted* only refuses a query; a name wrongly *added* would
   * let `t.name` through as a function call, so the rule errs to null.
   */
  const nameOf = (value: unknown): Named => {
    const e = value as Record<string, unknown>;
    switch (e.type) {
      case 'ref':
        return e.name === '*' ? unnamed : { name: String(e.name), strength: 2 };
      case 'call': {
        const f = (e.function as { name: string }).name;
        return { name: callColumnNames[f] ?? f, strength: 2 };
      }
      case 'keyword':
        return { name: String(e.keyword), strength: 2 };
      case 'extract':
        return { name: 'extract', strength: 2 };
      case 'array':
        return { name: 'array', strength: 2 };
      case 'cast': {
        const inner = nameOf(e.operand);
        if (inner.strength > 1) return inner;
        const to = e.to as { name?: string; config?: unknown };
        // float(p) is float4 or float8 depending on p.
        const name =
          to.name === 'float' && to.config ? undefined : castColumnNames[String(to.name)];
        return name ? { name, strength: 1 } : unnamed;
      }
      case 'case': {
        const inner = e.else ? nameOf(e.else) : unnamed;
        return inner.strength > 1 ? inner : { name: 'case', strength: 1 };
      }
      case 'select':
      case 'union':
      case 'union all':
      case 'with': {
        // PostgreSQL names a scalar subquery by its first column's name even
        // when that is `?column?`, at full strength, so a cast or CASE around
        // `(select 1 + 1)` stays `?column?` rather than taking the type name.
        const first = outputOf(e)[0];
        return { name: first ?? null, strength: 2 };
      }
      default:
        return unnamed;
    }
  };
  /** A column-alias list renames the first columns of the relation it follows. */
  const renamed = (
    columns: AnalyticsColumns,
    names: { name: string }[] | null | undefined,
  ): AnalyticsColumns => {
    if (!names) return columns;
    if (names.length > columns.length) refuse('A column alias list names more columns than exist');
    return [...names.map((n) => n.name), ...columns.slice(names.length)];
  };
  type FromItem = Record<string, unknown> & {
    type: string;
    join?: { type: string; on?: unknown; using?: { name: string }[] | null } | null;
    lateral?: true;
  };
  /** The name a FROM item is referenced by, and its columns. */
  const relationOf = (item: FromItem, ctx: Context): [string, Relation] => {
    if (item.type === 'table') {
      const name = item.name as {
        schema?: string;
        name: string;
        alias?: string;
        columnNames?: { name: string }[] | null;
      };
      const columns =
        name.schema === 'analytics'
          ? ANALYTICS_VIEW_COLUMNS[name.name as (typeof ANALYTICS_VIEWS)[number]]
          : name.schema === undefined
            ? ctx.ctes.get(name.name)
            : undefined;
      if (!columns) return refuse('Every relation must be an analytics view or a read-only CTE');
      const unaliased = name.schema === 'analytics' && name.alias === undefined;
      return [
        name.alias ?? name.name,
        {
          columns: renamed(columns, name.columnNames),
          ...(unaliased && !name.columnNames ? { view: name.name } : {}),
        },
      ];
    }
    if (item.type === 'statement')
      return [
        String(item.alias),
        {
          columns: renamed(outputOf(item.statement), item.columnNames as { name: string }[] | null),
        },
      ];
    if (item.type === 'call') {
      // A scalar function in FROM is one column, named by its alias.
      const alias = item.alias as { name: string; columns?: { name: string }[] } | undefined;
      const name = alias?.name ?? (item.function as { name: string }).name;
      return [name, { columns: alias?.columns ? alias.columns.map((c) => c.name) : [name] }];
    }
    return refuse(`FROM item ${item.type} is not allowed`);
  };
  const walk = (value: unknown, ctx: Context, comparisonList = false): void => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const v of value) walk(v, ctx);
      return;
    }
    const n = value as Record<string, unknown>;
    // Only the reviewed equality quantifier gets array-building syntax. Walk
    // its SELECT normally: CTEs, scopes, output columns, casts and functions
    // have exactly the same checks as every other subquery.
    if (n.type === 'binary' && n.op === '=') {
      const right = n.right as Record<string, unknown>;
      const f = right.function as { name?: string; schema?: string } | undefined;
      const args = right.args as Record<string, unknown>[] | undefined;
      if (
        right.type === 'call' &&
        f?.name === 'any' &&
        !f.schema &&
        args?.length === 1 &&
        args[0]?.type === 'array select' &&
        !right.distinct &&
        !right.orderBy &&
        !right.filter &&
        !right.over &&
        !right.withinGroup
      ) {
        if (!options.allowArraySelect)
          refuse(
            'ARRAY subqueries are reserved for unchanged seeded defaults and verified metrics; use get_metric or restore the default report',
          );
        quantifiedCalls.add(right);
        quantifiedArrays.add(args[0]);
      }
    }
    if (n.type === 'array select') {
      if (!quantifiedArrays.has(n))
        refuse('ARRAY subqueries are only allowed in reviewed quantified comparisons');
      walk(n.select, ctx);
      if (outputOf(n.select).length !== 1)
        refuse('ARRAY subqueries must select exactly one column');
      return;
    }
    if (typeof n.type === 'string' && !nodes.has(n.type))
      refuse(`SQL node ${n.type} is not allowed`);
    if (n.into || n.for || n.lock || n.recursive)
      refuse('SELECT INTO, locking and recursive queries are not allowed');
    // The parser uses `list` both for IN operands and for row constructors.
    // Only the former compares scalar values; rows can recursively package
    // values and grow them before the result budget is checked.
    if (n.type === 'list' && !comparisonList)
      refuse('Row constructors are not allowed; lists are only supported with IN or NOT IN');
    /*
     * pgsql-ast-parser attaches a trailing ORDER BY, LIMIT or OFFSET of a set
     * operation to its right-hand SELECT, and gives the same tree whether the
     * author wrote `a union all b order by 1` (order the whole union) or
     * `a union all (b order by 1)` (order one arm). The SQL regenerated from
     * it always parenthesises the arm, so the author's ordering or limit
     * would silently apply to the last arm only. The tree cannot say which
     * was meant, so both are refused, naming the form that is exact.
     */
    if (n.type === 'union' || n.type === 'union all') {
      const right = n.right as { type?: string; orderBy?: unknown[] | null; limit?: unknown };
      if (right.type === 'select' && (right.orderBy?.length || right.limit))
        refuse(
          'ORDER BY, LIMIT and OFFSET after a UNION are ambiguous here; wrap the union in a subquery and order or limit outside it: select * from (select … union all select …) u order by …',
        );
      /*
       * The parser nests an unparenthesised chain to the right — `a union all
       * b union c` becomes `a union all (b union c)` — and gives a
       * parenthesised right arm, `a union all (b union c)`, the identical
       * tree. The regenerated SQL writes a right-hand union flat, which
       * PostgreSQL reads left to right: `(a union all b) union c`. That is what
       * the unparenthesised source meant and not what the parenthesised one
       * did, and the tree cannot distinguish them: `select 1 union all
       * (select 1 union select 2)` would return two rows, not three.
       * Where the two kinds agree the grouping cannot matter — UNION
       * and UNION ALL are each associative — so only a right-hand union of
       * the *other* kind is refused. A parenthesised left arm is regenerated
       * with its parentheses, so the left-grouped form is exact and is what
       * the message offers, beside the subquery form for a grouped right arm.
       */
      if ((right.type === 'union' || right.type === 'union all') && right.type !== n.type)
        refuse(
          'Mixing UNION and UNION ALL is ambiguous here; group it explicitly on the left — (select … union all select …) union select … — or put the right-hand part in a subquery: select … union all select * from (select … union select …) u',
        );
    }
    if (n.type === 'with') {
      const ctes = new Map(ctx.ctes);
      for (const binding of n.bind as { alias: { name: string }; statement: unknown }[]) {
        walk(binding.statement, { ...ctx, ctes: new Map(ctes) });
        ctes.set(binding.alias.name, outputOf(binding.statement));
      }
      walk(n.in, { ...ctx, ctes });
      return;
    }
    if (n.type === 'select') {
      // This SELECT's FROM, built item by item: a JOIN's ON sees its own join
      // tree so far, a LATERAL item sees the items before it, and any other
      // subquery in FROM sees only the enclosing queries. A function in FROM
      // is LATERAL whether or not it says so (PostgreSQL makes every
      // RangeFunction lateral), so its arguments see the items before it; were
      // they resolved against the enclosing queries only, an inner alias
      // shadowing an outer one would be checked against the outer relation's
      // columns while PostgreSQL read `x.to_json` as `to_json(x)` on the inner.
      const level = new Map<string, Relation>();
      const trees: AnalyticsColumns[] = [];
      let tree = new Map<string, Relation>();
      for (const item of (n.from ?? []) as FromItem[]) {
        const { join, ...source } = item;
        const lateral = item.lateral || item.type === 'call';
        walk(source, lateral ? { ...ctx, scopes: [...ctx.scopes, new Map(level)] } : ctx);
        const [alias, relation] = relationOf(item, ctx);
        const { columns } = relation;
        if (level.has(alias))
          refuse(`Relation ${alias} is named twice in one FROM; give each a distinct alias`);
        level.set(alias, relation);
        if (!join) {
          tree = new Map();
          trees.push(columns);
        } else {
          const left = trees.pop() ?? [];
          const using = join.using?.map((u) => u.name);
          trees.push(
            using
              ? [
                  ...using,
                  ...left.filter((c) => c === null || !using.includes(c)),
                  ...columns.filter((c) => c === null || !using.includes(c)),
                ]
              : [...left, ...columns],
          );
        }
        tree.set(alias, relation);
        if (join) walk(join, { ...ctx, scopes: [...ctx.scopes, new Map(tree)] });
      }
      const inner: Context = { ...ctx, scopes: [...ctx.scopes, level] };
      for (const [key, v] of Object.entries(n)) if (key !== 'from') walk(v, inner);
      const projected: (string | null)[] = [];
      for (const column of (n.columns ?? []) as {
        expr: { type: string; name?: string; table?: { schema?: string; name: string } };
        alias?: { name: string };
      }[]) {
        if (column.alias) projected.push(column.alias.name);
        else if (column.expr.type === 'ref' && column.expr.name === '*')
          projected.push(
            ...(column.expr.table ? (lookup(inner.scopes, column.expr.table) ?? []) : trees.flat()),
          );
        else projected.push(nameOf(column.expr).name);
      }
      outputs.set(n, projected);
      return;
    }
    if (n.type === 'table') {
      const name = n.name as { schema?: string; name: string };
      if (
        !(
          name.schema === 'analytics' && (ANALYTICS_VIEWS as readonly string[]).includes(name.name)
        ) &&
        !(name.schema === undefined && ctx.ctes.has(name.name))
      )
        refuse('Every relation must be an analytics view or a read-only CTE');
    }
    if (n.type === 'call') {
      const f = n.function as { schema?: string; name: string };
      if (!quantifiedCalls.has(n) && (f.schema || !functions.has(f.name)))
        refuse(`Function ${f.name} is not allowed`);
    }
    // A bare name that is also a relation's name or alias is that relation's
    // whole row. (A qualified `t.c` is never a whole row here: the check
    // after this one refuses it unless c is a column of t.)
    if (
      n.type === 'ref' &&
      !n.table &&
      relationNames.has(String(n.name)) &&
      !outputAliasRefs.has(n)
    )
      refuse(
        'Whole-row references are not allowed; use distinct relation aliases and named columns',
      );
    if (n.type === 'ref' && n.table) {
      const table = n.table as { schema?: string; name: string };
      const qualifier = table.schema ? `${table.schema}.${table.name}` : table.name;
      const columns = lookup(ctx.scopes, table);
      if (!columns)
        refuse(
          table.schema
            ? `Relation ${qualifier} is not in scope without an alias; a schema-qualified name reaches only an analytics view named in FROM without an alias, so use the view's alias instead`
            : `Relation ${table.name} is not in scope; a qualified name must start with a relation in FROM`,
        );
      if (n.name !== '*' && !columns.includes(String(n.name)))
        refuse(
          `Column ${String(n.name)} is not a column of ${qualifier}; qualified names must name a column (PostgreSQL would read ${qualifier}.${String(n.name)} as the function ${String(n.name)} called on the whole row)`,
        );
    }
    if (n.type === 'ref' && n.name === '*' && !projectionWildcards.has(n))
      refuse('Wildcards are only allowed as direct SELECT projections or count(*)');
    // Literal filter arrays remain useful (sources @> array['github']). Array
    // constructors over refs/subqueries can aggregate arbitrary data or nest
    // prior arrays repeatedly and exhaust Postgres before a byte gate runs.
    if (
      n.type === 'array' &&
      !(n.expressions as { type: string }[]).every((item) =>
        ['string', 'integer', 'numeric', 'boolean', 'null'].includes(item.type),
      )
    )
      refuse('ARRAY accepts scalar literals only');
    if (n.type === 'cast') {
      const t = n.to as { schema?: string; name?: string; kind?: string; doubleQuoted?: true };
      if (
        t.schema ||
        t.kind ||
        !t.name ||
        !types.has(t.name) ||
        (t.doubleQuoted && t.name.includes(' '))
      )
        refuse('Only built-in scalar casts are allowed');
      const operand = n.operand as { type: string; name?: string };
      if (
        operand.type === 'parameter' &&
        operand.name &&
        ['date', 'timestamp', 'timestamptz'].includes(castColumnNames[t.name] ?? '')
      )
        dateParameters.add(operand.name.slice(1));
    }
    if ((n.type === 'binary' || n.type === 'unary') && !operators.has(String(n.op)))
      refuse(`Operator ${String(n.op)} is outside the analytics vocabulary`);
    /*
     * pgsql-ast-parser binds IS NULL / IS TRUE / IS FALSE (and their NOTs)
     * tighter than = and <>, where PostgreSQL binds them looser: it reads
     * `a = b is null` as `(a = b) is null`, the parser as `a = (b is null)`,
     * and the regenerated SQL is fully parenthesised, so the parser's reading
     * would run. For booleans that is a different answer, silently: with b
     * null, `a = b is not true` is true in PostgreSQL and `a = (b is not
     * true)` is a, which may be false. The tree is the same whether or not the
     * author wrote those parentheses, so, as with the UNION forms above, the
     * shape is refused and both exact spellings are offered. An IS test on the
     * *left* of a comparison is read the same way by both.
     */
    if (
      n.type === 'binary' &&
      ['=', '!=', '<>'].includes(String(n.op)) &&
      (n.right as { type?: string; op?: string }).type === 'unary' &&
      String((n.right as { op?: string }).op).startsWith('IS ')
    )
      refuse(
        'A comparison followed by IS NULL, IS TRUE or IS FALSE is ambiguous here; write (a = b) IS … to test the comparison, or (b IS …) = a to compare with the test',
      );
    if (n.type === 'parameter') {
      if (!/^\$[1-9][0-9]*$/.test(String(n.name)))
        refuse('Use positional parameters $1, $2, … with params keyed by number');
      parameters.add(String(n.name).slice(1));
    }
    if (n.type === 'keyword' && !['current_date', 'current_timestamp'].includes(String(n.keyword)))
      refuse('SQL keyword is outside the analytics vocabulary');
    for (const [key, v] of Object.entries(n))
      walk(
        v,
        ctx,
        n.type === 'binary' && ['IN', 'NOT IN'].includes(String(n.op)) && key === 'right',
      );
  };
  walk(statement, { ctes: new Map(), scopes: [] });
  // toSql emits a quoted function and wraps it as a scalar expression; ANY
  // must instead directly follow the comparison operator. Replace the whole
  // validated comparison in an emission copy, then expand only its unique
  // identifier token. Never rewrite arbitrary "any" calls or string contents.
  let marker = '__ocmgr_quantified_any__';
  while (source.includes(marker)) marker += '_';
  const comparisons = new Map<string, string>();
  const expand = (text: string): string =>
    text.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"/g, (token) => comparisons.get(token) ?? token);
  const emitter = astMapper((map) => ({
    binary: (binary) => {
      const mapped = map.super().binary(binary);
      if (
        !quantifiedCalls.has(binary.right) ||
        mapped?.type !== 'binary' ||
        mapped.right.type !== 'call'
      )
        return mapped;
      const array = mapped.right.args[0];
      if (array?.type !== 'array select') throw new Error('Missing validated quantified array');
      const name = `${marker}${comparisons.size}`;
      comparisons.set(
        `"${name}"`,
        expand(`(${toSql.expr(mapped.left)} = any(${toSql.arraySelect(array)}))`),
      );
      return { type: 'ref', name };
    },
  }));
  const emitted = expand(toSql.statement(emitter.statement(statement) as Statement));
  return {
    statement,
    sql: emitted,
    parameters: [...parameters],
    dateParameters,
    columns: outputOf(statement),
  };
}
type BindingOptions = GuardOptions & { blankDatesAsNull?: boolean };

export function validateBindings(
  source: string,
  params: z.infer<typeof QueryInput>['params'],
  options: BindingOptions = {},
) {
  const validated = validateQuery(source, options);
  for (const key of validated.parameters)
    if (!Object.hasOwn(params, key)) refuse(`Missing parameter ${key}`);
  for (const key of Object.keys(params))
    if (!validated.parameters.includes(key)) refuse(`Unused parameter ${key}`);
  // Only saved reports use blank dates to request the query's fallback.
  // A normal run_query must bind exactly what the caller supplied.
  if (!options.blankDatesAsNull || !validated.dateParameters.size)
    return { sql: validated.sql, params };
  const normalized = { ...params };
  for (const key of validated.dateParameters) {
    if (normalized[key] === '') normalized[key] = null;
  }
  return { sql: validated.sql, params: normalized };
}

/** Tokenise the regenerated SQL, preserving quoted strings/identifiers exactly. */
export function boundQuery(
  source: string,
  params: z.infer<typeof QueryInput>['params'],
  options: BindingOptions = {},
): SQL {
  const validated = validateBindings(source, params, options);
  const parts: SQL[] = [];
  const re = /'(?:''|[^'])*'|"(?:""|[^"])*"|\$([1-9][0-9]*)/g;
  let last = 0;
  for (const m of validated.sql.matchAll(re)) {
    if (!m[1]) continue;
    parts.push(sql.raw(validated.sql.slice(last, m.index)), sql`${validated.params[m[1]]}`);
    last = (m.index ?? 0) + m[0].length;
  }
  parts.push(sql.raw(validated.sql.slice(last)));
  return sql.join(parts, sql.raw(''));
}

export { AnalyticsQueryError } from './errors.js';
