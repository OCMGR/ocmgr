import {
  type Actor,
  checkExpected,
  type DeliveryStats,
  type Expected,
  SourceKind,
} from '@ocmgr/core';
import { clockNow, lockWorkspace, requireGraphFence, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { auditDecision } from '../decision-audit.js';
import { deliveryStats } from '../delivery-stats.js';
import { notErasedIdentitySql } from '../erasedGuard.js';
import { RequestRefusedError, RoutingRuleNotFoundError, RoutingTriggerError } from '../errors.js';
import { memberAliasIds, resolveMemberId, resolveMemberIds } from '../member-resolution.js';
import { clampLimit, decodeCursor, encodeCursor } from '../query-helpers.js';
import { RoutingFilter } from '../routing-match.js';
import {
  expectedFilterReferences,
  filterReferences,
  filterReferenceView,
} from '../segment-filter-references.js';
import { getSegment } from '../segment-store.js';
import { segmentFieldCatalogue } from '../segment-surface.js';
import { routingSegmentReference } from '../segment-usage.js';
import {
  assertCanPost,
  assertDmDestinationIsTeam,
  type CheckDestination,
  destinationFrom,
  slackUserIdForEmail,
  validateRoutingTarget,
} from './destinations.js';
import { type RoutingReadiness, routingReadiness } from './readiness.js';
import { settleHeldForRule } from './reconnect-hold.js';
import {
  type RoutingRuleView,
  RULE_SELECT,
  type RuleRow,
  routingRules,
  ruleView,
  SEGMENT_EVENT_TYPES,
  UUID,
} from './shared.js';

export interface ListRoutingRulesOptions {
  segment?: string;
  /** Only rules watching this source. */
  source?: SourceKind;
  windowDays?: number;
  memberId?: string;
  /** `true` for live rules only, `false` for switched-off ones. */
  enabled?: boolean;
  /** Deleted rules keep their id and their deliveries; they are hidden by default. */
  includeDeleted?: boolean;
  limit?: number;
  cursor?: string;
}

export interface ListRoutingRulesResult {
  rules: (RoutingRuleView & {
    deliveryStats: DeliveryStats;
    state: 'active' | 'paused' | 'draft' | 'disabled' | 'archived';
    stateReason?: 'missing_scope' | 'needs_reauth' | 'disconnected';
  })[];
  readiness: RoutingReadiness[];
  readinessSummary: { ready: boolean; reason?: string; hint?: string };
  total: number;
  limit: number;
  nextCursor?: string;
}

function readinessSummary(
  connections: RoutingReadiness[],
): ListRoutingRulesResult['readinessSummary'] {
  if (connections.some((r) => r.canPost)) return { ready: true };
  if (!connections.length)
    return {
      ready: false,
      reason: 'No Slack Web API or Microsoft Teams connection is connected.',
      hint: 'Use describe_connector with kind slack or teams, then create_connection and connect_connection to connect the app.',
    };
  const teams = connections.filter((r) => r.auth === 'oauth2').length;
  if (!teams)
    return {
      ready: false,
      reason: 'No Slack connection can post yet.',
      hint: 'Use verify_connection for the listed Slack connection; check its chat:write scope.',
    };
  if (teams === connections.length)
    return {
      ready: false,
      reason: 'No Microsoft Teams connection can post yet.',
      hint: 'Use verify_connection to check the Microsoft Teams connection and its ChannelMessage.Send permission.',
    };
  return {
    ready: false,
    reason: 'No Slack or Microsoft Teams connection can post yet.',
    hint: 'Use verify_connection to check chat:write for Slack or ChannelMessage.Send for Microsoft Teams.',
  };
}

/**
 * A rule's title as the audit trail keeps it. The web names an untitled rule
 * after its recipient, and an erasure may not change what an audit row says it
 * was about, so the recipient is left out from the start.
 */
function auditedRuleName(name: string): string {
  return name.replace(/ → DM · .*$/s, ' → DM');
}

/** Keep the saved watch id but label it with the account's current holder. */
async function labelWatchedMembers(tx: TenantTx, rules: RoutingRuleView[]) {
  const ids = rules.flatMap((rule) => (rule.member ? [rule.member.id] : []));
  if (!ids.length) return;
  const holders = await resolveMemberIds(tx, ids, 'omit');
  const profiles = await tx.execute<{ id: string; name: string | null }>(sql`
    select member_id as id, attrs->>'name' as name from member_profiles
    where member_id = any(${sql.param([...new Set(holders.values())])}::uuid[])`);
  const names = new Map(profiles.rows.map((row) => [row.id, row.name]));
  for (const { member } of rules) {
    if (!member) continue;
    const holder = holders.get(member.id);
    const name = holder && names.get(holder);
    if (name != null) member.name = name;
  }
}

export async function listRoutingRules(
  tx: TenantTx,
  options: ListRoutingRulesOptions = {},
): Promise<ListRoutingRulesResult> {
  SourceKind.optional().parse(options.source);
  const limit = clampLimit(options.limit);
  const offset = decodeCursor(options.cursor);
  const parts = [sql`true`];
  if (options.includeDeleted !== true) parts.push(sql`r.deleted_at is null`);
  if (options.source !== undefined) parts.push(sql`r.source_kind = ${options.source}`);
  if (options.enabled !== undefined) parts.push(sql`r.enabled = ${options.enabled}`);
  if (options.segment !== undefined) {
    const segment = await getSegment(tx, options.segment);
    parts.push(routingSegmentReference({ id: sql`${segment.id}`, name: sql`${segment.name}` }));
  }
  if (options.memberId !== undefined) {
    // A rule saved before a merge names the member it watched then.
    const aliases = await memberAliasIds(tx, options.memberId);
    parts.push(sql`(r.filter->>'member')::uuid = any(${sql.param(aliases)}::uuid[])`);
  }
  const where = sql.join(parts, sql` and `);
  const [count] = (
    await tx.execute<{ n: number }>(
      sql`select count(*)::int as n from ${routingRules} r where ${where}`,
    )
  ).rows;
  const rows = (
    await tx.execute<RuleRow>(
      sql`${RULE_SELECT} where ${where} order by lower(r.name), r.id limit ${limit} offset ${offset}`,
    )
  ).rows;
  const stats = await deliveryStats(
    tx,
    'rule',
    rows.map((row) => row.id),
    options.windowDays,
  );
  const readiness = await routingReadiness(tx);
  const views: ListRoutingRulesResult['rules'] = [];
  for (const row of rows) {
    const ready = readiness.find((c) => c.connectionId === row.destination_connection_id);
    const reason =
      row.connection_status === 'needs_reauth'
        ? ('needs_reauth' as const)
        : row.connection_status === 'disconnected' || !ready
          ? ('disconnected' as const)
          : !ready.canPost || (row.destination_kind === 'user' && !ready.canDm)
            ? ('missing_scope' as const)
            : undefined;
    const state =
      row.deleted_at !== null
        ? 'archived'
        : !row.enabled
          ? row.sent + row.pending + row.failed + row.skipped === 0
            ? 'draft'
            : 'disabled'
          : reason
            ? 'paused'
            : 'active';
    const deliveryStats = stats.get(row.id);
    if (!deliveryStats) throw new Error('Missing rule delivery statistics');
    views.push({
      ...(await filterReferenceView(tx, ruleView(row))),
      deliveryStats,
      state,
      ...(state === 'paused' && reason ? { stateReason: reason } : {}),
    });
  }
  await labelWatchedMembers(tx, views);
  const total = count?.n ?? 0;
  const result: ListRoutingRulesResult = {
    rules: views,
    readiness,
    total,
    limit,
    readinessSummary: readinessSummary(readiness),
  };
  if (offset + rows.length < total && rows.length > 0) {
    result.nextCursor = encodeCursor(offset + rows.length);
  }
  return result;
}

export async function findRuleRow(tx: TenantTx, rule: string): Promise<RuleRow | undefined> {
  const match = UUID.test(rule)
    ? sql`r.id = ${rule}::uuid`
    : sql`lower(r.name) = lower(${rule}::text)`;
  // Names are not unique, and a deleted rule keeps its name: deleting
  // "Champions → me" and making it again leaves two rows called that. A name
  // means the live one — `rule update "…" --disable` that landed on the
  // archived row would report success while the live rule went on posting —
  // but several live namesakes require an explicit id.
  const rows = (
    await tx.execute<RuleRow>(
      sql`${RULE_SELECT} where ${match} order by r.deleted_at is not null, r.created_at desc, r.id limit 2`,
    )
  ).rows;
  if (
    !UUID.test(rule) &&
    rows.length > 1 &&
    rows[0]?.deleted_at === null &&
    rows[1]?.deleted_at === null
  )
    throw new RequestRefusedError(
      'USAGE',
      'Several live routing rules have this name. Use a rule id instead.',
    );
  const row = rows[0];
  if (row) row.filter = await filterReferences(tx, 'legacy')(row.filter);
  return row;
}

/** One rule, by id or by name (case-insensitively, as tags and segments are). */
export async function getRoutingRule(tx: TenantTx, rule: string): Promise<RoutingRuleView> {
  const row = await findRuleRow(tx, rule);
  if (row === undefined) throw new RoutingRuleNotFoundError(rule);
  const view = await filterReferenceView(tx, ruleView(row));
  await labelWatchedMembers(tx, [view]);
  const warnings: string[] = [];
  if (row.event_types.length && row.segment_id === null) {
    const catalogue = await segmentFieldCatalogue(tx);
    const known = catalogue.activityTypes
      .filter((entry) => !row.source_kind || entry.source === row.source_kind)
      .flatMap((entry) => entry.types);
    const unknown = row.event_types.filter((type) => !known.includes(type));
    if (unknown.length)
      warnings.push(
        `These event_types have not been reported${row.source_kind ? ` by ${row.source_kind}` : ''}: ${unknown.join(', ')}. Known types: ${known.join(', ') || '(none yet)'}. The rule is saved for future events; check spelling or omit event_types for every type.`,
      );
  }
  const ready = (await routingReadiness(tx)).find(
    (connection) => connection.connectionId === row.destination_connection_id,
  );
  const state =
    row.deleted_at !== null
      ? 'archived'
      : !row.enabled
        ? row.sent + row.pending + row.failed + row.skipped === 0
          ? 'draft'
          : 'disabled'
        : !ready?.canPost || (row.destination_kind === 'user' && !ready.canDm)
          ? 'paused'
          : 'active';
  return { ...view, warnings, state };
}

export interface CreateRoutingRuleInput {
  name: string;
  /** The source whose activity to watch. Absent on a segment rule. */
  source?: SourceKind;
  eventTypes?: readonly string[];
  filter?: Record<string, unknown>;
  destinationConnectionId: string;
  /** A channel to post in. One of this and `destinationUserId`, not both. */
  destinationChannelId?: string;
  destinationChannelName?: string;
  /** A person to DM, as Slack's `U…`/`W…` id. */
  destinationUserId?: string;
  /**
   * …or as their address, resolved against the graph to a team member's Slack
   * id on this connection — the "Notify me" control's form (ADR 0036). Never a
   * people-search: an address that is not the team's resolves to nobody.
   */
  destinationUserEmail?: string;
  destinationUserName?: string;
  template?: string;
  /** Rules go live on creation unless somebody says otherwise. */
  enabled?: boolean;
  /** Asked only when the rule would be live; a disabled rule needs no token. */
  checkDestination?: CheckDestination;
  actor?: Actor;
  now?: Date;
}

/**
 * What a rule is triggered by: a source's activity, or a segment's movements.
 *
 * Decided from the event types, and refused rather than guessed at when the
 * input says two things at once (ADR 0036, decision 9). A segment rule names
 * its segment in the filter — by id or by name, stored as the id — takes only
 * the clauses that are about the *person* (`not_team`, `tags`), and has no
 * source, because it watches no source's activity.
 */
async function ruleTrigger(
  tx: TenantTx,
  input: { source?: SourceKind | null; eventTypes: readonly string[]; filter: RoutingFilter },
): Promise<
  | { kind: 'source'; source: SourceKind; filter: RoutingFilter }
  | { kind: 'all_sources'; filter: RoutingFilter }
  | { kind: 'segment'; segmentId: string; filter: RoutingFilter }
> {
  const segmentTypes = input.eventTypes.filter((t) =>
    (SEGMENT_EVENT_TYPES as readonly string[]).includes(t),
  );
  const { segment, ...rest } = input.filter;
  if (rest.member !== undefined) rest.member = await resolveMemberId(tx, rest.member);
  if (segmentTypes.length === 0) {
    if (segment !== undefined) {
      throw new RoutingTriggerError(
        `filter.segment is for a segment rule; give event_types ${SEGMENT_EVENT_TYPES.join(' and/or ')} with it`,
      );
    }
    if (
      (input.source === undefined || input.source === null) &&
      (rest.member !== undefined || (rest.organisation_tags?.length ?? 0) > 0)
    )
      return { kind: 'all_sources', filter: rest };
    if (input.source === undefined || input.source === null) {
      throw new RoutingTriggerError(
        'a routing rule watches a source’s activity (give `source`) or a member’s activity across sources (give filter.member), or a segment’s movements (give event_types segment.entered / segment.left and filter.segment)',
      );
    }
    for (const [field, source] of [
      ['repo_names', 'github'],
      ['channel_ids', 'slack'],
      ['category_ids', 'discourse'],
    ] as const) {
      if ((rest[field]?.length ?? 0) > 0 && input.source !== source)
        throw new RequestRefusedError(
          'USAGE',
          `filter.${field} is only supported for source ${source}.`,
        );
    }
    return { kind: 'source', source: input.source, filter: rest };
  }
  if (segmentTypes.length !== input.eventTypes.length) {
    throw new RoutingTriggerError(
      'a segment rule’s event_types are segment.entered and/or segment.left, and nothing else; a rule about a source’s activity is a separate rule',
    );
  }
  if (input.source !== undefined && input.source !== null) {
    throw new RoutingTriggerError(
      'a segment rule watches a segment, not a source: leave `source` out',
    );
  }
  if (segment === undefined) {
    throw new RoutingTriggerError(
      'a segment rule needs filter.segment: the segment, by id or name',
    );
  }
  const sourceClauses = (
    [
      'channel_ids',
      'category_ids',
      'repo_names',
      'activity_tags',
      'tone',
      'organisation_tags',
    ] as const
  ).filter((k) => rest[k] !== undefined && (rest[k] as string[]).length > 0);
  if (
    sourceClauses.length > 0 ||
    rest.first_time_contributor ||
    rest.member !== undefined ||
    rest.needs_reply !== undefined
  ) {
    throw new RoutingTriggerError(
      `a segment rule has no activity to narrow, so it takes not_team and tags only — not ${[
        ...sourceClauses,
        ...(rest.member !== undefined ? ['member'] : []),
        ...(rest.needs_reply ? ['needs_reply'] : []),
        ...(rest.first_time_contributor ? ['first_time_contributor'] : []),
      ].join(', ')}`,
    );
  }
  const found = await getSegment(tx, segment);
  return { kind: 'segment', segmentId: found.id, filter: rest };
}

/** A rule is addressed by its name, so a blank one is refused (USAGE, not INTERNAL). */
function ruleName(raw: string): string {
  const name = raw.trim();
  if (name.length === 0) throw new RequestRefusedError('USAGE', 'a routing rule needs a name');
  return name;
}

export async function createRoutingRule(
  tx: TenantTx,
  input: CreateRoutingRuleInput,
): Promise<RoutingRuleView> {
  SourceKind.optional().parse(input.source);
  const name = ruleName(input.name);
  let destinationUserId = input.destinationUserId;
  if (input.destinationUserEmail !== undefined) {
    if (destinationUserId !== undefined) {
      throw new RequestRefusedError(
        'USAGE',
        'give destination_user_id or destination_user_email, not both',
      );
    }
    destinationUserId = await slackUserIdForEmail(
      tx,
      input.destinationConnectionId,
      input.destinationUserEmail,
    );
    if (destinationUserId === undefined) {
      throw new RequestRefusedError(
        'USAGE',
        'No matching staff account on this connection. Sync the roster, check the team tag and use the email you sign in with on that service.',
      );
    }
  }
  const destination = destinationFrom({
    ...(input.destinationChannelId !== undefined
      ? { destinationChannelId: input.destinationChannelId }
      : {}),
    ...(destinationUserId !== undefined ? { destinationUserId } : {}),
  });
  await validateRoutingTarget(tx, input.destinationConnectionId, destination);
  // Before the scope check, and *whether or not the rule is enabled*: a rule
  // saved disabled is a rule one toggle away from delivering, and "we let you
  // save it and refused it later" is how a customer discovers this restriction
  // at the worst possible moment.
  if (destination.kind === 'user') {
    await assertDmDestinationIsTeam(tx, input.destinationConnectionId, destination.userId);
  }
  const trigger = await ruleTrigger(tx, {
    ...(input.source !== undefined ? { source: input.source } : {}),
    eventTypes: [...(input.eventTypes ?? [])],
    filter: await filterReferences(tx, 'save')(RoutingFilter.parse(input.filter ?? {})),
  });
  const filter = trigger.filter;
  const enabled = input.enabled ?? true;
  if (enabled) {
    await assertCanPost(
      tx,
      input.destinationConnectionId,
      input.checkDestination,
      destination.kind,
    );
  }
  if (destination.kind === 'user') {
    // Erasure could have committed during the provider call. An existing
    // shared graph fence already excludes it and must not be upgraded.
    await requireGraphFence(tx, 'routing.rule.save');
    await assertDmDestinationIsTeam(tx, input.destinationConnectionId, destination.userId);
  }
  /*
   * The database's clock unless a caller supplies one: the tag routing gate
   * compares this with a tag's `created_at`, which is the database's clock
   * read when the tag is written, so a rule and a tag are stamped by one clock.
   * Read at the insert, not at the transaction's start:
   * the destination check above can take a network round trip, and a tag
   * written meanwhile must not count as written after this rule.
   */
  const now = input.now ?? sql`clock_timestamp()`;
  const actor: Actor = input.actor ?? { type: 'user' };
  const [row] = await tx
    .insert(routingRules)
    .values({
      name,
      sourceKind: trigger.kind === 'source' ? trigger.source : null,
      segmentId: trigger.kind === 'segment' ? trigger.segmentId : null,
      eventTypes: [...(input.eventTypes ?? [])],
      filter,
      destinationConnectionId: input.destinationConnectionId,
      destinationKind: destination.kind,
      destinationChannelId: destination.kind === 'channel' ? destination.channelId : null,
      destinationChannelName:
        destination.kind === 'channel' ? (input.destinationChannelName ?? null) : null,
      destinationUserId: destination.kind === 'user' ? destination.userId : null,
      destinationUserName: destination.kind === 'user' ? (input.destinationUserName ?? null) : null,
      template: input.template ?? null,
      enabled,
      createdByType: actor.type,
      createdById: actor.id ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: routingRules.id });
  if (row === undefined) throw new Error('routing rule insert returned no row');
  await auditDecision(
    tx,
    'routing_rule.created',
    { ruleId: row.id, name: auditedRuleName(name) },
    { actor },
  );
  return getRoutingRule(tx, row.id);
}

export interface UpdateRoutingRuleInput {
  expected?: Expected | undefined;
  rule: string;
  name?: string;
  eventTypes?: readonly string[];
  /** Replaces the filter whole. A filter is small and partial merges of a
   *  negation (`not_team`) are how people end up routing their own team. */
  filter?: Record<string, unknown>;
  destinationConnectionId?: string;
  /** Move it to a channel. Mutually exclusive with `destinationUserId`. */
  destinationChannelId?: string;
  destinationChannelName?: string;
  /** Move it to a person, as Slack's `U…`/`W…` id. */
  destinationUserId?: string;
  destinationUserEmail?: string;
  destinationUserName?: string;
  template?: string | null;
  enabled?: boolean;
  checkDestination?: CheckDestination;
  now?: Date;
  actor?: Actor;
}

export async function updateRoutingRule(
  tx: TenantTx,
  input: UpdateRoutingRuleInput,
): Promise<RoutingRuleView> {
  let name = input.name === undefined ? undefined : ruleName(input.name);
  await lockWorkspace(tx, 'exclusive', 'routing.rule.update');
  const row = await findRuleRow(tx, input.rule);
  if (row === undefined) throw new RoutingRuleNotFoundError(input.rule);
  if (row.deleted_at !== null)
    throw new RequestRefusedError('CONFLICT', 'This routing rule is archived.');
  if (input.expected) {
    const { filter, destination } = await filterReferenceView(tx, ruleView(row));
    checkExpected(
      await expectedFilterReferences(tx, input.expected, async (value) => {
        const parsed = RoutingFilter.parse(value);
        // Like ruleTrigger, the routing-only references live outside the filter tree.
        if (parsed.segment !== undefined)
          parsed.segment = (await getSegment(tx, parsed.segment)).id;
        if (parsed.member !== undefined) parsed.member = await resolveMemberId(tx, parsed.member);
        return parsed;
      }),
      {
        ...row,
        filter,
        destination_channel_name: destination.kind === 'channel' ? destination.channelName : null,
        destination_user_name: destination.kind === 'user' ? destination.userName : null,
        destination_user_id: destination.kind === 'user' ? destination.userId : null,
      },
      ['event_types', 'filter.*'],
      (key, v) =>
        key === 'filter' && v
          ? RoutingFilter.parse(v)
          : key === 'name' && typeof v === 'string'
            ? v.trim()
            : v,
    );
  }
  const enabled = input.enabled ?? row.enabled;
  const connectionId = input.destinationConnectionId ?? row.destination_connection_id;
  // Moving a rule between a channel and a person is a change of destination
  // *kind*, and each of the two arms clears the other's columns: a rule that
  // kept a stale `destination_user_id` after being pointed at a channel would
  // be one hand-edit away from DMing somebody by accident.
  let destinationUserId = input.destinationUserId;
  if (input.destinationUserEmail !== undefined) {
    if (destinationUserId !== undefined || input.destinationChannelId !== undefined)
      throw new RequestRefusedError(
        'USAGE',
        'Give only one destination: channel, user id or user email.',
      );
    destinationUserId = await slackUserIdForEmail(tx, connectionId, input.destinationUserEmail);
    if (destinationUserId === undefined)
      throw new RequestRefusedError(
        'USAGE',
        'No matching staff account on this connection. Sync the roster and check the email and team tag.',
      );
  }
  const moved =
    input.destinationChannelId !== undefined || destinationUserId !== undefined
      ? destinationFrom({
          ...input,
          ...(destinationUserId === undefined ? {} : { destinationUserId }),
        })
      : undefined;
  const kind = moved?.kind ?? (row.destination_kind === 'user' ? 'user' : 'channel');
  // Checked when the result is live and either the switch or the destination
  // moved. Renaming an already-live rule asks Slack nothing.
  const destinationMoved = input.destinationConnectionId !== undefined || moved !== undefined;
  if (destinationMoved)
    await validateRoutingTarget(
      tx,
      connectionId,
      moved ??
        (kind === 'user'
          ? { kind, userId: row.destination_user_id ?? '' }
          : { kind, channelId: row.destination_channel_id ?? '' }),
    );
  // Whoever this rule will DM after this edit has to be on the team — including
  // when the *connection* moved and the person stayed, since a `U…` means
  // something different in another Slack workspace.
  if (kind === 'user' && destinationMoved) {
    const userId = moved?.kind === 'user' ? moved.userId : (row.destination_user_id ?? '');
    await assertDmDestinationIsTeam(tx, connectionId, userId);
  }
  // The recipient did not move. A former teammate can still have a label,
  // but an erased account must not get one back on an otherwise valid edit.
  let userName: string | null | undefined = input.destinationUserName;
  if (
    kind === 'user' &&
    !destinationMoved &&
    (userName !== undefined || row.destination_user_name !== null)
  ) {
    const erased = await tx.execute(sql`
      select 1 from identities i where i.connection_id = ${connectionId}::uuid
        and i.external_id = ${row.destination_user_id} and not ${notErasedIdentitySql(sql`i.id`)}`);
    if (erased.rows.length) userName = null;
  }
  // Erasure can only recognise the generated suffix while its label is still stored.
  if (
    name === undefined &&
    row.destination_kind === 'user' &&
    row.destination_user_name !== null &&
    (moved !== undefined ||
      connectionId !== row.destination_connection_id ||
      (userName !== undefined && userName !== row.destination_user_name))
  ) {
    const suffix = ` → DM · ${row.destination_user_name}`;
    if (row.name.endsWith(suffix)) {
      const prefix = row.name.slice(0, -suffix.length);
      name =
        kind === 'user'
          ? `${prefix} → DM · ${userName ?? 'Saved colleague'}`
          : input.destinationChannelName
            ? `${prefix} → #${input.destinationChannelName}`
            : prefix;
    }
  }
  const switchedOn = enabled && !row.enabled;
  if (enabled && (switchedOn || destinationMoved)) {
    await assertCanPost(tx, connectionId, input.checkDestination, kind);
  }
  // Compared with the events that it waits for, which use the database's clock.
  const now = input.now ?? (await clockNow(tx));
  /*
   * A rule keeps its kind (ADR 0036): the event types and filter may change
   * within it, and the segment it watches may be pointed elsewhere, but a
   * source rule does not become a segment rule by an edit — that is a new rule.
   */
  let trigger: Awaited<ReturnType<typeof ruleTrigger>> | undefined;
  if (input.eventTypes !== undefined || input.filter !== undefined) {
    const currentFilter = RoutingFilter.parse(row.filter ?? {});
    trigger = await ruleTrigger(tx, {
      source: row.source_kind,
      eventTypes: input.eventTypes ?? row.event_types,
      filter:
        input.filter !== undefined
          ? await filterReferences(tx, 'save')(RoutingFilter.parse(input.filter))
          : row.segment_id !== null
            ? { ...currentFilter, segment: row.segment_id }
            : currentFilter,
    });
    if ((trigger.kind === 'segment') !== (row.segment_id !== null)) {
      throw new RoutingTriggerError(
        'a rule keeps its trigger: create a new rule to watch a segment instead of a source, or the other way round',
      );
    }
  }
  /*
   * A live rule edited into a reply rule is a reply rule switched on. The
   * sweep's floor is otherwise the rule's creation, and the rule never
   * delivered the roots its old filter did not match, so months of unanswered
   * threads would be announced at once — the backlog `switchedOn` already
   * keeps out of a rule enabled with `needs_reply`. A segment rule pointed at
   * another segment starts from now too: that segment's last day is not news.
   */
  const becomesReplyRule =
    enabled &&
    trigger?.filter.needs_reply !== undefined &&
    RoutingFilter.parse(row.filter ?? {}).needs_reply === undefined;
  const retargeted = trigger?.kind === 'segment' && trigger.segmentId !== row.segment_id;
  await lockWorkspace(tx, 'exclusive', 'routing.rule.save');
  await tx
    .update(routingRules)
    .set({
      ...(name !== undefined ? { name } : {}),
      ...(input.eventTypes !== undefined ? { eventTypes: [...input.eventTypes] } : {}),
      filter: trigger?.filter ?? RoutingFilter.parse(row.filter ?? {}),
      ...(trigger?.kind === 'segment' ? { segmentId: trigger.segmentId } : {}),
      ...(input.destinationConnectionId !== undefined
        ? { destinationConnectionId: input.destinationConnectionId }
        : {}),
      ...(moved !== undefined
        ? moved.kind === 'channel'
          ? {
              destinationKind: 'channel' as const,
              destinationChannelId: moved.channelId,
              destinationChannelName: input.destinationChannelName ?? null,
              destinationUserId: null,
              destinationUserName: null,
            }
          : {
              destinationKind: 'user' as const,
              // Cleared, not kept: a `D…` cached on a rule that now names
              // somebody else would post this person's cards to that one.
              destinationChannelId: null,
              destinationChannelName: null,
              destinationUserId: moved.userId,
              destinationUserName: input.destinationUserName ?? null,
            }
        : {
            ...(input.destinationChannelName !== undefined
              ? { destinationChannelName: input.destinationChannelName }
              : {}),
            ...(userName !== undefined ? { destinationUserName: userName } : {}),
          }),
      ...(input.template !== undefined ? { template: input.template } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(switchedOn || becomesReplyRule || retargeted ? { replyEnabledAt: now } : {}),
      updatedAt: now,
    })
    .where(eq(routingRules.id, row.id));
  // Cards held behind a reconnect follow the rule (reconnect-hold.ts): a rule
  // switched off no longer wants them, and one moved to another connection is
  // released there rather than waiting on the old one.
  if (input.enabled === false && row.enabled) await settleHeldForRule(tx, row.id, 'stopped', now);
  else if (connectionId !== row.destination_connection_id)
    await settleHeldForRule(tx, row.id, 'moved', now);
  await auditDecision(
    tx,
    'routing_rule.updated',
    { ruleId: row.id, name: auditedRuleName(input.name?.trim() ?? row.name) },
    input.actor !== undefined ? { actor: input.actor } : {},
  );
  return getRoutingRule(tx, row.id);
}

export interface DeleteRoutingRuleResult {
  id: string;
  name: string;
  deletedAt: string;
  /** Deliveries the rule made, which stay on the record. */
  deliveries: number;
}

/**
 * Archive a rule.
 *
 * Soft, and not because deletion is hard: a `deliveries` row says "we posted
 * this into your Slack, on this rule's instruction", and that has to stay
 * answerable after somebody tidies the rule away. The row keeps its id, stops
 * matching, and disappears from the list.
 */
export async function deleteRoutingRule(
  tx: TenantTx,
  input: { rule: string; now?: Date; actor?: Actor },
): Promise<DeleteRoutingRuleResult> {
  await lockWorkspace(tx, 'exclusive', 'routing.rule.delete');
  const row = await findRuleRow(tx, input.rule);
  if (row === undefined) throw new RoutingRuleNotFoundError(input.rule);
  if (row.deleted_at !== null)
    return {
      id: row.id,
      name: row.name,
      deletedAt: new Date(row.deleted_at).toISOString(),
      deliveries: row.sent + row.pending + row.failed + row.skipped,
    };
  const now = input.now ?? new Date();
  await tx
    .update(routingRules)
    .set({ enabled: false, deletedAt: now, updatedAt: now })
    .where(eq(routingRules.id, row.id));
  await settleHeldForRule(tx, row.id, 'stopped', now);
  await auditDecision(
    tx,
    'routing_rule.deleted',
    { ruleId: row.id, name: auditedRuleName(row.name) },
    input.actor !== undefined ? { actor: input.actor } : {},
  );
  return {
    id: row.id,
    name: row.name,
    deletedAt: now.toISOString(),
    deliveries: row.sent + row.pending + row.failed + row.skipped,
  };
}
