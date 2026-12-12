/**
 * An organisation filter, compiled (ADR 0031's organisation amendment).
 *
 * `organisationPredicate(tx, filter)` is one SQL predicate over
 * `organisations o` — "accounts with three or more people in this community",
 * which is the filter an organisation sink exists to be given. `tx` is here for
 * the same reason `segmentPredicate`'s is: a filter may name a tag by name, and
 * names resolve to ids inside one workspace.
 *
 * It is a sibling of the member compiler and **not** an extension of it. The
 * two share their operators, their limits and their error type, and share no
 * field vocabulary at all: `@ocmgr/core`'s `organisation-filter.ts` says what
 * may be named here, `segment-filter.ts` says what may be named there, and
 * neither can see the other's list. That is the whole design. A filter over
 * companies and a filter over people are different questions that happen to
 * use some of the same words, and one compiler answering both would eventually
 * be asked to evaluate `contact.tags` against `organisations`.
 *
 * The properties the member compiler keeps are kept here for the same reasons:
 * EXISTS rather than a join (a tag join would return a company once per tag),
 * every caller value a bind parameter with every LIKE escaped, and
 * `within_last` evaluated against `statement_timestamp()` in SQL rather than baked in when the
 * sink was saved.
 */
import {
  type OrganisationCondition,
  type OrganisationFilter,
  organisationFieldById,
  parseOrganisationFilter,
  type SegmentFieldType,
  SegmentFilterError,
  type SegmentOperator,
} from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { corporateDomainSql } from './normalise.js';
import { resolveOrganisationKey } from './organisation-alias-resolution.js';
import { likeEscape } from './query-helpers.js';
import { instantParam } from './segment-filter.js';
import { filterReferences } from './segment-filter-references.js';

const { organisationTags, tags } = schema;

const TRUE = sql`true`;
const FALSE = sql`false`;

const STATIC_FIELDS = new Set([
  'organisation.search',
  'organisation.corporate',
  'organisation.key',
  'organisation.kind',
  'organisation.domain',
  'organisation.tags',
]);

/** Whether the same filter is true before and after excluding staff counts. */
export function organisationFilterIsStatic(filter: OrganisationFilter | null): boolean {
  if (filter === null) return true;
  if ('all' in filter) return filter.all.every(organisationFilterIsStatic);
  if ('any' in filter) return filter.any.every(organisationFilterIsStatic);
  if ('not' in filter) return organisationFilterIsStatic(filter.not);
  return STATIC_FIELDS.has(filter.field);
}

/** Necessary static conjuncts can narrow the recount without changing aggregate filters.
 * Mixed OR/NOT branches stay intact: extracting from them would drop valid rows. */
export function organisationStaticFilter(
  filter: OrganisationFilter | null,
): OrganisationFilter | null {
  if (filter === null || organisationFilterIsStatic(filter)) return filter;
  if (!('all' in filter)) return null;
  const parts = filter.all
    .map(organisationStaticFilter)
    .filter((part): part is OrganisationFilter => part !== null);
  return parts.length === 0 ? null : { all: parts };
}

/**
 * The negative operators, each as the positive one it is the complement of.
 *
 * Negation is *exclusion*, which is what a filter panel means by it: a company
 * with no domain at all matches `organisation.domain is_not "acme.io"`, because
 * it is certainly not Acme.
 */
const NEGATIVE_OF: Partial<Record<SegmentOperator, SegmentOperator>> = {
  is_not: 'is',
  not_contains: 'contains',
  is_empty: 'is_not_empty',
  ne: 'eq',
  not_within_last: 'within_last',
};

const daysAgo = (days: number): SQL => sql`statement_timestamp() - make_interval(days => ${days})`;

function textCompare(expr: SQL, op: SegmentOperator, value: string): SQL {
  const escaped = (): string => likeEscape(value);
  switch (op) {
    case 'is':
      return sql`${expr} ilike ${escaped()}`;
    case 'starts_with':
      return sql`${expr} ilike ${`${escaped()}%`}`;
    case 'contains':
      return sql`${expr} ilike ${`%${escaped()}%`}`;
    case 'is_not_empty':
      return sql`coalesce(${expr}, '') <> ''`;
    default:
      throw new SegmentFilterError([{ path: '(root)', message: `${op} is not a text comparison` }]);
  }
}

/** Bound as `numeric`, as the member compiler's: `0.5` is not valid `integer` input. */
function numberCompare(expr: SQL, op: SegmentOperator, value: unknown): SQL {
  if (op === 'between') {
    const [from, to] = value as [number, number];
    const [lo, hi] = from <= to ? [from, to] : [to, from];
    return sql`${expr} between ${lo}::numeric and ${hi}::numeric`;
  }
  if (op === 'is_not_empty') return sql`${expr} is not null`;
  const n = value as number;
  switch (op) {
    case 'eq':
      return sql`${expr} = ${n}::numeric`;
    case 'gt':
      return sql`${expr} > ${n}::numeric`;
    case 'gte':
      return sql`${expr} >= ${n}::numeric`;
    case 'lt':
      return sql`${expr} < ${n}::numeric`;
    case 'lte':
      return sql`${expr} <= ${n}::numeric`;
    default:
      throw new SegmentFilterError([
        { path: '(root)', message: `${op} is not a number comparison` },
      ]);
  }
}

function dateCompare(expr: SQL, op: SegmentOperator, value: unknown): SQL {
  switch (op) {
    case 'before':
      return sql`${expr} < ${instantParam(value, 'ceil')}::timestamptz`;
    case 'after':
      return sql`${expr} >= ${instantParam(value, 'ceil')}::timestamptz`;
    case 'within_last':
      return sql`${expr} between ${daysAgo((value as { days: number }).days)} and statement_timestamp()`;
    case 'within_next':
      return sql`${expr} between statement_timestamp() and statement_timestamp() + ${(value as { days: number }).days} * interval '1 day'`;
    case 'is_not_empty':
      return sql`${expr} is not null`;
    default:
      throw new SegmentFilterError([{ path: '(root)', message: `${op} is not a date comparison` }]);
  }
}

function positiveCompare(
  type: SegmentFieldType,
  expr: SQL,
  op: SegmentOperator,
  value: unknown,
): SQL {
  if (type === 'number') return numberCompare(expr, op, value);
  if (type === 'date') return dateCompare(expr, op, value);
  return textCompare(expr, op, value as string);
}

/** A condition over a column the outer query can already see. */
function scalarCondition(
  type: SegmentFieldType,
  expr: SQL,
  op: SegmentOperator,
  value: unknown,
): SQL {
  if (op === 'not_within_last') return sql`not (${dateCompare(expr, 'within_last', value)})`;
  const twin = NEGATIVE_OF[op];
  if (twin === undefined) return positiveCompare(type, expr, op, value);
  return sql`(not ((${positiveCompare(type, expr, twin, value)}) is true))`;
}

/** A missing saved tag is a compilation error, including on organisation sinks. */
async function resolveTagIds(tx: TenantTx, wanted: readonly string[]): Promise<string[]> {
  return (await filterReferences(tx, 'save')({ tags: [...wanted] })).tags;
}

/** Has this organisation any of these tags? EXISTS, so a company stays one row. */
function taggedWith(ids: readonly string[]): SQL {
  if (ids.length === 0) return FALSE;
  return sql`exists (
    select 1 from ${organisationTags} ot
    join ${tags} tg on tg.id = ot.tag_id and tg.deleted_at is null
    where ot.organisation_id = o.id and ot.tag_id in (${sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})
  )`;
}

/** Has this organisation any tag at all? `organisation.tags is_empty` inverted. */
const taggedAtAll = (): SQL => sql`exists (
  select 1 from ${organisationTags} ot
  join ${tags} tg on tg.id = ot.tag_id and tg.deleted_at is null
  where ot.organisation_id = o.id
)`;

const usage = (path: string, message: string): SegmentFilterError =>
  new SegmentFilterError([{ path, message }]);

async function compileCondition(
  tx: TenantTx,
  condition: OrganisationCondition,
  path: string,
): Promise<SQL> {
  const descriptor = organisationFieldById(condition.field);
  // `parseOrganisationFilter` has already refused an unknown field with the
  // path it is at; this is the type system's copy of the same fact.
  if (descriptor === undefined) throw usage(path, `"${condition.field}" is not a field`);
  const op = condition.op;
  const value = condition.value;
  switch (condition.field) {
    case 'organisation.search': {
      const q = `%${likeEscape(String(value))}%`;
      return sql`(o.name ilike ${q} or o.domain ilike ${q} or o.github_login ilike ${q} or exists (select 1 from organisation_aliases a where a.canonical_key = o.key and a.removed_at is null and a.alias_key ilike ${q}))`;
    }
    case 'organisation.corporate': {
      const corporate = sql`(o.kind = 'github_org' or ${corporateDomainSql(sql`o.domain`)})`;
      return value === true ? corporate : sql`not ${corporate}`;
    }
    case 'organisation.key': {
      // One at a time: a transaction is one client, which serves one query at
      // a time (pg 8 queues the rest and warns; pg 9 refuses them).
      const keys: string[] = [];
      for (const key of value as string[]) keys.push(await resolveOrganisationKey(tx, key));
      const wanted = sql.join(
        keys.map((key) => sql`${key}`),
        sql`, `,
      );
      const has = sql`o.key in (${wanted})`;
      return op === 'none_of' ? sql`not (${has})` : has;
    }
    case 'organisation.members':
      return scalarCondition('number', sql`o.member_count`, op, value);
    case 'organisation.activity_90d':
      return scalarCondition('number', sql`o.activity_90d`, op, value);
    case 'organisation.domain':
      return scalarCondition('text', sql`o.domain`, op, value);
    case 'organisation.first_seen':
      return scalarCondition('date', sql`o.first_seen`, op, value);
    case 'organisation.last_seen':
      return scalarCondition('date', sql`o.last_seen`, op, value);
    case 'organisation.kind': {
      const wanted = (value as string[]).map((v) => v.trim());
      if (wanted.length === 0) return op === 'none_of' ? TRUE : FALSE;
      const any = sql`o.kind in (${sql.join(
        wanted.map((k) => sql`${k}`),
        sql`, `,
      )})`;
      return op === 'none_of' ? sql`not ${any}` : any;
    }
    case 'organisation.tags': {
      if (op === 'is_empty') return sql`not ${taggedAtAll()}`;
      const ids = await resolveTagIds(tx, value as string[]);
      const any = taggedWith(ids);
      return op === 'none_of' ? sql`not ${any}` : any;
    }
    default:
      throw usage(path, `"${condition.field}" has no compiler`);
  }
}

async function compile(tx: TenantTx, node: OrganisationFilter, path: string): Promise<SQL> {
  // Branches compile one after another, not under `Promise.all`: a branch may
  // read (an organisation key's alias), and the transaction is one client.
  if ('all' in node) {
    const parts: SQL[] = [];
    for (const [n, branch] of node.all.entries())
      parts.push(await compile(tx, branch, `${path}all[${n}].`));
    return sql`(${sql.join(parts, sql` and `)})`;
  }
  if ('any' in node) {
    const parts: SQL[] = [];
    for (const [n, branch] of node.any.entries())
      parts.push(await compile(tx, branch, `${path}any[${n}].`));
    return sql`(${sql.join(parts, sql` or `)})`;
  }
  /*
   * Two-valued under a `not`, for the reason the member compiler's
   * `compileNode` gives: `o.domain ilike 'acme.io'` is *null* for a GitHub org,
   * which has no domain, and `not null` is null — so `{not: domain is
   * "acme.io"}` would drop every GitHub org, which is certainly not Acme, and
   * a `not` over a `first_seen` would drop every tagged company kept at zero.
   * Only there: everywhere else a null and a false drop the same rows, and a
   * bare leaf keeps `o.key in (…)` an index condition.
   */
  if ('not' in node)
    return sql`(not coalesce((${await compile(tx, node.not, `${path}not.`)}), false))`;
  return compileCondition(tx, node, `${path}`.replace(/\.$/, '') || '(root)');
}

/**
 * The filter as one predicate over `organisations o`, or `null` for everybody.
 *
 * `null` is "every organisation this workspace has derived", which is what a
 * sink with no filter means — the same reading `sinkPredicate` gives a member
 * sink, and a real answer rather than an oversight.
 */
export async function organisationPredicate(tx: TenantTx, filter: unknown): Promise<SQL | null> {
  if (filter === undefined || filter === null) return null;
  const parsed = parseOrganisationFilter(filter);
  return compile(tx, parsed, '');
}
