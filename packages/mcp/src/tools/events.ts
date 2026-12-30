import { RequestRefusedError } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  AttemptId,
  AttemptPage,
  AttemptQuery,
  AttemptView,
  AUTOMATION_TYPES,
  auditedEventsClient,
  createRoutine,
  DestinationConfigError,
  DestinationCreated,
  DestinationCreateInput,
  DestinationId,
  DestinationPatch,
  DestinationTypeView,
  DestinationViewSchema,
  destinationStateClient,
  destinationsWithStats,
  destinationWithHeld,
  EnableDestinationInput,
  enableRoutine,
  heldAttempt,
  heldAttempts,
  heldOriginalId,
  isAutomation,
  isHostedDelivery,
  isRoutine,
  isRoutineAttempt,
  listOutbox,
  listRoutineDestinations,
  OutboxPage,
  OutboxQuery,
  queueDestinationsAllowed,
  ROUTINE_TYPE,
  RoutineSelection,
  retryHeldDelivery,
  retryRoutine,
  routineAttempt,
  routineAttempts,
  routineDestination,
  routineVolume,
  setDestinationHeld,
  testRoutine,
  triggerCounts,
  updateRoutine,
} from '@ocmgr/events';
import { inArray, sql } from 'drizzle-orm';
import { TOOL_PRIVACY } from '../tool-privacy.js';

/**
 * The ocmgr tool set: what an agent can do with a community's identity
 * graph, and what it deliberately cannot.
 *
 * A tool here is data — name, description, input and output schema,
 * annotations, the engine call, and the CLI command that covers the same
 * ground. `server.ts` turns the list into an MCP server; `parity.ts` turns the
 * same list into the matrix CI checks. Adding a tool without a CLI command
 * fails that test on purpose (ADR 0019).
 *
 * Three rules the descriptions and the shapes enforce:
 *
 * 1. **Data minimisation by default.** Search returns no addresses; `get_member`
 *    needs `fields` before it returns any; the review queue masks them
 *    everywhere by default. Small default projections keep personal data out
 *    of calls that did not ask for it.
 * 2. **Writes preserve history.** A merge is a link, `not_same` is an
 *    assertion, and a fragment is an observation. Permanent member erasure
 *    and provider email clears are explicit exceptions with `destructiveHint`.
 * 3. **Writes are gated.** Hosted calls need a write scope (ADR 0009); local
 *    stdio needs `OCMGR_MCP_WRITE=1`. Compact/full stdio keeps disabled tools
 *    listed, with the reason in the error, so an agent can tell "not permitted
 *    here" from "does not exist".
 */

import {
  checkMemberToAgent,
  checkMemberToSubscription,
  checkOrganisationToAgent,
  checkOrganisationToSubscription,
  IdempotencyEventId,
  IdempotencyKey,
  IdempotencyResult,
  operationsAccess,
  resolveMemberIds,
  sendMemberToAgent,
  sendOrganisationToAgent,
} from '@ocmgr/engine';
import {
  assertEventRetryable,
  CATALOGUE,
  eventBacklog,
  eventsDeliverySince,
  eventsIncludePersonalData,
  isMcpSubscription,
  listEvents,
  mcpTenantId,
  OutpostNotConfiguredError,
  publishRecordedEvents,
  recordEventsDeliverySince,
  SPEC_VERSION,
} from '@ocmgr/events';
import { z } from 'zod';

import { ToolAccessError, type ToolContext } from '../context.js';
import { deliveryAttempts } from '../delivery-attempts.js';

import {
  CreateDestinationsPortalInput,
  CreateDestinationsPortalOutput,
  ListDestinationsInput,
  ListDestinationsOutput,
  ListEventsInput,
  ListEventsOutput,
  ListEventTopicsInput,
  ListEventTopicsOutput,
  PublishEventsInput,
  PublishEventsOutput,
  StartEventDeliveryInput,
  StartEventDeliveryOutput,
} from '../schemas.js';

import { visibleMcpSubscriptions } from './mcp-events.js';
import { defineTool, READ, requireDestinationsAdmin, WRITE } from './shared.js';

export const list_events = // -------------------------------------------------------------------------
  // Outbound events (ADR 0017)
  //
  // `list_events` and `list_event_topics` answer on *every* instance, because
  // they read our own table and catalogue: an install without the `events`
  // compose profile still records everything and can be polled. Reads that
  // need the delivery service report its absence explicitly, so "nothing
  // is set up" and "nothing has happened" cannot be confused.
  // -------------------------------------------------------------------------
  defineTool({
    name: 'list_events',
    privacy: TOOL_PRIVACY.list_events,
    title: 'List outbound events',
    description:
      'The log of what Datum has announced about this community: merges, splits, new accounts, activity, review decisions, finished imports. Every event carries the ids to ask for more with a credential; payloads never contain message text, and contain email addresses or profile URLs only when the workspace has turned that setting on. This is also the *polling* alternative to running webhooks at all: read with after (0 the first time, then the last position you processed) and you get everything recorded since, oldest first, none skipped and none twice, whether or not the delivery service is configured. Without after it is newest first. occurredAt is when a change happened, not when it was recorded, so never poll on it or on since.',
    input: ListEventsInput,
    output: ListEventsOutput,
    annotations: READ('List outbound events'),
    write: false,
    cli: 'ocmgr events list',
    route: 'GET /v1/events',
    handler: async (ctx, input) => {
      const agents = input.deliveries
        ? (await visibleMcpSubscriptions(ctx)).map((s) => ({
            tenant: mcpTenantId(ctx.workspaceId, s.principal),
            destination: s.id,
          }))
        : [];
      return ctx.run(async (tx) => {
        const page = await listEvents(tx, {
          ...(input.topic !== undefined ? { topic: input.topic } : {}),
          ...(input.topic_prefix !== undefined ? { topic_prefix: input.topic_prefix } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.since !== undefined ? { since: input.since } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
          ...(input.after !== undefined ? { after: input.after } : {}),
        });
        const counts = input.deliveries
          ? await triggerCounts(
              tx,
              page.events.map((e) => e.id),
              agents,
            )
          : null;
        return {
          ...page,
          ...(counts
            ? {
                events: page.events.map((e) => ({
                  ...e,
                  deliverySummary: { count: counts.get(e.id) ?? null, complete: false },
                })),
              }
            : {}),
          ...(input.summary
            ? {
                summary: {
                  ...(await eventBacklog(tx)),
                  configured: (ctx.eventsClient?.() ?? null) !== null,
                },
              }
            : {}),
        };
      });
    },
  });

export const list_event_topics = defineTool({
  name: 'list_event_topics',
  privacy: TOOL_PRIVACY.list_event_topics,
  title: 'List the event catalogue',
  description:
    'Every topic ocmgr publishes, what each one means, and a full sample payload of it. Read this before writing a subscriber: it is the shapes themselves, generated from the schemas the events are validated against, rather than a page that can drift from them. It also reports whether this workspace lets events carry personal data, which changes the shapes.',
  input: ListEventTopicsInput,
  output: ListEventTopicsOutput,
  annotations: READ('List the event catalogue'),
  write: false,
  cli: 'ocmgr events topics',
  route: 'GET /v1/events/topics',
  handler: async (ctx) => ({
    specversion: SPEC_VERSION,
    topics: CATALOGUE.map((t) => ({
      topic: t.topic,
      description: t.description,
      sample: t.sample,
    })),
    includePersonalData: await ctx.run((tx) => eventsIncludePersonalData(tx)),
  }),
});

export const start_event_delivery = defineTool({
  name: 'start_event_delivery',
  privacy: TOOL_PRIVACY.start_event_delivery,
  title: 'Start event delivery',
  description:
    'Probe the configured delivery service and register automatic delivery for new events. Admin scope required. Existing boundaries remain unchanged; historical events wait for explicit replay. Does not publish events or start infrastructure. Returns configured: false when the events service is absent.',
  input: StartEventDeliveryInput,
  output: StartEventDeliveryOutput,
  annotations: { ...WRITE('Start event delivery', true), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr events delivery start',
  route: 'POST /v1/events/delivery/start',
  handler: async (ctx) => {
    requireDestinationsAdmin(ctx, 'start_event_delivery');
    const client = ctx.eventsClient?.() ?? null;
    const health = client ? await client.health() : { ok: false };
    if (health.ok) {
      const since = await ctx.eventsAvailableSince?.();
      await ctx.run((tx) => recordEventsDeliverySince(tx, since));
    }
    return {
      configured: client !== null,
      ...health,
      eventsDeliverySince: (await ctx.run(eventsDeliverySince))?.toISOString() ?? null,
    };
  },
});

export const publish_events = defineTool({
  name: 'publish_events',
  privacy: TOOL_PRIVACY.publish_events,
  title: 'Publish pending events',
  description:
    'Publish recorded events to the delivery service. Admin scope required. By default recovers pending publication; since explicitly includes unpublished history from that instant onward. Use dry_run first. Pass throughPosition back as through_position for each batch to exclude later commits. Like automatic publication, it waits while a hosted subscription has ended (only member.redacted is sent; paused says so) and leaves an event a live automatic job owns to that job. Automatic publication starts when delivery first becomes available, and never replays older history on its own.',
  input: PublishEventsInput,
  output: PublishEventsOutput,
  // A write in the sense that it changes `published_at` and causes somebody
  // else's system to receive something. Idempotent by construction.
  annotations: { ...WRITE('Publish pending events', true), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr events publish',
  route: 'POST /v1/events/publish',
  handler: async (ctx, input) => {
    if (!ctx.adminEnabled) {
      throw new ToolAccessError(
        'FORBIDDEN',
        'publish_events needs the admin scope: it sends recorded events to every subscribed destination, including history held back when delivery was switched on. Use a key or session with admin, or `ocmgr events publish` at a terminal.',
      );
    }
    return publishRecordedEvents(
      ctx.run,
      ctx.workspaceId,
      ctx.eventsClient?.() ?? null,
      input,
      ctx.publicUrl ?? (process.env.OCMGR_PUBLIC_URL || undefined),
      ctx.managed,
      ctx.eventsAvailableSince,
    );
  },
});

export const list_destination_types = defineTool({
  name: 'list_destination_types',
  privacy: TOOL_PRIVACY.list_destination_types,
  title: 'List destination types',
  description: 'List destination types. Returns metadata without credentials or response bodies.',
  input: z.strictObject({}),
  output: z.object({
    configured: z
      .boolean()
      .describe(
        'Whether webhook and queue delivery is configured. Claude routines remain available without it.',
      ),
    types: z
      .array(DestinationTypeView)
      .describe('Available transports and their configuration fields.'),
    webhooksOnly: z
      .boolean()
      .describe(
        'Whether this instance offers only the transports its delivery egress boundary covers: webhook, Claude routine and the other automations, Hookdeck and RabbitMQ. It follows the operator switch OCMGR_QUEUE_DESTINATIONS (by default, every queue transport is offered unless private-network egress is denied); when true, only those transports are listed and accepted on every surface.',
      ),
  }),
  annotations: { ...READ('List destination types'), openWorldHint: true },
  write: false,
  cli: 'ocmgr events destination types',
  route: 'GET /v1/destinations/types',
  handler: async (ctx) => {
    const client = ctx.eventsClient?.() ?? null;
    return {
      configured: client !== null,
      types: [
        ROUTINE_TYPE,
        ...AUTOMATION_TYPES,
        ...(client ? await client.destinationTypes() : []),
      ],
      webhooksOnly: !queueDestinationsAllowed(),
    };
  },
});

export const get_destination = defineTool({
  name: 'get_destination',
  privacy: TOOL_PRIVACY.get_destination,
  title: 'Read an event destination',
  description:
    'Read an event destination. Returns metadata without credentials or response bodies.',
  input: z.strictObject({ id: DestinationId }),
  output: DestinationViewSchema,
  annotations: { ...READ('Read an event destination'), openWorldHint: true },
  write: false,
  cli: 'ocmgr events destination show',
  route: 'GET /v1/destinations/{id}',
  handler: async (ctx, input) => {
    if (isRoutine(input.id)) return ctx.run((tx) => routineDestination(tx, input.id));
    const client = ctx.eventsClient?.() ?? null;
    if (!client) throw new OutpostNotConfiguredError();
    return destinationWithHeld(ctx.run, await client.destination(ctx.workspaceId, input.id));
  },
});

export const create_destination = defineTool({
  name: 'create_destination',
  privacy: TOOL_PRIVACY.create_destination,
  title: 'Create an event destination',
  description: 'Create an event destination. Admin scope required; credentials are write-only.',
  input: DestinationCreateInput,
  output: DestinationCreated,
  annotations: { ...WRITE('Create an event destination', false), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr events destination create',
  route: 'POST /v1/destinations',
  handler: async (ctx, input) => {
    requireDestinationsAdmin(ctx, 'create_destination');
    if (input.type === 'claude_routine' || isAutomation(input.type))
      return ctx.run((tx) => createRoutine(tx, input, ctx.actor));
    const client = ctx.eventsClient?.() ?? null;
    if (!client) throw new OutpostNotConfiguredError();
    return auditedEventsClient(client, ctx.run, ctx.actor).createDestination(
      ctx.workspaceId,
      input,
    );
  },
});

export const update_destination = defineTool({
  name: 'update_destination',
  privacy: TOOL_PRIVACY.update_destination,
  title: 'Update an event destination',
  description: 'Update an event destination. Admin scope required; credentials are write-only.',
  input: DestinationPatch.extend({ id: DestinationId }),
  output: DestinationViewSchema,
  annotations: { ...WRITE('Update an event destination', false), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr events destination update',
  route: 'PATCH /v1/destinations/{id}',
  handler: async (ctx, input) => {
    requireDestinationsAdmin(ctx, 'update_destination');
    if (isRoutine(input.id)) {
      const { id, ...patch } = input;
      return ctx.run((tx) => updateRoutine(tx, id, patch, ctx.actor));
    }
    // Outpost owns this row and has no conditional PATCH. A GET followed by
    // PATCH would race other writers, including the delivery portal.
    if (input.expected)
      throw new RequestRefusedError(
        'USAGE',
        'This delivery service does not support conditional edits.',
      );
    const client = ctx.eventsClient?.() ?? null;
    if (!client) throw new OutpostNotConfiguredError();
    const { id, ...patch } = input;
    return auditedEventsClient(client, ctx.run, ctx.actor).updateDestination(
      ctx.workspaceId,
      id,
      patch,
    );
  },
});

export const delete_destination = defineTool({
  name: 'delete_destination',
  privacy: TOOL_PRIVACY.delete_destination,
  title: 'Archive an event destination',
  description: 'Archive an event destination. Admin scope required; credentials are write-only.',
  input: z.strictObject({ id: DestinationId }),
  output: z.object({
    success: z.boolean().describe('Whether the requested delivery operation completed.'),
  }),
  annotations: { ...WRITE('Archive an event destination', false), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr events destination delete',
  route: 'DELETE /v1/destinations/{id}',
  handler: async (ctx, input) => {
    requireDestinationsAdmin(ctx, 'delete_destination');
    if (isRoutine(input.id)) {
      await ctx.run((tx) => enableRoutine(tx, input.id, false, ctx.actor, true));
      return { success: true };
    }
    const client = ctx.eventsClient?.() ?? null;
    if (!client) throw new OutpostNotConfiguredError();
    return auditedEventsClient(client, ctx.run, ctx.actor).deleteDestination(
      ctx.workspaceId,
      input.id,
    );
  },
});

export const enable_destination = defineTool({
  name: 'enable_destination',
  privacy: TOOL_PRIVACY.enable_destination,
  title: 'Enable an event destination',
  description: 'Enable an event destination. Admin scope required; credentials are write-only.',
  input: EnableDestinationInput,
  output: DestinationViewSchema,
  annotations: { ...WRITE('Enable an event destination', false), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr events destination enable',
  route: 'POST /v1/destinations/{id}/enable',
  handler: async (ctx, input) => {
    requireDestinationsAdmin(ctx, 'enable_destination');
    if (isRoutine(input.id)) return ctx.run((tx) => enableRoutine(tx, input.id, true, ctx.actor));
    const client = ctx.eventsClient?.() ?? null;
    if (!client) throw new OutpostNotConfiguredError();
    return setDestinationHeld(
      ctx.run,
      destinationStateClient(client),
      ctx.workspaceId,
      input.id,
      true,
      ctx.actor,
      input.held,
    );
  },
});

export const disable_destination = defineTool({
  name: 'disable_destination',
  privacy: TOOL_PRIVACY.disable_destination,
  title: 'Disable an event destination',
  description: 'Disable an event destination. Admin scope required; credentials are write-only.',
  input: z.strictObject({ id: DestinationId }),
  output: DestinationViewSchema,
  annotations: { ...WRITE('Disable an event destination', false), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr events destination disable',
  route: 'POST /v1/destinations/{id}/disable',
  handler: async (ctx, input) => {
    requireDestinationsAdmin(ctx, 'disable_destination');
    if (isRoutine(input.id)) return ctx.run((tx) => enableRoutine(tx, input.id, false, ctx.actor));
    const client = ctx.eventsClient?.() ?? null;
    if (!client) throw new OutpostNotConfiguredError();
    return setDestinationHeld(
      ctx.run,
      destinationStateClient(client),
      ctx.workspaceId,
      input.id,
      false,
      ctx.actor,
    );
  },
});

export const rotate_destination_secret = defineTool({
  name: 'rotate_destination_secret',
  privacy: TOOL_PRIVACY.rotate_destination_secret,
  title: 'Rotate webhook signing secret',
  description: 'Rotate webhook signing secret. Admin scope required; credentials are write-only.',
  input: z.strictObject({ id: DestinationId }),
  output: z.object({
    signingSecret: z
      .string()
      .describe(
        'New webhook signing secret, returned once. Store it privately; the next delivery uses the new key.',
      ),
  }),
  annotations: { ...WRITE('Rotate webhook signing secret', false), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr events destination rotate-secret',
  route: 'POST /v1/destinations/{id}/rotate-secret',
  handler: async (ctx, input) => {
    requireDestinationsAdmin(ctx, 'rotate_destination_secret');
    if (isRoutine(input.id))
      throw new DestinationConfigError(
        'Routine tokens are issued by Claude.',
        'Replace credentials.token using update_destination.',
      );
    const client = ctx.eventsClient?.() ?? null;
    if (!client) throw new OutpostNotConfiguredError();
    return auditedEventsClient(client, ctx.run, ctx.actor).rotateWebhookSecret(
      ctx.workspaceId,
      input.id,
    );
  },
});

/** One bounded projection, after attempt authorization; no event payloads. */
async function withAttemptTopics(
  ctx: ToolContext,
  attempts: AttemptView[],
): Promise<AttemptView[]> {
  const nativeId = (eventId: string): string | undefined => {
    const parts = eventId.split('.');
    const id =
      parts[0] === 'mcp' &&
      parts[1] === ctx.workspaceId &&
      (parts.length === 4 || parts.length === 5) &&
      parts.every(Boolean)
        ? parts[2]
        : eventId;
    const base = (heldOriginalId(id ?? '') ?? id)?.replace(/\.commonroom$/, '');
    return z.uuid().safeParse(base).success ? base : undefined;
  };
  const ids = [
    ...new Set(
      attempts.flatMap((a) => {
        const id = nativeId(a.eventId);
        return id ? [id] : [];
      }),
    ),
  ];
  const rows = ids.length
    ? await ctx.run((tx) =>
        tx
          .select({ id: schema.outboundEvents.id, topic: schema.outboundEvents.topic })
          .from(schema.outboundEvents)
          .where(inArray(schema.outboundEvents.id, ids)),
      )
    : [];
  const topics = new Map(rows.map((r) => [r.id, r.topic]));
  return attempts.map((a) => {
    const originalEventId = nativeId(a.eventId);
    const topic = topics.get(originalEventId ?? '') ?? null;
    const compat: Record<string, string> = {
      'member.created': 'commonroom.contact',
      'organisation.created': 'commonroom.organization',
      'activity.created': 'commonroom.activity',
    };
    // Expanding a receipt or reading its attempt directly must enforce
    // the same access to the Claude session as the receipt itself.
    const { sessionUrl, ...metadata } = a;
    return {
      ...metadata,
      ...(ctx.adminEnabled && sessionUrl ? { sessionUrl } : {}),
      ...(originalEventId === undefined ? {} : { originalEventId }),
      topic: a.eventId.endsWith('.commonroom') ? (compat[topic ?? ''] ?? null) : topic,
    };
  });
}

async function withAttemptTopic(ctx: ToolContext, attempt: AttemptView): Promise<AttemptView> {
  const [visible] = await withAttemptTopics(ctx, [attempt]);
  if (!visible) throw new ToolAccessError('NOT_FOUND', 'Delivery attempt not found.');
  return visible;
}

async function withAttemptPageTopics(ctx: ToolContext, page: z.infer<typeof AttemptPage>) {
  return { ...page, attempts: await withAttemptTopics(ctx, page.attempts) };
}

async function attemptSubscription(ctx: ToolContext, id: string) {
  const subscription = (await visibleMcpSubscriptions(ctx)).find((row) => row.id === id);
  if (subscription) return subscription;
  if (ctx.adminEnabled) {
    const [receipt] = await ctx.run((tx) =>
      tx
        .select({ principal: schema.mcpEventDeliveries.principal })
        .from(schema.mcpEventDeliveries)
        .where(sql`${id} = any(${schema.mcpEventDeliveries.destinationIds})`)
        .limit(1),
    );
    if (receipt) return { id, principal: receipt.principal };
  }
  throw new ToolAccessError('NOT_FOUND', 'Subscription not found.');
}

export const list_outbox_deliveries = defineTool({
  name: 'list_outbox_deliveries',
  privacy: TOOL_PRIVACY.list_outbox_deliveries,
  title: 'Inspect Outbox receipts',
  description:
    'Read outbound delivery receipts, newest first. Filter by destination, event, topic, channel, status, time or delivery ID. Defaults to the seven days before until (or now); a window spans at most 31 days. Remote history can lag. Received confirms transport receipt only, never that an agent ran or updated a chat.',
  input: OutboxQuery,
  output: OutboxPage,
  annotations: READ('Inspect Outbox receipts'),
  write: false,
  cli: 'ocmgr events outbox',
  route: 'GET /v1/events/outbox',
  handler: async (ctx, input) => {
    const agents = (await visibleMcpSubscriptions(ctx)).map((row) => ({
      tenant: mcpTenantId(ctx.workspaceId, row.principal),
      destination: row.id,
    }));
    // Needs attention's own reader: a caller with no identity sees no issues.
    const humanWeb = ctx.surface === 'web' && !ctx.agentChannel;
    const reader = ctx.actor.id ? operationsAccess(ctx.actor, ctx.adminEnabled, humanWeb) : null;
    return ctx.run((tx) =>
      listOutbox(tx, input, {
        workspace: ctx.workspaceId,
        agents,
        memberNames: humanWeb ? (ids) => resolveMemberIds(tx, ids, 'omit') : undefined,
        webhookReports: ctx.adminEnabled,
        reader,
      }),
    );
  },
});

export const list_delivery_attempts = defineTool({
  name: 'list_delivery_attempts',
  privacy: TOOL_PRIVACY.list_delivery_attempts,
  title: 'List delivery attempts',
  description:
    'List delivery attempts, including local Claude routines without a destination filter. Pages combine local and delivery-service history newest first, respecting principal visibility. Returns metadata without credentials or response bodies.',
  input: AttemptQuery,
  output: AttemptPage,
  annotations: { ...READ('List delivery attempts'), openWorldHint: true },
  write: false,
  cli: 'ocmgr events attempts',
  route: 'GET /v1/events/attempts',
  handler: async (ctx, input) => {
    const local = (query: z.infer<typeof AttemptQuery>) =>
      ctx.run((tx) => routineAttempts(tx, query, ctx.adminEnabled));
    const held = (query: z.infer<typeof AttemptQuery>) => ctx.run((tx) => heldAttempts(tx, query));
    if (input.destinationId && isRoutine(input.destinationId))
      return withAttemptPageTopics(ctx, await local(input));
    const client = ctx.eventsClient?.() ?? null;
    if (!client) {
      return withAttemptPageTopics(
        ctx,
        await deliveryAttempts(
          input,
          input.destinationId ? async () => ({ attempts: [] }) : local,
          undefined,
          held,
        ),
      );
    }
    const remote = async (input: z.infer<typeof AttemptQuery>) => {
      if (input.destinationId?.startsWith('sub_')) {
        const subscription = await attemptSubscription(ctx, input.destinationId);
        const page = await client.attempts(
          mcpTenantId(ctx.workspaceId, subscription.principal),
          input,
        );
        return {
          ...page,
          attempts: page.attempts.filter((a) => a.destinationId === subscription.id),
        };
      }
      // A subscriber's unfiltered log belongs to their principal tenant too.
      // Explicit customer destinations and workspace operators retain the native log.
      if (ctx.adminEnabled) return client.attempts(ctx.workspaceId, input);
      const visible = await visibleMcpSubscriptions(ctx);
      const principal = `${ctx.actor.type}:${ctx.actor.id}`;
      const principalLog = visible.length > 0 && !input.destinationId;
      const page = await client.attempts(
        principalLog ? mcpTenantId(ctx.workspaceId, principal) : ctx.workspaceId,
        input,
      );
      // A person's Outpost tenant holds every acting client's destinations.
      // Legacy workspace logs can also contain subscription attempts.
      const own = new Set(visible.map((s) => s.id));
      return {
        ...page,
        attempts: page.attempts.filter(
          (a) => (!principalLog && !a.destinationId.startsWith('sub_')) || own.has(a.destinationId),
        ),
      };
    };
    return withAttemptPageTopics(
      ctx,
      await deliveryAttempts(
        input,
        input.destinationId ? async () => ({ attempts: [] }) : local,
        remote,
        held,
      ),
    );
  },
});

export const get_delivery_attempt = defineTool({
  name: 'get_delivery_attempt',
  privacy: TOOL_PRIVACY.get_delivery_attempt,
  title: 'Read a delivery attempt',
  description: 'Read a delivery attempt. Returns metadata without credentials or response bodies.',
  input: z.strictObject({ id: AttemptId, destinationId: DestinationId.optional() }),
  output: AttemptView,
  annotations: { ...READ('Read a delivery attempt'), openWorldHint: true },
  write: false,
  cli: 'ocmgr events attempt show',
  route: 'GET /v1/events/attempts/{id}',
  handler: async (ctx, input) => {
    if (input.id.startsWith('held_'))
      return ctx.run((tx) => heldAttempt(tx, input.id, input.destinationId));
    if (isRoutineAttempt(input.id)) {
      const attempt = await ctx.run((tx) =>
        routineAttempt(tx, input.id, input.destinationId, ctx.adminEnabled),
      );
      return withAttemptTopic(ctx, attempt);
    }
    const client = ctx.eventsClient?.() ?? null;
    if (!client)
      throw new ToolAccessError(
        'NOT_FOUND',
        'Delivery attempt not found: webhook and queue delivery is not configured.',
      );
    if (input.destinationId?.startsWith('sub_')) {
      const subscription = await attemptSubscription(ctx, input.destinationId);
      const attempt = await client.attempt(
        mcpTenantId(ctx.workspaceId, subscription.principal),
        input.id,
        { includeResponse: false },
      );
      if (attempt.destinationId !== subscription.id)
        throw new ToolAccessError('NOT_FOUND', 'Delivery attempt not found.');
      return withAttemptTopic(ctx, attempt);
    }
    const attempt = await client
      .attempt(mcpTenantId(ctx.workspaceId, `${ctx.actor.type}:${ctx.actor.id}`), input.id, {
        includeResponse: false,
      })
      .catch(() => client.attempt(ctx.workspaceId, input.id, { includeResponse: false }));
    if (input.destinationId && input.destinationId !== attempt.destinationId)
      throw new ToolAccessError('NOT_FOUND', 'Delivery attempt not found.');
    if (!ctx.adminEnabled && attempt.destinationId.startsWith('sub_')) {
      const own = await visibleMcpSubscriptions(ctx);
      if (!own.some((s) => s.id === attempt.destinationId))
        throw new ToolAccessError('NOT_FOUND', 'Delivery attempt not found.');
    }
    return withAttemptTopic(ctx, attempt);
  },
});

export const retry_event_delivery = defineTool({
  name: 'retry_event_delivery',
  privacy: TOOL_PRIVACY.retry_event_delivery,
  title: 'Retry an event delivery',
  description: 'Retry an event delivery. Admin scope required; credentials are write-only.',
  input: z.strictObject({
    eventId: z
      .string()
      .min(1)
      .max(250)
      .describe('Published event ID to retry at the named destination in this workspace.'),
    destinationId: DestinationId,
  }),
  output: z.object({
    success: z.boolean().describe('Whether the requested delivery operation completed.'),
  }),
  annotations: { ...WRITE('Retry an event delivery', false), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr events retry',
  route: 'POST /v1/events/{eventId}/retry',
  handler: async (ctx, input) => {
    requireDestinationsAdmin(ctx, 'retry_event_delivery');
    if (isRoutine(input.destinationId))
      return ctx.run((tx) => retryRoutine(tx, input.destinationId, input.eventId, ctx.actor));
    const client = ctx.eventsClient?.() ?? null;
    if (!client) throw new OutpostNotConfiguredError();
    const recovered = await retryHeldDelivery(
      ctx.run,
      client,
      ctx.workspaceId,
      input.eventId,
      input.destinationId,
      ctx.actor,
    );
    if (recovered) return recovered;
    const check = () => ctx.run((tx) => assertEventRetryable(tx, input.eventId));
    await check();
    return auditedEventsClient(client, ctx.run, ctx.actor).retry(
      ctx.workspaceId,
      input.eventId,
      input.destinationId,
      check,
    );
  },
});

export const list_destinations = defineTool({
  name: 'list_destinations',
  privacy: TOOL_PRIVACY.list_destinations,
  title: 'List event destinations',
  description:
    'Includes deliveryStats over window_days (1–90, default 7); null when statistics are unavailable. List this workspace’s Claude routines, webhooks, queues and buckets, with their topics and delivery status. Credentials are never returned. Datum delivers routines directly; `configured: false` means the optional webhook and queue delivery service is absent, while routine destinations remain available.',
  input: ListDestinationsInput,
  output: ListDestinationsOutput,
  annotations: {
    title: 'List event destinations',
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    // Local routines are combined with destinations read from the delivery service.
    openWorldHint: true,
  },
  write: false,
  cli: 'ocmgr events destinations',
  route: 'GET /v1/destinations',
  handler: async (ctx, input) => {
    const client = ctx.eventsClient?.() ?? null;
    const hosted = isHostedDelivery(ctx.managed);
    const routines = (await ctx.run(listRoutineDestinations)).map((routine) => ({
      ...routine,
      deliveryStats: null,
    }));
    return {
      configured: client !== null,
      hosted,
      destinations: [
        ...routines,
        ...(client
          ? await Promise.all(
              (await destinationsWithStats(client, ctx.workspaceId, input.window_days)).map((d) =>
                destinationWithHeld(ctx.run, d),
              ),
            )
          : []),
      ],
    };
  },
});

export const create_destinations_portal = defineTool({
  name: 'create_destinations_portal',
  privacy: TOOL_PRIVACY.create_destinations_portal,
  title: 'Open the destination portal',
  description:
    'Mint a signed, short-lived URL into the delivery service’s self-service portal for this workspace, where a person adds webhook and queue destinations, inspects delivery attempts, retries failures and rotates signing secrets. **Admin only, and treat the URL as a credential**: anybody who holds it can change where this community’s events are sent. It is a link to hand to the person who asked, not something to paste into a channel.',
  input: CreateDestinationsPortalInput,
  output: CreateDestinationsPortalOutput,
  annotations: { ...WRITE('Open the destination portal', false), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr events portal',
  route: 'POST /v1/destinations/portal',
  handler: async (ctx, input) => {
    requireDestinationsAdmin(ctx, 'create_destinations_portal');
    if (isHostedDelivery(ctx.managed))
      throw new ToolAccessError(
        'FORBIDDEN',
        'The operator portal is self-host only. Use the native destination commands or Destinations.',
      );
    const client = ctx.eventsClient?.() ?? null;
    if (client === null) throw new OutpostNotConfiguredError();
    return {
      url: await auditedEventsClient(client, ctx.run, ctx.actor).portalUrl(
        ctx.workspaceId,
        input.theme === undefined ? undefined : input.theme,
      ),
      expiresHint: 'Short-lived, and single-purpose. Ask for another when it stops working.',
    };
  },
});

export const get_destination_volume = defineTool({
  name: 'get_destination_volume',
  privacy: TOOL_PRIVACY.get_destination_volume,
  title: 'Preview destination volume',
  description:
    'Count matching native events in the last seven days before creating a Claude routine. More than 1000 is high volume; every delivery starts a cloud run against the owner’s Claude plan. This is advice, never a rate limit.',
  input: RoutineSelection,
  output: z.object({
    eventsLast7Days: z.number().int().describe('Matching events in the last seven days.'),
    highVolume: z.boolean().describe('True above 1000 matching events; advice only.'),
  }),
  annotations: READ('Preview destination volume'),
  write: false,
  cli: 'ocmgr events destination volume',
  route: 'POST /v1/destinations/volume',
  handler: (ctx, input) => ctx.run((tx) => routineVolume(tx, input)),
});
export const send_member_to_agent = defineTool({
  name: 'send_member_to_agent',
  privacy: TOOL_PRIVACY.send_member_to_agent,
  title: 'Send one person to an agent',
  description:
    'Send one member to an agent — now, because you decided it was worth its attention, with no event or rule involved. Pass activity_id to send one of their activities with them, as send_member_card does: it must belong to the member after merges and not be erased; a routine is told its kind, title and link (never message text) and a subscription’s event carries its id. Two kinds of destination: a Claude routine (cr_…, from list_destinations) starts one run with its own instructions, a line saying a teammate sent this member, your optional note, the member_id and (only when the workspace includes personal data in events) their name, and returns the Claude Code session link when Claude reports one; it consumes Claude plan usage. One of your own agent subscriptions to the member.sent event (sub_…, from list_event_subscriptions; ChatGPT and other MCP event clients) receives one member.sent event carrying the member_id and whether there is a note, delivered by the event delivery service to that subscription only; the agent reads the note with get_event_context. One send per member per destination per minute; a send refused for a fixable reason does not count. Where the note lives depends on the destination: to a routine it is sent once and not kept, so a failed send is sent again with this tool, not retried from the delivery log; for a subscription the owner and admins can read it for seven days. It is kept longer only while workflow history refers to it so erasure can reach that history. Erasing the member deletes the note. A send that did not go gives back its event_id/idempotency_key receipt, so the same key works once the cause is fixed. Admin scope required.',
  input: z.strictObject({
    dry_run: z
      .boolean()
      .optional()
      .describe(
        'Check destination, ownership, subject and cooldown without sending, storing a note, claiming a retry receipt or consuming a run.',
      ),
    idempotency_key: IdempotencyKey,
    event_id: IdempotencyEventId,
    member_id: z.uuid().describe('Who to send, as search_members or get_member reports the id.'),
    activity_id: z
      .uuid()
      .optional()
      .describe(
        'Send this activity with them. Must belong to the member after merges and not be erased, otherwise USAGE. Titles and metadata only; distinct from the outbound event_id used for retries.',
      ),
    destination_id: DestinationId.describe(
      'A Claude routine destination (cr_…) from list_destinations, or one of your own member.sent agent subscriptions (sub_…) from list_event_subscriptions.',
    ),
    note: z
      .string()
      .max(500)
      .optional()
      .describe(
        'A line of your own for the agent, e.g. "draft a reply to their last issue". Addresses are removed. To a routine (cr_…) it is sent once and not kept; for a subscription (sub_…) the owner and admins can read it for seven days. It is kept longer only while workflow history refers to it so erasure can reach that history. Erasing the member deletes the note.',
      ),
  }),
  output: z.object({
    ...IdempotencyResult,
    dryRun: z.literal(true).optional(),
    wouldSend: z.literal(true).optional(),
    memberId: z.string().describe('Who was sent, after merges.'),
    activityId: z.string().optional().describe('The activity sent with them, when one was named.'),
    destinationId: z.string().describe('The routine destination it went to.'),
    attemptId: z
      .string()
      .optional()
      .describe(
        'Routines: the delivery attempt this send recorded; get_delivery_attempt reads it.',
      ),
    eventId: z
      .string()
      .optional()
      .describe('Subscriptions: the member.sent event’s data.event_id.'),
    sent: z
      .boolean()
      .describe(
        'Routines: Claude started a run. Subscriptions: the delivery service accepted the event. False with a reason rather than an error otherwise.',
      ),
    sessionUrl: z
      .string()
      .optional()
      .describe('The Claude Code session the routine started, when Claude returned one.'),
    reason: z.string().optional().describe('Why it did not go. Check sent before resending.'),
  }),
  annotations: { ...WRITE('Send one person to an agent', false), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr members send-agent',
  route: 'POST /v1/members/{id}/send-agent',
  handler: async (ctx, input) => {
    requireDestinationsAdmin(ctx, 'send_member_to_agent');
    if (input.dry_run) {
      const target = {
        memberId: input.member_id,
        ...(input.activity_id ? { activityId: input.activity_id } : {}),
        destinationId: input.destination_id,
      };
      const caller =
        ctx.surface === 'cli'
          ? null
          : ctx.actor.id
            ? `${ctx.actor.type}:${ctx.actor.id}`
            : undefined;
      if (isMcpSubscription(input.destination_id) && caller === undefined)
        throw new ToolAccessError(
          'FORBIDDEN',
          'Only the person who connected an agent can send to its subscription.',
        );
      const checked = await ctx.run<{ memberId: string }>((tx) =>
        isMcpSubscription(input.destination_id)
          ? checkMemberToSubscription(tx, target, caller ?? null)
          : checkMemberToAgent(tx, target),
      );
      return {
        memberId: checked.memberId,
        ...(input.activity_id ? { activityId: input.activity_id } : {}),
        destinationId: input.destination_id,
        sent: false,
        dryRun: true as const,
        wouldSend: true as const,
      };
    }
    return sendMemberToAgent(
      {
        ...(input.idempotency_key === undefined ? {} : { idempotency_key: input.idempotency_key }),
        ...(input.event_id === undefined ? {} : { event_id: input.event_id }),
        memberId: input.member_id,
        ...(input.activity_id === undefined ? {} : { activityId: input.activity_id }),
        destinationId: input.destination_id,
        ...(input.note === undefined ? {} : { note: input.note }),
      },
      {
        run: ctx.run,
        actor: ctx.actor,
        ...(ctx.eventsClient ? { eventsClient: ctx.eventsClient } : {}),
        ...(ctx.publicUrl === undefined ? {} : { publicUrl: ctx.publicUrl }),
        terminal: ctx.surface === 'cli',
      },
    );
  },
});
export const send_organisation_to_agent = defineTool({
  name: 'send_organisation_to_agent',
  privacy: TOOL_PRIVACY.send_organisation_to_agent,
  title: 'Send one organisation to an agent',
  description:
    'Send one organisation to an agent — now, because you decided it was worth its attention, with no event or rule involved. Two kinds of destination: a Claude routine (cr_…, from list_destinations) starts one run with its own instructions, a line saying a teammate sent this organisation, your optional note, the organisation’s name and domain (usually not personal data, but withheld for an organisation with at most one person in the community unless the workspace includes personal data in events, since a one-person organisation’s name can be a person’s) and its organisation_id, and returns the Claude Code session link when Claude reports one; it consumes Claude plan usage. One of your own agent subscriptions to the organisation.sent event (sub_…, from list_event_subscriptions; ChatGPT and other MCP event clients) receives one organisation.sent event carrying the organisation_id, its page and whether there is a note, delivered to that subscription only; the agent reads the note with get_event_context. An organisation only your staff are in, one an admin excluded, or one that dissolved is refused. One send per organisation per destination per minute; a send refused for a fixable reason does not count. To a routine the note is sent once and not kept, so a failed send is sent again with this tool, not retried from the delivery log; for a subscription the owner and admins can read it for seven days. It is kept longer only while workflow history refers to it so erasure can reach that history. A send that did not go gives back its event_id/idempotency_key receipt. Admin scope required.',
  input: z.strictObject({
    dry_run: z
      .boolean()
      .optional()
      .describe(
        'Check destination, ownership, subject and cooldown without sending, storing a note, claiming a retry receipt or consuming a run.',
      ),
    idempotency_key: IdempotencyKey,
    event_id: IdempotencyEventId,
    id: z
      .string()
      .min(1)
      .describe(
        'Which organisation: by key ("domain:acme.io", "github:acme") or by id, as list_organisations or get_organisation reports it.',
      ),
    destination_id: DestinationId.describe(
      'A Claude routine destination (cr_…) from list_destinations, or one of your own organisation.sent agent subscriptions (sub_…) from list_event_subscriptions.',
    ),
    note: z
      .string()
      .max(500)
      .optional()
      .describe(
        'A line of your own for the agent, e.g. "summarise what they have asked about this quarter". Addresses are removed. To a routine (cr_…) it is sent once and not kept; for a subscription (sub_…) the owner and admins can read it for seven days. It is kept longer only while workflow history refers to it so erasure can reach that history.',
      ),
  }),
  output: z.object({
    ...IdempotencyResult,
    dryRun: z.literal(true).optional(),
    wouldSend: z.literal(true).optional(),
    organisationId: z.string().describe('Which organisation was sent, by id.'),
    destinationId: z.string().describe('The routine or subscription it went to.'),
    attemptId: z
      .string()
      .optional()
      .describe(
        'Routines: the delivery attempt this send recorded; get_delivery_attempt reads it.',
      ),
    eventId: z
      .string()
      .optional()
      .describe('Subscriptions: the organisation.sent event’s data.event_id.'),
    sent: z
      .boolean()
      .describe(
        'Routines: Claude started a run. Subscriptions: the delivery service accepted the event. False with a reason rather than an error otherwise.',
      ),
    sessionUrl: z
      .string()
      .optional()
      .describe('The Claude Code session the routine started, when Claude returned one.'),
    reason: z.string().optional().describe('Why it did not go. Check sent before resending.'),
  }),
  annotations: { ...WRITE('Send one organisation to an agent', false), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr organisations send-agent',
  route: 'POST /v1/organisations/{id}/send-agent',
  handler: async (ctx, input) => {
    requireDestinationsAdmin(ctx, 'send_organisation_to_agent');
    if (input.dry_run) {
      const target = { organisation: input.id, destinationId: input.destination_id };
      const caller =
        ctx.surface === 'cli'
          ? null
          : ctx.actor.id
            ? `${ctx.actor.type}:${ctx.actor.id}`
            : undefined;
      if (isMcpSubscription(input.destination_id) && caller === undefined)
        throw new ToolAccessError(
          'FORBIDDEN',
          'Only the person who connected an agent can send to its subscription.',
        );
      const checked = await ctx.run<{ organisation: { id: string } }>((tx) =>
        isMcpSubscription(input.destination_id)
          ? checkOrganisationToSubscription(tx, target, caller ?? null)
          : checkOrganisationToAgent(tx, target),
      );
      return {
        organisationId: checked.organisation.id,
        destinationId: input.destination_id,
        sent: false,
        dryRun: true as const,
        wouldSend: true as const,
      };
    }
    return sendOrganisationToAgent(
      {
        ...(input.idempotency_key === undefined ? {} : { idempotency_key: input.idempotency_key }),
        ...(input.event_id === undefined ? {} : { event_id: input.event_id }),
        organisation: input.id,
        destinationId: input.destination_id,
        ...(input.note === undefined ? {} : { note: input.note }),
      },
      {
        run: ctx.run,
        actor: ctx.actor,
        ...(ctx.eventsClient ? { eventsClient: ctx.eventsClient } : {}),
        ...(ctx.publicUrl === undefined ? {} : { publicUrl: ctx.publicUrl }),
        terminal: ctx.surface === 'cli',
      },
    );
  },
});
export const send_destination_test = defineTool({
  name: 'send_destination_test',
  privacy: TOOL_PRIVACY.send_destination_test,
  title: 'Send a destination test',
  description:
    'Queue one clearly labelled test at an automation destination. An n8n or Discourse workflow checks its connection. A Claude routine or ChatGPT agent starts a run and consumes plan usage. Admin scope required. Inspect delivery attempts for the result.',
  input: z.strictObject({ id: DestinationId }),
  output: z.object({
    eventId: z.string().describe('Test delivery identity; inspect its attempt for the result.'),
  }),
  annotations: { ...WRITE('Send a destination test', false), openWorldHint: true },
  write: true,
  adminOnly: true,
  cli: 'ocmgr events destination test',
  route: 'POST /v1/destinations/{id}/test',
  handler: async (ctx, input) => {
    requireDestinationsAdmin(ctx, 'send_destination_test');
    if (!isRoutine(input.id)) {
      const client = ctx.eventsClient?.() ?? null;
      if (!client) throw new OutpostNotConfiguredError();
      await client.destination(ctx.workspaceId, input.id);
      throw new DestinationConfigError(
        'Send test is supported only for automation destinations. Webhooks have no test send.',
        'Choose a Claude routine, ChatGPT agent, n8n or Discourse destination.',
      );
    }
    return ctx.run((tx) => testRoutine(tx, input.id, ctx.actor));
  },
});
