/**
 * A note on precedence, because every `input` below relies on it: the path
 * parameter is spread *after* The body, so a body carrying `member_id` cannot
 * redirect a `POST /v1/members/{id}/tags` at somebody else. Both members are in
 * the caller's own workspace either way — RLS sees to that — but a URL that
 * says one thing while the write does another is a bug in an audit trail, and
 * `links.created_by_id` is meant to answer "what was asked for".
 */

/**
 * REST is the third column of the parity matrix, and this file is what makes it
 * one rather than a second implementation.
 *
 * `packages/mcp`'s `TOOLS` already carries, per capability: the name, the Zod
 * input and output, the annotations, the engine call, the CLI command, and the
 * route. A binding here supplies the only thing REST needs on top — how to read
 * that tool's input out of an HTTP request — and the route itself is read back
 * off the tool, never retyped. So a renamed route moves both columns at once,
 * and a new tool with no binding fails
 * `test/parity.test.ts` rather than quietly having no route.
 *
 * The one place REST says more than MCP: `GET /v1/members/{id}/activity`. It is
 * `list_activity` with the member in the path, because a REST client asking for
 * one member's activity should not have to know the filter is called
 * `member_id`. It shares the tool, the CLI command and the handler; it is a
 * second address, not a second capability.
 */

import { isUtf8 } from 'node:buffer';
import type { TOOL_DEFINITIONS, ToolDefinition } from '@ocmgr/mcp';

import type { Context } from 'hono';
import type { z } from 'zod';
import { badRequest, notFound } from '../../errors.js';
import type { ApiEnv } from '../../principal.js';
import { decimalQueryValue } from '../../query-value.js';

export type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export interface RouteBinding {
  /** The tool this route is an address for. */
  tool: string;
  method: Method;
  /** Hono path, e.g. `/members/:id`. `path()` renders the OpenAPI form. */
  path: string;
  /** For a body that may pass the ordinary limit, such as an encoded image. */
  maxBodyBytes?: number;
  /**
   * What to register with Hono, when `path` is a shape its router cannot parse.
   *
   * There is exactly one: `POST /v1/review/{id}:decide`. Hono reads
   * `/review/:id\\:decide` as a *single* parameter named `id\\:decide` — so
   * `c.req.param('id')` would be `undefined`, causing a 400 before the handler.
   * `/review/:id{[^:]+}:decide` does not match at all. So the segment is captured
   * whole and the binding's `input` splits it, preserving the public shape in
   * OpenAPI, the docs, the parity table and the SPA.
   */
  honoPath?: string;
  /**
   * Marks an alternate address of the tool, so the parity test can distinguish
   * an additional route from a moved route.
   */
  alias?: true;
  /** Unique descriptive OpenAPI id for an alternate address of a tool. */
  operationId?: string;
  /**
   * Input keys the path supplies, so the OpenAPI document does not also ask for
   * them in the query string or the body. `['id']`, `['member_id']`.
   */
  provides?: string[];
  /**
   * When the request body is one field of the input rather than the whole of
   * it: `POST /members/{id}/fragments` takes the fragment itself, not
   * `{fragment: {…}}`.
   */
  bodyKey?: string;
  /** The POST binding and its tool accept a request with no body. */
  optionalBody?: true;
  /** Also accept an optional JSON body on a DELETE, keeping query compatibility. */
  optionalDeleteBody?: boolean;
  /** Build the tool's input from the request. Throws `ApiError` on bad input. */
  input: (c: Context<ApiEnv>, body: unknown) => unknown;
  /** HTTP status for a success; defaults to 200. */
  status?: 200 | 201 | 202;
  /** A create that returns created:false reuses an existing resource. */
  reuseStatus?: 200;
  responseFormat?: 'png' | 'svg';
  /**
   * The filename a browser should save this route's CSV under, when the caller
   * asked for a file rather than for the envelope.
   *
   * The export tools answer `{format, members, bytes, content, truncated}` on
   * every surface, which is the right answer for MCP and for `--json` at a
   * terminal — an agent wants to know how much it is holding before it holds
   * it. A browser link instead needs the CSV itself, not `export.json` with
   * a CSV string field. The envelope is the default; `download=1` (what the
   * SPA's href sets) or `Accept: text/csv`, on a `format=csv` request, gets
   * the CSV with a `Content-Disposition`. The tool keeps the same input and
   * output; this is the layer that knows it is talking to a browser.
   */
  csvAttachment?: string;
  /** Always stream a private CSV file returned by the tool. */
  csvFile?: string;
  /**
   * The scope this address needs, when it is not the one the tool's `write`
   * flag implies.
   *
   * `PATCH /v1/settings` needs admin scope: it decides who counts as the
   * community and how long a question may sit unanswered, changing every
   * headline number. The `member` role holds `write`, so that scope alone
   * would not enforce the settings boundary in the role table at `https://ocmgr.com/docs/agents/rest#who-is-calling-sessions-keys-tokens-and-how-they-relate`.
   */
  scope?: 'read' | 'write' | 'admin';
  /**
   * A graph read that contacts a provider still needs deliberate browser
   * intent. The value names what the call does outside this database, and is
   * the noun the 403 uses (`a browser ${externalSideEffects} requires explicit
   * intent`), so a source discovery read is not refused as an evaluation.
   */
  externalSideEffects?: string;
}

// ---------------------------------------------------------------------------
// Reading a query string
// ---------------------------------------------------------------------------

export const str = (c: Context<ApiEnv>, name: string): string | undefined => {
  const v = c.req.query(name);
  return v === undefined || v === '' ? undefined : v;
};

export const numeric = (c: Context<ApiEnv>, name: string): number | undefined => {
  const raw = str(c, name);
  if (raw === undefined) return undefined;
  const n = decimalQueryValue(raw);
  if (n === undefined)
    throw badRequest(`${name} must be a finite decimal within the supported precision.`);
  return n;
};

/** Validate pagination controls without clamping them. */
export const int = (c: Context<ApiEnv>, name: string): number | undefined => {
  const raw = str(c, name);
  if (raw === undefined) return undefined;
  const n = decimalQueryValue(raw);
  if (n === undefined || !Number.isInteger(n)) throw badRequest(`${name} must be a whole number.`);
  return n;
};

/** `fields=emails,urls` or `fields=emails&fields=urls`; both are common. */
export const list = (
  c: Context<ApiEnv>,
  name: string,
  options: { preserveEmpty?: boolean } = {},
): string[] | undefined => {
  const values = c.req.queries(name);
  if (!values?.length) return undefined;
  const parts = values
    .flatMap((v) => v.split(','))
    .map((v) => v.trim())
    .filter((v) => v !== '');
  // Explicit export selections have a minimum length in the tool schema.
  // Omitting an empty selection would export every matching row instead.
  return parts.length === 0 && !options.preserveEmpty ? undefined : parts;
};

/**
 * The query parameters whose values are tag names (by name or id): the
 * members' and organisations' `tag`/`tags`, and the activity feed's `tags` and
 * `actor_tags`. The router resolves `wholeTagNames` for these before a binding
 * reads its input.
 */
export const TAG_PARAMS = ['tag', 'tags', 'actor_tags', 'exclude_activity_tags'] as const;

/**
 * `list`, for tag names: `?tag=a,b` and `?tag=a&tag=b` are two tags,
 * but a value that is *itself* a tag's name — "Speaker, 2024" — is kept whole
 * rather than split into two tags nobody chose. Tag names may carry a comma;
 * a client naming several tags with commas in them sends one parameter each.
 */
export const tagNames = (
  c: Context<ApiEnv>,
  name: (typeof TAG_PARAMS)[number],
): string[] | undefined => {
  const whole = c.get('wholeTagNames');
  const values = c.req.queries(name) ?? [];
  const parts = values
    .flatMap((v) => (whole?.has(v.trim()) ? [v] : v.split(',')))
    .map((v) => v.trim())
    .filter((v) => v !== '');
  return parts.length === 0 ? undefined : parts;
};

export const only = <T>(o: Record<string, T | undefined>): Record<string, T> => {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out;
};

/** `{a: 1}` or `{}` — an empty filter object is dropped, not sent as `{}`. */
export const nested = (key: string, value: Record<string, unknown>): Record<string, unknown> =>
  Object.keys(value).length === 0 ? {} : { [key]: value };

export const object = (body: unknown, what: string): Record<string, unknown> => {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw badRequest(`${what} must be a JSON object`);
  }
  return body as Record<string, unknown>;
};

/** `?team=false`. Absent is absent, so the tool's own default applies. */
export const bool = (c: Context<ApiEnv>, name: string): boolean | undefined => {
  const raw = str(c, name);
  if (raw === undefined) return undefined;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw badRequest(`${name} must be true or false, got "${raw}"`);
};

export const activityFilterInput = (c: Context<ApiEnv>, memberId?: string) => ({
  /*
   * `member_id` comes from the path for the alias and from the query otherwise.
   * Both addresses must select the member's activity; ignoring the query filter
   * would show the whole workspace's feed under one person's name.
   */
  ...only({
    member_id: memberId ?? str(c, 'member_id'),
    since: str(c, 'since'),
    until: str(c, 'until'),
  }),
  ...nested(
    'filters',
    only({
      segment: str(c, 'segment'),
      actor_tags: tagNames(c, 'actor_tags'),
      exclude_activity_tags: tagNames(c, 'exclude_activity_tags'),
      is_contribution: bool(c, 'is_contribution'),
      first_contribution: bool(c, 'first_contribution'),
      tags: tagNames(c, 'tags'),
      source: str(c, 'source'),
      type: str(c, 'type'),
      team: bool(c, 'team'),
      initiated_by_member: bool(c, 'initiated_by_member'),
      organisation: str(c, 'organisation'),
      needs_reply: bool(c, 'needs_reply'),
      tone: list(c, 'tone'),
      title: str(c, 'title'),
    }),
  ),
});

export const activityPageInput = (c: Context<ApiEnv>) =>
  only({ cursor: str(c, 'cursor'), limit: int(c, 'limit') });

export const activityInput = (c: Context<ApiEnv>, memberId?: string) => ({
  ...activityFilterInput(c, memberId),
  ...activityPageInput(c),
  ...only({
    // Preserve both spellings so the shared schema rejects conflicting values.
    memberId: memberId === undefined ? str(c, 'memberId') : undefined,
    sort: str(c, 'sort'),
    tz: str(c, 'tz'),
    days: int(c, 'days'),
    include: list(c, 'include'),
  }),
});

/**
 * `?filter=` — a segment-language tree in a query string (ADR 0036).
 *
 * A tree does not fit a query string honestly, which is why `preview_segment`
 * is a POST. The Members table is a GET and a link somebody can send, so the
 * tree rides along as JSON — URL-encoded, or base64url-encoded JSON, which is
 * what the web UI writes because it survives being pasted into a chat without
 * anybody's client re-escaping it. Anything else is a 400 naming the
 * parameter; whether the tree *means* anything is the compiler's to say, with
 * the path of the problem.
 */
export const filterTree = (c: Context<ApiEnv>): Record<string, unknown> | undefined => {
  const raw = str(c, 'filter');
  if (raw === undefined) return undefined;
  const attempt = (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  };
  let parsed = attempt(raw);
  if (parsed === undefined && /^[A-Za-z0-9_-]+={0,2}$/.test(raw)) {
    const bytes = Buffer.from(raw, 'base64url');
    // Buffer silently drops an incomplete final digit and ignores bad padding.
    // Accept both encodings of the same tree, with or without full padding.
    const encoded = bytes.toString('base64url');
    if (raw !== encoded && raw !== encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '=')) {
      throw badRequest('filter must contain valid base64url-encoded JSON.');
    }
    if (!isUtf8(bytes)) throw badRequest('filter must contain valid UTF-8 JSON.');
    parsed = attempt(bytes.toString('utf8'));
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw badRequest(
      'filter must be a filter tree as JSON (or base64url-encoded JSON), e.g. {"field":"contact.is_team","op":"is","value":false}',
    );
  }
  return parsed as Record<string, unknown>;
};

/**
 * `?tags=a,b` is the tool's field and the name `/openapi.json` documents;
 * `?tag=a` is the web UI's alias. Both must apply the same filter.
 */
export const tagList = (c: Context<ApiEnv>): string[] | undefined => {
  const both = [...(tagNames(c, 'tags') ?? []), ...(tagNames(c, 'tag') ?? [])];
  return both.length === 0 ? undefined : [...new Set(both)];
};

/** The Members screen's filters, shared by the list and the export. */
export const memberFilters = (c: Context<ApiEnv>): Record<string, unknown> =>
  only({
    has_notes: bool(c, 'has_notes'),
    source: str(c, 'source'),
    connection: str(c, 'connection'),
    company: str(c, 'company'),
    seen_since: str(c, 'seen_since'),
    contributed_since: str(c, 'contributed_since'),
    team: str(c, 'team') === 'all' ? 'all' : bool(c, 'team'),
    tags: tagList(c),
    organisation: str(c, 'organisation'),
  });

export const organisationFilters = (c: Context<ApiEnv>): Record<string, unknown> =>
  only({
    min_members: int(c, 'min_members'),
    corporate_only: bool(c, 'corporate_only'),
    tags: tagList(c),
    // Absent is the tool's default, which leaves staff out (ADR 0036).
    team: bool(c, 'team'),
  });

/** Authorization belongs to get_review_queue on every surface. */
export const unmask = (c: Context<ApiEnv>): string | undefined => str(c, 'unmask');

export const DECIDE = ':decide';

/**
 * `<uuid>:decide` → `<uuid>`.
 *
 * The literal suffix is required rather than optional: `POST /v1/review/{id}`
 * is not a route this API has, and answering it as though it were would let a
 * typo decide a review item. Anything else is a `NOT_FOUND`, which is what a
 * path that does not exist is — the same answer the router's own fallthrough
 * gives, from the one route that had to capture more of the path than it means.
 */
export function decideId(segment: string | undefined): string {
  if (segment === undefined || !segment.endsWith(DECIDE) || segment.length === DECIDE.length) {
    throw notFound(
      `no route POST /v1/review/${segment ?? ''}`,
      'Decide a review item with POST /v1/review/{id}:decide.',
    );
  }
  return segment.slice(0, -DECIDE.length);
}

// ---------------------------------------------------------------------------
// The bindings
// ---------------------------------------------------------------------------

export function reportQuery(c: Context<ApiEnv>) {
  const raw = c.req.query('params');
  let params: RequestInput<z.input<typeof TOOL_DEFINITIONS.run_report.input>>['params'];
  if (raw !== undefined) {
    try {
      params = JSON.parse(raw);
    } catch {
      throw badRequest('params must be a JSON object');
    }
  }
  return {
    ...(params === undefined ? {} : { params }),
    ...only({ theme: str(c, 'theme'), palette: str(c, 'palette'), compact: bool(c, 'compact') }),
  };
}

/**
 * Hono's `:id` to OpenAPI's `{id}`.
 *
 * One pass, alternating on the escape first, because the two forms overlap:
 * `/review/:id\:decide` has a parameter *and* a literal colon, and replacing
 * either separately would eat the other.
 */
export function openApiPath(path: string): string {
  return path.replace(/\\:|:([a-zA-Z_]+)/g, (_match, name: string | undefined) =>
    name === undefined ? ':' : `{${name}}`,
  );
}

/** HTTP values are unparsed; Zod remains the single validation/error path. */
export type RequestInput<T> = T extends readonly (infer Item)[]
  ? RequestInput<Item>[] | undefined
  : T extends object
    ? { [K in keyof T]?: RequestInput<T[K]> }
    : T | string | undefined;

export interface TypedBinding<I extends z.ZodType, O extends z.ZodType>
  extends Omit<RouteBinding, 'tool' | 'input' | 'provides' | 'bodyKey'> {
  definition: ToolDefinition<I, O>;
  provides?: (keyof z.input<I> & string)[];
  bodyKey?: keyof z.input<I> & string;
  input: (c: Context<ApiEnv>, body: RequestInput<z.input<I>>) => RequestInput<z.input<I>>;
}

/** A binding cannot name a field its concrete tool does not accept. */
export function bindTool<I extends z.ZodType, O extends z.ZodType>(
  definition: ToolDefinition<I, O>,
  binding: Omit<TypedBinding<I, O>, 'definition'>,
): TypedBinding<I, O> {
  return { ...binding, definition };
}
