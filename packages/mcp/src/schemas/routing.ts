import {
  DeliveryStats,
  DeliveryWindowDays,
  DiscoveryOptions,
  expectedFields,
  RoutingFilterInput as RoutingFilterSchema,
  SourceKind,
} from '@ocmgr/core';
import {
  IdempotencyEventId,
  IdempotencyKey,
  IdempotencyResult,
  RoutingReadiness,
} from '@ocmgr/engine';

import { z } from 'zod';

import { cursor, DeliveryView, limit, organisationRef, routingRuleRef } from './shared.js';

export const RoutingRuleView = z.object({
  warnings: z.array(z.string()).optional(),
  state: z.enum(['active', 'paused', 'draft', 'disabled', 'archived']).optional(),
  referenceLabels: z
    .record(z.string(), z.string())
    .optional()
    .describe('Current tag and segment names keyed by the stable ids in the saved filter.'),
  member: z.object({ id: z.uuid(), name: z.string().optional() }).optional(),
  id: z.string().describe('The rule id.'),
  name: z.string().describe('What somebody called it, e.g. "New issues → #support".'),
  source: z
    .string()
    .optional()
    .describe('The source whose activity this rule watches. Absent on a segment rule.'),
  segment: z
    .object({ id: z.string(), name: z.string() })
    .optional()
    .describe(
      'On a segment rule: the segment it watches. Its cards say who entered or left it (ADR 0036).',
    ),
  eventTypes: z
    .array(z.string())
    .describe('The event types it matches. Empty means every type the source reports.'),
  filter: RoutingFilterSchema.describe('The clauses, with the defaults filled in.'),
  destination: z
    .object({
      kind: z
        .enum(['channel', 'user'])
        .describe('Choose a channel or a direct message to one staff member.'),
      connectionId: z.string().describe('The Slack or Teams connection that does the posting.'),
      connectionName: z.string().optional().describe('That connection’s display name.'),
      channelId: z
        .string()
        .optional()
        .describe('The channel ID, or the private conversation handle once opened.'),
      channelName: z
        .string()
        .optional()
        .describe(
          'The channel’s name when it was last discovered. Cosmetic: nothing routes on it.',
        ),
      userId: z
        .string()
        .optional()
        .describe('The Slack or Entra ID for the person, on a `user` destination.'),
      userName: z.string().optional().describe('That person’s handle, for the screen.'),
    })
    .describe('Where matching activity is posted: a channel, or one person’s DM.'),
  template: z.string().optional().describe('An override for the message’s headline, if any.'),
  enabled: z.boolean().describe('False means it matches nothing and posts nothing.'),
  createdAt: z.iso.datetime().describe('When it was created.'),
  updatedAt: z.iso.datetime().describe('When it last changed.'),
  deletedAt: z.iso.datetime().optional().describe('Set when it was archived; it keeps its id.'),
  deliveries: z
    .object({
      sent: z.int(),
      pending: z.int(),
      failed: z.int(),
      skipped: z.int(),
    })
    .describe(
      'Delivery counts. A skipped card could not be posted. Check the reason before retrying.',
    ),
  lastFailure: z
    .object({ at: z.iso.datetime(), reason: z.string() })
    .optional()
    .describe('The most recent failure or skip, in the vendor’s own words.'),
});

export const ListRoutingRulesInput = z.strictObject({
  segment: z.string().min(1).optional().describe('Only entries using this segment, by id or name.'),
  window_days: DeliveryWindowDays,
  member_id: z
    .uuid()
    .optional()
    .describe('Rules explicitly following this member, including merged ids.'),
  source: SourceKind.optional().describe('Only rules watching this source.'),
  enabled: z.boolean().optional().describe('true for live rules, false for switched-off ones.'),
  include_deleted: z.boolean().optional().describe('Include archived rules; they keep their ids.'),
  limit: limit.optional(),
  cursor: cursor.optional(),
});

export const ListRoutingRulesOutput = z.object({
  readiness: z.array(RoutingReadiness),
  readinessSummary: z.object({
    ready: z.boolean(),
    reason: z.string().optional(),
    hint: z.string().optional(),
  }),
  rules: z
    .array(
      RoutingRuleView.extend({
        deliveryStats: DeliveryStats,
        state: z.enum(['active', 'paused', 'draft', 'disabled', 'archived']),
        stateReason: z.enum(['missing_scope', 'needs_reauth', 'disconnected']).optional(),
      }),
    )
    .describe('The rules, by name.'),
  total: z.int().describe('How many match, before the limit.'),
  limit: z.int().describe('The page size used.'),
  nextCursor: z.string().optional().describe('Pass back as `cursor` for the next page.'),
});

export const CreateRoutingRuleInput = z.strictObject({
  name: z.string().min(1).describe('What to call it. Names are how people address a rule.'),
  source: SourceKind.optional().describe(
    'The source whose activity to watch: github, slack, discourse, csv, generic (Push API: webhooks and pushes), and the other source kinds. Omit for a segment rule, a member watch, or a rule with organisation_tags across all sources.',
  ),
  event_types: z
    .array(z.string())
    .optional()
    .describe(
      'Event types to match, e.g. ["issue_opened"]. Omit for every type the source reports — which is what somebody who has not thought about types yet means. `["segment.entered", "segment.left"]` (either or both) makes a segment rule, with `filter.segment` naming the segment.',
    ),
  filter: RoutingFilterSchema.optional(),
  destination_connection_id: z
    .uuid()
    .describe('A Slack Web API or Microsoft Teams connection. Slack exports cannot post.'),
  destination_channel_id: z
    .string()
    .min(1)
    .optional()
    .describe('Use the channel ID from list_discovered_targets. Give this or a person.'),
  destination_channel_name: z
    .string()
    .optional()
    .describe('The channel’s name, for the screen. Nothing routes on it.'),
  destination_user_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      'A staff member from list_discovered_targets. Use the Slack user ID or Microsoft Entra object ID.',
    ),
  destination_user_email: z
    .string()
    .min(3)
    .optional()
    .describe('Resolve a staff member by address on the destination connection.'),
  destination_user_name: z
    .string()
    .optional()
    .describe('That person’s handle, for the screen. Nothing routes on it.'),
  template: z
    .string()
    .optional()
    .describe('Replace the message’s headline. The rest of the card is unchanged.'),
  enabled: z
    .boolean()
    .optional()
    .describe(
      'Defaults to true. A rule created disabled skips the permission check, which is how you save one before the app exists.',
    ),
});

const UpdateRoutingRuleInputFields = z.strictObject({
  rule: routingRuleRef,
  destination_user_email: z
    .email()
    .optional()
    .describe('Move to a teammate by email on the destination Slack or Teams connection.'),
  name: z.string().min(1).optional().describe('Rename it.'),
  event_types: z.array(z.string()).optional().describe('Replaces the list of types.'),
  filter: RoutingFilterSchema.optional().describe(
    'Replaces the filter whole. Not merged: a partial merge of a negation (not_team) is how somebody ends up routing their own team by accident.',
  ),
  destination_connection_id: z.uuid().optional().describe('Post through a different connection.'),
  destination_channel_id: z
    .string()
    .min(1)
    .optional()
    .describe('Post in a different channel. Moving a DM rule to a channel clears the person.'),
  destination_channel_name: z
    .string()
    .optional()
    .describe('The new channel’s name, for the screen.'),
  destination_user_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Use the discovered Slack or Teams user ID. This clears the channel and checks DM permission.',
    ),
  destination_user_name: z.string().optional().describe('That person’s handle, for the screen.'),
  template: z.string().nullable().optional().describe('null clears the override.'),
  enabled: z
    .boolean()
    .optional()
    .describe('Switching a rule on checks that its destination can post.'),
});
export const UpdateRoutingRuleInput = UpdateRoutingRuleInputFields.extend({
  expected: expectedFields(
    UpdateRoutingRuleInputFields.shape,
    'name',
    'event_types',
    'filter',
    'destination_connection_id',
    'destination_channel_id',
    'destination_channel_name',
    'destination_user_id',
    'destination_user_name',
    'template',
    'enabled',
  ),
});

export const DeleteRoutingRuleInput = z.strictObject({ rule: routingRuleRef });

export const DeleteRoutingRuleOutput = z.object({
  id: z.string().describe('The rule id, which the row keeps.'),
  name: z.string().describe('Its name.'),
  deletedAt: z.iso.datetime().describe('When it was archived.'),
  deliveries: z.int().describe('Deliveries it made, which stay on the record.'),
});

export const ListRoutingDeliveriesInput = z
  .strictObject({
    rule: routingRuleRef
      .optional()
      .describe('Only this rule’s deliveries, by name or id. Alias of rule_id; give only one.'),
    rule_id: routingRuleRef
      .optional()
      .describe('Only this rule’s deliveries, by name (case-insensitively) or by id.'),
    member_id: z
      .uuid()
      .optional()
      .describe('Everything routed about one person. Merged ids are followed to the survivor.'),
    activity_ids: z
      .array(z.uuid())
      .optional()
      .describe(
        'Deliveries for these activity events — what an activity feed’s "routed" chips read.',
      ),
    status: z
      .enum(['pending', 'sent', 'failed', 'skipped', 'held'])
      .optional()
      .describe('Only deliveries in this state.'),
    limit: limit.optional(),
    cursor: cursor.optional(),
  })
  .refine((input) => input.rule === undefined || input.rule_id === undefined, {
    message: 'Give rule or rule_id, not both.',
  });

export const ListRoutingDeliveriesOutput = z.object({
  deliveries: z.array(DeliveryView).describe('Newest first.'),
  total: z.int().describe('How many match, before the limit.'),
  limit: z.int().describe('The page size used.'),
  nextCursor: z.string().optional().describe('Pass back as `cursor` for the next page.'),
});

export const SendRoutingTestInput = z
  .strictObject({
    dryRun: z
      .boolean()
      .optional()
      .describe('Validate and render the card without posting or consuming a cooldown.'),
    idempotency_key: IdempotencyKey,
    event_id: IdempotencyEventId,
    rule: routingRuleRef
      .optional()
      .describe(
        'The rule whose destination to post a test message to. The rule’s filter is not consulted: this proves the destination is reachable, not that anything matches.',
      ),
    connection_id: z
      .uuid()
      .optional()
      .describe(
        'With `user_id`: send the sample card to a person with no rule at all. The Slack or Teams connection that posts it.',
      ),
    user_id: z
      .string()
      .min(1)
      .optional()
      .describe(
        'With connection_id, direct-message a staff member by Slack user ID or Entra object ID.',
      ),
  })
  .refine(
    (v) => (v.rule !== undefined) !== (v.connection_id !== undefined && v.user_id !== undefined),
    {
      message:
        'give either `rule`, or `connection_id` and `user_id` together — a test goes to one destination',
    },
  );

export const SendRoutingTestOutput = z.object({
  ...IdempotencyResult,
  dryRun: z.boolean().optional(),
  wouldSend: z.boolean().optional(),
  preview: z.object({ text: z.string(), blocks: z.array(z.unknown()).readonly() }).optional(),
  ruleId: z.string().optional().describe('The rule tested; absent for an ad-hoc test.'),
  channelId: z.string().describe('Channel ID or private conversation handle.'),
  userId: z.string().optional().describe('The person it was sent to, when it was sent to one.'),
  sent: z.boolean().describe('False when it did not go; `reason` says why.'),
  slackTs: z.string().optional().describe('Slack timestamp or Teams message ID.'),
  reason: z
    .string()
    .optional()
    .describe(
      'Why it did not go — a missing scope, a channel the bot is not in, a person it cannot DM.',
    ),
});

export const ListDiscoveredTargetsInput = z.strictObject({
  connection_id: z.uuid().describe('The connection to ask, as `list_connections` reports it.'),
  resource_id: DiscoveryOptions.shape.resourceId,
  page_size: DiscoveryOptions.shape.pageSize,
  page: DiscoveryOptions.shape.page,
  // Private agent envelopes include authenticated encryption overhead. The
  // connector still validates the unwrapped provider cursor against 2048.
  cursor: z.union([
    DiscoveryOptions.shape.cursor,
    z
      .string()
      .regex(/^ap1\..*/, 'Invalid string: must start with "ap1."')
      .max(8192),
  ]),
});

export const ListDiscoveredTargetsOutput = z.object({
  ok: z.literal(false).optional().describe('False when the import path policy refused discovery.'),
  message: z.string().optional(),
  connectionId: z.string().describe('The connection asked.'),
  kind: z.string().describe('Its source kind.'),
  connector: z.string().describe('Which connector answered.'),
  targets: z
    .array(
      z.object({
        kind: z
          .string()
          .describe(
            '`channel` and `user` (Slack and Teams), `repo` (GitHub), `category` (Discourse). A `user` is somebody a rule can direct-message.',
          ),
        id: z.string().describe('What a rule stores: C0123, U0123, acme/widgets, 7.'),
        name: z.string().describe('What a person reads: support, ada, acme/widgets, How-to.'),
        selectable: z
          .boolean()
          .describe(
            'Whether a routing rule can post here. Only Slack and Teams channels and staff can be selected.',
          ),
        note: z
          .string()
          .optional()
          .describe(
            'Why it is not selectable, or something worth saying beside it — "archived", "the bot is not in this channel yet".',
          ),
      }),
    )
    .describe('What the source exposes, normalised across connectors.'),
  details: z
    .looseObject({
      roster: z
        .unknown()
        .optional()
        .describe(
          'Luma only, with resource_id: the event’s current guest statuses. Withheld from agents in pseudonymous workspaces, because a guest list is a list of community members.',
        ),
    })
    .describe('The connector’s own answer about itself: the team, the site, the org.'),
});

// ---------------------------------------------------------------------------
// Sending one person's card
// ---------------------------------------------------------------------------

export const SendMemberCardInput = z
  .strictObject({
    action_id: z
      .uuid()
      .optional()
      .describe(
        'Link your approved or attempted team_card action for this member. A provider receipt confirms posting to the team only.',
      ),
    dryRun: z
      .boolean()
      .optional()
      .describe('Validate and render the card without posting or consuming a cooldown.'),
    idempotency_key: IdempotencyKey,
    event_id: IdempotencyEventId,
    member_id: z
      .uuid()
      .describe('Whose card to send, as search_members or get_member reports the id.'),
    connection_id: z
      .uuid()
      .describe('The Slack Web API or Microsoft Teams connection that sends this card.'),
    channel_id: z
      .string()
      .optional()
      .describe(
        'A channel to post into, as `list_discovered_targets` reports it. Give exactly one of channel_id, user_id or user_email.',
      ),
    user_id: z
      .string()
      .optional()
      .describe(
        'A person to direct-message, as `list_discovered_targets` reports it. Only your own team may be direct-messaged: a DM about somebody, to somebody who never installed this app, is outreach and is refused.',
      ),
    user_email: z
      .string()
      .trim()
      .email()
      .optional()
      .describe(
        'Resolve an address to a Slack or Teams user on this connection, team members only. Unknown and non-team addresses are refused alike; this is not a people search.',
      ),
    activity_id: z
      .uuid()
      .optional()
      .describe(
        'Lead with this activity instead of the latest. Must belong to the member after merges, otherwise USAGE. Titles and metadata only; distinct from the outbound event_id used for retries.',
      ),
    note: z
      .string()
      .max(200)
      .optional()
      .describe(
        'One short line of your own above the card, e.g. "worth a reply". Escaped, never message text from the community.',
      ),
  })
  .refine(
    (input) =>
      [input.channel_id, input.user_id, input.user_email].filter((value) => value !== undefined)
        .length === 1,
    'Give exactly one of channel_id, user_id or user_email',
  );

export const SendMemberCardOutput = z.object({
  ...IdempotencyResult,
  dryRun: z.boolean().optional(),
  wouldSend: z.boolean().optional(),
  preview: z.object({ text: z.string(), blocks: z.array(z.unknown()).readonly() }).optional(),
  memberId: z.string().describe('Whose card was sent.'),
  channelId: z.string().describe('Channel ID or private conversation handle.'),
  userId: z.string().optional().describe('The person, when it was a direct message.'),
  sent: z
    .boolean()
    .describe('False with a reason rather than an error: every failure here is fixable.'),
  slackTs: z.string().optional().describe('Slack timestamp or Teams message ID.'),
  reason: z
    .string()
    .optional()
    .describe(
      'Why it did not go, or an audit warning after the provider accepted it. Check sent before retrying.',
    ),
});

// ---------------------------------------------------------------------------
// Sending one organisation's card
// ---------------------------------------------------------------------------

export const SendOrganisationCardInput = z
  .strictObject({
    dryRun: z
      .boolean()
      .optional()
      .describe('Validate and render the card without posting or consuming a cooldown.'),
    idempotency_key: IdempotencyKey,
    event_id: IdempotencyEventId,
    id: organisationRef.describe(
      'Whose card to send: an organisation by key ("domain:acme.io", "github:acme") or by id, as list_organisations or get_organisation reports it.',
    ),
    connection_id: z
      .uuid()
      .describe('The Slack Web API or Microsoft Teams connection that sends this card.'),
    channel_id: z
      .string()
      .optional()
      .describe(
        'A channel to post into, as `list_discovered_targets` reports it. Give exactly one of channel_id, user_id or user_email.',
      ),
    user_id: z
      .string()
      .optional()
      .describe(
        'A person to direct-message, as `list_discovered_targets` reports it. Only your own team may be direct-messaged; anybody else is refused.',
      ),
    user_email: z
      .string()
      .trim()
      .email()
      .optional()
      .describe(
        'Resolve an address to a Slack or Teams user on this connection, team members only. Unknown and non-team addresses are refused alike; this is not a people search.',
      ),
    note: z
      .string()
      .max(200)
      .optional()
      .describe('One short line of your own above the card, e.g. "renewal next month". Escaped.'),
  })
  .refine(
    (input) =>
      [input.channel_id, input.user_id, input.user_email].filter((value) => value !== undefined)
        .length === 1,
    'Give exactly one of channel_id, user_id or user_email',
  );

export const SendOrganisationCardOutput = z.object({
  ...IdempotencyResult,
  dryRun: z.boolean().optional(),
  wouldSend: z.boolean().optional(),
  preview: z.object({ text: z.string(), blocks: z.array(z.unknown()).readonly() }).optional(),
  organisationId: z.string().describe('Whose card was sent, by id.'),
  channelId: z.string().describe('Channel ID or private conversation handle.'),
  userId: z.string().optional().describe('The person, when it was a direct message.'),
  sent: z
    .boolean()
    .describe('False with a reason rather than an error: every failure here is fixable.'),
  slackTs: z.string().optional().describe('Slack timestamp or Teams message ID.'),
  reason: z
    .string()
    .optional()
    .describe(
      'Why it did not go, or an audit warning after the provider accepted it. Check sent before retrying.',
    ),
});
