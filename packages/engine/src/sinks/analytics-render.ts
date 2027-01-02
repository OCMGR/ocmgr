/** Analytics has a closed event vocabulary projection: never copy payloads. */

import { textPrefix } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { eventsIncludePersonalData } from '@ocmgr/events';
import {
  type AnalyticsAdapter,
  type AnalyticsEvent,
  AnalyticsSinkConfig,
  analyticsAdapter,
  applySinkFields,
} from '@ocmgr/pieces-host';
import { and, eq, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { chunk } from '../chunk.js';
import { notErasedActivitySql } from '../erasedGuard.js';
import { resolveMemberIds } from '../member-resolution.js';
import { entryMember } from '../outcome-groups.js';
import {
  activityOrganisationIds,
  renderOrganisationSubjects,
  renderSinkSubjects,
  type SinkSubject,
} from '../sinks-render.js';
import { getWorkspaceSettings, isOutsideCommunitySql } from '../team-state.js';
import {
  channelLabel,
  descriptiveActivity,
  descriptiveEvent,
  type Experiment,
  testEvent,
} from './analytics-taxonomy.js';
import { sinkSelects, UUID } from './configuration.js';
import { possibleSinkCopy } from './copy-evidence.js';
import type { LoadedSink } from './runtime.js';
import { type DeliveryRow, deterministicId, SinkFilter, sinkDeliveries } from './shared.js';

const SOURCE_NAMES: Readonly<Record<string, string>> = {
  github: 'GitHub',
  slack: 'Slack',
  discourse: 'Discourse',
  dev: 'DEV',
  stackoverflow: 'Stack Overflow',
  luma: 'Luma',
  meetup: 'Meetup',
  zoom: 'Zoom',
  youtube: 'YouTube',
  posthog: 'PostHog',
  discord: 'Discord',
};
const analyticsText = (value: string) => textPrefix(value, 1024);
export function analyticsEventName(type: string): string {
  const [source = 'community', ...verb] = type.split('.');
  const label =
    SOURCE_NAMES[source] ?? source.replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  return analyticsText(`Community: ${label} ${verb.join(' ').replace(/[_-]/g, ' ')}`.trim());
}

export function workflowAnalyticsEvent(
  adapter: string,
  event: NonNullable<DeliveryRow['analyticsEvent']>,
) {
  const [family, verb, outcome] = event.type.split('.');
  const kind = outcome ? verb : family;
  const state = outcome ?? verb ?? '';
  return event.format === 'descriptive'
    ? descriptiveEvent(
        adapter,
        outcome
          ? 'Outreach Recorded'
          : `Workflow ${state.charAt(0).toUpperCase() + state.slice(1)}`,
        { Kind: kind, State: state, Workflow: event.workflowName, Service: event.service },
      )
    : {
        name: analyticsEventName(event.type),
        properties: { kind, state, workflow: event.workflowName, service: event.service },
      };
}

export function analyticsUserKey(
  config: AnalyticsSinkConfig,
  subject: Pick<SinkSubject, 'member_id' | 'primary_email' | 'email_verified'>,
  adapter: AnalyticsAdapter,
  personal: boolean,
  custom?: string,
  sticky?: string,
): string | undefined {
  // A custom product ID may itself be an address, including on the first
  // delivery before there is a sticky reservation. Never reserve or send it.
  if (!personal && (config.user_key === 'verified_email' || (sticky ?? custom)?.includes('@')))
    return undefined;
  if (sticky !== undefined) return adapter.userIdValid(sticky) ? sticky : undefined;
  const candidate =
    config.user_key === 'member_id'
      ? subject.member_id
      : config.user_key === 'verified_email'
        ? subject.email_verified === true
          ? config.lowercase_email
            ? subject.primary_email?.toLowerCase()
            : subject.primary_email
          : undefined
        : custom;
  return adapter.userIdValid(candidate)
    ? candidate
    : config.missing_key === 'member_id'
      ? subject.member_id
      : undefined;
}

// Provider profile links have many ordinary forms, including a bare GitHub
// or DEV username and Discourse/Flarum's /u/{handle}. Accept known activity
// and container routes instead of trying to enumerate every kind of profile.
function activityPath(url: URL): boolean {
  const path = url.pathname;
  if (/\/(?:u|users?|members?|people|profiles?)\//i.test(path)) return false;
  if (url.hostname === 'github.com')
    return (
      /^\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+(?:\/(?:issues|pull|discussions)\/\d+|\/commit\/[a-f0-9]{7,64})?\/?$/i.test(
        path,
      ) && !/^\/(?:orgs|settings|account|users|marketplace|sponsors|organizations)\//i.test(path)
    );
  if (url.hostname === 'dev.to') return /^\/[\w-]+\/[\w-]+\/?$/.test(path);
  if (url.hostname === 'discord.com') return /^\/channels\/\d+\/\d+(?:\/\d+)?\/?$/.test(path);
  if (url.hostname === 'slack.com' || url.hostname.endsWith('.slack.com'))
    return /^\/archives\/[CG][A-Z0-9]+(?:\/p\d+)?\/?$/.test(path);
  if (url.hostname === 'meetup.com' || url.hostname === 'www.meetup.com')
    return /^\/[\w-]+\/events\/\d+\/?$/.test(path);
  // Numeric forum discussions/posts, Stack Exchange questions/answers and
  // event pages. Retain common self-hosted forum installation prefixes.
  return /^(?:\/(?:community|forum|forums|discuss))?\/(?:t\/(?:[\w-]+\/)?\d+(?:\/\d+)?|d\/\d+(?:-[\w-]+)?(?:\/\d+)?|(?:discussions?|questions|posts?|events)\/\d+(?:\/[\w-]+)?|[aq]\/\d+)\/?$/.test(
    path,
  );
}

/** Only structural locators travel, including when personal data is enabled. */
export function publicActivityLocator(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 1024 || /[@%\\\s]/.test(value)) return undefined;
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (url.username || url.password || url.search || url.hash || !activityPath(url))
        return undefined;
      return url.toString();
    } catch {
      return undefined;
    }
  }
  return /^(?:#[A-Za-z0-9_-]+|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:#\d+)?)$/.test(value) &&
    !/^(?:u|users?|members?|people|profiles?)\//i.test(value)
    ? value
    : undefined;
}
export function analyticsActivityEvent(input: {
  sinkId: string;
  activityId: string;
  memberId: string;
  userId: string;
  type: string;
  source: string;
  connector?: string | null;
  adapter?: string;
  connectionId: string;
  occurredAt: Date | string;
  ref: string | null;
  payload: Record<string, unknown>;
  tags: string[];
  config: AnalyticsSinkConfig;
  personal: boolean;
  groups?: string[];
}): AnalyticsEvent {
  const ref = publicActivityLocator(input.ref);
  const url = publicActivityLocator(input.payload.url);
  const containerValue = input.payload.repo ?? input.payload.channel ?? input.payload.channel_id;
  const container =
    publicActivityLocator(containerValue) ??
    (typeof containerValue === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(containerValue)
      ? containerValue
      : undefined);
  const title =
    input.config.include_titles && input.personal && typeof input.payload.title === 'string'
      ? analyticsText(input.payload.title)
      : undefined;
  const tags = input.tags.map(analyticsText);
  const event =
    input.config.event_format === 'descriptive'
      ? descriptiveActivity({
          adapter: input.adapter ?? 'amplitude',
          source: input.source,
          connector: input.connector,
          type: input.type,
          payload: input.payload,
          tags,
          ref:
            input.source === 'slack' && input.ref?.startsWith('#')
              ? channelLabel(input.ref.slice(1))
              : ref,
          url,
          container,
          title,
        })
      : {
          name: analyticsEventName(input.type),
          properties: {
            source: input.source,
            tags,
            ...(ref ? { ref } : {}),
            ...(url ? { url } : {}),
            ...(container ? { container } : {}),
            ...(title ? { title } : {}),
          },
        };
  return {
    userId: input.userId,
    name: event.name,
    time: new Date(input.occurredAt).getTime(),
    insertId: deterministicId('analytics-activity', input.sinkId, input.activityId),
    properties: {
      ...event.properties,
      connection_id: input.connectionId,
      ocmgr_member_id: input.memberId,
      ocmgr_activity_id: input.activityId,
    },
    ...(input.config.groups && input.groups?.length
      ? { groups: { [input.config.group_type]: input.groups.slice(0, 10) } }
      : {}),
  };
}

export async function analyticsMemberEligible(tx: TenantTx, memberId: string): Promise<boolean> {
  const outside = isOutsideCommunitySql(await getWorkspaceSettings(tx));
  return (
    (
      await tx.execute(sql`select m.id from members m where m.id = ${memberId}::uuid and m.status = 'active' and not ${outside}
    and not exists (select 1 from audit_events e where e.action = 'member.redacted' and e.subjects->>'memberId' = m.id::text)`)
    ).rows.length > 0
  );
}

/** A group is sent for a company with a selected community member. */
export async function analyticsGroupSelected(
  tx: TenantTx,
  sink: Pick<LoadedSink['sink'], 'filter' | 'config'>,
  organisationId: string,
): Promise<boolean> {
  if (!AnalyticsSinkConfig.parse(sink.config).groups) return false;
  const people = await tx
    .select({ id: schema.organisationMembers.memberId })
    .from(schema.organisationMembers)
    .where(eq(schema.organisationMembers.organisationId, organisationId));
  const filter = SinkFilter.parse(sink.filter);
  for (const member of people)
    if (
      (await analyticsMemberEligible(tx, member.id)) &&
      (await sinkSelects(tx, filter, member.id))
    )
      return true;
  return false;
}

/** What the other members of the community who were sent as this user have. */
async function sharedAnalyticsFields(
  tx: TenantTx,
  loaded: Pick<LoadedSink, 'sink' | 'mapping'>,
  sinkId: string,
  userId: string,
  memberId: string,
  personal: boolean,
): Promise<Set<string>> {
  const others = await tx
    .selectDistinct({ id: schema.members.id })
    .from(sinkDeliveries)
    .innerJoin(schema.members, eq(schema.members.id, sinkDeliveries.memberId))
    .where(
      and(
        eq(sinkDeliveries.sinkId, sinkId),
        eq(sinkDeliveries.farId, userId),
        ne(sinkDeliveries.memberId, memberId),
        eq(schema.members.status, 'active'),
      ),
    );
  const fields = new Set<string>();
  for (const slice of chunk(others.map((other) => other.id)))
    for (const other of (
      await renderSinkSubjects(tx, slice, { includePersonalData: personal })
    ).values())
      for (const [field, value] of Object.entries(
        applySinkFields(loaded.mapping, other, {
          includePersonalData: personal,
          allow: loaded.sink.fields,
        }),
      ))
        if (value != null) fields.add(field);
  return fields;
}

/** A deletion was requested for this user ID, or is owed: it can never be sent again. */
async function erasedAnalyticsUser(tx: TenantTx, sinkId: string, userId: string): Promise<boolean> {
  const deleted = await tx
    .select({ id: sinkDeliveries.id })
    .from(sinkDeliveries)
    .where(
      and(
        eq(sinkDeliveries.sinkId, sinkId),
        eq(sinkDeliveries.action, 'redact'),
        eq(sinkDeliveries.farId, userId),
      ),
    )
    .limit(1);
  if (deleted.length > 0) return true;
  const owed =
    await tx.execute(sql`select d.id from sink_deliveries d where d.sink_id = ${sinkId}::uuid and d.far_id = ${userId}
    and exists (select 1 from sink_deliveries r where r.sink_id = d.sink_id and r.member_id = d.member_id and r.action = 'redact') limit 1`);
  return owed.rows.length > 0;
}

/** Called under the delivery's graph and member fences, before vendor I/O.
 * far_id is reserved even on an ambiguous attempt; retries can never re-key. */
export async function analyticsProperties(
  tx: TenantTx,
  loaded: Pick<LoadedSink, 'sink' | 'mapping'>,
  row: DeliveryRow,
  departedAudience = false,
): Promise<{ properties: Record<string, unknown>; reason?: string }> {
  const config = AnalyticsSinkConfig.parse(loaded.sink.config);
  // Old receipts, including interrupted sends, predate the format marker.
  config.event_format = row.analyticsEvent?.format ?? 'classic';
  const personal = await eventsIncludePersonalData(tx);
  if (row.organisationId) {
    if (!config.groups && row.action !== 'dissolve')
      return { properties: {}, reason: 'Analytics groups are off' };
    const org = (await renderOrganisationSubjects(tx, [row.organisationId])).get(
      row.organisationId,
    );
    let clear = row.action === 'dissolve' || !org;
    if (!clear && !(await analyticsGroupSelected(tx, loaded.sink, row.organisationId)))
      clear = true;
    if (clear && row.action !== 'dissolve') {
      const prior = (
        await tx.execute(sql`select id from sink_deliveries where sink_id = ${row.sinkId}::uuid
        and organisation_id = ${row.organisationId}::uuid and ${possibleSinkCopy()} and id <> ${row.id}::uuid limit 1`)
      ).rows.length;
      if (!prior)
        return { properties: {}, reason: 'organisation has no selected community members' };
    }
    return {
      properties: {
        backfill: row.usageBackfill === true,
        group: {
          insertId: row.eventId,
          time: row.createdAt.getTime(),
          type: config.group_type,
          key: row.organisationId,
          ...(clear || !org
            ? { set: { members: 0 }, unset: ['name', 'domain'] }
            : {
                set: {
                  name: analyticsText(org.name),
                  domain: org.domain == null ? undefined : analyticsText(org.domain),
                  members: org.members,
                },
              }),
        },
      },
    };
  }
  const isTest = row.analyticsEvent?.type.startsWith('Community: Test ');
  if (isTest && !config.outcome_tests)
    return { properties: {}, reason: 'Analytics test events are off' };
  if (
    row.analyticsEvent?.workflow &&
    (!config.workflow_events || (!row.analyticsEvent.runId && !row.analyticsEvent.actionId))
  )
    return { properties: {}, reason: 'Workflow events are off or erased' };
  if (
    row.analyticsEvent &&
    !row.activityId &&
    !isTest &&
    !row.analyticsEvent.workflow &&
    !config.segment_events
  )
    return { properties: {}, reason: 'Analytics segment events are off' };
  const memberId = row.memberId;
  if (!memberId) return { properties: {}, reason: 'analytics requires a member' };
  const history = await tx
    .select({ farId: sinkDeliveries.farId })
    .from(sinkDeliveries)
    .where(
      and(
        eq(sinkDeliveries.sinkId, row.sinkId),
        eq(sinkDeliveries.memberId, memberId),
        isNotNull(sinkDeliveries.farId),
      ),
    )
    .orderBy(sinkDeliveries.sequence)
    .limit(1);
  const sticky = history[0]?.farId ?? undefined;
  if (row.action === 'redact') {
    const allIds = await tx
      .selectDistinct({ farId: sinkDeliveries.farId })
      .from(sinkDeliveries)
      .where(
        and(
          eq(sinkDeliveries.sinkId, row.sinkId),
          eq(sinkDeliveries.memberId, memberId),
          isNotNull(sinkDeliveries.farId),
        ),
      );
    const ids =
      row.deletion?.confirmation?.userIds ?? allIds.flatMap((h) => (h.farId ? [h.farId] : []));
    if (sticky)
      await tx.update(sinkDeliveries).set({ farId: sticky }).where(eq(sinkDeliveries.id, row.id));
    return ids.length
      ? {
          properties: {
            user_ids: ids,
            deletion: row.deletion?.state === 'requested' ? row.deletion : undefined,
          },
        }
      : { properties: {}, reason: 'no analytics identity was sent' };
  }
  if (row.action === 'dissolve') {
    // Erasure of somebody else whose typed fact this member carried for a
    // while: clear what the mapping writes about a person, keep the user.
    if (!sticky || (await erasedAnalyticsUser(tx, row.sinkId, sticky)))
      return { properties: {}, reason: 'no analytics identity was sent' };
    await tx.update(sinkDeliveries).set({ farId: sticky }).where(eq(sinkDeliveries.id, row.id));
    return {
      properties: {
        userId: sticky,
        insertId: row.eventId,
        time: row.createdAt.getTime(),
        properties: {
          ocmgr_member_id: memberId,
          // Always written, so never unset. Nothing may follow that empties them.
          ...Object.fromEntries(
            loaded.mapping.fields
              .filter((field) => field.from === '/tags' || field.from === '/segments')
              .map((field) => [field.to, []]),
          ),
        },
        unset: loaded.mapping.fields
          .filter((field) => field.when !== 'always')
          .map((field) => field.to),
      },
    };
  }
  if (config.user_key === 'verified_email' && !personal)
    return {
      properties: {},
      reason: 'events_include_personal_data is off; verified email IDs are held back',
    };
  if (row.action !== 'merge' && !(await analyticsMemberEligible(tx, memberId)))
    return { properties: {}, reason: 'member is erased, merged, team or a classified bot' };
  if (departedAudience && !sticky)
    return { properties: {}, reason: 'No previous analytics identity to update' };
  const profile = departedAudience
    ? undefined
    : (await renderSinkSubjects(tx, [memberId], { includePersonalData: personal })).get(memberId);
  const subject = profile ?? { member_id: memberId, segments: [], tags: [] };
  const custom =
    !sticky && config.user_key.startsWith('custom_field:')
      ? ((
          await tx
            .select({ value: schema.memberCustomValues.value })
            .from(schema.memberCustomValues)
            .innerJoin(
              schema.customFields,
              eq(schema.customFields.id, schema.memberCustomValues.fieldId),
            )
            .where(
              and(
                eq(schema.memberCustomValues.memberId, memberId),
                eq(schema.customFields.key, config.user_key.slice(13)),
                isNull(schema.customFields.archivedAt),
              ),
            )
            .limit(1)
        )[0]?.value ?? undefined)
      : undefined;
  const adapter = analyticsAdapter(loaded.mapping.sink.adapter);
  const userId = analyticsUserKey(config, subject, adapter, personal, custom, sticky);
  if (!userId)
    return {
      properties: {},
      reason: 'analytics user key is missing, invalid or withheld by the personal-data setting',
    };
  if (await erasedAnalyticsUser(tx, row.sinkId, userId))
    return {
      properties: {},
      reason: 'this analytics user ID has an erasure request; it cannot be sent again',
    };
  await tx.update(sinkDeliveries).set({ farId: userId }).where(eq(sinkDeliveries.id, row.id));
  if (row.action === 'merge')
    return { properties: { userId, insertId: row.eventId, time: row.createdAt.getTime() } };
  if (row.activityId || row.analyticsEvent) {
    // Clearing their name replaces an identify that was still waiting, and is
    // a profile call for the same user itself.
    const identified =
      (
        await tx.execute(sql`select id from sink_deliveries where sink_id = ${row.sinkId}::uuid and member_id = ${memberId}::uuid
      and (action = 'upsert' and status = 'sent' or action = 'dissolve' and status in ('sent', 'pending'))
      and activity_id is null and analytics_event is null limit 1`)
      ).rows.length > 0;
    if (!identified)
      return { properties: {}, reason: 'member identify did not succeed before this event' };
  }
  if (row.activityId) {
    const eligible = (await notErasedActivitySql(tx)) ?? sql`true`;
    if (
      !(
        await tx.execute(
          sql`select a.id from activity_events a join identities i on i.id = a.identity_id where a.id = ${row.activityId}::uuid and ${eligible}`,
        )
      ).rows.length
    )
      return { properties: {}, reason: 'activity belongs to an erased identity' };
    const activity = (
      await tx
        .select()
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.id, row.activityId))
    )[0];
    if (!activity) return { properties: {}, reason: 'activity no longer exists' };
    const actor = (
      await tx
        .select({
          memberId: schema.identities.memberId,
          source: schema.identities.sourceKind,
          connector: sql<string | null>`${schema.connections.config}->>'connector'`,
        })
        .from(schema.identities)
        .innerJoin(schema.connections, eq(schema.connections.id, activity.connectionId))
        .where(eq(schema.identities.id, activity.identityId))
    )[0];
    if (actor?.memberId !== memberId)
      return { properties: {}, reason: 'activity member changed before delivery' };
    const tags = (
      await tx
        .select({ name: schema.tags.name })
        .from(schema.activityTags)
        .innerJoin(schema.tags, eq(schema.tags.id, schema.activityTags.tagId))
        .where(
          and(
            eq(schema.activityTags.activityEventId, activity.id),
            isNull(schema.activityTags.removedAt),
            isNull(schema.tags.deletedAt),
          ),
        )
    ).map((t) => t.name);
    const groups = config.groups ? await activityOrganisationIds(tx, memberId, 10) : [];
    return {
      properties: {
        event: analyticsActivityEvent({
          sinkId: row.sinkId,
          activityId: activity.id,
          memberId,
          userId,
          type: activity.type,
          source: actor.source,
          connector: actor.connector,
          adapter: adapter.id,
          connectionId: activity.connectionId,
          occurredAt: activity.occurredAt,
          ref: activity.ref,
          payload: (activity.payload ?? {}) as Record<string, unknown>,
          tags,
          config,
          personal,
          groups,
        }),
        backfill: row.usageBackfill === true,
      },
    };
  }
  if (row.analyticsEvent?.workflow) {
    const event = workflowAnalyticsEvent(adapter.id, row.analyticsEvent);
    return {
      properties: {
        event: {
          userId,
          name: event.name,
          time: row.analyticsEvent.time,
          insertId: deterministicId('analytics-workflow', row.sinkId, row.eventId),
          properties: { ocmgr_member_id: memberId, ...event.properties },
        },
        backfill: row.usageBackfill === true,
      },
    };
  }
  if (row.analyticsEvent && isTest) {
    const caseId = row.analyticsEvent.caseId;
    const [entry] = (
      await tx.execute<{ experiment: Partial<Experiment>; member: string | null }>(sql`
        select ${entryMember} as member, outcome_experiment(plan_id, revision, definition, group_index) as experiment
        from outcome_cases c where id = ${caseId ?? null}::uuid and member_id is not null`)
    ).rows;
    if (!entry?.experiment.experiment_id)
      return { properties: {}, reason: 'the test entry no longer exists' };
    if (
      !entry.member ||
      (await resolveMemberIds(tx, [entry.member], 'omit')).get(entry.member) !== memberId
    )
      return { properties: {}, reason: 'test entry member changed before delivery' };
    if (caseId && row.analyticsEvent.type === 'Community: Test result') {
      const group = deterministicId('analytics-test', row.sinkId, caseId, '0');
      const sent =
        await tx.execute(sql`select 1 from sink_deliveries where sink_id = ${row.sinkId}::uuid
        and event_id = ${group}::uuid and member_id = ${memberId}::uuid and status = 'sent'`);
      if (!sent.rows.length)
        return { properties: {}, reason: 'test group was not sent for this member' };
    }
    const event = testEvent(adapter.id, entry.experiment as Experiment, row.analyticsEvent);
    return {
      properties: {
        event: {
          userId,
          name: event.name,
          time: row.analyticsEvent.time,
          insertId: row.eventId,
          properties: { ocmgr_member_id: memberId, ...event.properties },
        },
        backfill: row.usageBackfill === true,
      },
    };
  }
  if (row.analyticsEvent) {
    const { segmentId, type } = row.analyticsEvent;
    if (segmentId && !UUID.test(segmentId))
      return { properties: {}, reason: 'invalid analytics segment ID' };
    // Resolve only the transition's own active segment, including when the
    // member just left. No other memberships travel with this event.
    const [segment] =
      config.event_format === 'descriptive' && segmentId
        ? await tx
            .select({ name: schema.segments.name })
            .from(schema.segments)
            .where(and(eq(schema.segments.id, segmentId), isNull(schema.segments.deletedAt)))
        : [];
    const event =
      config.event_format === 'descriptive'
        ? descriptiveEvent(
            adapter.id,
            type === 'Community: Segment entered' ? 'Segment Entered' : 'Segment Left',
            { Segment: segment ? analyticsText(segment.name) : undefined },
          )
        : { name: type, properties: {} };
    return {
      properties: {
        event: {
          userId: userId,
          name: event.name,
          time: row.analyticsEvent.time,
          insertId: row.eventId,
          properties: {
            ocmgr_member_id: memberId,
            ...event.properties,
            ...(segmentId ? { segment_id: segmentId } : {}),
          },
        },
        backfill: row.usageBackfill === true,
      },
    };
  }
  // The sink still needs the departure, but no longer selects this person's
  // profile, tags or other segment memberships.
  const properties = departedAudience
    ? {}
    : applySinkFields(loaded.mapping, subject, {
        includePersonalData: personal,
        allow: loaded.sink.fields,
        // An undone merge can leave them without the name they were sent with.
        clearEmpty: sticky !== undefined,
      });
  const gone = Object.keys(properties).filter((key) => properties[key] === null);
  for (const key of gone) delete properties[key];
  // Two members with one product ID are one user there. What this one lacks
  // stays while the other one has it: it may be what they sent.
  const kept =
    gone.length > 0 && userId !== memberId
      ? await sharedAnalyticsFields(tx, loaded, row.sinkId, userId, memberId, personal)
      : new Set<string>();
  const unset = gone.filter((key) => !kept.has(key));
  // Names and labels have the same bounded strings as track properties.
  for (const [key, value] of Object.entries(properties))
    properties[key] =
      typeof value === 'string'
        ? analyticsText(value)
        : Array.isArray(value)
          ? value.map((v) => (typeof v === 'string' ? analyticsText(v) : v))
          : value;
  return {
    properties: {
      userId: userId,
      insertId: row.eventId,
      time: row.createdAt.getTime(),
      backfill: row.usageBackfill === true,
      properties: {
        ...properties,
        ocmgr_member_id: memberId,
        ocmgr_segments: subject.segments.map(analyticsText),
      },
      ...(unset.length ? { unset } : {}),
    },
  };
}
