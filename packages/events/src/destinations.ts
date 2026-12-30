import { expectedFields } from '@ocmgr/core';
/** Public destination contracts. Configuration uses the provider schema's field names. */
import { z } from 'zod';
import { TOPICS } from './catalogue.js';
import { RoutineFilters } from './claude-routine.js';

export const DestinationKind = z.enum([
  'claude_routine',
  'chatgpt_workspace_agent',
  'n8n',
  'zapier',
  'discourse_workflows',
  'webhook',
  'aws_sqs',
  'rabbitmq',
  'gcp_pubsub',
  'kafka',
  'aws_kinesis',
  'azure_servicebus',
  'hookdeck',
  'aws_s3',
  'aws_eventbridge',
  'cloudflare_queues',
]);
/**
 * The transports the delivery egress boundary covers, and so the only ones
 * offered while private-network egress is denied.
 *
 * `webhook` is sent through the boundary's filtering proxy on every hop,
 * redirects included. `claude_routine` uses @ocmgr/egress with pinned public DNS and redirects refused. `hookdeck` posts only to fixed public endpoints, through
 * the same proxy. `rabbitmq` opens its broker connection as a CONNECT tunnel
 * through the same proxy (Outpost's DESTINATIONS_PROXY_URL), which refuses a
 * private broker exactly as it refuses a private webhook. Every other
 * transport — Kafka (not yet reviewed through the proxy), Service Bus, the
 * cloud queue and storage SDKs (SQS, Kinesis, Pub/Sub, S3, EventBridge,
 * Cloudflare Queues) with their custom endpoints — opens its own connections,
 * which an HTTP proxy cannot see, so under deny it is neither created,
 * re-enabled nor retried.
 */
export const BOUNDARY_DESTINATION_KINDS: readonly z.infer<typeof DestinationKind>[] = [
  'claude_routine',
  'chatgpt_workspace_agent',
  'n8n',
  'zapier',
  'discourse_workflows',
  'webhook',
  'hookdeck',
  'rabbitmq',
];
export const DestinationTopics = z.union([
  z.literal('*'),
  z.array(z.enum(TOPICS as [string, ...string[]])),
]);
export const DestinationId = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9_-]+$/)
  .describe('Opaque destination ID returned by list_destinations; scoped to this workspace.');
/** Attempt identifiers belong to the delivery log, independently of destination IDs. */
export const AttemptId = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9_-]+$/)
  .describe('Opaque delivery attempt ID returned by list_delivery_attempts; not a destination ID.');
const DestinationFields = z.strictObject({
  filters: RoutineFilters.optional().describe(
    'Claude routine filters keyed by native topic; same source, activity_type, segment_id and tag_id arguments as MCP events.',
  ),
  type: DestinationKind.describe(
    'Delivery transport; list_destination_types gives supported types and their fields.',
  ),
  topics: DestinationTopics.describe(
    'Subscribed catalogue topics, or * for all current and future native Datum topics. Common Room topics require explicit subscription. Use [] to turn off event triggers for a Claude routine or an existing automation. New automations need at least one topic.',
  ),
  config: z
    .record(z.string(), z.union([z.string(), z.record(z.string(), z.string())]))
    .superRefine((config, ctx) => {
      for (const [key, value] of Object.entries(config))
        if (typeof value !== 'string' && key !== 'custom_headers')
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: 'Only custom_headers accepts an object; this setting must be a string.',
          });
    })
    .transform((config) =>
      Object.fromEntries(
        Object.entries(config).map(([key, value]) => [
          key,
          typeof value === 'string' ? value : JSON.stringify(value),
        ]),
      ),
    )
    .describe(
      'Transport settings. custom_headers accepts a string-to-string JSON object or a JSON-encoded string. Sensitive values are write-only.',
    ),
  credentials: z
    .record(z.string(), z.string())
    .optional()
    .describe(
      'Write-only credentialFields from list_destination_types. Never returned by reads or recorded in audit history.',
    ),
});
export const DestinationCreateInput = DestinationFields.refine(
  (input) => input.type === 'claude_routine' || input.topics.length > 0,
  { path: ['topics'], message: 'Choose at least one topic for this destination type.' },
).refine(
  (input) =>
    ['claude_routine', 'chatgpt_workspace_agent', 'n8n', 'zapier', 'discourse_workflows'].includes(
      input.type,
    ) || input.filters === undefined,
  {
    path: ['filters'],
    message: 'filters is supported only for automation destinations.',
  },
);
// Updates resolve the destination type before applying its topic requirements.
const DestinationPatchFields = DestinationFields.omit({ type: true }).partial();
export const DestinationPatch = DestinationPatchFields.extend({
  expected: expectedFields(
    { ...DestinationPatchFields.shape, topics: DestinationTopics.or(z.tuple([z.literal('*')])) },
    'topics',
    'filters',
    'config',
  ),
});
export const DestinationField = z.object({
  key: z.string().describe('Exact key to use in config or credentials.'),
  label: z.string().describe('Human-readable field label.'),
  type: z
    .enum(['text', 'checkbox', 'key_value_map', 'select'])
    .describe('Input control used for this field.'),
  required: z.boolean().describe('Whether creating this destination requires a value.'),
  sensitive: z.boolean().describe('Whether this field must be withheld from reads and logs.'),
  options: z
    .array(
      z.object({
        label: z.string().describe('Human-readable option label.'),
        value: z.string().describe('Exact value to submit for this option.'),
      }),
    )
    .optional()
    .describe('Allowed label/value choices for a select field.'),
});
export const DestinationTypeView = z.object({
  type: DestinationKind.describe('Delivery transport identifier.'),
  label: z.string().describe('Human-readable transport label.'),
  configFields: z
    .array(DestinationField)
    .describe('Supported transport settings; sensitive fields are write-only.'),
  credentialFields: z
    .array(DestinationField)
    .describe('Supported credentials; all values are write-only.'),
});
export const HeldChoice = z.enum(['deliver', 'skip']);
export const EnableDestinationInput = z.strictObject({
  id: DestinationId,
  held: HeldChoice.optional().describe(
    'Deliver or skip held events. Required when the held candidate count is positive. Skip: events created while it was disabled are never delivered to it. A retry of an earlier event, already scheduled before you disabled it, may still complete.',
  ),
});
export const HeldSummary = z.object({
  count: z
    .number()
    .int()
    .nonnegative()
    .describe(
      'Upper bound on held events; previously attempted deliveries are excluded before sending.',
    ),
  oldestAt: z.string().nullable().describe('Oldest candidate recording time, or null when empty.'),
  keepHours: z
    .literal(72)
    .describe('Held delivery eligibility in hours; older events are not sent automatically.'),
});
export const DestinationViewSchema = z.object({
  deliveryDegraded: z
    .boolean()
    .optional()
    .describe(
      'True when optional delivery-service reads failed, timed out, or were omitted for a state change. Unknown attempt fields are null; unavailable statistics are null. State changes omit configuration details (config is empty and target is null). Read the destination again to refresh them.',
    ),
  held: HeldSummary.nullable()
    .optional()
    .describe(
      'Held candidates while a webhook or queue destination is off; null while enabled or unsupported.',
    ),
  name: z
    .string()
    .optional()
    .describe('Target host, or the safe target label when it is not a URL.'),
  status: z
    .enum(['active', 'failing', 'off', 'archived'])
    .optional()
    .describe('Destination status based on configuration and delivery health.'),
  deliveryState: z
    .enum(['Delivering', 'Awaiting events', 'Failing', 'Off', 'Archived'])
    .optional()
    .describe(
      'Human-readable delivery state, distinguishing active delivery from awaiting events.',
    ),
  id: z.string().describe('Opaque destination ID within this workspace.'),
  filters: RoutineFilters.optional().describe('Per-topic filters for a Claude routine.'),
  type: z.string().describe('Delivery transport identifier.'),
  topics: z
    .array(z.string())
    .describe(
      'Subscribed event topic names; ["*"] means all native Datum topics, excluding Common Room compatibility topics.',
    ),
  disabledAt: z
    .string()
    .nullable()
    .describe('ISO timestamp when delivery was disabled; null while enabled.'),
  archivedAt: z
    .string()
    .nullable()
    .optional()
    .describe(
      'ISO timestamp when the destination was archived; null or absent while live. Enabling it again clears this.',
    ),
  createdAt: z.string().nullable().describe('ISO creation timestamp, or null when unavailable.'),
  target: z
    .string()
    .nullable()
    .describe(
      'Safe target label or address. Never its signing secret, credentials, query string or fragment.',
    ),
  config: z
    .record(z.string(), z.string())
    .describe(
      'Non-sensitive transport settings only; credentials and sensitive configuration are withheld.',
    ),
  lastDeliveredAt: z.string().nullable().optional().describe('Last successful routine delivery.'),
  failureReason: z.string().nullable().optional().describe('Safe reason and recovery advice.'),
  recentFailures: z
    .number()
    .int()
    .nullable()
    .describe(
      'Consecutive failed attempts in the most recent page of up to twenty attempts; null when history is unavailable or omitted for a state change.',
    ),
  lastAttemptStatus: z
    .enum(['success', 'failed'])
    .nullable()
    .describe(
      'Most recent attempt status, or null when no attempt exists or history is unavailable or omitted.',
    ),
});
export const DestinationCreated = z.object({
  destination: DestinationViewSchema.describe(
    'The created destination, with sensitive settings withheld.',
  ),
  signingSecret: z
    .string()
    .optional()
    .describe(
      'Webhook signing secret shown only once on creation. Store it privately; later reads never return it.',
    ),
});
export const AttemptQuery = z.strictObject({
  since: z.iso
    .datetime({ offset: true })
    .optional()
    .describe('Attempts at or after this ISO instant, inclusive.'),
  destinationId: DestinationId.optional().describe('Filter by a destination ID in this workspace.'),
  eventId: z.string().min(1).max(250).optional().describe('Filter by the published event ID.'),
  status: z
    .enum(['success', 'failed'])
    .optional()
    .describe('Filter to successful or failed delivery attempts.'),
  cursor: z
    .string()
    .max(2000)
    .optional()
    .describe('Opaque nextCursor returned by the previous page; omit for the first page.'),
});
export const AttemptView = z.object({
  originalEventId: z
    .uuid()
    .optional()
    .describe(
      'Native event id resolvable through the event context route, including for Common Room deliveries.',
    ),
  topic: z
    .string()
    .nullable()
    .describe('Topic from the workspace event log; null when the event is no longer available.'),
  deliveryStatus: z
    .enum(['pending', 'sending', 'success', 'failed', 'skipped', 'held'])
    .optional()
    .describe('Durable routine delivery state.'),
  reason: z.string().nullable().optional().describe('Safe failure reason and recovery advice.'),
  nextAttemptAt: z.string().nullable().optional().describe('Earliest automatic retry time.'),
  sessionUrl: z
    .string()
    .url()
    .optional()
    .describe(
      'Validated Claude session link from the delivery response; no other response data is exposed.',
    ),
  id: z.string().describe('Opaque delivery attempt ID; use get_delivery_attempt to inspect it.'),
  eventId: z.string().describe('Published event ID this attempt delivered.'),
  destinationId: z.string().describe('Destination ID this attempt targeted.'),
  status: z.enum(['success', 'failed']).describe('Whether the attempt succeeded or failed.'),
  time: z.string().nullable().describe('ISO attempt timestamp, or null when unavailable.'),
  code: z
    .string()
    .nullable()
    .describe('Safe response/status code only; never response headers or body.'),
  attemptNumber: z
    .number()
    .nullable()
    .describe('Attempt sequence number, or null when unavailable.'),
  manual: z.boolean().describe('Whether an administrator requested this retry.'),
  memberId: z
    .string()
    .optional()
    .describe(
      'A member sent by hand with send_member_to_agent. Such an attempt is never retried from the log; send the member again instead.',
    ),
  organisationId: z
    .string()
    .optional()
    .describe(
      'An organisation sent by hand with send_organisation_to_agent. Such an attempt is never retried from the log; send the organisation again instead.',
    ),
});
export const AttemptPage = z.object({
  attempts: z
    .array(AttemptView)
    .describe('Up to twenty delivery attempts, scoped to this workspace.'),
  nextCursor: z
    .string()
    .optional()
    .describe('Opaque cursor for the next page; absent on the last page.'),
});
export type DestinationView = z.infer<typeof DestinationViewSchema>;
export type DestinationTypeView = z.infer<typeof DestinationTypeView>;
export type AttemptView = z.infer<typeof AttemptView>;
export type AttemptQuery = z.infer<typeof AttemptQuery>;

/**
 * Never expose SDK errors: their messages include request/response bodies and credentials.
 *
 * `notFound` is the delivery service's own answer that the destination, event
 * or attempt a caller named does not exist in this workspace:
 * the SDK's typed `NotFoundError`, or our own tenant check. A bare 404 is not
 * that — a proxy's page or an `OUTPOST_URL` with the wrong path prefix 404s
 * every call — and stays a service failure whose hint says where to look.
 */
export class DestinationError extends Error {
  readonly hint: string;
  constructor(
    readonly statusCode?: number,
    readonly notFound = false,
    missingDelivery = false,
  ) {
    super(
      missingDelivery
        ? 'This destination has no accepted delivery for that event.'
        : notFound
          ? 'No such destination, event or delivery attempt in this workspace.'
          : statusCode
            ? `Event delivery service refused the request (${statusCode}).`
            : 'Event delivery service could not complete the request.',
    );
    this.hint = missingDelivery
      ? 'Use list_delivery_attempts to find a retryable delivery. publish_events can send unpublished events; adding a destination does not deliver older, already-published events to it.'
      : notFound
        ? 'Find routines with list_destinations, agent subscriptions with list_event_subscriptions, events with list_events, or attempts with list_delivery_attempts.'
        : statusCode === 404
          ? 'The delivery service answered 404 without saying what was missing, which is what a wrong path in the delivery service URL setting, or a proxy in front of it, looks like. Check that setting with `ocmgr doctor`, then retry. See https://ocmgr.com/docs/events/destinations.'
          : 'Check the destination settings and delivery service, then retry. See https://ocmgr.com/docs/events/destinations.';
    this.name = 'DestinationError';
  }
}

/**
 * A destination this instance will not deliver to while private-network egress
 * is denied. Customer-facing on every surface, so it names the capability and
 * never the engine behind it (`packages/mcp/test/language.test.ts`).
 */
/**
 * A destination setting that can never work, refused before the delivery
 * service sees it. RabbitMQ's `server_url` is `host:port` —
 * Outpost prepends `amqp://user:pass@` to it — so a value with a scheme turns
 * the scheme into the hostname and every delivery fails as `dns_error`.
 */
export class DestinationConfigError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
    this.name = 'DestinationConfigError';
  }
}

export class DestinationEgressError extends Error {
  readonly hint: string;
  constructor(readonly reason: 'type' | 'address' | 'portal') {
    super(
      reason === 'type'
        ? 'While private-network egress is denied, this instance delivers to webhook, Claude routine, Hookdeck and RabbitMQ destinations only.'
        : reason === 'address'
          ? 'The webhook URL or RabbitMQ broker resolves to a private, loopback or unresolvable address, which this instance does not deliver to.'
          : 'The destination portal is unavailable while private-network egress is denied.',
    );
    this.hint =
      reason === 'type'
        ? 'Queue transports open their own network connections, which the delivery boundary cannot inspect. Use a webhook or RabbitMQ destination, or disable this one. See https://ocmgr.com/docs/events/destinations.'
        : reason === 'address'
          ? 'Use a publicly reachable endpoint or broker. Every delivery, and every redirect it follows, is checked again when it is sent. See https://ocmgr.com/docs/events/destinations.'
          : 'The portal can create queue destinations the delivery boundary does not cover. Use the destination commands, the destination API or Destinations.';
    this.name = 'DestinationEgressError';
  }
}

/** Headers and credentials are write-only, including in dry-run output. */
export function destinationPreview(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(destinationPreview);
  if (input === null || typeof input !== 'object') return input;
  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => [
      key,
      ['config', 'credentials', 'signingSecret'].includes(key)
        ? '[REDACTED]'
        : destinationPreview(value),
    ]),
  );
}

/** A caller that already knows wins over the process environment. */
export function isHostedDelivery(
  hosted: boolean | undefined = undefined,
  env: Partial<Pick<NodeJS.ProcessEnv, 'OCMGR_HOSTED'>> = process.env,
): boolean {
  return hosted === true || env.OCMGR_HOSTED === '1';
}

/** The same precedence as the destination cards: archive/off override old attempts. */
export function destinationPresentation<T extends DestinationView>(destination: T): T {
  const status = destination.archivedAt
    ? 'archived'
    : destination.disabledAt
      ? 'off'
      : (destination.recentFailures ?? 0) > 0 || destination.lastAttemptStatus === 'failed'
        ? 'failing'
        : 'active';
  let name = destination.target ?? destination.id;
  try {
    name = new URL(name).host || name;
  } catch {
    /* Non-URL queue labels are already safe. */
  }
  const deliveryState =
    status === 'archived'
      ? 'Archived'
      : status === 'off'
        ? 'Off'
        : status === 'failing'
          ? 'Failing'
          : destination.lastAttemptStatus === 'success' || destination.lastDeliveredAt
            ? 'Delivering'
            : 'Awaiting events';
  return {
    ...destination,
    held: destination.disabledAt ? (destination.held ?? null) : null,
    name,
    status,
    deliveryState,
  };
}
