import { isWorkspaceId, schema } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { InvalidCursorError } from './errors.js';

/** The default page size for every list here. */
export const DEFAULT_LIMIT = 25;

export const MAX_LIMIT = 200;

/**
 * Cursors are opaque so their encoding can change. Callers must treat them as
 * bytes and pass them back unchanged, without depending on an offset or keyset.
 */
export function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string | undefined): number {
  if (cursor === undefined || cursor === '') return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      o?: unknown;
    };
    const offset = parsed.o;
    // Safe, not merely integral: `1e20` is an integer to JavaScript and an
    // out-of-range bigint to PostgreSQL, so it would reach the database as a
    // DATABASE error rather than stop here as the caller's bad cursor.
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
      throw new Error('not an offset');
    return offset;
  } catch {
    // The value is not echoed: it is a string a stranger sent, it ends up in a
    // log line and in an error body, and naming it back adds nothing a caller
    // does not already have.
    throw new InvalidCursorError(cursor);
  }
}

/** Timestamp text is kept verbatim: Date would discard PostgreSQL microseconds. */
export function encodeKeysetCursor(
  kind: 'member' | 'activity',
  time: string | null,
  id: string,
  sort?: 'newest' | 'oldest',
): string {
  return Buffer.from(JSON.stringify({ k: kind, t: time, id, ...(sort ? { sort } : {}) })).toString(
    'base64url',
  );
}

/** Accept ISO timestamps and PostgreSQL's ISO output (space separator, +HH offset).
 * Validate without converting to Date, which both normalises impossible dates
 * and drops the microseconds needed for stable pagination.
 */
export function validCursorTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value === 'infinity' || value === '-infinity') return true;
  const match =
    /^(\d{4,6})-(0[1-9]|1[0-2])-(\d{2})[T ]([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d{1,6})?(?:Z|([+-])(0\d|1[0-4])(?::?([0-5]\d))?)( BC)?$/.exec(
      value,
    );
  if (!match) return false;
  const printedYear = Number(match[1]);
  if (printedYear === 0) return false;
  // PostgreSQL prints 1 BC for astronomical year zero, including its leap day.
  const year = match[10] ? 1 - printedYear : printedYear;
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > (days[month - 1] ?? 0)) return false;
  // Compare whole seconds, which stay safely integral over PostgreSQL's range.
  // Date cannot represent the upper bound, and floating-point microseconds
  // would round its final valid instant up to the excluded next year.
  const beforeYear = (y: number) =>
    365 * (y - 1) + Math.floor((y - 1) / 4) - Math.floor((y - 1) / 100) + Math.floor((y - 1) / 400);
  const ordinal =
    beforeYear(year) + days.slice(0, month - 1).reduce((sum, n) => sum + n, 0) + day - 1;
  const offset = (Number(match[8] ?? 0) * 60 + Number(match[9] ?? 0)) * 60;
  const seconds =
    ordinal * 86400 +
    Number(match[4]) * 3600 +
    Number(match[5]) * 60 +
    Number(match[6]) -
    (match[7] === '-' ? -offset : offset);
  // Julian day zero (4714-11-24 BC) through the end of 294276 AD.
  return seconds >= (beforeYear(-4713) + 327) * 86400 && seconds < beforeYear(294277) * 86400;
}

export function decodeKeysetCursor(
  cursor: string | undefined,
  kind: 'member' | 'activity',
  sort: 'newest' | 'oldest' = 'newest',
): { offset: number } | { time: string | null; id: string } {
  if (!cursor) return { offset: 0 };
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (kind === 'activity' && (value?.sort ?? 'newest') !== sort)
      throw new Error('cursor sort mismatch');
    // Accept offset cursors for compatibility with existing callers.
    if (value && 'o' in value) return { offset: decodeCursor(cursor) };
    if (
      value?.k !== kind ||
      typeof value.id !== 'string' ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value.id) ||
      !((value.t === null && kind === 'member') || validCursorTimestamp(value.t))
    )
      throw new Error('invalid keyset');
    return { time: value.t, id: value.id };
  } catch {
    throw new InvalidCursorError(cursor);
  }
}

/**
 * Where a walk of the busiest threads stopped: the last row's whole sort key,
 * plus the instant the walk's first page was read.
 *
 * The key is aggregates, and aggregates move while somebody pages — a thread
 * gains a reply, a new one opens — so a key alone still lets a thread climb
 * past the cursor unseen. `asOf` pins every page of one walk to the activity
 * that had been recorded when the first page was read; what arrives after is
 * the next walk's. Timestamps are kept as PostgreSQL wrote them, microseconds
 * and all, for `decodeKeysetCursor`'s reason.
 */
export interface ThreadCursor {
  asOf: string;
  replies: number;
  participants: number;
  lastAt: string;
  connectionId: string;
  threadRef: string | { eventId: string };
}

const MAX_THREAD_REF_LENGTH = 2048;

export function threadPosition(ref: string, eventId: string): ThreadCursor['threadRef'] {
  // Older readers accept 2,048 UTF-16 units. Most fit as-is, even multibyte
  // text. Leave room in the 16 KiB bound cursor for both base64 encodings
  // when JSON escaping expands a control character to six bytes.
  return ref.length <= MAX_THREAD_REF_LENGTH && Buffer.byteLength(JSON.stringify(ref)) <= 8192
    ? ref
    : { eventId };
}

export function encodeThreadCursor(cursor: ThreadCursor): string {
  return Buffer.from(
    JSON.stringify({
      k: 'thread',
      a: cursor.asOf,
      r: cursor.replies,
      p: cursor.participants,
      t: cursor.lastAt,
      c: cursor.connectionId,
      th: cursor.threadRef,
    }),
  ).toString('base64url');
}

/** Accept offset cursors for compatibility with existing callers. */
export function decodeThreadCursor(
  cursor: string | undefined,
): { offset: number } | { keyset: ThreadCursor } {
  if (!cursor) return { offset: 0 };
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (value && typeof value === 'object' && 'o' in value) return { offset: decodeCursor(cursor) };
    const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
    if (
      value?.k !== 'thread' ||
      !validCursorTimestamp(value.a) ||
      !validCursorTimestamp(value.t) ||
      !count(value.r) ||
      !count(value.p) ||
      typeof value.c !== 'string' ||
      !isWorkspaceId(value.c) ||
      !(typeof value.th === 'string'
        ? value.th !== '' && value.th.length <= MAX_THREAD_REF_LENGTH
        : typeof value.th?.eventId === 'string' && isWorkspaceId(value.th.eventId))
    )
      throw new Error('invalid thread cursor');
    return {
      keyset: {
        asOf: value.a,
        replies: value.r,
        participants: value.p,
        lastAt: value.t,
        connectionId: value.c,
        threadRef: value.th,
      },
    };
  } catch {
    throw new InvalidCursorError(cursor);
  }
}

/**
 * Where a walk of the member list stopped under a sort other than `last_seen`:
 * the last row's whole sort key. Offsets would make every page re-sort and walk
 * past everything before it, and repeat or skip a member when somebody arrives
 * above the page being read.
 *
 * - `first_seen`: the member's earliest account, newest first (null last).
 * - `name`: the lower-cased name-or-handle the list sorts on.
 * - `most_active`: the twelve-week ranking count, then its `last_seen` tie-break.
 *   The separate unranked tag uses -1 for zero-count or newly missing members.
 *
 * Each is tagged with its sort, so a cursor from one ordering handed to
 * another is refused rather than read as a position in it.
 */
export type MemberSortCursor =
  | { sort: 'impact'; id: string }
  | { sort: 'first_seen'; time: string | null; id: string }
  | { sort: 'name'; name: string; id: string }
  | { sort: 'most_active'; count: number; time: string | null; id: string };

export function encodeMemberSortCursor(cursor: MemberSortCursor): string {
  const body =
    cursor.sort === 'impact'
      ? { k: 'member_impact', id: cursor.id }
      : cursor.sort === 'first_seen'
        ? { k: 'member_first_seen', t: cursor.time, id: cursor.id }
        : cursor.sort === 'name'
          ? { k: 'member_name', v: cursor.name, id: cursor.id }
          : {
              k: cursor.count === -1 ? 'member_most_active_unranked' : 'member_most_active',
              n: cursor.count,
              t: cursor.time,
              id: cursor.id,
            };
  return Buffer.from(JSON.stringify(body)).toString('base64url');
}

/** Accept offset cursors for compatibility with existing callers. */
export function decodeMemberSortCursor(
  cursor: string | undefined,
  sort: MemberSortCursor['sort'],
): { offset: number } | { keyset: MemberSortCursor } {
  if (!cursor) return { offset: 0 };
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (value && typeof value === 'object' && 'o' in value) return { offset: decodeCursor(cursor) };
    if (
      typeof value?.id !== 'string' ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value.id)
    )
      throw new Error('invalid member cursor');
    if (sort === 'impact' && value.k === 'member_impact') return { keyset: { sort, id: value.id } };
    const time = (t: unknown): t is string | null => t === null || validCursorTimestamp(t);
    if (sort === 'first_seen' && value.k === 'member_first_seen' && time(value.t))
      return { keyset: { sort, time: value.t, id: value.id } };
    if (
      sort === 'name' &&
      value.k === 'member_name' &&
      typeof value.v === 'string' &&
      value.v.length <= 4096
    )
      return { keyset: { sort, name: value.v, id: value.id } };
    if (
      sort === 'most_active' &&
      ((value.k === 'member_most_active' && Number.isSafeInteger(value.n) && value.n >= 0) ||
        (value.k === 'member_most_active_unranked' && value.n === -1)) &&
      time(value.t)
    )
      return { keyset: { sort, count: value.n, time: value.t, id: value.id } };
    throw new Error('invalid member cursor');
  } catch {
    throw new InvalidCursorError(cursor);
  }
}

export function clampLimit(limit: number | undefined, fallback = DEFAULT_LIMIT): number {
  if (limit === undefined) return fallback;
  if (!Number.isInteger(limit) || limit < 1) return fallback;
  return Math.min(limit, MAX_LIMIT);
}

/**
 * A caller's string as a LIKE *literal*: `%`, `_` and `\` lose their meaning.
 *
 * Parameterisation prevents injection, but leaves LIKE wildcards active. A
 * company saved as `a_b` is one company; as a pattern it also matches `axb`, so
 * an unescaped filter would count people who work somewhere else. Escaping
 * preserves the documented substring match, including its leading `%`.
 *
 * `\` first, or the backslash this function adds would itself be escaped. The
 * escape character is `\` because that is Postgres's LIKE default; the value
 * arrives as a bind parameter, so `standard_conforming_strings` — which is
 * about *literals* — never sees it, and no `escape` clause is needed.
 *
 * Every `ilike` that interpolates caller text needs the same escaping: without
 * it, a saved segment with `query: '100%'` would treat `%` as a wildcard.
 */
export function likeEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/[%_]/g, (c) => `\\${c}`);
}

/**
 * A profile's `email` attribute matches only as a whole address, ignoring case.
 * The attribute is a JSON array of addresses (or, on older rows, one string), so
 * the pattern is one quoted element of its text form: an escaped ILIKE that the
 * email trigram index still serves. A query that is not a plain address matches
 * no address.
 */
function wholeEmailPattern(query: string): string | null {
  return /^[^\s"\\]+@[^\s"\\]+$/.test(query) ? likeEscape(query) : null;
}

function wholeEmailSql(query: string): SQL {
  const escaped = wholeEmailPattern(query);
  if (escaped === null) return sql`false`;
  return sql`(p.attrs->>'email' ilike ${`%"${escaped}"%`} or p.attrs->>'email' ilike ${escaped})`;
}

// The generated vector includes email. Confirm a full-text hit on the public
// name, handle or company fields before adding exact-address matches.
export function profileSearchSql(query: string): SQL {
  const like = `%${likeEscape(query)}%`;
  return sql`(
    (p.search @@ plainto_tsquery('simple', ${query})
      and to_tsvector('simple', coalesce(p.attrs->>'name', '') || ' ' || coalesce(p.attrs->>'handle', '') || ' ' || coalesce(p.attrs->>'company', '')) @@ plainto_tsquery('simple', ${query}))
    or p.attrs->>'name' ilike ${like}
    or p.attrs->>'handle' ilike ${like}
    or ${wholeEmailSql(query)}
  )`;
}

/**
 * Members of a company Datum worked out for them, from an email domain or a
 * GitHub organization, by the whole words of its name: the rule a stated
 * company follows. The members list shows that company beside the person, so a
 * search for it has to find them.
 *
 * An uncorrelated select of ids, so a search reads the matching companies' own
 * memberships and never one membership per member. Memberships an erasure
 * invalidated are left out, as the list leaves them out.
 */
function organisationSearchSql(query: string): SQL {
  return sql`select om.member_id from ${schema.organisationMembers} om
    join ${schema.organisations} o on o.id = om.organisation_id
    where not om.erasure_pending
      and to_tsvector('simple', o.name) @@ plainto_tsquery('simple', ${query})`;
}

/**
 * The definer returns only current-workspace candidate ids using the GIN indexes.
 * Keep the original predicate on the joined profile: candidates may include
 * email-only full-text hits or matches spanning two considered handle values.
 * Only the rich member list searches considered handles; legacy search/segments
 * retain their existing public-field and whole-email semantics.
 */
export function memberSearchSql(
  query: string,
  {
    consideredHandles = false,
    fewMembers = false,
  }: { consideredHandles?: boolean; fewMembers?: boolean } = {},
): SQL {
  const like = `%${likeEscape(query)}%`;
  const email = wholeEmailPattern(query);
  const recheck = consideredHandles
    ? sql`(${profileSearchSql(query)}
        or exists (select 1 from jsonb_array_elements(coalesce(p.why->'handle'->'considered', '[]'::jsonb)) candidate
          where candidate->>'lost_on' <> 'source_cleared' and candidate->>'value' ilike ${like}))`
    : profileSearchSql(query);
  const names = sql`${query}::text, ${like}::text, ${email === null ? null : `%"${email}"%`}::text,
    ${email}::text, ${consideredHandles ? like : null}::text`;
  // For a few named members, read their own companies. Reading every company's
  // name costs the same however few members are asked about, and segments ask on
  // every profile change.
  if (fewMembers)
    return sql`((m.id in (select public.member_search_candidates(${names})) and ${recheck})
      or exists (${organisationSearchSql(query)} and om.workspace_id = m.workspace_id
        and om.member_id = m.id))`;
  // One set of ids, so the planner starts from the matches rather than from every
  // member, and each company name is read once. The recheck reads the
  // candidate's own profile, the row the outer query joins. The function
  // returns a member once for each way they match, so recheck them once.
  return sql`m.id in (
    select p.member_id
      from (select distinct public.member_search_candidates(${names}) as member_id) candidate
      join ${schema.memberProfiles} p on p.member_id = candidate.member_id
      where ${recheck}
    union all ${organisationSearchSql(query)})`;
}
