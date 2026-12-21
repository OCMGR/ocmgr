import { randomUUID } from 'node:crypto';
import type { Actor } from '@ocmgr/core';
import { agentTextScrubber } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import {
  agentGraph,
  agentPersonalData,
  agentPseudonymous,
  DestinationConfigError,
  type EventsClient,
  fireRoutine,
  isMcpSubscription,
  isRoutine,
  MCP_SENT_EVENT,
  type McpSentSubject,
  McpSentUndeliveredError,
  mcpSentEventFor,
  mcpSentSubscription,
  ORGANISATION_SENT_EVENT,
  OutpostNotConfiguredError,
  OutpostPublishError,
  publishMcpSent,
  ROUTINE_MEMBER_EVENT_PREFIX,
  ROUTINE_ORGANISATION_EVENT_PREFIX,
  type RoutineActivity,
  RoutineMemberNote,
  RoutineUrl,
  recordMcpSent,
  routineFailureReason,
  routineMemberText,
  routineOrganisationText,
  routineReportContext,
  routineRow,
  routineVault,
  safeAgentNote,
} from '@ocmgr/events';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { erasedGuard } from './erasedGuard.js';
import { AgentSendCooldownError, RequestRefusedError } from './errors.js';
import { idempotentPost } from './idempotency.js';
import { memberAliasIds, resolveMemberId } from './member-resolution.js';
import {
  communityAtMost,
  type SendableOrganisation,
  sendableOrganisation,
} from './organisation-send.js';
import { loadMemberCard } from './routing/cards.js';
import { getWorkspaceSettings } from './team-state.js';

/** One send per subject per agent per minute: each one is a real agent run. */
export const AGENT_SEND_COOLDOWN_SECONDS = 60;

export interface SendMemberToAgentInput {
  idempotency_key?: string;
  event_id?: string;
  memberId: string;
  /**
   * A Claude routine destination (`cr_…`), as `list_destinations` reports it,
   * or one of the caller's own `member.sent` agent subscriptions (`sub_…`).
   */
  destinationId: string;
  /**
   * The activity to lead with, as `send_member_card` takes it: it must belong
   * to this member after merges and must not be erased. A routine is told its
   * kind, title and link (titles and metadata only, ADR 0007); a subscription's
   * event carries its id as a pointer.
   */
  activityId?: string;
  /**
   * A line of the sender's own. To a routine it is sent once and not kept; to
   * a subscription it is readable by the owner and admins for seven days,
   * kept longer only while a workflow dispatch names the send so erasure
   * can reach that history, and deleted on erasure.
   */
  note?: string;
}

export interface SendMemberToAgentResult {
  replayed?: boolean;
  input_differed?: boolean;
  idempotency_replayed?: boolean;
  memberId: string;
  /** The activity the send led with, when it named one. */
  activityId?: string;
  destinationId: string;
  /** The delivery attempt this send recorded (`rd_…`): routines only. */
  attemptId?: string;
  /** The event the subscription will receive (`mcp.…`): subscriptions only. */
  eventId?: string;
  /**
   * A routine: Claude started a run. A subscription: the delivery service
   * accepted the event, and delivers and retries it from there.
   */
  sent: boolean;
  /** The Claude Code session the routine started, when Claude returned one. */
  sessionUrl?: string;
  reason?: string;
}

export interface SendOrganisationToAgentInput {
  idempotency_key?: string;
  event_id?: string;
  /** An organisation id or key (`domain:acme.io`); aliases are followed. */
  organisation: string;
  /** A routine (`cr_…`), or one of the caller's own `organisation.sent` subscriptions (`sub_…`). */
  destinationId: string;
  /** The member send's note, under the member send's rules. */
  note?: string;
}

export interface SendOrganisationToAgentResult {
  replayed?: boolean;
  input_differed?: boolean;
  idempotency_replayed?: boolean;
  organisationId: string;
  destinationId: string;
  attemptId?: string;
  eventId?: string;
  sent: boolean;
  sessionUrl?: string;
  reason?: string;
}

export interface SendMemberToAgentOptions {
  run: <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>;
  actor?: Actor;
  now?: () => Date;
  fetch?: typeof fetch;
  /** The delivery service, for agent subscriptions. */
  eventsClient?: () => EventsClient | null;
  /** Where the subject link in a subscription's event points. */
  publicUrl?: string;
  /**
   * The caller is an operator at a terminal, who may send to any subscription.
   * Everybody else reaches only their own.
   */
  terminal?: boolean;
}
export type SendOrganisationToAgentOptions = SendMemberToAgentOptions;

const d = schema.routineDeliveries;

/** The audit action a send of each subject writes its claim, outcome and routine record under. */
const SENT_ACTION = {
  member: 'destination.member_sent',
  organisation: 'destination.organisation_sent',
} as const;

/**
 * Send one member to a Claude routine, now, because somebody decided to.
 *
 * The agent counterpart of "Send to Slack" (`sendMemberCard`): no rule and no
 * event behind it, just a person and a routine that already exists for
 * automated events. Four things keep it the same machinery rather than a
 * second way into somebody's Claude account:
 *
 * 1. **It is the routine's own fire**: the stored URL, the vaulted token, the
 *    destination's instructions and the pinned-egress POST `deliverRoutine`
 *    makes, through the shared `fireRoutine`.
 * 2. **It is synchronous, so the note is never stored.** The sweeper renders
 *    text at send time from what it can read back, and a note somebody typed
 *    about a community member is not something this instance keeps. The
 *    delivery row records the member id, the outcome and the session link; the
 *    same reason makes such a row one the delivery log will not retry.
 * 3. **It honours the workspace's personal-data switch** for events: a name
 *    only when events carry names, and the member id always.
 * 4. **One per member per agent per minute**, claimed under the workspace lock
 *    before the POST, as the card's cooldown is. A refusal by Claude that names
 *    something to fix (a 4xx other than 429) does not count against it; a 429,
 *    a 5xx or a lost connection does, because that minute is the only backoff
 *    on this path.
 *
 * `activityId` leads the send with one of the member's activities, as the
 * Slack card does: a routine is told its kind, title and link, a subscription's
 * event carries its id. The cooldown stays per member and agent.
 *
 * An agent subscription (`sub_…`, ChatGPT's MCP events) takes the other branch,
 * `sendToSubscription`: the same member and cooldown, published as one
 * `member.sent` event to that subscription alone. The note is readable through
 * `get_event_context` for seven days and kept longer only while a workflow
 * dispatch names the send so erasure can reach that history.
 */
export async function sendMemberToAgent(
  input: SendMemberToAgentInput,
  options: SendMemberToAgentOptions,
): Promise<SendMemberToAgentResult> {
  const note = input.note === undefined ? undefined : RoutineMemberNote.parse(input.note);
  const normalized = {
    memberId: input.memberId,
    destinationId: input.destinationId.trim(),
    ...(input.activityId ? { activityId: input.activityId } : {}),
    ...(note ? { note } : {}),
  };
  const actor: Actor = options.actor ?? { type: 'user' };
  return idempotentPost(
    options.run,
    {
      tool: 'send_member_to_agent',
      key: input.idempotency_key,
      eventId: input.event_id,
      actor,
      // Whether there was a note, never the note: a receipt kept for 30 days
      // must not hold a hash somebody could test guesses against.
      input: {
        memberId: normalized.memberId,
        destinationId: normalized.destinationId,
        ...(normalized.activityId ? { activityId: normalized.activityId } : {}),
        note: note !== undefined && note !== '',
      },
    },
    async () => {
      const { retryable: _, ...rest } = isMcpSubscription(normalized.destinationId)
        ? await memberToSubscription(normalized, { ...options, actor })
        : await memberToRoutine(normalized, { ...options, actor });
      return rest;
    },
    // Nothing started, so nothing to protect: a send Claude refused (a bad
    // token, a 429) gives its receipt back, and the same key works once the
    // cause is fixed. The cooldown still spaces a retryable failure.
    { outcome: (result) => (result.sent ? 'complete' : 'retry') },
  );
}

/**
 * Send one organisation to a Claude routine or to one of the caller's own
 * `organisation.sent` subscriptions: `sendMemberToAgent`, one subject over
 * (ADR 0041's amendment). The same routine fire, the same note rules
 * (sent once to a routine, readable for seven days by a subscription's owner
 * and admins, kept longer only while a workflow dispatch names the send), the same
 * claim-and-outcome cooldown under the workspace lock, per organisation per
 * agent per minute. An organisation that dissolved, is excluded, or that only
 * the workspace's own staff are in is refused (`sendableOrganisation`).
 *
 * An organisation's name is usually not personal data (`OrganisationUpdated`
 * says why), but a one-person organisation's can be (a vanity domain), so a
 * routine is told the name and domain of an organisation with at most
 * `ORGANISATION_NAME_PERSONAL_AT_MOST` people in the community only when the
 * workspace includes personal data in events. The subscription's event carries
 * only pointers either way.
 */
export async function sendOrganisationToAgent(
  input: SendOrganisationToAgentInput,
  options: SendOrganisationToAgentOptions,
): Promise<SendOrganisationToAgentResult> {
  const note = input.note === undefined ? undefined : RoutineMemberNote.parse(input.note);
  const normalized = {
    organisation: input.organisation.trim(),
    destinationId: input.destinationId.trim(),
    ...(note ? { note } : {}),
  };
  const actor: Actor = options.actor ?? { type: 'user' };
  return idempotentPost(
    options.run,
    {
      tool: 'send_organisation_to_agent',
      key: input.idempotency_key,
      eventId: input.event_id,
      actor,
      input: {
        organisation: normalized.organisation,
        destinationId: normalized.destinationId,
        note: note !== undefined && note !== '',
      },
    },
    async () => {
      const { retryable: _, ...rest } = isMcpSubscription(normalized.destinationId)
        ? await organisationToSubscription(normalized, { ...options, actor })
        : await organisationToRoutine(normalized, { ...options, actor });
      return rest;
    },
    { outcome: (result) => (result.sent ? 'complete' : 'retry') },
  );
}

/** The routine half of every check: present, enabled, a valid trigger URL. */
async function sendableRoutine(tx: TenantTx, destinationId: string, subject: string) {
  if (!isRoutine(destinationId))
    throw new DestinationConfigError(
      `Only a Claude routine or an agent subscription can be sent ${subject}.`,
      subject === 'an organisation'
        ? 'list_destinations names routines (cr_…); list_event_subscriptions names your organisation.sent subscriptions (sub_…).'
        : 'list_destinations names routines (cr_…); list_event_subscriptions names your member.sent subscriptions (sub_…).',
    );
  let destination: Awaited<ReturnType<typeof routineRow>>;
  try {
    destination = await routineRow(tx, destinationId, { lockForDelivery: true });
  } catch (error) {
    if (error instanceof Error && 'notFound' in error && error.notFound)
      throw new RequestRefusedError(
        'NOT_FOUND',
        `No destination ${destinationId} in this workspace.`,
        'Find routines with list_destinations or agent subscriptions with list_event_subscriptions.',
      );
    throw error;
  }
  if (destination.disabledAt)
    throw new DestinationConfigError(
      'This Claude routine destination is disabled.',
      'Enable it, then send again.',
    );
  if (!RoutineUrl.safeParse(destination.url).success)
    throw new DestinationConfigError(
      'This Claude routine destination has no valid trigger URL.',
      'Update its URL, then send again.',
    );
  return destination;
}

/** The routine cooldown over `routine_deliveries`, for one subject column. */
async function routineCooldown(
  tx: TenantTx,
  destinationId: string,
  subject: { kind: 'member'; id: string } | { kind: 'organisation'; id: string },
  now: Date,
) {
  const since = new Date(now.getTime() - AGENT_SEND_COOLDOWN_SECONDS * 1000);
  const [recent] = await tx
    .select({ at: d.createdAt })
    .from(d)
    .where(
      and(
        eq(d.destinationId, destinationId),
        // A send recorded under an id merged into this member holds the minute too.
        subject.kind === 'member'
          ? inArray(d.memberId, await memberAliasIds(tx, subject.id))
          : eq(d.organisationId, subject.id),
        sql`${d.createdAt} > ${since.toISOString()}::timestamptz`,
        // A refusal that names something to fix sent nothing and costs nothing.
        sql`not (${d.status} = 'failed' and ${d.errorCode} ~ '^http_4' and ${d.errorCode} <> 'http_429')`,
      ),
    )
    .orderBy(desc(d.createdAt))
    .limit(1);
  if (recent)
    throw new AgentSendCooldownError(
      Math.max(
        1,
        AGENT_SEND_COOLDOWN_SECONDS - Math.floor((now.getTime() - recent.at.getTime()) / 1000),
      ),
      subject.kind,
    );
}

/**
 * The activity a member send leads with, read the way the Slack card reads it
 * (`loadMemberCard`): it must belong to the member after merges and not be
 * erased, or the send is refused with the card's own USAGE error. Titles and
 * metadata only.
 */
async function sendActivity(
  tx: TenantTx,
  memberId: string,
  activityId: string,
): Promise<RoutineActivity> {
  const card = await loadMemberCard(tx, memberId, { activityId });
  return {
    id: activityId,
    type: card.event.type,
    source: card.event.source,
    ...(card.event.title !== undefined ? { title: card.event.title } : {}),
    ...(card.event.url !== undefined ? { url: card.event.url } : {}),
  };
}

/**
 * Everything a send checks before it fires, and nothing it writes: the member
 * (merges followed, erasure refused), the activity when one is named (the
 * member's own, not erased), the routine (present, enabled, a valid URL) and
 * the cooldown. `sendOnce` calls it under the workspace lock; a dry run calls
 * it on its own and reports what a real send would have done.
 */
export async function checkMemberToAgent(
  tx: TenantTx,
  input: { memberId: string; destinationId: string; activityId?: string },
  now: Date = new Date(),
) {
  if (!isRoutine(input.destinationId)) await sendableRoutine(tx, input.destinationId, 'a member');
  const memberId = await resolveMemberId(tx, input.memberId);
  await erasedGuard(tx, [memberId]);
  const activity =
    input.activityId === undefined ? undefined : await sendActivity(tx, memberId, input.activityId);
  const destination = await sendableRoutine(tx, input.destinationId, 'a member');
  await routineCooldown(tx, destination.id, { kind: 'member', id: memberId }, now);
  return { memberId, destination, ...(activity ? { activity } : {}) };
}

/** `checkMemberToAgent` for an organisation and a routine. */
export async function checkOrganisationToAgent(
  tx: TenantTx,
  input: { organisation: string; destinationId: string },
  now: Date = new Date(),
) {
  if (!isRoutine(input.destinationId))
    await sendableRoutine(tx, input.destinationId, 'an organisation');
  const organisation = await sendableOrganisation(tx, input.organisation);
  const destination = await sendableRoutine(tx, input.destinationId, 'an organisation');
  await routineCooldown(tx, destination.id, { kind: 'organisation', id: organisation.id }, now);
  return { organisation, destination };
}

type Sent = { retryable: boolean };

/** The database's `clock_timestamp()` once the caller holds its fences, unless a test fixes the clock. */
async function writeClock(tx: TenantTx, options: SendMemberToAgentOptions): Promise<Date> {
  if (options.now) return options.now();
  const { rows } = await tx.execute<{ at: string | Date }>(sql`select clock_timestamp() as at`);
  return new Date(rows[0]?.at ?? Date.now());
}

async function memberToRoutine(
  input: { memberId: string; destinationId: string; activityId?: string; note?: string },
  options: SendMemberToAgentOptions,
): Promise<SendMemberToAgentResult & Sent> {
  const attemptId = `rd_${randomUUID()}`;
  const prepared = await options.run(async (tx) => {
    // Opening the routine's token below takes the vault, which goes first. The graph
    // fence, which the erasure check needs anyway, also serializes two sends of one
    // member so the cooldown below is atomic.
    // Vault fence shared: only excludes erasure and rotation (ADR 0053).
    await lockVault(tx, 'shared');
    await lockWorkspace(tx, 'exclusive', 'agent.send.member');
    // Dated after the fence, like every write stamp: a send that queued behind a
    // merge belongs to the survivor, and erasure dates it against that merge.
    const now = await writeClock(tx, options);
    const { memberId, destination, activity } = await checkMemberToAgent(tx, input, now);
    const personal = await agentPersonalData(tx);
    const pseudonymous = await agentPseudonymous(tx);
    const scrub = pseudonymous
      ? agentTextScrubber((await agentGraph(tx, [memberId])).members, true)
      : (text: string) => text;
    let name: string | undefined;
    if (personal) {
      const [profile] = await tx
        .select({ attrs: schema.memberProfiles.attrs })
        .from(schema.memberProfiles)
        .where(eq(schema.memberProfiles.memberId, memberId));
      if (typeof profile?.attrs.name === 'string') name = profile.attrs.name;
    }
    const token = await routineToken(tx, destination);
    // `sending` before the POST: a process that dies mid-call leaves a row the
    // sweeper closes as `outcome_unknown` rather than one nobody can explain.
    const [delivery] = await tx
      .insert(d)
      .values({
        id: attemptId,
        destinationId: destination.id,
        eventId: `${ROUTINE_MEMBER_EVENT_PREFIX}${randomUUID()}`,
        memberId,
        status: 'sending',
        attempts: 1,
        manual: true,
        createdAt: now,
        lastAttemptAt: now,
      })
      .returning({ event: d.eventId });
    if (!delivery) throw new Error('Routine reservation failed.');
    const reporting = await routineReportContext(tx, destination.id, delivery.event, attemptId);
    return {
      subjectId: memberId,
      url: destination.url,
      token,
      text:
        scrub(
          routineMemberText(
            memberId,
            personal,
            destination.instructions,
            name,
            input.note,
            activity,
            pseudonymous,
            scrub,
          ),
        ) + reporting,
    };
  });
  const fired = await fireAndRecord(prepared, attemptId, options, 'member', {
    memberId: prepared.subjectId,
    ...(input.activityId ? { activityId: input.activityId } : {}),
    destinationId: input.destinationId,
  });
  return {
    memberId: prepared.subjectId,
    ...(input.activityId ? { activityId: input.activityId } : {}),
    destinationId: input.destinationId,
    ...fired,
  };
}

async function organisationToRoutine(
  input: { organisation: string; destinationId: string; note?: string },
  options: SendOrganisationToAgentOptions,
): Promise<SendOrganisationToAgentResult & Sent> {
  const attemptId = `rd_${randomUUID()}`;
  const prepared = await options.run(async (tx) => {
    // Vault fence shared: only excludes erasure and rotation (ADR 0053).
    await lockVault(tx, 'shared');
    await lockWorkspace(tx, 'exclusive', 'agent.send.organisation');
    const now = await writeClock(tx, options);
    const { organisation, destination } = await checkOrganisationToAgent(tx, input, now);
    // A one-person organisation's name can be personal (a vanity domain), so
    // it follows the personal-data switch; a larger company's never does.
    const includeName =
      (await agentPersonalData(tx)) ||
      !(await communityAtMost(tx, organisation.id, await getWorkspaceSettings(tx)));
    const token = await routineToken(tx, destination);
    const [delivery] = await tx
      .insert(d)
      .values({
        id: attemptId,
        destinationId: destination.id,
        eventId: `${ROUTINE_ORGANISATION_EVENT_PREFIX}${randomUUID()}`,
        organisationId: organisation.id,
        status: 'sending',
        attempts: 1,
        manual: true,
        createdAt: now,
        lastAttemptAt: now,
      })
      .returning({ event: d.eventId });
    if (!delivery) throw new Error('Routine reservation failed.');
    const reporting = await routineReportContext(tx, destination.id, delivery.event, attemptId);
    return {
      subjectId: organisation.id,
      url: destination.url,
      token,
      text:
        routineOrganisationText(organisation, destination.instructions, input.note, includeName) +
        reporting,
    };
  });
  const fired = await fireAndRecord(prepared, attemptId, options, 'organisation', {
    organisationId: prepared.subjectId,
    destinationId: input.destinationId,
  });
  return { organisationId: prepared.subjectId, destinationId: input.destinationId, ...fired };
}

async function routineToken(
  tx: TenantTx,
  destination: Awaited<ReturnType<typeof routineRow>>,
): Promise<string> {
  // Vault fence shared (or held exclusive): only excludes erasure and rotation (ADR 0053).
  const vault = await routineVault().forWorkspace(tx);
  return vault
    .decrypt('routine_destinations', 'token_enc', destination.id, destination.tokenEnc)
    .toString();
}

/**
 * Fire a prepared routine send, then write down what happened: the delivery
 * row's outcome and one audit row, never the note.
 */
async function fireAndRecord(
  prepared: { url: string; token: string; text: string },
  attemptId: string,
  options: SendMemberToAgentOptions,
  kind: 'member' | 'organisation',
  subjects: Record<string, string>,
) {
  const actor: Actor = options.actor ?? { type: 'user' };
  const fired = await fireRoutine(prepared, options.fetch);
  const finishedAt = (options.now ?? (() => new Date()))();
  /*
   * The record of what was sent. Claude already has the request, so a failure
   * here must not become an error: the caller (and an idempotency receipt)
   * would read "not sent", send again and start a second run. A row left
   * `sending` is closed as `outcome_unknown` by the sweeper and still counts
   * against the cooldown. Retried once, in a fresh transaction; the stable
   * audit id keeps a lost commit acknowledgement from writing it twice.
   */
  const auditId = randomUUID();
  let recorded = false;
  for (let attempt = 1; attempt <= 2 && !recorded; attempt++) {
    try {
      await options.run(async (tx) => {
        await tx
          .update(d)
          .set({
            status: fired.outcome === 'success' ? 'success' : 'failed',
            errorCode: fired.code,
            sessionUrl: fired.sessionUrl ?? null,
            sessionId: fired.sessionId ?? null,
            finishedAt,
          })
          .where(and(eq(d.id, attemptId), eq(d.status, 'sending')));
        // Never the note: it is the one thing this send promises not to keep.
        await tx
          .insert(schema.auditEvents)
          .values({
            id: auditId,
            actorType: actor.type,
            actorId: actor.id ?? null,
            action: SENT_ACTION[kind],
            subjects: { ...subjects, attemptId },
            after: { status: fired.outcome, ...(fired.code ? { code: fired.code } : {}) },
            createdAt: finishedAt,
          })
          .onConflictDoNothing({ target: schema.auditEvents.id });
      });
      recorded = true;
    } catch {
      // Never the error itself: it can carry the rejected row.
      process.stderr.write(
        `${JSON.stringify({ event: `${SENT_ACTION[kind]}.record_failed`, attempt, willRetry: attempt < 2 })}\n`,
      );
    }
  }
  const reason =
    fired.outcome === 'success'
      ? recorded
        ? undefined
        : 'Claude started the run, but its record could not be written. Do not resend.'
      : fired.outcome === 'retry'
        ? `Claude did not take it (${fired.code}). Try again in a minute.`
        : (routineFailureReason(fired.code) ?? undefined);
  return {
    attemptId,
    sent: fired.outcome === 'success',
    ...(fired.sessionUrl ? { sessionUrl: fired.sessionUrl } : {}),
    ...(reason ? { reason } : {}),
    retryable: fired.outcome === 'retry',
  };
}

/**
 * The subscription cooldown, for either subject: it reads the claim rows a send
 * writes under the workspace lock before it publishes (there is no delivery
 * row). A claim counts unless the same event's outcome row says the delivery
 * service refused it, in which case nothing went anywhere.
 */
async function subscriptionCooldown(
  tx: TenantTx,
  kind: 'member' | 'organisation',
  subscriptionId: string,
  subjectId: string,
  now: Date,
) {
  const action = SENT_ACTION[kind];
  const key = kind === 'member' ? 'memberId' : 'organisationId';
  const since = new Date(now.getTime() - AGENT_SEND_COOLDOWN_SECONDS * 1000);
  // A claim recorded under an id merged into this member holds the minute too.
  const subjects = kind === 'member' ? await memberAliasIds(tx, subjectId) : [subjectId];
  const recent = await tx.execute<{ at: Date | string }>(sql`
    select c.created_at as at from audit_events c
    where c.action = ${action}
      and c.after->>'status' = 'sending'
      and c.subjects->>'destinationId' = ${subscriptionId}
      and c.subjects->>${key} = any(${sql.param(subjects)}::text[])
      and c.created_at > ${since.toISOString()}::timestamptz
      and not exists (
        select 1 from audit_events o
        where o.action = ${action}
          and o.created_at >= c.created_at
          and o.subjects->>'eventId' = c.subjects->>'eventId'
          and o.after->>'status' = 'failed'
      )
    order by c.created_at desc limit 1`);
  const at = recent.rows[0]?.at;
  if (at !== undefined)
    throw new AgentSendCooldownError(
      Math.max(
        1,
        AGENT_SEND_COOLDOWN_SECONDS - Math.floor((now.getTime() - new Date(at).getTime()) / 1000),
      ),
      kind,
    );
}

/**
 * `checkMemberToAgent` for an agent subscription: the member (merges followed,
 * erasure refused), the activity when one is named, the subscription (the
 * caller's own, live, `member.sent`) and the cooldown. `caller` is the sender's
 * `type:id`, or null for a terminal operator, who may name any subscription.
 */
export async function checkMemberToSubscription(
  tx: TenantTx,
  input: { memberId: string; destinationId: string; activityId?: string },
  caller: string | null,
  now: Date = new Date(),
) {
  const memberId = await resolveMemberId(tx, input.memberId);
  await erasedGuard(tx, [memberId]);
  if (input.activityId !== undefined) await sendActivity(tx, memberId, input.activityId);
  const subscription = await mcpSentSubscription(
    tx,
    input.destinationId,
    caller,
    now,
    MCP_SENT_EVENT,
  );
  await subscriptionCooldown(tx, 'member', subscription.id, memberId, now);
  return { memberId, subscription };
}

/** `checkMemberToSubscription` for an organisation and an `organisation.sent` subscription. */
export async function checkOrganisationToSubscription(
  tx: TenantTx,
  input: { organisation: string; destinationId: string },
  caller: string | null,
  now: Date = new Date(),
) {
  const organisation = await sendableOrganisation(tx, input.organisation);
  const subscription = await mcpSentSubscription(
    tx,
    input.destinationId,
    caller,
    now,
    ORGANISATION_SENT_EVENT,
  );
  await subscriptionCooldown(tx, 'organisation', subscription.id, organisation.id, now);
  return { organisation, subscription };
}

async function memberToSubscription(
  input: { memberId: string; destinationId: string; activityId?: string; note?: string },
  options: SendMemberToAgentOptions,
): Promise<SendMemberToAgentResult & Sent> {
  const result = await sendToSubscription(
    'member',
    input.destinationId,
    input.note,
    options,
    async (tx, caller, now) => {
      const checked = await checkMemberToSubscription(tx, input, caller, now);
      return {
        subscription: checked.subscription,
        subjectId: checked.memberId,
        subject: {
          kind: 'member',
          memberId: checked.memberId,
          ...(input.activityId ? { activityId: input.activityId } : {}),
        },
        subjects: {
          memberId: checked.memberId,
          ...(input.activityId ? { activityId: input.activityId } : {}),
        },
      };
    },
  );
  const { subjectId, ...rest } = result;
  return {
    memberId: subjectId,
    ...(input.activityId ? { activityId: input.activityId } : {}),
    ...rest,
  };
}

async function organisationToSubscription(
  input: { organisation: string; destinationId: string; note?: string },
  options: SendOrganisationToAgentOptions,
): Promise<SendOrganisationToAgentResult & Sent> {
  const result = await sendToSubscription(
    'organisation',
    input.destinationId,
    input.note,
    options,
    async (tx, caller, now) => {
      const checked = await checkOrganisationToSubscription(tx, input, caller, now);
      const org: SendableOrganisation = checked.organisation;
      return {
        subscription: checked.subscription,
        subjectId: org.id,
        subject: { kind: 'organisation', organisationId: org.id },
        subjects: { organisationId: org.id },
      };
    },
  );
  const { subjectId, ...rest } = result;
  return { organisationId: subjectId, ...rest };
}

/**
 * One subject to one of the caller's own `member.sent` / `organisation.sent`
 * agent subscriptions.
 *
 * Nothing is fired here: the event goes to the delivery service addressed to
 * that subscription's destination, which delivers and retries it. The event
 * carries pointers only (ADR 0041). The note stays here, in
 * `agent_member_sends`, for the owner's `get_event_context` to read: pruned
 * after seven days, or once the workflow history that names it expires (and,
 * for a member, erased with them), never in the delivery service's log.
 *
 * Two audit rows per send, both append-only. The **claim** (`sending`) is
 * written in the same locked transaction as the cooldown check, so two
 * concurrent sends cannot both pass it; the **outcome** (`queued`, `retry` or
 * `failed`) follows the publish. A claim whose outcome never lands still holds
 * the minute, which is the safe direction.
 */
async function sendToSubscription(
  kind: 'member' | 'organisation',
  destinationId: string,
  rawNote: string | undefined,
  options: SendMemberToAgentOptions,
  check: (
    tx: TenantTx,
    caller: string | null,
    now: Date,
  ) => Promise<{
    subscription: Awaited<ReturnType<typeof mcpSentSubscription>>;
    subjectId: string;
    subject: McpSentSubject;
    subjects: Record<string, string>;
  }>,
): Promise<{
  subjectId: string;
  destinationId: string;
  eventId?: string;
  sent: boolean;
  reason?: string;
  retryable: boolean;
}> {
  const client = options.eventsClient?.() ?? null;
  if (!client) throw new OutpostNotConfiguredError();
  const now = (options.now ?? (() => new Date()))();
  const actor: Actor = options.actor ?? { type: 'user' };
  const action = SENT_ACTION[kind];
  const eventName = mcpSentEventFor(kind);
  // Only a terminal may name somebody else's subscription, and only when it
  // says so: an actor that merely lacks an id owns nothing.
  const caller = options.terminal ? null : actor.id ? `${actor.type}:${actor.id}` : undefined;
  if (caller === undefined)
    throw new DestinationConfigError(
      'Only the person who connected an agent can send to its subscription.',
      kind === 'member'
        ? 'Send from your own session or key, or from a terminal with `ocmgr members send-agent`.'
        : 'Send from your own session or key, or from a terminal with `ocmgr organisations send-agent`.',
    );
  // Sanitised and clamped before anything is claimed, so a note cannot fail
  // the event's own schema after the minute is spent.
  const note = rawNote ? safeAgentNote(rawNote) : '';
  const eventId = randomUUID();
  const subjectsOf = (subjects: Record<string, string>) => ({
    ...subjects,
    destinationId,
    eventId,
  });
  const prepared = await options.run(async (tx) => {
    await lockWorkspace(tx, 'exclusive', 'agent.send.subscription');
    const checked = await check(tx, caller, now);
    await tx.insert(schema.auditEvents).values({
      actorType: actor.type,
      actorId: actor.id ?? null,
      action,
      subjects: subjectsOf(checked.subjects),
      after: { status: 'sending' },
      createdAt: now,
    });
    // The event will only point at this; the note is read back through
    // get_event_context by the subscription's owner, within seven days.
    await recordMcpSent(tx, {
      eventId,
      subscription: checked.subscription,
      subject: checked.subject,
      ...(note ? { note } : {}),
    });
    return { ...checked, agentPseudonymous: await agentPseudonymous(tx) };
  });

  let outcome: 'queued' | 'retry' | 'failed' = 'queued';
  let reason: string | undefined;
  let internal: unknown;
  try {
    await publishMcpSent(client, {
      run: options.run,
      authorize: async (tx) => {
        await lockWorkspace(tx, 'exclusive', 'agent.send.receipt');
        await mcpSentSubscription(
          tx,
          destinationId,
          prepared.subscription.principal,
          now,
          eventName,
        );
        const subject = prepared.subject;
        if (subject.kind === 'member') {
          const memberId = await resolveMemberId(tx, subject.memberId);
          await erasedGuard(tx, [subject.memberId, memberId]);
          if (subject.activityId) await sendActivity(tx, memberId, subject.activityId);
        } else await sendableOrganisation(tx, subject.organisationId);
        // A split can leave this member live but erase the send. Erasure takes
        // the same exclusive graph lock, so it either deleted the send already
        // or runs after the reservation commits and finds the dispatch.
        const sends = schema.agentMemberSends;
        const [send] = await tx
          .select({ id: sends.id })
          .from(sends)
          .where(and(eq(sends.workspaceId, tx.workspaceId), eq(sends.id, eventId)));
        if (!send)
          throw new RequestRefusedError('CONFLICT', 'This send was erased before delivery.');
      },
      agentPseudonymous: prepared.agentPseudonymous,
      workspaceId: prepared.subscription.workspaceId,
      subscription: prepared.subscription,
      eventId,
      subject: prepared.subject,
      hasNote: note !== '',
      actor,
      publicUrl: options.publicUrl ?? 'http://localhost:3000',
      occurredAt: now,
    });
  } catch (err) {
    if (err instanceof McpSentUndeliveredError) {
      outcome = 'failed';
      reason = err.message;
    } else if (err instanceof OutpostPublishError) {
      outcome = err.retryable ? 'retry' : 'failed';
      reason = err.retryable
        ? 'The delivery service did not take it. Try again in a minute.'
        : `The delivery service refused it. Check that Outpost’s TOPICS include mcp.${eventName}.`;
    } else {
      // Ours, not the network's: retrying will not fix it, and the caller
      // should hear it as an error once the outcome is on record.
      outcome = 'failed';
      internal = err;
    }
  }
  const finishedAt = (options.now ?? (() => new Date()))();
  // The outcome row, never the note. As on the routine path, a row that cannot
  // be written after the event went is a warning, not an error that would
  // invite a second send; the claim already holds the minute.
  const auditId = randomUUID();
  let recorded = false;
  for (let attempt = 1; attempt <= 2 && !recorded; attempt++) {
    try {
      await options.run((tx) =>
        tx
          .insert(schema.auditEvents)
          .values({
            id: auditId,
            actorType: actor.type,
            actorId: actor.id ?? null,
            action,
            subjects: subjectsOf(prepared.subjects),
            after: { status: outcome },
            createdAt: finishedAt,
          })
          .onConflictDoNothing({ target: schema.auditEvents.id }),
      );
      recorded = true;
    } catch {
      process.stderr.write(
        `${JSON.stringify({ event: `${action}.record_failed`, attempt, willRetry: attempt < 2 })}\n`,
      );
    }
  }
  if (internal !== undefined) throw internal;
  if (outcome === 'queued' && !recorded)
    reason = 'The event went to your agent, but its record could not be written. Do not resend.';
  return {
    subjectId: prepared.subjectId,
    destinationId: prepared.subscription.id,
    ...(outcome === 'queued' ? { eventId } : {}),
    sent: outcome === 'queued',
    ...(reason ? { reason } : {}),
    retryable: outcome === 'retry',
  };
}
