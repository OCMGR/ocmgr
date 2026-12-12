import { connectorForConnection, credentialsFor, posterFor } from '@ocmgr/connectors';
import { ROUTING_RULE_TEMPLATES, type SourceKind } from '@ocmgr/core';
import {
  ConnectionNotFoundError,
  checkConnectionPaths,
  connectionForRouting,
  createRoutingRule,
  deleteRoutingRule,
  getRoutingRule,
  listDeliveries,
  listRoutingRules,
  PathOutsideImportRootError,
  RequestRefusedError,
  readPieceStore,
  resolveConnectionCredentials,
  runDiscover,
  runRoutingTest,
  sendMemberCard,
  sendOrganisationCard,
  teamSlackUserIds,
  UnknownConnectorError,
  updateRoutingRule,
} from '@ocmgr/engine';
import { z } from 'zod';
import {
  CreateRoutingRuleInput,
  DeleteRoutingRuleInput,
  DeleteRoutingRuleOutput,
  ListDiscoveredTargetsInput,
  ListDiscoveredTargetsOutput,
  ListRoutingDeliveriesInput,
  ListRoutingDeliveriesOutput,
  ListRoutingRulesInput,
  ListRoutingRulesOutput,
  RoutingRuleView,
  SendRoutingTestInput,
  SendRoutingTestOutput,
  UpdateRoutingRuleInput,
} from '../schemas.js';
import {
  SendMemberCardInput,
  SendMemberCardOutput,
  SendOrganisationCardInput,
  SendOrganisationCardOutput,
} from '../schemas-tail.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';

import { defineTool, READ, requireRoutingAdmin, routingChecker, WRITE } from './shared.js';

export const list_routing_templates = defineTool({
  name: 'list_routing_templates',
  privacy: TOOL_PRIVACY.list_routing_templates,
  title: 'List routing rule templates',
  description:
    'Starting points used by the routing screen. Add a name, the required destination fields and the matching workspace tags or segment, then create a rule. Templates are drafts and do not send anything.',
  input: z.strictObject({}),
  output: z.object({
    templates: z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          rule: z.record(z.string(), z.unknown()),
          requires: z.array(z.string()).readonly(),
        }),
      )
      .readonly(),
  }),
  annotations: READ('List routing rule templates'),
  write: false,
  cli: 'ocmgr routing templates',
  route: 'GET /v1/routing-templates',
  handler: async () => ({ templates: ROUTING_RULE_TEMPLATES }),
});

export const list_routing_rules = defineTool({
  name: 'list_routing_rules',
  privacy: TOOL_PRIVACY.list_routing_rules,
  title: 'List routing rules',
  description:
    'Includes window_days deliveryStats, state and Slack readiness; member_id selects explicit follows with merges resolved. Every rule that sends community activity into a Slack channel, with what each one has actually delivered. Read this before creating one: rules overlap silently — two rules matching the same event post the same thing twice — and the delivery counts beside each rule are how you tell "nothing has happened" from "this rule cannot post". A rule with skipped deliveries is misconfigured, not quiet, and `lastFailure` says which.',
  input: ListRoutingRulesInput,
  output: ListRoutingRulesOutput,
  annotations: READ('List routing rules'),
  write: false,
  cli: 'ocmgr routing rule list',
  route: 'GET /v1/routing-rules',
  handler: (ctx, input) =>
    ctx.run((tx) =>
      listRoutingRules(tx, {
        ...(input.segment === undefined ? {} : { segment: input.segment }),
        windowDays: input.window_days,
        ...(input.member_id !== undefined ? { memberId: input.member_id } : {}),
        ...(input.source !== undefined ? { source: input.source as SourceKind } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.include_deleted !== undefined ? { includeDeleted: input.include_deleted } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      }),
    ),
});

export const get_routing_rule = defineTool({
  name: 'get_routing_rule',
  privacy: TOOL_PRIVACY.get_routing_rule,
  title: 'Read a routing rule',
  description:
    'Read one routing rule by id or name, including archived rules and lifetime delivery counts.',
  input: DeleteRoutingRuleInput,
  output: RoutingRuleView,
  annotations: READ('Read a routing rule'),
  write: false,
  cli: 'ocmgr routing rule show',
  route: 'GET /v1/routing-rules/{id}',
  handler: (ctx, input) => ctx.run((tx) => getRoutingRule(tx, input.rule)),
});

export const create_routing_rule = defineTool({
  name: 'create_routing_rule',
  privacy: TOOL_PRIVACY.create_routing_rule,
  title: 'Create a routing rule',
  description:
    'Send matching community activity into a Slack channel, or as a direct message to one person on your team (`destination_user_id`, or `destination_user_email`, instead of `destination_channel_id`). A **segment rule** — event_types `segment.entered` / `segment.left` and `filter.segment`, no source — posts the member card when somebody enters or leaves that segment. This is the one tool in Datum that makes the software *write* somewhere a customer can see, so it needs the admin scope and it checks before it agrees: the destination must be a Slack Web API connection whose token holds `chat:write` — plus `im:write` when the rule names a person — and a rule that cannot post is refused with the scope and the reinstall step named rather than created and left silently broken. Create it with enabled false to save a draft before its token is ready. Disabled drafts still require an existing Slack Web API connection. Two defaults are worth knowing: no event types means every type the source reports, and `not_team` is on, so the workspace’s own staff are left out unless you say otherwise.',
  input: CreateRoutingRuleInput,
  output: RoutingRuleView,
  annotations: WRITE('Create a routing rule', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr routing rule create',
  route: 'POST /v1/routing-rules',
  handler: async (ctx, input) => {
    requireRoutingAdmin(ctx, 'create_routing_rule');
    const checkDestination = await routingChecker(
      ctx,
      input.enabled === false ? undefined : input.destination_connection_id,
    );
    return ctx.run((tx) =>
      createRoutingRule(tx, {
        name: input.name,
        ...(input.source !== undefined ? { source: input.source as SourceKind } : {}),
        destinationConnectionId: input.destination_connection_id,
        ...(input.destination_user_email !== undefined
          ? { destinationUserEmail: input.destination_user_email }
          : {}),
        checkDestination,
        actor: ctx.actor,
        ...(input.destination_channel_id !== undefined
          ? { destinationChannelId: input.destination_channel_id }
          : {}),
        ...(input.destination_user_id !== undefined
          ? { destinationUserId: input.destination_user_id }
          : {}),
        ...(input.event_types !== undefined ? { eventTypes: input.event_types } : {}),
        ...(input.filter !== undefined ? { filter: input.filter } : {}),
        ...(input.destination_channel_name !== undefined
          ? { destinationChannelName: input.destination_channel_name }
          : {}),
        ...(input.destination_user_name !== undefined
          ? { destinationUserName: input.destination_user_name }
          : {}),
        ...(input.template !== undefined ? { template: input.template } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      }),
    );
  },
});

export const update_routing_rule = defineTool({
  name: 'update_routing_rule',
  privacy: TOOL_PRIVACY.update_routing_rule,
  title: 'Change a routing rule',
  description:
    'Change a rule: rename it, narrow the filter, move it to another channel or to a person, or switch it on and off. The filter is replaced whole rather than merged — a partial merge of a negation (`not_team`) is exactly how somebody ends up routing their own team by accident. Switching a rule on re-checks that its destination holds `chat:write` — and `im:write` too, when it names a person; renaming one asks Slack nothing.',
  input: UpdateRoutingRuleInput,
  output: RoutingRuleView,
  annotations: WRITE('Change a routing rule', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr routing rule update',
  route: 'PATCH /v1/routing-rules/{id}',
  handler: async (ctx, input) => {
    requireRoutingAdmin(ctx, 'update_routing_rule');
    const existing = await ctx.run((tx) => getRoutingRule(tx, input.rule));
    if (existing.deletedAt !== undefined)
      throw new RequestRefusedError('CONFLICT', 'This routing rule is archived.');
    const needsCheck =
      (input.enabled ?? existing.enabled) &&
      (input.enabled === true ||
        input.destination_connection_id !== undefined ||
        input.destination_channel_id !== undefined ||
        input.destination_user_id !== undefined ||
        input.destination_user_email !== undefined);
    const checkDestination = await routingChecker(
      ctx,
      needsCheck
        ? (input.destination_connection_id ?? existing.destination.connectionId)
        : undefined,
    );
    return ctx.run((tx) =>
      updateRoutingRule(tx, {
        rule: input.rule,
        ...(input.destination_user_email === undefined
          ? {}
          : { destinationUserEmail: input.destination_user_email }),
        checkDestination,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.event_types !== undefined ? { eventTypes: input.event_types } : {}),
        ...(input.filter !== undefined ? { filter: input.filter } : {}),
        ...(input.destination_connection_id !== undefined
          ? { destinationConnectionId: input.destination_connection_id }
          : {}),
        ...(input.destination_channel_id !== undefined
          ? { destinationChannelId: input.destination_channel_id }
          : {}),
        ...(input.destination_channel_name !== undefined
          ? { destinationChannelName: input.destination_channel_name }
          : {}),
        ...(input.destination_user_id !== undefined
          ? { destinationUserId: input.destination_user_id }
          : {}),
        ...(input.destination_user_name !== undefined
          ? { destinationUserName: input.destination_user_name }
          : {}),
        ...(input.template !== undefined ? { template: input.template } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        actor: ctx.actor,
      }),
    );
  },
});

export const delete_routing_rule = defineTool({
  name: 'delete_routing_rule',
  privacy: TOOL_PRIVACY.delete_routing_rule,
  title: 'Archive a routing rule',
  description:
    'Stop a rule and hide it. The row stays, keeping its id, because the deliveries it made are a record of messages that went into somebody’s Slack and that record has to remain legible after the rule is tidied away. Use update_routing_rule with enabled false when you only want to pause it.',
  input: DeleteRoutingRuleInput,
  output: DeleteRoutingRuleOutput,
  annotations: WRITE('Archive a routing rule', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr routing rule delete',
  route: 'POST /v1/routing-rules/{id}/delete',
  handler: (ctx, input) => {
    requireRoutingAdmin(ctx, 'delete_routing_rule');
    return ctx.run((tx) => deleteRoutingRule(tx, { rule: input.rule, actor: ctx.actor }));
  },
});

export const list_routing_deliveries = defineTool({
  name: 'list_routing_deliveries',
  privacy: TOOL_PRIVACY.list_routing_deliveries,
  title: 'List routing deliveries',
  description:
    'What each rule actually posted, and what it did not. One row per (rule, activity event) — that pair is unique, which is what stops a replayed webhook posting twice — carrying the status, the attempt count, Slack’s message timestamp and the reason for anything that failed. This is the tool to reach for when somebody says "routing is broken": a wall of `skipped` with `missing_scope` on them is a different problem from an empty list.',
  input: ListRoutingDeliveriesInput,
  output: ListRoutingDeliveriesOutput,
  annotations: READ('List routing deliveries'),
  write: false,
  cli: 'ocmgr routing deliveries',
  route: 'GET /v1/routing-deliveries',
  handler: (ctx, input) =>
    ctx.run((tx) =>
      listDeliveries(tx, {
        ...((input.rule ?? input.rule_id) !== undefined
          ? { ruleId: (input.rule ?? input.rule_id) as string }
          : {}),
        ...(input.member_id !== undefined ? { memberId: input.member_id } : {}),
        ...(input.activity_ids !== undefined ? { activityIds: input.activity_ids } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      }),
    ),
});

export const send_routing_test = defineTool({
  name: 'send_routing_test',
  privacy: TOOL_PRIVACY.send_routing_test,
  title: 'Send a test message',
  description:
    'Post one message to a rule’s destination — a channel, or the person it direct-messages — so somebody can see what routing looks like before switching it on. Give `connection_id` and `user_id` instead of `rule` to send the same card to one person with no rule at all, which is how somebody answers "can this instance reach me in Slack?" before writing anything. It is the real card with invented content, not "Hello from Datum". The rule’s filter is deliberately not consulted: the question is whether the token, the scope and the bot’s membership of the channel are in order, and a test that also had to find a matching event would fail on a quiet workspace for a reason that has nothing to do with what was being tested. It reports `sent: false` with a reason rather than throwing, because every failure here is one somebody can fix. Pass the event’s data.event_id as event_id for actions responding to an event; Datum derives the retry key. Add idempotency_key only to separate workflows for the same event/tool. Completed retries return the first result even if text changes, with replayed: true and input_differed: true when different.',
  input: SendRoutingTestInput,
  output: SendRoutingTestOutput,
  annotations: WRITE('Send a test message', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr routing test',
  route: 'POST /v1/routing-rules/{id}/test',
  handler: async (ctx, input) => {
    requireRoutingAdmin(ctx, 'send_routing_test');
    const request =
      input.rule === undefined
        ? { connectionId: input.connection_id as string, userId: input.user_id as string }
        : { rule: input.rule };
    return runRoutingTest(ctx.run, request, {
      ...(input.dryRun === undefined ? {} : { dryRun: input.dryRun }),
      ...(input.idempotency_key === undefined ? {} : { idempotency_key: input.idempotency_key }),
      ...(input.event_id === undefined ? {} : { event_id: input.event_id }),
      actor: ctx.actor,
      connectorFor: connectorForConnection,
      posterFor: (row, credentials) => posterFor(row, ctx.credentialEnv ?? {}, credentials),
    });
  },
});

export const list_discovered_targets = defineTool({
  name: 'list_discovered_targets',
  privacy: TOOL_PRIVACY.list_discovered_targets,
  title: 'List what a source exposes',
  description:
    'Ask a connection what it has: Slack’s public channels, a GitHub org’s repositories, a Discourse site’s categories — with the ids a routing rule stores and the names a person reads. This is what you call before create_routing_rule, because a rule takes Slack’s C… id and nobody knows one by heart. `selectable` says which of them a rule can actually post to (live Slack channels, and nothing else — a repository is something to filter on), and `note` says why not. For Typeform, details lists forms; pass resource_id to read that form’s email question references and page to browse more forms. It reads form structure only, never submitted answers. For Luma, pass resource_id as an event ID to read its current guest statuses and source timestamps; pass the returned nextCursor as cursor for the next page. This is current state, not registration history, and omits profile fields and unanswered invitations. It reads from the source over the network and writes nothing.',
  input: ListDiscoveredTargetsInput,
  output: ListDiscoveredTargetsOutput,
  annotations: {
    title: 'List what a source exposes',
    readOnlyHint: true,
    idempotentHint: true,
    destructiveHint: false,
    // This read leaves the database: it asks Slack, GitHub or
    // Discourse, so the answer changes when somebody makes a channel.
    openWorldHint: true,
  },
  write: false,
  cli: 'ocmgr connection discover',
  route: 'GET /v1/connections/{id}/discover',
  handler: async (ctx, input) => {
    const row = await ctx.run((tx) => connectionForRouting(tx, input.connection_id));
    if (row === undefined) {
      throw new ConnectionNotFoundError(input.connection_id);
    }
    const connector = connectorForConnection(row);
    if (connector === undefined) {
      throw new UnknownConnectorError(row.id, row.kind);
    }
    // The checked config (a canonical path) is what the connector reads; the
    // stored row is what credential resolution compares against the database,
    // and a symlinked or `..` path that passed the check is not equal to it.
    let checked: Record<string, unknown>;
    try {
      checked = await checkConnectionPaths(connector, row.config, ctx);
    } catch (err) {
      if (err instanceof PathOutsideImportRootError)
        return {
          connectionId: row.id,
          kind: row.kind,
          connector: connector.name,
          targets: [],
          details: {},
          ok: false as const,
          message: err.message,
        };
      throw err;
    }
    const pieceStore = connector.durableState
      ? (await ctx.run((tx) => readPieceStore(tx, row.id))).store
      : undefined;
    // Not `ctx.run`: `discover` is a network call, and a transaction held
    // across one sits on a pooled connection under a 30-second statement
    // timeout for as long as the vendor takes.
    return runDiscover(
      { ...row, config: checked },
      connector,
      credentialsFor(
        connector,
        ctx.credentialEnv ?? {},
        await resolveConnectionCredentials(ctx.run, row, connectorForConnection),
      ),
      {
        // The people half of the answer, narrowed to the ones a rule could
        // actually be pointed at. Its own short transaction, opened after the
        // vendor call rather than held across it.
        discovery: {
          resourceId: input.resource_id,
          pageSize: input.page_size,
          page: input.page,
          cursor: input.cursor,
        },
        canDirectMessage: (userIds) => ctx.run((tx) => teamSlackUserIds(tx, row.id, userIds)),
        ...(pieceStore !== undefined ? { pieceStore } : {}),
      },
    );
  },
});

export const send_member_card = // -------------------------------------------------------------------------
  // Send a member card to Slack
  // -------------------------------------------------------------------------

  defineTool({
    name: 'send_member_card',
    privacy: TOOL_PRIVACY.send_member_card,
    title: 'Send one person’s card to Slack',
    description:
      'Post the routing card for one person into a channel, or direct-message it to a colleague — now, because you decided it was worth somebody’s attention, with no rule involved. It is the real card built from the graph: who they are, every account linked to them, when they were first seen, and what they last did — with a footer saying who sent it, because a card that arrives out of nowhere needs to say where it came from. Give exactly one of channel_id, user_id or user_email; user_email resolves only team members on this Slack connection. Pass activity_id to lead with that contribution’s title and metadata instead of the latest activity; `list_discovered_targets` reports both. A person destination must be one of your own team: a message about a community member, to a community member, is outreach, and this refuses it. One card per person per minute, so a retry loop cannot turn into thirty messages. No email address ever reaches the card. Pass the event’s data.event_id as event_id for actions responding to an event; Datum derives the retry key. Add idempotency_key only to separate workflows for the same event/tool. Completed retries return the first result even if text changes, with replayed: true and input_differed: true when different.',
    input: SendMemberCardInput,
    output: SendMemberCardOutput,
    annotations: WRITE('Send one person’s card to Slack', false),
    write: true,
    adminOnly: true,
    cli: 'ocmgr members send-card',
    route: 'POST /v1/members/{id}/send-card',
    handler: async (ctx, input) => {
      requireRoutingAdmin(ctx, 'send_member_card');
      // The one-card-per-person-per-minute cooldown is `sendMemberCard`'s own,
      // taken in its own short transaction before anything reaches Slack.
      return sendMemberCard(
        {
          ...(input.idempotency_key === undefined
            ? {}
            : { idempotency_key: input.idempotency_key }),
          ...(input.event_id === undefined ? {} : { event_id: input.event_id }),
          ...(input.dryRun === undefined ? {} : { dryRun: input.dryRun }),
          memberId: input.member_id,
          connectionId: input.connection_id,
          ...(input.channel_id !== undefined ? { channelId: input.channel_id } : {}),
          ...(input.user_id !== undefined ? { userId: input.user_id } : {}),
          ...(input.user_email !== undefined ? { userEmail: input.user_email } : {}),
          ...(input.activity_id !== undefined ? { activityId: input.activity_id } : {}),
          ...(input.note !== undefined ? { note: input.note } : {}),
        },
        {
          run: ctx.run,
          actor: ctx.actor,
          // The card links to the member's page on this instance.
          ...(ctx.publicUrl === undefined ? {} : { publicUrl: ctx.publicUrl }),
          posterFor: async (connectionId: string) => {
            const row = await ctx.run((tx) => connectionForRouting(tx, connectionId));
            return row === undefined
              ? { skip: `connection ${connectionId} is not in this workspace` }
              : posterFor(
                  row,
                  ctx.credentialEnv ?? {},
                  await resolveConnectionCredentials(ctx.run, row, connectorForConnection, {
                    dryRun: input.dryRun === true,
                  }),
                );
          },
        },
      );
    },
  });

export const send_organisation_card = defineTool({
  name: 'send_organisation_card',
  privacy: TOOL_PRIVACY.send_organisation_card,
  title: 'Send one organisation’s card to Slack',
  description:
    'Post one organisation’s card into a channel, or direct-message it to a colleague — now, because you decided it was worth somebody’s attention, with no rule involved. The card is built from the graph with your own staff left out: the name and domain (or GitHub org), how many of the community are in it, the title of the most recent activity by one of them in the last 90 days (titles and metadata only, never message text), the three most active of them by name, the employee count only when BYO enrichment set it, a link to the organisation’s page, and a footer saying who sent it. No email address ever reaches it. Give exactly one of channel_id, user_id or user_email; a person destination must be one of your own team. An organisation only your staff are in, one an admin excluded, or one that dissolved is refused. One card per organisation per minute. Pass the event’s data.event_id as event_id for actions responding to an event; Datum derives the retry key. Add idempotency_key only to separate workflows for the same event/tool. Completed retries return the first result even if text changes, with replayed: true and input_differed: true when different.',
  input: SendOrganisationCardInput,
  output: SendOrganisationCardOutput,
  annotations: WRITE('Send one organisation’s card to Slack', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr organisations send-card',
  route: 'POST /v1/organisations/{id}/send-card',
  handler: async (ctx, input) => {
    requireRoutingAdmin(ctx, 'send_organisation_card');
    return sendOrganisationCard(
      {
        ...(input.idempotency_key === undefined ? {} : { idempotency_key: input.idempotency_key }),
        ...(input.event_id === undefined ? {} : { event_id: input.event_id }),
        ...(input.dryRun === undefined ? {} : { dryRun: input.dryRun }),
        organisation: input.id,
        connectionId: input.connection_id,
        ...(input.channel_id !== undefined ? { channelId: input.channel_id } : {}),
        ...(input.user_id !== undefined ? { userId: input.user_id } : {}),
        ...(input.user_email !== undefined ? { userEmail: input.user_email } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
      },
      {
        run: ctx.run,
        actor: ctx.actor,
        ...(ctx.publicUrl === undefined ? {} : { publicUrl: ctx.publicUrl }),
        posterFor: async (connectionId: string) => {
          const row = await ctx.run((tx) => connectionForRouting(tx, connectionId));
          return row === undefined
            ? { skip: `connection ${connectionId} is not in this workspace` }
            : posterFor(
                row,
                ctx.credentialEnv ?? {},
                await resolveConnectionCredentials(ctx.run, row, connectorForConnection, {
                  dryRun: input.dryRun === true,
                }),
              );
        },
      },
    );
  },
});
