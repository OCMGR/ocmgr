/**
 * `/api/v2/contacts` — their GTM read of a person, from our graph.
 *
 * Their contact is a flat row with a lot of optional columns; ours is a member
 * made of identities with a golden record over it. The mapping is mostly
 * mechanical, and the three places it is not are the ones worth reading:
 *
 * 1. **`primaryEmail` is gated.** An address is personal data and a pushed one
 *    is an unverified claim. Write scope is required; an address is returned only when
 *    some source *verified* it. A workspace that wants the claims too sets
 *    `privacy.v2UnverifiedEmails` in its settings; there is no way to get one
 *    without asking, in either sense.
 * 2. **`activityCount*` windows are computed, not stored, and only when asked.**
 *    One grouped pass over `activity_events` for the page's member ids — not
 *    eight correlated subqueries per row, and not at all on a page that did not
 *    name one of them in `cols`. The exception is a `sort` that orders *by* a
 *    window, where the count has to exist before the page can be chosen; that
 *    joins the same aggregate instead, which is still one scan.
 * 3. **Everything optional is opt-in.** `cols` decides what is returned, as
 *    their API documents, and the default row is an id and a name. That is
 *    their design and it happens to agree with ours: the default result of a
 *    listing is what a client ends up holding for every person in a community.
 */
import { type Actor, CUSTOM_BOOLEAN_WORDS, filterInstant } from '@ocmgr/core';
import { estimateDisproved, schema, type TenantTx, withPlanRecovery } from '@ocmgr/db';
import {
  ACTIVITY_WINDOWS,
  activityCountsJoin,
  auditEmailReveal,
  emailTrustConnectionsSql,
  emailTrustFromConnections,
  type MemberActivityCounts,
  memberActivityCounts,
  memberLabels,
  memberSearchSql,
  notErasedActivitySql,
  notErasureTombstoneSql,
  observationRetractedSql,
  type SegmentDefinition,
  segmentFilterSql,
  underestimatedActivityRelations,
  verifiedSightingSql,
} from '@ocmgr/engine';
import { fullFormats } from 'ajv-formats/dist/formats.js';
import { sql } from 'drizzle-orm';
import { contactProfileRefs } from '../compat/profile-refs.js';
import type { ApiActivity } from './activities.js';
import { activityBody, organisationFilter } from './activities.js';
import { type ListParams, prefixed, wants } from './envelope.js';

const { activityEvents, identities, memberProfiles, members, observations, workspaceSettings } =
  schema;

/** Their `ApiLocation`. */
interface ApiLocation {
  city?: string;
  region?: string;
  country?: string;
}

/** Their `Contact`, as far as ocmgr can fill it in. */
export interface ApiContact {
  id: string;
  name: string;
  avatarUrl?: string | null;
  fullName?: string | null;
  location?: ApiLocation | null;
  primaryEmail?: string | null;
  title?: string | null;
  companyName?: string | null;
  companyWebsite?: string | null;
  profiles?: { type: string; value: string }[];
  segments?: { id: string; name: string }[];
  tags?: string[];
  customFields?: Record<string, { type: string; value: unknown }>;
  recentActivities?: ApiActivity[];
  activityCount7d?: number;
  activityCount28d?: number;
  activityCount8w?: number;
  activityCount12w?: number;
  activityCount6m?: number;
  activityCount1y?: number;
  activityCountAll?: number;
  url?: string;
}

/**
 * The trailing windows their `activityCount*` columns and `sort` values name.
 *
 * The intervals themselves live in `@ocmgr/engine`, beside the query that
 * computes them: two lists of windows is one list too many.
 */
export type ActivityWindow = keyof typeof ACTIVITY_WINDOWS;

/** Every activity column `cols` can ask for, windows plus the all-time count. */
const ACTIVITY_COLUMNS: readonly (ActivityWindow | 'activityCountAll')[] = [
  ...(Object.keys(ACTIVITY_WINDOWS) as ActivityWindow[]),
  'activityCountAll',
];

/**
 * `activity_count_7d` (their sort vocabulary) → `activityCount7d` (their
 * column).
 *
 * A `Map`, not an object literal, and that is the security-relevant half: `sort`
 * comes off the query string and the value looked up with it is interpolated
 * into the ORDER BY as a raw identifier. An object inherits from
 * `Object.prototype`, so `?sort=constructor` would resolve to a *function*,
 * survive the `!== undefined` guard and be stringified into the SQL. A `Map` has
 * no prototype chain to walk, so an unknown key is the miss it should be and
 * falls through to the stable `id` ordering below.
 */
const SORT_TO_WINDOW = new Map<string, ActivityWindow | 'activityCountAll'>([
  ['activity_count_7d', 'activityCount7d'],
  ['activity_count_28d', 'activityCount28d'],
  ['activity_count_8w', 'activityCount8w'],
  ['activity_count_12w', 'activityCount12w'],
  ['activity_count_6m', 'activityCount6m'],
  ['activity_count_1y', 'activityCount1y'],
  ['activity_count_all', 'activityCountAll'],
]);

interface ContactAccess {
  publicUrl: string;
  emailActor?: Actor;
}

export interface ContactPageOptions extends ListParams, ContactAccess {
  /**
   * Only contacts in this segment — its uuid *and* its saved filter, because a
   * segment's membership is both. Filtering on `segment_members` alone would
   * omit filter-selected contacts and disagree with `entityCount`.
   */
  segment?: { id: string; definition?: SegmentDefinition | null };
  organizationId?: string;
  publicUrl: string;
  offset: number;
}

export interface ContactPage {
  contacts: ApiContact[];
  hasMore: boolean;
  /** Present only when the caller asked for `recordCount`. */
  recordCount?: number;
}

/**
 * Does this `sort` order by something only the activity table knows?
 *
 * It is the one case the page cannot be chosen first and counted second: an
 * ORDER BY needs the number before it knows which rows it is keeping. Those
 * requests join the aggregate; every other request skips the activity table
 * altogether unless a column asked for it.
 */
function sortNeedsActivity(params: ListParams): boolean {
  const sort = params.sort ?? 'id';
  return sort === 'latest_activity' || SORT_TO_WINDOW.get(sort) !== undefined;
}

/** The ORDER BY their `sort` and `direction` ask for. */
function ordering(params: ListParams) {
  const dir = params.direction === 'desc' ? sql`desc` : sql`asc`;
  const sort = params.sort ?? 'id';
  // jsonb ->> 0 reads the first array element or the scalar itself, as first() does.
  if (sort === 'name')
    return sql`lower(coalesce(p.attrs->'name'->>0, p.attrs->'handle'->>0, '')) ${dir}, m.id`;
  if (sort === 'latest_activity') return sql`ac.last_activity ${dir} nulls last, m.id`;
  const window = SORT_TO_WINDOW.get(sort);
  /**
   * `coalesce(…, 0)`, because a person with no activity is absent from the
   * joined aggregate. Sorting the bare NULL column with `nulls last` would
   * put the least active members last even with `direction=asc`. Zero is
   * what the column renders as and what it must sort as.
   */
  if (window !== undefined) return sql`coalesce(${sql.raw(`ac."${window}"`)}, 0) ${dir}, m.id`;
  // `id`, and anything we do not recognise. Their own list includes lead-score
  // and custom-field sorts, which need data we do not have; falling back to a
  // stable order beats a 400 on a parameter that is only a preference.
  return sql`m.id ${dir}`;
}

interface ContactRow {
  [column: string]: unknown;
  member_id: string;
  attrs: Record<string, string | string[]> | null;
}

/** Did the caller ask for anything that has to be counted from activity? */
function wantsActivityCounts(params: ListParams): boolean {
  return ACTIVITY_COLUMNS.some((column) => wants(params, column));
}

function first(v: string | string[] | undefined): string | undefined {
  if (v === undefined) return undefined;
  return Array.isArray(v) ? v[0] : v;
}

function all(v: string | string[] | undefined): string[] {
  if (v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

/** A decimal's significant digits and power of ten, to detect JSON number rounding. */
function decimalParts(text: string): string | undefined {
  const parts = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(text);
  if (!parts) return undefined;
  const fraction = parts[3] ?? '';
  const digits = (parts[2] + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  const significant = digits.slice(0, digits.search(/[1-9]0*$/) + 1);
  return `${parts[1]}${significant}e${Number(parts[4] ?? 0) - fraction.length + digits.length - significant.length}`;
}

/** Stored values are text. A legacy value outside its declared type travels as its original string. */
function customFieldValue(
  type: string,
  value: string,
): { type: string; value: string | number | boolean } {
  const text = value.trim();
  if (type === 'int' || type === 'number') {
    const n = Number(text);
    if (
      Number.isFinite(n) &&
      (type !== 'int' || Number.isSafeInteger(n)) &&
      decimalParts(text) === decimalParts(String(n))
    )
      return { type, value: n };
  } else if (type === 'boolean') {
    const word = text.toLowerCase();
    if ((CUSTOM_BOOLEAN_WORDS as readonly string[]).includes(word))
      return { type, value: ['true', 't', '1', 'yes'].includes(word) };
  } else if (type === 'date') {
    const iso = /^\d{4}-\d{2}-\d{2}(?:$|[T ])/i.test(text) ? filterInstant(text)?.text : undefined;
    if (iso && /^\d{4}-/.test(iso)) return { type, value: iso };
  } else if (type === 'url' && typeof fullFormats.uri === 'function' && fullFormats.uri(value)) {
    return { type, value };
  }
  return { type: 'string', value };
}

/**
 * The counts as columns, for the sort case only: `activityCountsJoin` is one
 * grouped pass over `activity_events` joined in, so ordering by a window costs
 * a scan rather than eight per row. Everything the join produced is selected,
 * because it has been computed either way and a second statement would be a
 * second scan.
 */
const joinedCountColumns = sql.join(
  ACTIVITY_COLUMNS.map((column) => sql.raw(`ac."${column}"`)),
  sql`, `,
);

/**
 * The counts as a row of an aggregate, whichever way they were gathered.
 *
 * Exactly `ACTIVITY_COLUMNS`, which is exactly what the grouped statement
 * returns — the two ways of gathering these have to produce the same object or
 * a contact's numbers would depend on how the page was sorted. `last_activity`
 * is the join's own column, not an activity count, and must not leak into this
 * shape only on the sorted path.
 */
function countsFrom(row: ContactRow): MemberActivityCounts {
  const n = (column: string): number => (row[column] as number | null) ?? 0;
  return {
    activityCount7d: n('activityCount7d'),
    activityCount28d: n('activityCount28d'),
    activityCount8w: n('activityCount8w'),
    activityCount12w: n('activityCount12w'),
    activityCount6m: n('activityCount6m'),
    activityCount1y: n('activityCount1y'),
    activityCountAll: n('activityCountAll'),
  };
}

/**
 * The window counts for a page of rows, gathered the cheapest way that answers.
 *
 * Nothing at all when no column asked; the join's own output when the ORDER BY
 * had already forced it; otherwise one grouped statement over the page's member
 * ids. The three cases are here rather than at the two call sites so a contact
 * and a page of contacts cannot disagree about what a window means.
 */
async function activityCounts(
  tx: TenantTx,
  rows: readonly ContactRow[],
  params: ListParams,
  joined: boolean,
): Promise<Map<string, MemberActivityCounts>> {
  if (!wantsActivityCounts(params) || rows.length === 0) return new Map();
  if (joined) return new Map(rows.map((row) => [row.member_id, countsFrom(row)]));
  return memberActivityCounts(
    tx,
    rows.map((row) => row.member_id),
  );
}

export async function contactPage(tx: TenantTx, options: ContactPageOptions): Promise<ContactPage> {
  // Active and not erased: neither an erased member nor a holder tombstoned with one.
  const parts = [sql`m.status = 'active' and ${notErasureTombstoneSql(sql`m.id`)}`];
  if (options.organizationId !== undefined)
    parts.push(await organisationFilter(tx, options.organizationId, sql`m.id`));
  if (options.query !== undefined && options.query.trim() !== '') {
    // The same predicate as every other member search: name, handle and
    // company as text, an email address only whole. The generated vector also
    // holds the addresses, and the text parser splits some of them
    // (`ada+news@…` into `ada` and `news@…`), so matching it directly would
    // answer for fragments of an address a read-scoped caller cannot see.
    parts.push(memberSearchSql(options.query.trim()));
  }
  if (options.segment !== undefined) {
    const explicit = sql`exists (select 1 from ${schema.segmentMembers} sm
                 where sm.member_id = m.id and sm.segment_id = ${options.segment.id}::uuid)`;
    // The same union `segmentMemberCounts` counts, through the same helper: the
    // explicit list, or the saved filter, and only the list when there is none.
    const saved = await segmentFilterSql(tx, options.segment.definition);
    parts.push(saved === null ? explicit : sql`(${explicit} or (${saved}))`);
  }
  const where = sql.join(parts, sql` and `);

  /**
   * The activity table is touched only when something needs it: a `sort` that
   * orders by a count (which has to be in this statement) or a `cols` that asks
   * for one (which is gathered after the page, over the page's ids alone). A
   * default listing — an id and a name for fifty people — reads `members` and
   * `member_profiles` and nothing else.
   */
  const joined = sortNeedsActivity(options);
  // A stale member/activity/account estimate can repeat the grouped result for each
  // member. Recover this broad sort only; selected counts and rendering have
  // their own access paths and ordinary pages never inspect activity.
  const rows = await withPlanRecovery(
    tx,
    joined &&
      ((await underestimatedActivityRelations(tx)) ||
        (await estimateDisproved(tx, {
          select: sql`select id from ${members}`,
          label: 'workspace_sample',
        })))
      ? 'joins'
      : false,
    async () =>
      (
        await tx.execute<ContactRow>(sql`
      select m.id as member_id, p.attrs as attrs${joined ? sql`, ${joinedCountColumns}` : sql``}
      from ${members} m
      left join ${memberProfiles} p on p.member_id = m.id
      ${joined ? activityCountsJoin : sql``}
      where ${where}
      order by ${ordering(options)}
      limit ${options.limit + 1} offset ${options.offset}
    `)
      ).rows,
  );

  const visible = rows.slice(0, options.limit);
  const counts = await activityCounts(tx, visible, options, joined);
  const page: ContactPage = {
    contacts: await render(tx, visible, options, counts),
    hasMore: rows.length > options.limit,
  };
  if (options.wantsRecordCount) {
    const [count] = (
      await tx.execute<{ n: number }>(sql`
        select count(*)::int as n
        from ${members} m
        left join ${memberProfiles} p on p.member_id = m.id
        where ${where}
      `)
    ).rows;
    page.recordCount = count?.n ?? 0;
  }
  return page;
}

/** One contact by member id, or undefined. Always renders every column. */
export async function oneContact(
  tx: TenantTx,
  memberId: string,
  options: ListParams & ContactAccess,
): Promise<ApiContact | undefined> {
  const rows = (
    await tx.execute<ContactRow>(sql`
      select m.id as member_id, p.attrs as attrs
      from ${members} m
      left join ${memberProfiles} p on p.member_id = m.id
      where m.id = ${memberId}::uuid and m.status = 'active'
    `)
  ).rows;
  const counts = await activityCounts(tx, rows, options, false);
  const [contact] = await render(tx, rows, options, counts);
  return contact;
}

async function render(
  tx: TenantTx,
  rows: readonly ContactRow[],
  options: ListParams & ContactAccess,
  counts: Map<string, MemberActivityCounts>,
): Promise<ApiContact[]> {
  if (rows.length === 0) return [];
  const memberIds = rows.map((r) => r.member_id);
  const ids = sql.join(
    memberIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );

  const needsEmail = wants(options, 'primaryEmail');
  const emails = new Map<string, string>();
  if (needsEmail && options.emailActor) {
    const [policy] = await tx
      .select({
        allowUnverified: sql<
          boolean | null
        >`${workspaceSettings.privacy} -> 'v2UnverifiedEmails' = 'true'::jsonb`,
        connections: emailTrustConnectionsSql(),
      })
      .from(sql`(select 1) as settings_row`)
      .leftJoin(workspaceSettings, sql`true`);
    const verified = verifiedSightingSql(
      emailTrustFromConnections(policy?.connections ?? []),
      sql`o`,
      sql`i.connection_id`,
      sql`o.verified`,
    );
    // A member's winning address must be one of its accounts' newest verified
    // addresses, or newest unverified addresses when opted in. Bound each
    // account before choosing the member's winner across accounts. observed_at
    // is NOT NULL; NULLS LAST matches the temporal index. Equal-time ties
    // remain unspecified.
    const latest = (wantVerified: boolean) => sql`(
      select o.value, ${wantVerified ? sql`true` : sql`false`} as verified, o.observed_at from ${observations} o
      where o.workspace_id = i.workspace_id and o.identity_id = i.id
        and o.field = 'email' and o.value is not null
        and ${wantVerified ? verified : sql`not ${verified}`}
        and not ${observationRetractedSql(sql`o`)}
      order by o.observed_at desc nulls last limit 1
    )`;
    for (const row of (
      await tx.execute<{ member_id: string; value: string }>(sql`
        select distinct on (i.member_id) i.member_id, o.value
        from ${identities} i
        cross join lateral (
          ${latest(true)}
          ${policy?.allowUnverified ? sql`union all ${latest(false)}` : sql``}
        ) o
        where i.member_id in (${ids})
        order by i.member_id, o.verified desc, o.observed_at desc
      `)
    ).rows) {
      emails.set(row.member_id, row.value);
    }
  }

  if (options.emailActor)
    await auditEmailReveal(tx, [...emails.keys()], options.emailActor, 'rest');

  const wantsCustom = [...options.cols].some((col) => col === 'cf_*' || col.startsWith('cf_'));
  const needsLabels =
    wants(options, 'tags') ||
    wants(options, 'segments') ||
    wants(options, 'companyWebsite') ||
    wantsCustom;
  const labels: Awaited<ReturnType<typeof memberLabels>> = needsLabels
    ? await memberLabels(tx, memberIds)
    : new Map();

  /**
   * A member's newest five must be among each account's newest five. Bound
   * each indexed history lookup before combining accounts, then limit the
   * member and explicitly order the final rows. A whole-history window would
   * grow with years of posts even for a small page. occurred_at is NOT NULL;
   * explicit NULLS LAST matches the index. Keep the id tie-break at every limit,
   * including across accounts.
   */
  const recent = new Map<string, ApiActivity[]>();
  if (wants(options, 'recentActivities')) {
    // An erased twin's retained activity on a live member is not that
    // member's: the same exclusion the activity feed applies.
    const erased = await notErasedActivitySql(tx);
    for (const row of (
      await tx.execute<{
        member_id: string;
        id: string;
        type: string;
        occurred_at: string;
        ref: string | null;
        connection_id: string;
      }>(sql`
        select p.member_id, a.id, a.type, a.occurred_at::text as occurred_at, a.ref, a.connection_id
        from (values ${sql.join(
          memberIds.map((id) => sql`(${id}::uuid)`),
          sql`, `,
        )}) p(member_id)
        cross join lateral (
          select a.* from ${identities} i
          cross join lateral (
            select a.id, a.type, a.occurred_at, a.ref, a.connection_id
            from ${activityEvents} a
            where a.workspace_id = i.workspace_id and a.identity_id = i.id
              ${erased === undefined ? sql`` : sql`and ${erased}`}
            order by a.occurred_at desc nulls last, a.id limit 5
          ) a
          where i.workspace_id = ${tx.workspaceId}::uuid and i.member_id = p.member_id
          order by a.occurred_at desc nulls last, a.id limit 5
        ) a
        order by p.member_id, a.occurred_at desc nulls last, a.id
      `)
    ).rows) {
      recent.set(row.member_id, [
        ...(recent.get(row.member_id) ?? []),
        activityBody(
          {
            id: row.id,
            memberId: row.member_id,
            type: row.type,
            occurredAt: row.occurred_at,
            ref: row.ref,
            connectionId: row.connection_id,
          },
          options,
        ),
      ]);
    }
  }

  const profiles = wants(options, 'profiles')
    ? await contactProfileRefs(tx, new Map(rows.map((r) => [r.member_id, all(r.attrs?.xref)])))
    : undefined;
  return rows.map((row) => {
    const attrs = row.attrs ?? {};
    const mine = labels.get(row.member_id);
    const name = first(attrs.name) ?? first(attrs.handle) ?? '';
    const contact: ApiContact = { id: prefixed('contact', row.member_id), name };
    const set = <K extends keyof ApiContact>(column: string, key: K, value: ApiContact[K]) => {
      if (wants(options, column)) contact[key] = value;
    };
    set('fullName', 'fullName', first(attrs.name) ?? null);
    set('avatarUrl', 'avatarUrl', first(attrs.avatar_url) ?? null);
    set('title', 'title', first(attrs.title) ?? null);
    set('companyName', 'companyName', first(attrs.company) ?? null);
    // Their `companyWebsite` has no observation field of its own; a push that
    // sent `companyDomain` left it as a custom field, and that is where it is.
    set(
      'companyWebsite',
      'companyWebsite',
      mine?.customFields.find((f) => f.key === 'companyDomain' || f.key === 'company_domain')
        ?.value ?? null,
    );
    if (wants(options, 'location')) {
      const city = first(attrs.location_city);
      const country = first(attrs.location_country);
      const location: ApiLocation = {
        ...(city !== undefined ? { city } : {}),
        ...(country !== undefined ? { country } : {}),
      };
      contact.location = Object.keys(location).length === 0 ? null : location;
    }
    if (needsEmail) contact.primaryEmail = emails.get(row.member_id) ?? null;
    if (profiles) {
      // Their `profiles` is `{type, value}` and ours is `platform:handle`, which
      // is the same pair written differently.
      contact.profiles = (profiles.get(row.member_id) ?? []).map((x) => {
        const at = x.indexOf(':');
        return at === -1
          ? { type: 'other', value: x }
          : { type: x.slice(0, at), value: x.slice(at + 1) };
      });
    }
    if (wants(options, 'segments')) {
      contact.segments = (mine?.segments ?? []).map((s) => ({
        id: prefixed('segment', s.id),
        name: s.name,
      }));
    }
    if (wants(options, 'tags')) {
      contact.tags = (mine?.tags ?? []).map((t) => prefixed('label', t.id));
    }
    if (wantsCustom) {
      const wanted = new Set([...options.cols].filter((c) => c.startsWith('cf_')));
      const every = wanted.has('cf_*');
      contact.customFields = Object.fromEntries(
        (mine?.customFields ?? [])
          .filter(
            (f) =>
              every ||
              wanted.has(prefixed('customField', f.id).toLowerCase()) ||
              wanted.has(`cf_${f.key.toLowerCase()}`),
          )
          .flatMap((f) =>
            f.value === null
              ? []
              : [[prefixed('customField', f.id), customFieldValue(f.valueType, f.value)]],
          ),
      );
    }
    if (wants(options, 'recentActivities')) {
      contact.recentActivities = recent.get(row.member_id) ?? [];
    }
    const counted = counts.get(row.member_id);
    for (const column of ACTIVITY_COLUMNS) {
      // Zero, not absent: a person with no activity has a count of none, and a
      // column the caller asked for that vanishes reads as a broken client.
      if (wants(options, column)) contact[column] = counted?.[column] ?? 0;
    }
    if (wants(options, 'url')) {
      contact.url = `${options.publicUrl.replace(/\/+$/, '')}/members/${row.member_id}`;
    }
    return contact;
  });
}
