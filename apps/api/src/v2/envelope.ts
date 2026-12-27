/**
 * The shared furniture of `/api/v2`: their envelope, their pagination
 * parameters, their error shapes, and their prefixed ids.
 *
 * Common Room's API v2 answers `{success, data, meta}` everywhere, pages with
 * an opaque `cursor`, and asks for optional columns by name in `cols`. All four
 * are theirs and none of them is ours, so they live here once rather than in
 * every handler.
 *
 * **Ids.** Theirs are prefixed strings whose documentation says `c_<number>`.
 * Ours are uuids, and the honest way to carry one inside a prefixed string is
 * to put it there: `c_<uuid>`. Their *schema* types every id as `string`, so
 * this validates against the vendored spec, and — unlike folding a uuid into an
 * integer, which `/community/v1` has to do because that surface's ids really
 * are typed as numbers — it round-trips. A client can take an id out of a list
 * and read it back. Bare uuids are accepted on the way in too, because the rest
 * of ocmgr speaks them.
 */
import { ApiError } from '../errors.js';
import { decimalQueryValue, singleQueryValue } from '../query-value.js';

export const V2_DOCS = 'https://ocmgr.com/docs/agents/common-room-api#api-v2';

/** Their prefixes, one per entity kind. */
export const PREFIX = {
  contact: 'c_',
  activity: 'a_',
  segment: 's_',
  label: 'l_',
  customField: 'cf_',
  provider: 'sig_',
  community: 'com_',
  organization: 'o_',
  objectType: 'cot_',
} as const;

export type PrefixKind = keyof typeof PREFIX;

export const prefixed = (kind: PrefixKind, id: string): string => `${PREFIX[kind]}${id}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A prefixed id back to the uuid inside it. Accepts the bare uuid as well, and
 * refuses anything else with the error code their spec documents for that
 * entity — a client that sent `c_12345` from their system gets
 * `invalid_contact_id`, which is exactly what it would have got from them.
 */
export function unprefixed(kind: PrefixKind, raw: string, code: V2ErrorCode): string {
  const value = raw.startsWith(PREFIX[kind]) ? raw.slice(PREFIX[kind].length) : raw;
  if (!UUID.test(value)) {
    throw v2Error(
      code,
      `"${raw}" is not an id from this API`,
      400,
      `Ids here are ${PREFIX[kind]}<uuid>, as returned by the matching list endpoint.`,
    );
  }
  return value.toLowerCase();
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Their documented `ApiV2Error.code` values, as far as we can raise them. */
export type V2ErrorCode =
  | 'invalid_parameters'
  | 'invalid_contact_id'
  | 'contact_not_found'
  | 'invalid_activity_id'
  | 'activity_not_found'
  | 'invalid_segment_id'
  | 'segment_not_found'
  | 'invalid_custom_field_id'
  | 'custom_field_not_found'
  | 'invalid_organization_id'
  | 'org_not_found'
  | 'conflict'
  | 'internal_server_error';

/**
 * An error carrying the v2 code. `ApiError` already classifies and renders;
 * this only attaches the vendor's word for what went wrong, which `app.ts`
 * reads back when the path is `/api/v2`.
 */
export class V2Error extends ApiError {
  constructor(
    readonly v2Code: V2ErrorCode,
    message: string,
    readonly httpStatus: 400 | 404 | 409,
    hint?: string,
  ) {
    super(
      httpStatus === 404 ? 'NOT_FOUND' : httpStatus === 409 ? 'CONFLICT' : 'USAGE',
      message,
      hint,
    );
    this.name = 'V2Error';
  }
}

export const v2Error = (
  code: V2ErrorCode,
  message: string,
  status: 400 | 404 | 409 = 400,
  hint?: string,
): V2Error => new V2Error(code, message, status, hint);

/**
 * `501 {reason, docs}` — the same shape `/community/v1` uses for the endpoints
 * it does not implement, and for the same reason: a documented path that 404s
 * reads as a typo, and a caller has to be able to tell "not built" from "you
 * did it wrong". Unlike the v1 list, most of these are permanent (ADR 0022).
 */
export class V2NotImplemented extends ApiError {
  constructor(
    readonly what: string,
    readonly why: string,
  ) {
    super('NOT_IMPLEMENTED', `${what} is not implemented in Datum: ${why}`, `See ${V2_DOCS}.`);
    this.name = 'V2NotImplemented';
  }
}

// ---------------------------------------------------------------------------
// The envelope
// ---------------------------------------------------------------------------

export interface Meta {
  nextCursor: string | null;
  recordCount?: number;
}

export interface ListEnvelope<T> {
  success: true;
  data: T[];
  meta: Meta;
}

export interface ItemEnvelope<T> {
  success: true;
  data: T;
}

export function list<T>(data: T[], meta: Meta): ListEnvelope<T> {
  return { success: true, data, meta };
}

export function item<T>(data: T): ItemEnvelope<T> {
  return { success: true, data };
}

// ---------------------------------------------------------------------------
// Query parameters
// ---------------------------------------------------------------------------

/**
 * The page size we will actually serve. Their maximum is 1,000; ours is 200,
 * which is `MAX_LIMIT` in the engine and the cap every other read in ocmgr
 * uses. Asking for more is not an error — the request is valid and we answer it
 * with 200 rows and a cursor, which is what a paginated API is for.
 */
export const V2_MAX_LIMIT = 200;
export const V2_DEFAULT_LIMIT = 50;

export interface ListParams {
  limit: number;
  cursor?: string;
  sort?: string;
  direction: 'asc' | 'desc';
  /** The optional columns the caller asked for, lower-cased. */
  cols: Set<string>;
  /** `cols=recordCount` — the meta column, which costs a count query. */
  wantsRecordCount: boolean;
  /** Free-text `query`, where the endpoint has one. */
  query?: string;
}

interface QueryReader {
  req: { queries: (name: string) => string[] | undefined };
}

export function queryValue(c: QueryReader, name: string): string | undefined {
  return singleQueryValue(name, c.req.queries(name), (message) =>
    v2Error('invalid_parameters', message),
  );
}

export function listParams(c: QueryReader): ListParams {
  const raw = (name: string): string | undefined => {
    const v = queryValue(c, name);
    return v === undefined || v === '' ? undefined : v;
  };
  const limitRaw = raw('limit');
  let limit = V2_DEFAULT_LIMIT;
  if (limitRaw !== undefined) {
    const n = decimalQueryValue(limitRaw);
    if (n === undefined || !Number.isInteger(n) || n < 1 || n > 1000) {
      throw v2Error(
        'invalid_parameters',
        `limit must be a whole number between 1 and 1000, got "${limitRaw}"`,
      );
    }
    limit = Math.min(n, V2_MAX_LIMIT);
  }
  const directionRaw = raw('direction');
  if (directionRaw !== undefined && directionRaw !== 'asc' && directionRaw !== 'desc') {
    throw v2Error('invalid_parameters', `direction must be asc or desc, got "${directionRaw}"`);
  }
  const cols = new Set(
    (c.req.queries('cols') ?? [])
      .flatMap((value) => value.split(','))
      .map((s) => s.trim())
      .filter((s) => s !== '')
      .map((s) => s.toLowerCase()),
  );
  const cursor = raw('cursor');
  const sort = raw('sort');
  const query = raw('query');
  return {
    limit,
    ...(cursor !== undefined ? { cursor } : {}),
    ...(sort !== undefined ? { sort } : {}),
    direction: (directionRaw as 'asc' | 'desc') ?? 'asc',
    cols,
    wantsRecordCount: cols.has('recordcount'),
    ...(query !== undefined ? { query } : {}),
  };
}

/** Did the caller ask for this optional column? `cols` is compared case-blind. */
export const wants = (params: ListParams, column: string): boolean =>
  params.cols.has(column.toLowerCase());
