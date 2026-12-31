import { createRequire } from 'node:module';
import type { RequestOptions } from '@hookdeck/outpost-sdk/lib/sdks.js';
import type {
  Attempt,
  Destination,
  MetricsResponse,
} from '@hookdeck/outpost-sdk/models/components';
import { ConnectorBaseUrl, microsecondBound, preciseIsoTimestamp } from '@ocmgr/core';
import {
  assertPublicDestination,
  egressFetch,
  egressPolicy,
  isAdmitted,
  outpostTransport,
} from '@ocmgr/egress';
import { metricsEnabled, tracingEnabled, withSpan, withSpanSync } from '@ocmgr/telemetry';
import { z } from 'zod';
import { TOPICS } from './catalogue.js';
import { COMMONROOM_TOPICS } from './commonroom.js';
import { DeliveryStatsCache } from './delivery-stats-cache.js';
import {
  invalidatePublicationDestinations,
  type PublicationDestination,
  publicationDestinations,
} from './destination-cache.js';
import {
  type AttemptQuery,
  type AttemptView,
  BOUNDARY_DESTINATION_KINDS,
  DestinationConfigError,
  DestinationCreateInput,
  DestinationEgressError,
  DestinationError,
  DestinationKind,
  DestinationPatch,
  type DestinationTypeView,
  type DestinationView,
  destinationPresentation,
} from './destinations.js';
import { registerSensitiveFields } from './logging.js';
import { McpEventError } from './mcp-callback.js';
import { MCP_TOPICS } from './mcp-catalogue.js';
import { publishStamped, skipFilter, withoutSkipFence } from './publish-stamp.js';
import { destinationRead } from './read-budget.js';

export type { DestinationView } from './destinations.js';

/** Destination metadata key holding when it was archived; absent while it is live. */
const ARCHIVED_KEY = 'ocmgr_archived_at';
const NATIVE_WILDCARD_KEY = 'ocmgr_native_topics';
const scopedTopics = [
  'workflow.dispatched',
  'workflow.started',
  'workflow.finished',
  'workflow.subject_linked',
  'community_action.recorded',
  'community_action.updated',
  'outcome.enrolled',
  'outcome.evaluated',
  'outcome.revised',
  'attention.opened',
  'attention.assigned',
  'attention.resolved',
  'attention.reopened',
  'attention.updated',
  'subject.erased',
] as const;
export const SIGNAL_TOPICS = [
  'segment.member_entered',
  'segment.member_left',
  'member.tagged',
  'member.untagged',
  'member.merged',
  'member.split',
  'activity.created',
  ...scopedTopics,
] as const;
const nativeTopics = TOPICS.filter((topic) => !topic.startsWith('commonroom.'));

export interface PublishInput {
  /** `outbound_events.id`. Outpost dedupes on it, which is what makes retries safe. */
  id: string;
  workspaceId: string;
  topic: string;
  data: Record<string, unknown>;
  occurredAt: Date;
  /** Fixed-width UTC created_at, read as text to retain microseconds. */
  createdAt: string;
  destinationId?: string;
  replay?: boolean;
  retryFailed?: boolean;
}

export interface PublishResult {
  /** The destinations Outpost matched the event to. */
  destinationIds: string[];
  /** A repeat of an id Outpost already has. */
  duplicate: boolean;
}

const MCP_DESTINATION_TYPE = 'webhook' as const;

export interface McpDestinationInput {
  id: string;
  principal: string;
  name: string;
  url: string;
  secret: string;
  filter: Record<string, unknown> | null;
  expiresAt: Date;
}

type ReadPublication = () => Promise<PublishInput | null>;
type CurrentPublication = Promise<PublishResult | null | undefined>;
interface PublicationOptions {
  /** Compatibility copies must repair portal wildcards using a fresh list. */
  freshDestinations?: boolean;
}

/** The reader runs after transport setup, and again before a replay retries a retained pointer. */
export async function publishCurrent(
  client: EventsClient,
  workspaceId: string,
  read: ReadPublication,
  options?: PublicationOptions,
): CurrentPublication {
  if (client.publishCurrent) return client.publishCurrent(workspaceId, read, options);
  const input = await read();
  return input ? ((await client.publish(input)) ?? undefined) : null;
}

// Shared across clients; service URL and tenant are both part of the key.
const attemptMetricsCache = new DeliveryStatsCache<MetricsResponse>();
const lastDeliveredCache = new DeliveryStatsCache<string | null>();
function invalidateDeliveryStats(tenantKey: string): void {
  attemptMetricsCache.invalidate(tenantKey);
  lastDeliveredCache.invalidate(tenantKey);
}

export interface EventsClient {
  publishCurrent?(
    workspaceId: string,
    read: ReadPublication,
    options?: PublicationOptions,
  ): CurrentPublication;
  /** Automatic-copy policy only. Explicit recovery keeps rendering both dialects. */
  hasCommonRoomDestination?(workspaceId: string): Promise<boolean>;
  deleteMcpTenant?(tenant: string): Promise<void>;
  assertMcpDelivery?(): Promise<void>;
  /** Internal protocol adapter; credentials never leave this call. */
  upsertMcpDestination?(workspaceId: string, input: McpDestinationInput): Promise<void>;
  deleteMcpDestination?(workspaceId: string, id: string): Promise<void>;
  mcpDestinationIds?(workspaceId: string): Promise<string[]>;
  /** Idempotent; safe to call before every publish. */
  ensureTenant(workspaceId: string): Promise<void>;
  /** What Outpost matched, when it says; fakes and older paths may return nothing. */
  publish(input: PublishInput): Promise<PublishResult | undefined | void>;
  destinations(workspaceId: string): Promise<DestinationView[]>;
  /** Lightweight discovery of server-disabled destinations, without attempt history. */
  disabledDestinations?(workspaceId: string): Promise<DestinationView[]>;
  destinationTypes(): Promise<DestinationTypeView[]>;
  /** Internal list statistics, cached for 60 seconds; never pages attempt history. */
  attemptMetrics(workspaceId: string, windowDays: number, now: Date): Promise<MetricsResponse>;
  /** Newest successful delivery across all history; cached and bounded independently. */
  lastDeliveredAt(workspaceId: string, destinationId: string): Promise<string | null>;
  destination(
    workspaceId: string,
    id: string,
    options?: { stateOnly?: boolean },
  ): Promise<DestinationView>;
  createDestination(
    workspaceId: string,
    input: z.infer<typeof DestinationCreateInput>,
  ): Promise<{ destination: DestinationView; signingSecret?: string }>;
  updateDestination(
    workspaceId: string,
    id: string,
    patch: z.infer<typeof DestinationPatch>,
  ): Promise<DestinationView>;
  deleteDestination(workspaceId: string, id: string): Promise<{ success: boolean }>;
  /** Internal held decision; null clears the fence before deliver. */
  /** `ownedFences`: this destination's earlier skip decision times (see publish-stamp.ts). */
  setDestinationFence(
    workspaceId: string,
    id: string,
    decidedAt: string | null,
    ownedFences?: readonly string[],
  ): Promise<void>;
  /** Rejects when enabling would be refused. Call it before saving a held decision. */
  assertDestinationEnableable?(workspaceId: string, id: string): Promise<void>;
  setDestinationEnabled(
    workspaceId: string,
    id: string,
    enabled: boolean,
  ): Promise<DestinationView>;
  /**
   * `pageLimit` is internal-only: the MCP/REST surface passes an
   * `AttemptQuery` and gets Outpost's twenty-per-page contract, while
   * `usage.rollup` bounds its sweep to the days it is recomputing (ADR 0034).
   */
  attempts(
    workspaceId: string,
    options: Omit<AttemptQuery, 'since'> & {
      since?: Date | string | undefined;
      until?: Date;
      pageLimit?: number;
      eventIds?: string[];
      oldestFirst?: boolean;
    },
  ): Promise<{ attempts: AttemptView[]; nextCursor?: string }>;
  attempt(
    workspaceId: string,
    id: string,
    options: { includeResponse: boolean },
  ): Promise<AttemptView>;
  retry(
    workspaceId: string,
    eventId: string,
    destinationId: string,
    /** Recheck the local event after remote preflight, immediately before retry dispatch. */
    beforeRetry?: () => Promise<void>,
  ): Promise<{ success: boolean }>;
  rotateWebhookSecret(workspaceId: string, id: string): Promise<{ signingSecret: string }>;
  /** A signed, short-lived URL into Outpost's portal for this tenant. */
  portalUrl(workspaceId: string, theme?: 'light' | 'dark'): Promise<string>;
  /** `onFailure` receives the error's classes, for a log; `detail` is safe to show anyone. */
  health(
    signal?: AbortSignal,
    onFailure?: (error: string) => void,
  ): Promise<{ ok: boolean; detail?: string }>;
  /**
   * The workspace's enabled destinations of a transport the delivery egress
   * boundary does not cover, disabled first when `disable` is set.
   * Never creates a tenant: a workspace the delivery service has
   * never heard of answers `tenant: false`. Always asks, whatever the
   * per-publish recheck remembers. Optional: a stand-in client has no boundary.
   */
  boundary?(
    workspaceId: string,
    options: { disable: boolean; queuesAllowed?: boolean },
  ): Promise<{ tenant: boolean; uncovered: { id: string; type: string }[] }>;
}

/** Keep held-state preflight reads free of optional delivery-health requests. */
export function destinationStateClient(client: EventsClient): EventsClient {
  return {
    ...client,
    destination: (workspaceId, id) => client.destination(workspaceId, id, { stateOnly: true }),
  };
}

export interface OutpostConfig {
  /** `OUTPOST_URL`, e.g. `http://outpost:3333` inside the compose network. */
  url: string;
  /** `OUTPOST_API_KEY` — the admin key. Never logged; pino redacts. */
  apiKey: string;
}

/**
 * Read the configuration out of the environment, or `null`.
 *
 * `null` is the normal case and not an error: the `events` profile is optional
 * (AGENTS.md ground rule 6 — Redis and RabbitMQ never touch the base stack), so
 * an instance with no `OUTPOST_URL` records events into `outbound_events` and
 * publishes them nowhere, which is exactly what `GET /v1/events` is for.
 */
export function outpostConfig(env: NodeJS.ProcessEnv = process.env): OutpostConfig | null {
  const url = env.OUTPOST_URL;
  const apiKey = env.OUTPOST_API_KEY;
  if (url === undefined || url === '') return null;
  assertOutpostEgress(url, env);
  if (apiKey === undefined || apiKey === '') {
    throw new OutpostConfigError(
      'Event delivery is configured without its service credential',
      'Both come from the `events` compose profile. Run `ocmgr doctor --init --out deploy/.env`, which generates the key, then `docker compose --profile events up -d`.',
    );
  }
  return { url, apiKey };
}

/**
 * Something asked Outpost a question on an instance that has no Outpost.
 *
 * Its own class rather than a bare Error because the answer has to be the same
 * sentence on all three surfaces, and because "you have not turned this on" is
 * a `CONFIG` failure — something the operator fixes — rather than a bug or a
 * missing resource. `list_events` deliberately does *not* throw it: the log is
 * ours and answers on every install, which is the whole point of the polling
 * alternative.
 */
export class OutpostNotConfiguredError extends Error {
  readonly hint =
    'Outbound webhooks need the events profile. Every event is still recorded: poll `ocmgr events list`. See https://ocmgr.com/docs/events/operations.';

  constructor() {
    super('Event delivery is not configured on this instance');
    this.name = 'OutpostNotConfiguredError';
  }
}

export class OutpostConfigError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
    this.name = 'OutpostConfigError';
  }
}

/**
 * The delivery service is not the origin this process admitted at startup.
 *
 * Under private-egress deny the events client may reach exactly one private
 * origin: the one `OUTPOST_URL` named when the process started.
 * This is what a client configured with any other origin gets — a process that
 * never configured its egress at startup, or a URL that differs from the one it
 * admitted. A subclass so that the process's long-lived readers — health, ops,
 * the usage rollup, the destinations screen — can treat it as "no delivery
 * service" while `doctor` and the SDK calls themselves still refuse with the
 * hint.
 */
export class OutpostEgressDeniedError extends OutpostConfigError {
  constructor() {
    super(
      'The event delivery service is not the origin this process admitted while private egress is denied',
      'Under OCMGR_EGRESS_PRIVATE=deny the events client reaches only the origin OUTPOST_URL named when the process started, and no other private address. Set OUTPOST_URL in the environment serve and worker start with, then restart them; see https://ocmgr.com/docs/events/operations#delivery-egress-policy.',
    );
    this.name = 'OutpostEgressDeniedError';
  }
}

/**
 * Whether private-network egress is denied for event delivery: the process
 * policy, or the environment's own answer where a caller passes one (the hosted
 * default is deny unless the operator explicitly allows).
 */
export function deliveryEgressDenied(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    egressPolicy() === 'deny' ||
    env.OCMGR_EGRESS_PRIVATE === 'deny' ||
    (env.OCMGR_EGRESS_PRIVATE !== 'allow' && env.OCMGR_HOSTED === '1')
  );
}

/**
 * Whether queue destination types (RabbitMQ, SQS, Kinesis, Service Bus, Pub/Sub,
 * Kafka, S3, EventBridge, Cloudflare Queues) are offered, created, enabled and retried.
 *
 * `OCMGR_QUEUE_DESTINATIONS` is the operator's explicit answer; unset, it
 * follows the delivery egress policy — allowed under `allow`, refused under
 * deny, because queue transports open their own connections and the egress
 * boundary cannot see them. An operator who sets `allow` under deny accepts
 * that those transports have no egress boundary; `doctor` says so. Any other
 * value is the default, so a typo never widens anything.
 */
export function queueDestinationsAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.OCMGR_QUEUE_DESTINATIONS === 'allow') return true;
  if (env.OCMGR_QUEUE_DESTINATIONS === 'deny') return false;
  return !deliveryEgressDenied(env);
}

/**
 * Under deny, the delivery service must be the origin admitted for the
 * `events` call site at startup. Checked at construction and again before every
 * operation and every SDK request, so a policy change after construction is
 * honoured by a client that already exists.
 */
function assertOutpostEgress(url: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!ConnectorBaseUrl.safeParse(url).success)
    throw new OutpostConfigError(
      'OUTPOST_URL must be an HTTP(S) service origin or API base path without credentials, query or fragment.',
      'Put the service credential in OUTPOST_API_KEY.',
    );
  if (deliveryEgressDenied(env) && !isAdmitted(url, 'events')) throw new OutpostEgressDeniedError();
}

/** A publish that failed. `retryable` decides whether the job throws or gives up. */
export class OutpostPublishError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'OutpostPublishError';
  }
}

/**
 * A 4xx from Outpost will say the same thing on the eighth attempt as on the
 * first — a topic it has not been configured with, a body it will not take —
 * so it is recorded and left. Everything else (a connection refused, a 5xx, a
 * timeout) is the profile being down or restarting, which is precisely what the
 * retry schedule exists for.
 *
 * The status comes off the SDK's own error, which carries `statusCode` on every
 * HTTP failure. Parsing the message instead could mistake any three-digit
 * number for a status, turning a permanent refusal into hours of retries.
 */
function retryable(err: unknown): boolean {
  const status = (err as { statusCode?: unknown }).statusCode;
  if (typeof status !== 'number') return true;
  // 408 and 429 are 4xx that mean "again, later".
  if (status === 408 || status === 429) return true;
  return status < 400 || status >= 500;
}

function statusCode(err: unknown): number | undefined {
  const status = (err as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === 'number' ? status : undefined;
}
/**
 * An error and its causes as class names and codes, such as
 * `ConnectionError: TypeError: Error ECONNREFUSED`. Messages stay out: they can
 * carry the service's address or a response body.
 */
export function errorClasses(err: unknown): string {
  const names: string[] = [];
  for (let e = err; e instanceof Error && names.length < 5; e = e.cause) {
    const { code } = e as { code?: unknown };
    names.push(
      typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) ? `${e.name} ${code}` : e.name,
    );
  }
  return names.join(': ') || typeof err;
}

/** Unless queue destinations are allowed, only the transports the delivery boundary covers. */
function assertBoundaryKind(type: string): void {
  if (
    !queueDestinationsAllowed() &&
    !(BOUNDARY_DESTINATION_KINDS as readonly string[]).includes(type)
  )
    throw new DestinationEgressError('type');
}

// Private network access never implies permission to send webhook data in cleartext.
function insecureWebhook(d: Destination) {
  return d.type === 'webhook' && URL.parse(d.config.url)?.protocol !== 'https:';
}

function requireHttpsWebhook(value: string) {
  const url = URL.parse(value);
  if (url?.protocol !== 'https:')
    throw new DestinationConfigError(
      'A webhook destination must use HTTPS.',
      'Set the destination URL to the final https:// endpoint before sending events.',
    );
  return url;
}

function assertEnableable(d: Destination): void {
  assertBoundaryKind(d.type);
  if (d.type === 'webhook') requireHttpsWebhook(d.config.url);
}

function outsideBoundary(
  d: Pick<PublicationDestination, 'type' | 'insecureWebhook'>,
  queuesAllowed: boolean,
) {
  return (
    d.insecureWebhook ||
    (!queuesAllowed && !(BOUNDARY_DESTINATION_KINDS as readonly string[]).includes(d.type))
  );
}

// The pinned SDK serializes config.custom_headers only. Never advertise or
// accept a credential field it would silently discard.
function supportedCredentials(schema: DestinationTypeView) {
  return schema.credentialFields.filter(
    (f) => schema.type !== 'webhook' || f.key !== 'custom_headers',
  );
}

function webhookHeaders(raw: string) {
  try {
    return z.record(z.string(), z.string()).parse(JSON.parse(raw));
  } catch {
    throw new DestinationConfigError(
      'Invalid webhook header map.',
      'Supply custom_headers as a JSON object of header names and string values.',
    );
  }
}

/** Names the delivery service keeps for itself, whatever their case. */
const RESERVED_WEBHOOK_HEADERS = new Set([
  'connection',
  'content-length',
  'content-type',
  'host',
  'user-agent',
]);

/**
 * A header map the delivery service would refuse, or could never send.
 *
 * It answers 422 for a bad map or name, which reads as a service failure to
 * retry, and it saves a value holding a line break, which then fails every
 * delivery. The reason names the header and never its value.
 */
function assertWebhookHeaders(raw: string): void {
  for (const [name, value] of Object.entries(webhookHeaders(raw))) {
    const problem = !/^[a-z0-9][a-z0-9_-]*$/i.test(name)
      ? 'is not a header name. Use letters, digits, hyphens and underscores.'
      : RESERVED_WEBHOOK_HEADERS.has(name.toLowerCase())
        ? 'is set by the delivery service. Choose another name.'
        : value === ''
          ? 'needs a value.'
          : // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
            /[\u0000-\u0008\u000a-\u001f\u007f]/.test(value)
            ? 'has a line break or another control character in its value.'
            : undefined;
    if (problem)
      throw new DestinationConfigError(
        `The custom header ${JSON.stringify(name)} ${problem}`,
        'Supply custom_headers as a JSON object of header names and string values.',
      );
  }
}

function attemptView(a: Attempt): AttemptView {
  return {
    id: a.id ?? '',
    eventId: a.eventId ?? '',
    topic: null,
    destinationId: a.destinationId ?? '',
    status: a.status ?? 'failed',
    time: a.time?.toISOString() ?? null,
    code: a.code && /^[a-zA-Z0-9_.-]{1,50}$/.test(a.code) ? a.code : null,
    attemptNumber: a.attemptNumber ?? null,
    manual: a.manual === true,
  };
}

/**
 * `OUTPOST_URL` is the instance's origin; the SDK wants its API base path.
 *
 * Outpost serves its self-service portal at `/` and its API under `/api/v1`,
 * and the SDK's own "local development" server entry is
 * `http://localhost:3333/api/v1`. An operator setting `OUTPOST_URL` is naming
 * *the service* — `http://outpost:3333`, which is the compose service name and
 * the thing that answers `/healthz` — so the base path is appended here rather
 * than being a suffix everybody has to remember. Getting it wrong is a
 * particularly nasty failure: the portal's `index.html` is served with a 200,
 * so the SDK reports "unexpected content type text/html" for what is really a
 * one-word configuration mistake.
 *
 * A URL that already carries a path is left alone, so pointing at a managed
 * Outpost (`https://api.outpost.hookdeck.com/2025-07-01`) or through a proxy
 * with a prefix still works.
 */
export function apiBase(url: string): string {
  const parsed = new URL(url);
  if (parsed.pathname !== '' && parsed.pathname !== '/')
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}/api/v1`;
}

// Postgres UUIDs ignore case, whereas Outpost tenant IDs are opaque strings.
// Preserve non-UUID identifiers for callers using the delivery client directly.
export const tenantId = (id: string): string =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
    ? id.toLowerCase()
    : id;

/** Signals that destination validation passed, before any external write. */
export class DestinationPreviewComplete extends Error {}

/**
 * The real client.
 *
 * One `Outpost` per process rather than per call: the SDK holds a connection
 * pool, and a publish job at concurrency 8 creating eight clients a second is
 * eight times the sockets for no benefit.
 * Destination previews run the same checks and throw before their first write.
 */
export function createOutpostClient(
  config: OutpostConfig,
  options: { previewDestinationMutations?: boolean; now?: () => number } = {},
): EventsClient {
  return metricsEnabled() && tracingEnabled()
    ? withSpanSync('outpost.sdk_init', 'INTERNAL', { 'outpost.phase': 'sdk_init' }, () =>
        createOutpostClientImpl(config, options),
      )
    : createOutpostClientImpl(config, options);
}
function createOutpostClientImpl(
  config: OutpostConfig,
  options: { previewDestinationMutations?: boolean; now?: () => number } = {},
): EventsClient {
  const beforeDestinationWrite = () => {
    if (options.previewDestinationMutations) throw new DestinationPreviewComplete();
  };
  assertOutpostEgress(config.url);
  const destinationCacheKey = (workspaceId: string) =>
    `${apiBase(config.url)}\u0000${tenantId(workspaceId)}`;
  // CLI commands import the events contract through the shared engine. Load
  // the optional SDK only when delivery is configured, rather than parsing
  // its generated module graph in every CLI subprocess (including --help).
  const require = createRequire(import.meta.url);
  const { Outpost } = require('@hookdeck/outpost-sdk') as typeof import('@hookdeck/outpost-sdk');
  const { HTTPClient } =
    require('@hookdeck/outpost-sdk/lib/http.js') as typeof import('@hookdeck/outpost-sdk/lib/http.js');
  const { DestinationCreate$inboundSchema } =
    require('@hookdeck/outpost-sdk/models/components/destinationcreate.js') as typeof import('@hookdeck/outpost-sdk/models/components/destinationcreate.js');
  const { DestinationUpdate$inboundSchema } =
    require('@hookdeck/outpost-sdk/models/components/destinationupdate.js') as typeof import('@hookdeck/outpost-sdk/models/components/destinationupdate.js');
  const sdkOptions = {
    serverURL: apiBase(config.url),
    apiKey: config.apiKey,
    timeoutMs: 15000,
    httpClient: new HTTPClient({
      // Resolve at every SDK request, including retries and clients constructed
      // before hosted startup configures the shared process policy. Under deny
      // the `events` site reaches its admitted origin with redirects refused,
      // and nothing else private.
      fetcher: async (input, init) => {
        assertOutpostEgress(config.url);
        // Not `instanceof Request`: Hono's node server replaces the global with a
        // subclass, and a request the SDK cloned is the native class. The SDK
        // sends such a clone unwrapped when a call carries its own signal.
        const sent = typeof input === 'string' || input instanceof URL ? undefined : input;
        const url = new URL(sent ? sent.url : String(input));
        const method = (init?.method ?? sent?.method ?? 'GET').toUpperCase();
        // Cover every SDK destination mutation, including internal wildcard and
        // boundary repairs and ambiguous failures, across all client instances.
        const target = url.pathname.match(/\/tenants\/([^/]+)(?:\/destinations(?:\/.*)?|\/?$)/);
        const mutationKey =
          method !== 'GET' &&
          method !== 'HEAD' &&
          (method === 'DELETE' || url.pathname.includes('/destinations')) &&
          target?.[1]
            ? destinationCacheKey(decodeURIComponent(target[1]))
            : undefined;
        if (mutationKey) {
          invalidatePublicationDestinations(mutationKey);
          invalidateDeliveryStats(mutationKey);
        }
        let res: Response;
        try {
          const transport = metricsEnabled() && tracingEnabled() ? outpostTransport(fetch) : fetch;
          const request = () =>
            egressFetch(egressPolicy(), transport, {
              site: 'events',
              redirect: 'error',
              kind: 'outpost',
            })(input, init);
          if (tracingEnabled()) {
            // One HTTP span per SDK request; transport children inherit this context.
            // The SDK publishes one event per HTTP request, even in a drain chunk.
            const publishing = method === 'POST' && url.pathname.endsWith('/publish');
            res = await withSpan(
              publishing ? 'outpost.publish' : 'outpost.request',
              'CLIENT',
              publishing ? { 'event.count': 1 } : { 'outpost.phase': 'request' },
              async (span) => {
                const response = await request();
                span.setAttribute('http.response.status_code', response.status);
                if (!response.ok) span.recordErrorClass('Error');
                return response;
              },
            );
          } else res = await request();
        } finally {
          if (mutationKey) {
            invalidatePublicationDestinations(mutationKey);
            invalidateDeliveryStats(mutationKey);
          }
        }
        // The SDK checks `instanceof Response` against the global, which a host
        // (Hono's node server) may have replaced; a 404 then fails validation
        // instead of reading as NotFoundError.
        if (res instanceof Response) return res;
        const foreign = res as Response;
        return new Response(foreign.body, {
          status: foreign.status,
          statusText: foreign.statusText,
          headers: foreign.headers,
        });
      },
    }),
  };
  const sdk = new Outpost(sdkOptions);
  // Bounded LRU with TTL: another replica can retire an idle principal tenant.
  const ensured = new Map<string, number>();
  const ENSURED_CAPACITY = 1000;
  const ENSURED_TTL = 60_000;

  async function serviceNotFound(err: unknown): Promise<boolean> {
    if (statusCode(err) !== 404 || (err as { name?: unknown } | null)?.name !== 'NotFoundError')
      return false;
    // The SDK also calls a proxy's generic JSON 404 NotFoundError. Validate
    // this API base path using a resource-independent list, never a tenant miss
    // or a root health endpoint that could work beside a wrong API prefix.
    try {
      await sdk.schemas.listDestinationTypes();
    } catch {
      throw new OutpostConfigError(
        'The event delivery API endpoint could not be validated. Check OUTPOST_URL.',
        'Set OUTPOST_URL to the Outpost service origin or its valid API base path, then retry.',
      );
    }
    return true;
  }
  async function safe<T>(fn: () => Promise<T>, missing?: 'delivery'): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (
        err instanceof DestinationPreviewComplete ||
        err instanceof DestinationEgressError ||
        err instanceof DestinationConfigError ||
        err instanceof DestinationError ||
        err instanceof OutpostConfigError
      )
        throw err;
      const notFound = await serviceNotFound(err);
      throw new DestinationError(statusCode(err), notFound, notFound && missing === 'delivery');
    }
  }

  const ensureTenant = async (workspaceId: string): Promise<void> => {
    workspaceId = tenantId(workspaceId);
    const until = ensured.get(workspaceId);
    ensured.delete(workspaceId);
    if (!until || until <= Date.now()) await safe(() => sdk.tenants.upsert(workspaceId));
    ensured.set(workspaceId, until && until > Date.now() ? until : Date.now() + ENSURED_TTL);
    if (ensured.size > ENSURED_CAPACITY) ensured.delete(ensured.keys().next().value as string);
  };

  const publishDestinations = (workspaceId: string, fresh = false) =>
    publicationDestinations(
      destinationCacheKey(workspaceId),
      async () =>
        (await sdk.destinations.list(workspaceId)).map(
          (d): PublicationDestination => ({
            id: d.id,
            type: d.type,
            topics: d.topics,
            disabledAt: d.disabledAt,
            metadata: d.metadata,
            insecureWebhook: insecureWebhook(d),
          }),
        ),
      fresh,
    );

  const destinationTypes = async (signal?: AbortSignal): Promise<DestinationTypeView[]> =>
    safe(async () => {
      const restricted = !queueDestinationsAllowed();
      const schemas = await sdk.schemas.listDestinationTypes(
        signal ? { signal, retries: { strategy: 'none' } } : undefined,
      );
      registerSensitiveFields(
        schemas.flatMap((s) =>
          [...(s.configFields ?? []).filter((f) => f.sensitive), ...(s.credentialFields ?? [])].map(
            (f) => f.key,
          ),
        ),
      );
      return schemas
        .filter((s) => DestinationKind.safeParse(s.type).success)
        .filter(
          (s) =>
            !restricted || (BOUNDARY_DESTINATION_KINDS as readonly string[]).includes(s.type ?? ''),
        )
        .map((s) => ({
          type: DestinationKind.parse(s.type),
          label: s.label ?? s.type ?? '',
          configFields: (s.configFields ?? []).map((f) => ({
            key: f.key,
            // The vendor labels it a URL; it is host:port.
            label:
              s.type === 'rabbitmq' && f.key === 'server_url'
                ? 'Server host:port'
                : (f.label ?? f.key),
            type: f.type,
            required: f.required,
            sensitive: f.sensitive === true || f.key === 'custom_headers',
            ...(f.options ? { options: f.options } : {}),
          })),
          credentialFields: (s.credentialFields ?? []).map((f) => ({
            key: f.key,
            label: f.label ?? f.key,
            type: f.type,
            required: f.required,
            sensitive: true,
            ...(f.options ? { options: f.options } : {}),
          })),
        }));
    });
  const validateFields = async (
    type: string,
    config: Record<string, string> | undefined,
    credentials: Record<string, string> | undefined,
    partial: boolean,
  ) => {
    /*
     * Every refusal here is about what the caller sent, before the delivery
     * service has been asked anything: `DestinationConfigError` (USAGE), not
     * `DestinationError`, which says the service refused and maps to
     * CONNECTOR — "retry, or fix the credentials" for a misspelt field.
     */
    const fieldsHint =
      'list_destination_types names each type’s fields; see https://ocmgr.com/docs/events/operations.';
    const schema = (await destinationTypes()).find((s) => s.type === type);
    if (!schema)
      throw new DestinationConfigError(
        `"${type}" is not a destination type this delivery service offers.`,
        fieldsHint,
      );
    // The webhook provider introduced header merging and secret headers
    // together in v1.11. Earlier releases replace the supplied map.
    const mergesHeaders =
      type === 'webhook' && schema.credentialFields.some((f) => f.key === 'custom_headers');
    const credentialFields = supportedCredentials(schema);
    for (const [values, fields, what] of [
      [config, schema.configFields, 'config'],
      [credentials, credentialFields, 'credentials'],
    ] as const) {
      // Upstream's form metadata omits the webhook signing secret,
      // but its admin update API supports a supplied signing secret. Permit
      // that one write-only field on update; rotation controls stay internal.
      const unknown = Object.keys(values ?? {}).filter(
        (k) =>
          !fields.some((f) => f.key === k) &&
          !(partial && type === 'webhook' && fields === credentialFields && k === 'secret'),
      );
      if (unknown.length > 0)
        throw new DestinationConfigError(
          `A ${type} destination has no ${what} field ${unknown.map((k) => `"${k}"`).join(', ')}.`,
          fieldsHint,
        );
      const missing = fields.filter((f) => f.required && !values?.[f.key]);
      if (!partial && missing.length > 0)
        throw new DestinationConfigError(
          `A ${type} destination needs ${what} ${missing.map((f) => `"${f.key}"`).join(', ')}.`,
          fieldsHint,
        );
    }
    if (type === 'rabbitmq' && typeof config?.server_url === 'string') {
      // Outpost builds `amqp://user:pass@<server_url>`, so a scheme here
      // becomes the hostname and the broker is never reached.
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(config.server_url.trim()))
        throw new DestinationConfigError(
          'RabbitMQ server_url is host:port, without a scheme.',
          'Send the broker as host:port, e.g. rabbitmq.example:5672, and set tls for amqps; the delivery service adds amqp:// and the credentials itself.',
        );
      // Early feedback only, as for a webhook: under deny the broker
      // connection is a CONNECT tunnel through the egress proxy, which
      // checks it again on every connection.
      if (deliveryEgressDenied()) {
        let broker: URL | undefined;
        try {
          broker = new URL(`http://${config.server_url.trim()}`);
        } catch {
          broker = undefined;
        }
        if (broker === undefined || broker.username || broker.password || broker.pathname !== '/')
          throw new DestinationConfigError(
            'RabbitMQ server_url is host:port.',
            'Send the broker as host:port, e.g. rabbitmq.example:5672.',
          );
        await assertPublicDestination(broker, 'deny').catch(() => {
          throw new DestinationEgressError('address');
        });
      }
    }
    // Only the empty string clears the map; the service refuses whitespace.
    if (type === 'webhook' && config?.custom_headers) assertWebhookHeaders(config.custom_headers);
    if (type === 'webhook' && config?.url !== undefined) {
      const url = requireHttpsWebhook(config.url);
      if (url.username || url.password)
        throw new DestinationConfigError(
          'A webhook URL cannot contain a user name or password.',
          'Put credentials in custom_headers instead.',
        );
      // Early feedback only: the boundary re-checks every delivery and every
      // redirect hop when it is sent. This is a tenant path, so it names no
      // call site — a URL equal to the delivery service's own origin is
      // refused here like any other private address.
      if (deliveryEgressDenied())
        await assertPublicDestination(url, 'deny').catch(() => {
          throw new DestinationEgressError('address');
        });
    }
    return { mergesHeaders };
  };
  const attempts = async (
    workspaceId: string,
    options: Omit<AttemptQuery, 'since'> & {
      since?: Date | string | undefined;
      until?: Date;
      pageLimit?: number;
      eventIds?: string[];
      oldestFirst?: boolean;
    },
    requestOptions?: RequestOptions,
  ) => {
    workspaceId = tenantId(workspaceId);
    return safe(async () => {
      // Outpost refuses out-of-range limits. Keep our public twenty-row page
      // and validate internal callers too. Cursors
      // remain opaque; only the service can validate their encoding.
      const limit = z
        .number()
        .int()
        .min(1)
        .max(1000)
        .safeParse(options.pageLimit ?? 20);
      if (!limit.success)
        throw new DestinationConfigError(
          'Delivery attempt page size must be an integer between 1 and 1000.',
          'Omit the page size to use the default twenty attempts.',
        );
      const since =
        typeof options.since === 'string'
          ? microsecondBound(preciseIsoTimestamp(options.since), 'ceil')
          : options.since;
      // The SDK's date serializer drops microseconds. Override only this request's
      // inclusive lower bound, using the same transport and retry policy.
      let reader = sdk;
      if (typeof since === 'string' && since !== new Date(since).toISOString()) {
        const httpClient = sdkOptions.httpClient.clone().addHook('beforeRequest', (request) => {
          const url = new URL(request.url);
          url.searchParams.set('time[gte]', since);
          return new Request(url, request);
        });
        reader = new Outpost({ ...sdkOptions, httpClient });
      }
      const page = await reader.attempts.list(
        {
          tenantId: workspaceId,
          destinationId: options.destinationId,
          eventId: options.eventIds ?? options.eventId,
          status: options.status,
          // Callers read attempts[0] as the latest, so ask for that order explicitly.
          orderBy: 'time',
          dir: options.oldestFirst ? 'asc' : 'desc',
          ...(since
            ? {
                time: {
                  gte: new Date(since),
                  ...(options.until ? { lte: options.until } : {}),
                },
              }
            : {}),
          next: options.cursor,
          limit: limit.data,
        },
        requestOptions,
      );
      return {
        attempts: (page.models ?? []).filter((a) => a.tenantId === workspaceId).map(attemptView),
        ...(page.pagination?.next ? { nextCursor: page.pagination.next } : {}),
      };
    });
  };
  const view = async (
    workspaceId: string,
    d: Destination,
    stateOnly = false,
  ): Promise<DestinationView> => {
    // State changes need no schema or history reads. A failed optional read is
    // unknown, not zero failures. Fetch schema/history together within one budget.
    const [types, recent] = stateOnly
      ? [null, null]
      : await Promise.all([
          destinationRead((signal) => destinationTypes(signal)).catch(() => null),
          destinationRead((signal) =>
            attempts(
              workspaceId,
              { destinationId: d.id },
              {
                signal,
                retries: { strategy: 'none' },
              },
            ),
          ).catch(() => null),
        ]);
    const type = types?.find((s) => s.type === d.type);
    // Convert SDK camelCase keys back to the schema vocabulary. Only explicitly
    // non-sensitive config survives; credentials and provider summaries never do.
    const config: Record<string, string> = {};
    for (const f of type?.configFields ?? []) {
      const key = f.key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
      const value = (d.config as unknown as Record<string, unknown>)[key];
      if (!f.sensitive && typeof value === 'string') config[f.key] = value;
    }
    if (config.url) {
      const u = new URL(config.url);
      u.username = '';
      u.password = '';
      u.search = '';
      u.hash = '';
      config.url = u.toString();
    }
    let failures = 0;
    for (const a of recent?.attempts ?? []) {
      if (a.status !== 'failed') break;
      failures++;
    }
    return destinationPresentation({
      id: d.id,
      type: d.type,
      topics: d.topics === '*' || d.metadata?.[NATIVE_WILDCARD_KEY] === 'true' ? ['*'] : d.topics,
      disabledAt: d.disabledAt?.toISOString() ?? null,
      createdAt: d.createdAt.toISOString(),
      target: config.url ?? config.queue ?? config.topic ?? null,
      config,
      recentFailures: recent ? failures : null,
      lastAttemptStatus: recent?.attempts[0]?.status ?? null,
      deliveryDegraded: types === null || recent === null,
      archivedAt: d.metadata?.[ARCHIVED_KEY] ?? null,
    });
  };

  const agentDestination = (d: Pick<Destination, 'id' | 'metadata'>) =>
    d.id.startsWith('sub_') || d.metadata?.mcp_subscription === 'true';
  const requireOrdinary = (d: Destination) => {
    if (agentDestination(d))
      throw new DestinationConfigError(
        'Agent subscriptions are managed through events subscriptions.',
        'Cancel the subscription from Settings → Agents & connectors.',
      );
    return d;
  };
  async function publishRequest<T>(request: () => Promise<T>): Promise<T> {
    try {
      return await request();
    } catch (err) {
      throw new OutpostPublishError(new DestinationError(statusCode(err)).message, retryable(err));
    }
  }

  const client: EventsClient = {
    ensureTenant,
    async hasCommonRoomDestination(workspaceId) {
      workspaceId = tenantId(workspaceId);
      return publishRequest(async () => {
        await ensureTenant(workspaceId);
        const destinations = await publishDestinations(workspaceId);
        return destinations.some(
          (destination) =>
            !destination.disabledAt &&
            !destination.metadata?.[ARCHIVED_KEY] &&
            !agentDestination(destination) &&
            destination.metadata?.[NATIVE_WILDCARD_KEY] !== 'true' &&
            Array.isArray(destination.topics) &&
            COMMONROOM_TOPICS.some((topic) => destination.topics.includes(topic)),
        );
      });
    },
    async deleteMcpTenant(tenant) {
      if (!tenant.startsWith('mcp_')) throw new Error('Only principal tenants may be retired');
      try {
        await sdk.tenants.delete(tenant);
      } catch (error) {
        if (!(await serviceNotFound(error))) throw error;
      }
      ensured.delete(tenant);
    },
    async assertMcpDelivery() {
      if (!deliveryEgressDenied())
        throw new McpEventError(
          -32014,
          'MCP webhook subscriptions require the deny delivery egress proxy',
          {
            hint: 'Set OCMGR_EGRESS_PRIVATE=deny on the app and Outpost egress proxy; route Outpost HTTP_PROXY and HTTPS_PROXY through that proxy.',
          },
        );
    },
    async upsertMcpDestination(workspaceId, input) {
      workspaceId = tenantId(workspaceId);
      await client.assertMcpDelivery?.();
      if (!workspaceId.startsWith('mcp_'))
        throw new McpEventError(-32602, 'Agent destinations require a principal tenant');
      requireHttpsWebhook(input.url);
      await assertPublicDestination(input.url, 'deny');
      await ensureTenant(workspaceId);
      try {
        let current: Destination | undefined;
        try {
          current = await sdk.destinations.get(workspaceId, input.id);
        } catch (err) {
          if (!(await serviceNotFound(err))) throw err;
        }
        if (
          current &&
          (!agentDestination(current) || current.metadata?.mcp_principal !== input.principal)
        )
          throw new McpEventError(-32012, 'Subscription belongs to another principal');
        const previous =
          current?.type === MCP_DESTINATION_TYPE ? current.credentials.secret : undefined;
        const definition = {
          type: MCP_DESTINATION_TYPE,
          topics: [`mcp.${input.name}`],
          config: {
            url: input.url,
            customHeaders: JSON.stringify({ 'X-MCP-Subscription-Id': input.id }),
          },
          credentials: {
            secret: input.secret,
            ...(previous && previous !== input.secret
              ? {
                  previousSecret: previous,
                  previousSecretInvalidAt: new Date(Date.now() + 300_000),
                }
              : {}),
          },
          filter: input.filter,
          metadata: {
            mcp_subscription: 'true',
            mcp_principal: input.principal,
            mcp_event: input.name,
            mcp_expires_at: input.expiresAt.toISOString(),
          },
        };
        if (current) {
          await sdk.destinations.update(workspaceId, input.id, definition);
          if (current.disabledAt) await sdk.destinations.enable(workspaceId, input.id);
        } else await sdk.destinations.create(workspaceId, { id: input.id, ...definition });
      } catch (err) {
        if (err instanceof McpEventError) throw err;
        // Inspect only this fixed vendor condition; never expose a provider response.
        const body = String((err as { body?: unknown }).body ?? '');
        const status = statusCode(err) ?? 0;
        if (status >= 400 && status < 500 && /topic/i.test(body))
          throw new McpEventError(
            -32014,
            `The event delivery service is not configured with the mcp.${input.name} topic.`,
            {
              feature: 'topic',
              hint: 'Add it to Outpost’s TOPICS environment variable (OUTPOST_TOPICS is the full list) and restart Outpost.',
            },
          );
        if (statusCode(err) === 400 && /maximum number of destinations/i.test(body))
          throw new McpEventError(
            -32013,
            'Destination limit reached; self-host operators can raise MAX_DESTINATIONS_PER_TENANT.',
            { limit: 'subscriptions' },
          );
        throw new McpEventError(
          -32603,
          'Event delivery service could not save the subscription',
        ).because(err);
      }
    },
    async mcpDestinationIds(workspaceId) {
      try {
        return (await sdk.destinations.list(tenantId(workspaceId)))
          .filter(agentDestination)
          .map((d) => d.id);
      } catch (error) {
        if (await serviceNotFound(error)) return [];
        throw new McpEventError(
          -32603,
          'Event delivery service could not inspect subscriptions',
        ).because(error);
      }
    },
    async deleteMcpDestination(workspaceId, id) {
      workspaceId = tenantId(workspaceId);
      try {
        if (
          !id.startsWith('sub_') &&
          !agentDestination(await sdk.destinations.get(workspaceId, id))
        )
          throw new McpEventError(-32602, 'Invalid subscription id');
        await sdk.destinations.delete(workspaceId, id);
      } catch (err) {
        if (!(await serviceNotFound(err)))
          throw new McpEventError(
            -32603,
            'Event delivery service could not remove the subscription',
          ).because(err);
      }
    },
    async publish(input) {
      if (input.topic.startsWith('mcp.') && !input.workspaceId.startsWith('mcp_'))
        throw new OutpostPublishError('MCP events require a principal tenant', false);
      return (
        (await publishCurrent(client, input.workspaceId, async () => input, {
          freshDestinations: input.topic.startsWith('commonroom.'),
        })) ?? undefined
      );
    },
    async publishCurrent(workspaceId, read, options) {
      workspaceId = tenantId(workspaceId);
      const destinations = await publishRequest(async () => {
        await ensureTenant(workspaceId);
        // Check the same list used for wildcard updates. The cache retains only
        // a transport verdict, never URLs, headers or credential values.
        const list = await publishDestinations(workspaceId, options?.freshDestinations);
        const queuesAllowed = queueDestinationsAllowed();
        for (const d of list)
          if (d.disabledAt == null && outsideBoundary(d, queuesAllowed))
            await sdk.destinations.disable(workspaceId, d.id);
        // Outpost's * includes compatibility topics. Store the native catalogue and
        // refresh it before publishing so future native topics remain subscribed.
        if (!workspaceId.startsWith('mcp_') && !workspaceId.startsWith('signal_')) {
          for (const destination of list) {
            if (outsideBoundary(destination, queuesAllowed)) continue;
            if (
              destination.topics !== '*' &&
              destination.metadata?.[NATIVE_WILDCARD_KEY] !== 'true'
            )
              continue;
            if (
              Array.isArray(destination.topics) &&
              nativeTopics.every((topic) => destination.topics.includes(topic)) &&
              destination.topics.length === nativeTopics.length
            )
              continue;
            await sdk.destinations.update(
              workspaceId,
              destination.id,
              DestinationUpdate$inboundSchema.parse({
                type: destination.type,
                topics: nativeTopics,
                metadata: { ...destination.metadata, [NATIVE_WILDCARD_KEY]: 'true' },
              }),
            );
          }
        }
        return list;
      });
      const input = await read();
      if (!input) return null;
      // Targeted replay can retry an existing delivery even after disablement.
      // This refusal is final, so confirm it against a fresh list: another
      // process may have repaired the URL since this one was cached.
      const insecureTarget = (list: PublicationDestination[]) =>
        list.some((d) => d.id === input.destinationId && d.insecureWebhook);
      if (
        insecureTarget(destinations) &&
        insecureTarget(await publishRequest(() => publishDestinations(workspaceId, true)))
      )
        throw new OutpostPublishError('A webhook destination must use HTTPS.', false);
      if (
        tenantId(input.workspaceId) !== workspaceId ||
        (workspaceId.startsWith('signal_')
          ? !input.destinationId || !SIGNAL_TOPICS.some((t) => t === input.topic)
          : scopedTopics.some((t) => t === input.topic)) ||
        (input.topic.startsWith('mcp.') && !workspaceId.startsWith('mcp_'))
      )
        throw new OutpostPublishError('Event does not belong to this delivery tenant', false);
      const published = await publishRequest(() => publishStamped(sdk, { ...input, workspaceId }));
      if (input.replay && input.retryFailed && published.duplicate && input.destinationId) {
        // A duplicate publish and a replay of the retained pointer are separate writes.
        const current = await read();
        if (
          !current ||
          current.id !== input.id ||
          current.destinationId !== input.destinationId ||
          tenantId(current.workspaceId) !== workspaceId
        )
          return null;
        const destinationId = input.destinationId;
        await publishRequest(() => sdk.retry({ eventId: input.id, destinationId }));
      }
      return { destinationIds: published.destinationIds ?? [], duplicate: published.duplicate };
    },
    async destinationTypes() {
      return (await destinationTypes()).map((s) => ({
        ...s,
        credentialFields: supportedCredentials(s),
      }));
    },
    async attemptMetrics(workspaceId, windowDays, now) {
      workspaceId = tenantId(workspaceId);
      return safe(() =>
        attemptMetricsCache.read(
          destinationCacheKey(workspaceId),
          // A new UTC day needs new chart buckets even within the TTL.
          `${windowDays}:${now.toISOString().slice(0, 10)}`,
          (signal) =>
            sdk.metrics.getAttemptMetrics(
              {
                // This client uses the admin API key, so scope metrics explicitly.
                filtersTenantId: workspaceId,
                time: { start: new Date(now.getTime() - windowDays * 86_400_000), end: now },
                granularity: '1d',
                measures: ['count'],
                dimensions: ['destination_id', 'status', 'code'],
              },
              { signal, retries: { strategy: 'none' } },
            ),
          options.now,
        ),
      );
    },
    async lastDeliveredAt(workspaceId, destinationId) {
      workspaceId = tenantId(workspaceId);
      return safe(() =>
        lastDeliveredCache.read(
          destinationCacheKey(workspaceId),
          destinationId,
          async (signal) => {
            const page = await attempts(
              workspaceId,
              { destinationId, status: 'success', pageLimit: 1 },
              {
                signal,
                retries: { strategy: 'none' },
              },
            );
            const last = page.attempts[0];
            if (!last) return null;
            if (
              last.destinationId !== destinationId ||
              last.status !== 'success' ||
              !last.time ||
              !Number.isFinite(Date.parse(last.time))
            )
              throw new DestinationError();
            return new Date(last.time).toISOString();
          },
          options.now,
        ),
      );
    },
    async disabledDestinations(workspaceId) {
      workspaceId = tenantId(workspaceId);
      return safe(async () => {
        let rows: Destination[];
        try {
          rows = await sdk.destinations.list(workspaceId);
        } catch (error) {
          if (await serviceNotFound(error)) return [];
          throw error;
        }
        return rows
          .filter((d) => d.disabledAt && !agentDestination(d) && !d.metadata?.[ARCHIVED_KEY])
          .map((d) => ({
            id: d.id,
            type: d.type,
            topics:
              d.topics === '*' || d.metadata?.[NATIVE_WILDCARD_KEY] === 'true' ? ['*'] : d.topics,
            disabledAt: d.disabledAt?.toISOString() ?? null,
            createdAt: d.createdAt.toISOString(),
            target: null,
            config: {},
            recentFailures: 0,
            lastAttemptStatus: null,
          }));
      });
    },
    async destinations(workspaceId) {
      workspaceId = tenantId(workspaceId);
      return safe(async () => {
        await ensureTenant(workspaceId);
        return Promise.all(
          (await sdk.destinations.list(workspaceId))
            .filter((d) => !agentDestination(d))
            .map((d) => view(workspaceId, d)),
        );
      });
    },
    async destination(workspaceId, id, options) {
      workspaceId = tenantId(workspaceId);
      return safe(async () =>
        view(
          workspaceId,
          requireOrdinary(await sdk.destinations.get(workspaceId, id)),
          options?.stateOnly,
        ),
      );
    },
    async createDestination(workspaceId, raw) {
      workspaceId = tenantId(workspaceId);
      const input = DestinationCreateInput.parse(raw);
      assertBoundaryKind(input.type);
      return safe(async () => {
        await validateFields(input.type, input.config, input.credentials, false);
        const request = DestinationCreate$inboundSchema.parse({
          ...input,
          ...(workspaceId.startsWith('signal_')
            ? { topics: [...SIGNAL_TOPICS] }
            : input.topics === '*'
              ? { topics: nativeTopics, metadata: { [NATIVE_WILDCARD_KEY]: 'true' } }
              : {}),
        });
        beforeDestinationWrite();
        await ensureTenant(workspaceId);
        const d = await sdk.destinations.create(workspaceId, request);
        const signingSecret = d.type === 'webhook' ? d.credentials.secret : undefined;
        return {
          destination: await view(workspaceId, d),
          ...(signingSecret ? { signingSecret } : {}),
        };
      });
    },
    async updateDestination(workspaceId, id, raw) {
      workspaceId = tenantId(workspaceId);
      const patch = DestinationPatch.parse(raw);
      if (patch.filters !== undefined)
        throw new DestinationConfigError(
          'filters is supported only for Claude routine destinations.',
          'Remove filters from this request.',
        );
      if (patch.topics?.length === 0)
        throw new DestinationConfigError(
          'Choose at least one topic for this destination type.',
          'Only Claude routines support sending by hand without automatic events.',
        );
      return safe(async () => {
        const current = requireOrdinary(await sdk.destinations.get(workspaceId, id));
        assertBoundaryKind(current.type);
        if (current.type === 'webhook' && patch.config?.url === undefined)
          requireHttpsWebhook(current.config.url);
        const { mergesHeaders } = await validateFields(
          current.type,
          patch.config,
          patch.credentials,
          true,
        );
        if (
          mergesHeaders &&
          current.type === 'webhook' &&
          current.config.customHeaders &&
          patch.config?.custom_headers !== undefined
        ) {
          // Datum replaces a supplied map. Outpost v1.11 keeps omitted names
          // unless explicitly cleared, including credentials on an old URL.
          const saved = webhookHeaders(current.config.customHeaders);
          // Outpost treats only the empty string as a clear. Whitespace is invalid JSON.
          const replacement =
            patch.config.custom_headers === '' ? {} : webhookHeaders(patch.config.custom_headers);
          patch.config.custom_headers = JSON.stringify({
            ...Object.fromEntries(Object.keys(saved).map((name) => [name, null])),
            ...replacement,
          });
        }
        const request = DestinationUpdate$inboundSchema.parse({
          type: current.type,
          ...patch,
          ...(patch.topics === undefined
            ? {}
            : {
                topics: patch.topics === '*' ? nativeTopics : patch.topics,
                metadata: {
                  ...current.metadata,
                  [NATIVE_WILDCARD_KEY]: patch.topics === '*' ? 'true' : 'false',
                },
              }),
        });
        beforeDestinationWrite();
        const d = await sdk.destinations.update(workspaceId, id, request);
        return view(workspaceId, d);
      });
    },
    async deleteDestination(workspaceId, id) {
      workspaceId = tenantId(workspaceId);
      // Archive by disabling: preserve the destination and its delivery history.
      // The marker in its metadata is what tells an archived destination apart
      // from one that is only switched off; enabling clears it.
      return safe(async () => {
        const current = requireOrdinary(await sdk.destinations.get(workspaceId, id));
        if (current.metadata?.[ARCHIVED_KEY]) return { success: true };
        beforeDestinationWrite();
        await sdk.destinations.disable(workspaceId, id);
        await sdk.destinations.update(
          workspaceId,
          id,
          DestinationUpdate$inboundSchema.parse({
            type: current.type,
            metadata: { ...current.metadata, [ARCHIVED_KEY]: new Date().toISOString() },
          }),
        );
        return { success: true };
      });
    },
    async setDestinationFence(workspaceId, id, decidedAt, ownedFences = []) {
      workspaceId = tenantId(workspaceId);
      const owned = new Set(ownedFences);
      await safe(async () => {
        const current = requireOrdinary(await sdk.destinations.get(workspaceId, id));
        beforeDestinationWrite();
        await sdk.destinations.update(
          workspaceId,
          id,
          DestinationUpdate$inboundSchema.parse({
            type: current.type,
            filter:
              decidedAt === null
                ? withoutSkipFence(current.filter, owned)
                : skipFilter(decidedAt, current.filter, owned),
          }),
        );
      });
    },
    async assertDestinationEnableable(workspaceId, id) {
      workspaceId = tenantId(workspaceId);
      await safe(async () =>
        assertEnableable(requireOrdinary(await sdk.destinations.get(workspaceId, id))),
      );
    },
    async setDestinationEnabled(workspaceId, id, enabled) {
      workspaceId = tenantId(workspaceId);
      return safe(async () => {
        const current = requireOrdinary(await sdk.destinations.get(workspaceId, id));
        // Disabling is always allowed: it is how an operator stops a queue
        // destination the boundary does not cover. Enabling one is not.
        if (enabled) assertEnableable(current);
        beforeDestinationWrite();
        // Enabling an archived destination brings it back as a live one.
        if (enabled && current.metadata?.[ARCHIVED_KEY])
          await sdk.destinations.update(
            workspaceId,
            id,
            DestinationUpdate$inboundSchema.parse({
              type: current.type,
              metadata: { ...current.metadata, [ARCHIVED_KEY]: null },
            }),
          );
        return view(
          workspaceId,
          await (enabled
            ? sdk.destinations.enable(workspaceId, id)
            : sdk.destinations.disable(workspaceId, id)),
          true,
        );
      });
    },
    attempts,
    async attempt(workspaceId, id, _options) {
      workspaceId = tenantId(workspaceId);
      // Global tenant-filtered endpoints retain history even if an operator
      // deleted a destination upstream; 1.6 destination-path endpoints do not.
      // Response bodies may echo credentials or erased personal data. Only the
      // response code is exposed, even when a caller asks for response detail.
      return safe(async () => {
        const a = await sdk.attempts.get(id, workspaceId);
        if (a.tenantId !== workspaceId) throw new DestinationError(404, true);
        return attemptView(a);
      });
    },
    async retry(workspaceId, eventId, destinationId, beforeRetry) {
      workspaceId = tenantId(workspaceId);
      await safe(async () => {
        const current = requireOrdinary(await sdk.destinations.get(workspaceId, destinationId));
        assertBoundaryKind(current.type);
        if (current.type === 'webhook') requireHttpsWebhook(current.config.url);
      });
      const event = await safe(() => sdk.events.get(eventId, workspaceId), 'delivery');
      if (event.tenantId !== workspaceId) throw new DestinationError(404, true);
      // A refusal here is a local erasure or publication error, outside SDK error mapping.
      await beforeRetry?.();
      beforeDestinationWrite();
      await safe(() => sdk.retry({ eventId, destinationId }), 'delivery');
      return { success: true };
    },
    async rotateWebhookSecret(workspaceId, id) {
      workspaceId = tenantId(workspaceId);
      return safe(async () => {
        const current = requireOrdinary(await sdk.destinations.get(workspaceId, id));
        // Ours, not the service's: a queue destination has no signing secret,
        // and saying the service refused (CONNECTOR, "retry") is wrong twice.
        if (current.type !== 'webhook')
          throw new DestinationConfigError(
            `Only a webhook destination has a signing secret to rotate; this one is ${current.type}.`,
            'Rotate a queue destination’s credentials with update_destination; see https://ocmgr.com/docs/events/operations.',
          );
        beforeDestinationWrite();
        const d = await sdk.destinations.update(workspaceId, id, {
          type: 'webhook',
          credentials: { rotateSecret: true, previousSecretInvalidAt: new Date() },
        });
        if (d.type !== 'webhook' || !d.credentials.secret) throw new DestinationError();
        return { signingSecret: d.credentials.secret };
      });
    },
    async portalUrl(workspaceId: string, theme?: 'light' | 'dark'): Promise<string> {
      workspaceId = tenantId(workspaceId);
      if (deliveryEgressDenied()) throw new DestinationEgressError('portal');
      beforeDestinationWrite();
      await ensureTenant(workspaceId);
      // Remove abandoned agent destinations in the workspace tenant.
      // Never edit customer destinations, including wildcard subscriptions.
      for (const id of (await client.mcpDestinationIds?.(workspaceId)) ?? [])
        await client.deleteMcpDestination?.(workspaceId, id);
      const redirect = await safe(() => sdk.tenants.getPortalUrl(workspaceId, theme));
      if (!redirect.redirectUrl) throw new DestinationError();
      return redirect.redirectUrl;
    },
    async health(signal, onFailure) {
      try {
        await sdk.health.check(signal ? { signal, retries: { strategy: 'none' } } : undefined);
        return { ok: true };
      } catch (err) {
        onFailure?.(errorClasses(err));
        return { ok: false, detail: new DestinationError(statusCode(err)).message };
      }
    },
    async boundary(workspaceId, { disable, queuesAllowed = queueDestinationsAllowed() }) {
      workspaceId = tenantId(workspaceId);
      let list: Destination[];
      try {
        list = await sdk.destinations.list(workspaceId);
      } catch (err) {
        // No tenant: nothing was ever delivered for this workspace, and asking
        // must not create one. Only the delivery service's own JSON "not
        // found" says so; the SDK reads any other 404 (a proxy's page, a
        // wrong path prefix) as an unexpected response, which is a failure
        // rather than an answer.
        if (await serviceNotFound(err)) return { tenant: false, uncovered: [] };
        throw new DestinationError(statusCode(err));
      }
      const uncovered = list
        .filter(
          (d) =>
            d.disabledAt == null &&
            outsideBoundary({ type: d.type, insecureWebhook: insecureWebhook(d) }, queuesAllowed),
        )
        .map((d) => ({ id: d.id, type: d.type }));
      if (disable) {
        for (const d of uncovered) await safe(() => sdk.destinations.disable(workspaceId, d.id));
      }
      return { tenant: true, uncovered };
    },
  };
  return new Proxy(client, {
    get(target, key, receiver) {
      const method: unknown = Reflect.get(target, key, receiver);
      if (typeof method !== 'function') return method;
      return async (...args: unknown[]) => {
        assertOutpostEgress(config.url);
        return Reflect.apply(method, target, args);
      };
    },
  });
}

/**
 * The topics Outpost must be configured with, as its `TOPICS` variable wants
 * them: comma-separated, in catalogue order.
 *
 * Exported because the compose file and `https://ocmgr.com/docs/events/operations` both quote it, and a
 * list typed out twice is a list that disagrees with itself. `events.test.ts`
 * asserts the compose file's value is this string.
 */
export const OUTPOST_TOPICS = [...TOPICS, ...MCP_TOPICS, ...scopedTopics].join(',');
