/**
 * The one way this SPA talks to ocmgr.
 *
 * `schema.d.ts` is generated from `/openapi.json`, which is generated from the
 * Zod schemas the MCP tools and the CLI already share — so a field the UI reads
 * exists because a tool returns it, and renaming it breaks `pnpm typecheck`
 * here rather than a page at runtime. The `/v1` response types below derive
 * from that document.
 *
 * Auth is the session cookie (ADR 0012), sent by same-origin `fetch`. A
 * workspace precondition binds each document to the community it displayed;
 * another tab changing the shared session cannot redirect a stale draft.
 * Credentials must not live in `localStorage`: they would survive every
 * sign-out, every "not you?", and every shared laptop.
 */
import createClient from 'openapi-fetch';
import { plainInput } from '../lib/ui-error-text.js';
import { workspaceFetch } from './browser-session.js';
import type { operations, paths } from './schema.js';

/**
 * Same-origin: `ocmgr serve` hands out this bundle and answers `/v1` on
 * the same port, so there is nothing to configure and no CORS.
 *
 * Resolved against `location` rather than left as the bare `'/'` the bundler
 * gives us. A browser's `fetch` resolves a relative URL happily; Node's does
 * not, and throws `Failed to parse URL from /v1/stats` — which is every request
 * this app makes, under test and under any future server-side render. Same
 * value, spelled so that both runtimes agree on it.
 */
const ORIGIN = globalThis.location?.href ?? 'http://localhost/';
export const BASE_URL = new URL(import.meta.env?.BASE_URL ?? '/', ORIGIN).toString();

export const api = createClient<paths>({
  baseUrl: BASE_URL,
  // One comma-separated parameter per list: a page of ids stays one value.
  // Tag names can contain commas and go through `tagQuery` instead.
  querySerializer: { array: { style: 'form', explode: false } },
  /*
   * Resolved per call, not captured at module load.
   *
   * `createClient` otherwise closes over whatever `globalThis.fetch` was when
   * this module was first imported, which makes the client immune to anything
   * that patches fetch afterwards — a test server, a tracing wrapper, a
   * retry-with-backoff shim. Requests would bypass the mock and reach whatever
   * is listening on the port.
   */
  fetch: workspaceFetch,
});
/** The `{error: {code, message, hint}}` body every `/v1` failure carries. */
export interface ApiErrorBody {
  error: { code: string; message: string; hint?: string };
}

export const SERVER_ERROR =
  'The server could not complete the request. Try again in a few minutes.';

export function hideErrorDetails(status: number, code?: string) {
  return import.meta.env.PROD && (status >= 500 || code === 'INTERNAL' || code === 'DATABASE');
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly hint?: string,
  ) {
    const hide = hideErrorDetails(status, code);
    super(hide ? SERVER_ERROR : message);
    if (hide) {
      this.hint = undefined;
      if (!['DATABASE', 'CONFIG', 'CONNECTOR', 'NOT_IMPLEMENTED'].includes(code))
        this.code = 'INTERNAL';
    }
    this.name = 'ApiError';
  }

  /** True when the fix is signing in, or being given the run of something. */
  get isAuth(): boolean {
    return this.status === 401 || this.status === 403;
  }

  /** 401: nobody is signed in here. The shell sends them to the sign-in page. */
  get needsSignIn(): boolean {
    return this.status === 401;
  }
}

function isErrorBody(body: unknown): body is ApiErrorBody {
  if (typeof body !== 'object' || body === null) return false;
  const error = (body as { error?: unknown }).error;
  return (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string' &&
    'code' in error &&
    typeof error.code === 'string' &&
    (!('hint' in error) || typeof error.hint === 'string')
  );
}

/**
 * openapi-fetch returns `{data, error, response}`; every caller here wants the
 * data or a throw, because TanStack Query's error state is the only place this
 * app renders a failure.
 */
export function unwrap<T>(result: { data?: T; error?: unknown; response: Response }): T {
  if (result.error !== undefined || result.data === undefined) {
    const body = result.error;
    if (isErrorBody(body)) {
      throw new ApiError(
        result.response.status,
        body.error.code,
        plainInput(body.error.message),
        body.error.hint,
      );
    }
    throw new ApiError(
      result.response.status,
      'INTERNAL',
      `${result.response.status} request failed`,
    );
  }
  return result.data;
}

/**
 * The 200 and 201 bodies of an operation, by its id.
 *
 * Exported because `api/segments.ts` names its own — a screen's worth of
 * shapes that nothing else reads has no business in this file's list, and the
 * rule that matters is that they are *derived* from the document rather than
 * written by hand.
 */
export type Json200<K extends keyof operations> = operations[K] extends {
  responses: { 200: { content: { 'application/json': infer T } } };
}
  ? T
  : never;

export type Json201<K extends keyof operations> = operations[K] extends {
  responses: { 201: { content: { 'application/json': infer T } } };
}
  ? T
  : never;

export type ReviewQueue = Json200<'get_review_queue'>;
export type ReviewItem = ReviewQueue['items'][number];
export type ReviewCard = ReviewItem['a'];
export type ReviewSignal = ReviewItem['signals'][number];
export type MemberSearch = Json200<'search_members'>;
export type MemberSummary = MemberSearch['members'][number];
export type Member = Json200<'get_member'>;
export type Explanation = Json200<'explain_link'>;
export type LinkExplanation = Explanation['links'][number];
export type ActivitySummary = Json200<'get_activity_summary'>;
export type ActivityPage = Json200<'list_activity'>;
export type ActivityEvent = ActivityPage['events'][number];
export type Decision = Json200<'resolve_review_item'>;
export type TagPage = Json200<'list_tags'>;
export type SegmentPage = Json200<'list_segments'>;
export type Fragment = Json201<'add_identity_fragment'>;
export type ApiKeyList = Json200<'list_api_keys'>;
export type ApiKeyRow = ApiKeyList['keys'][number];
export type MintedApiKey = Json201<'create_api_key'>;

export type Stats = Json200<'workspace_stats'>;
export type ConnectionList = Json200<'list_connections'>;
export type Connection = ConnectionList['connections'][number];
export type LinkList = Json200<'list_links'>;
export type LinkRow = LinkList['links'][number];
export type AuditList = Json200<'list_audit'>;
export type AuditRow = AuditList['events'][number];
export type Unmerged = Json200<'unmerge_link'>;
export type BulkUnmerged = Json200<'bulk_unmerge'>;
export type BulkUndone = Json200<'undo_bulk_action'>;
export type SentCard = Json200<'send_member_card'>;
export type SentOrganisationCard = Json200<'send_organisation_card'>;
export type Split = Json200<'split_identity'>;

export type MemberTablePage = Json200<'search_members'>;
export type MemberRow = MemberTablePage['members'][number];
export type MemberReview = Json200<'list_member_review'>;
export type MemberReviewItem = MemberReview['items'][number];
export type OrganisationPage = Json200<'list_organisations'>;
export type Organisation = OrganisationPage['organisations'][number];
export type OrganisationDetail = Json200<'get_organisation'>;
export type WorkspaceSettings = Json200<'get_workspace_settings'>;
export type UpdatedWorkspaceSettings = Json200<'set_workspace_settings'>;

export type DiscoveredTargets = Json200<'list_discovered_targets'>;
export type DiscoveredTarget = DiscoveredTargets['targets'][number];
export type RoutingRuleList = Json200<'list_routing_rules'>;
export type RoutingRule = RoutingRuleList['rules'][number];
export type CreatedRoutingRule = Json201<'create_routing_rule'>;
export type DeliveryList = Json200<'list_routing_deliveries'>;
export type Delivery = DeliveryList['deliveries'][number];
export type RoutingTest = Json200<'send_routing_test'>;

/** Outbound events (ADR 0017). */
export type EventLog = Json200<'list_events'>;
export type OutboundEvent = EventLog['events'][number];
export type Destinations = Json200<'list_destinations'>;
export type MemberSentToAgent = Json200<'send_member_to_agent'>;
export type OrganisationSentToAgent = Json200<'send_organisation_to_agent'>;
export type Destination = Destinations['destinations'][number];

/** Sinks (ADR 0031): where this community is written *into*. */
export type SinkList = Json200<'list_sinks'>;
export type Sink = SinkList['sinks'][number];
export type CreatedSink = Json201<'create_sink'>;
export type SinkDeliveryList = Json200<'list_sink_deliveries'>;
export type SinkDelivery = SinkDeliveryList['deliveries'][number];
export type SinkVerification = Json200<'verify_sink'>;
export type SinkTest = Json200<'send_sink_test'>;

/**
 * The catalogue's mapping ids and the topics a sink may take, off the generated
 * document rather than retyped.
 *
 * The point is the exhaustive `Record<SinkMappingId, …>` the Sinks screen keys
 * its labels by: add a mapping to the catalogue, regenerate, and the web fails
 * to compile until somebody writes down what it is — which is better than a
 * picker that silently never offers it.
 */
export type SinkMappingId = NonNullable<
  operations['create_sink']['requestBody']
>['content']['application/json']['mapping'];
export type SinkTopic = NonNullable<
  NonNullable<operations['create_sink']['requestBody']>['content']['application/json']['topics']
>[number];
