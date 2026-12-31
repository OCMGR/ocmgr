import { randomUUID } from 'node:crypto';
import type { Actor, SourceKind } from '@ocmgr/core';
import { MessageDeliveryError, TEAMS_USER_ID } from '@ocmgr/core';
import { lockWorkspace, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { activityWindow } from '../activity-window.js';
import { isContributionSql } from '../analytics-contribution.js';
import { ROUTING_TEST_COOLDOWN_SECONDS } from '../constants.js';
import { memberNotErasedSql, notErasedActivitySql, notErasedIdentitySql } from '../erasedGuard.js';
import {
  MemberCardDestinationError,
  OrganisationCardCooldownError,
  OrganisationNotFoundError,
  RequestRefusedError,
  RoutingDestinationNotTeamError,
  safeFailureReason,
} from '../errors.js';
import { idempotentPost } from '../idempotency.js';
import {
  communityHeadcount,
  type SendableOrganisation,
  sendableOrganisation,
} from '../organisation-send.js';
import { previewTransaction } from '../preview.js';
import { locationOf } from '../routing-match.js';
import { buildOrganisationMessage, type OrganisationCardSubject } from '../routing-message.js';
import { getWorkspaceSettings, isOutsideCommunitySetSql } from '../team-state.js';
import { titleWithFactSql } from '../thread-facts.js';
import { assertDmDestinationIsTeam, namesAPerson, slackUserIdForEmail } from './destinations.js';
import { cardSender, looksLikeEmail, placeOf, titleOf } from './member-card.js';
import {
  activityEvents,
  auditEvents,
  identities,
  iso,
  memberProfiles,
  SLACK_USER_ID,
} from './shared.js';
import { directMessageChannel, postPrepared } from './slack.js';
import type { SendRoutingTestOptions } from './test-send.js';

/** How many of an organisation's most active people its card names. */
export const ORGANISATION_CARD_CONTRIBUTORS = 3;
/** The window "most recent" and "most active" are read over. */
const CARD_WINDOW_DAYS = 90;
const cardActivityWindow = activityWindow(CARD_WINDOW_DAYS).includes(sql`a.occurred_at`);
/** The claim and release rows behind an organisation card's cooldown. */
export const ORGANISATION_CARD_CLAIM = 'routing.organisation_card_claim';

export interface SendOrganisationCardInput {
  dryRun?: boolean;
  idempotency_key?: string;
  event_id?: string;
  /** An organisation id or key (`domain:acme.io`); aliases are followed. */
  organisation: string;
  connectionId: string;
  /** Exactly one of this, `userId` and `userEmail`, as for a member's card. */
  channelId?: string;
  /** A person — team only, through `directMessageChannel` like every DM. */
  userId?: string;
  userEmail?: string;
  /** One short line of the sender's own, above the "sent by" attribution. */
  note?: string;
}

export interface SendOrganisationCardResult {
  dryRun?: boolean;
  wouldSend?: boolean;
  preview?: { text: string; blocks: readonly unknown[] };
  idempotency_replayed?: boolean;
  replayed?: boolean;
  input_differed?: boolean;
  organisationId: string;
  channelId: string;
  userId?: string;
  sent: boolean;
  slackTs?: string;
  reason?: string;
}

export interface SendOrganisationCardOptions extends SendRoutingTestOptions {
  /** What the footer calls the sender. Use only a display name, never the audit identifier. */
  senderName?: string;
}

/** What a card was built from, so the people on it can be checked again before it posts. */
interface OrganisationCardSnapshot {
  subject: OrganisationCardSubject;
  /** Whose activity the "latest" line is. */
  latestMemberId?: string;
  latestActivityId?: string;
  /** The named people, most active first. */
  contributors: { memberId: string; name: string }[];
}

/** A display value that is not, and does not hold, an address; else nothing. */
function notAnAddress(value: unknown): string | undefined {
  const text =
    typeof value === 'string'
      ? value
      : Array.isArray(value) && typeof value[0] === 'string'
        ? value[0]
        : undefined;
  if (text === undefined || text.trim() === '') return undefined;
  return looksLikeEmail(text) ? undefined : text.trim();
}

/**
 * The card for one organisation, built from the graph with the workspace's own
 * staff left out (ADR 0036): the community headcount, the most recent activity
 * by somebody in it (its title, never its text — ADR 0007), the most active
 * people by name, the enrichment headcount only when enrichment set it, and a
 * link to the organisation's page.
 *
 * Read **without** the workspace lock: the headcount and the two activity reads
 * walk the organisation's whole membership, and a company can hold most of a
 * tenant. `sendOrganisationCard` checks the people it names again under the
 * lock (`recheckOrganisationCard`) before anything is posted, so an erasure that
 * finished while this ran still cannot leave a name on the card.
 *
 * A name is the profile's name, else its handle, and never either when it is
 * or holds an address: a person whose name field is `eve@acme.test` is left
 * off rather than shown masked, since a masked address still names a domain
 * (the member card's `notAnAddress` rule).
 */
async function snapshotOrganisationCard(
  tx: TenantTx,
  organisation: string,
  options: { publicUrl?: string; footer?: string } = {},
): Promise<OrganisationCardSnapshot> {
  const settings = await getWorkspaceSettings(tx);
  const org = await sendableOrganisation(tx, organisation, settings);
  const members = await communityHeadcount(tx, org.id, settings);
  const notTeam = sql`not ${isOutsideCommunitySetSql(settings, sql`om.member_id`)}`;
  const activityErasure =
    (await notErasedActivitySql(tx, { memberId: sql`i.member_id`, identityId: sql`i.id` })) ??
    sql`true`;
  const [latest] = (
    await tx.execute<{
      member_id: string;
      activity_id: string;
      type: string;
      source_kind: SourceKind;
      ref: string | null;
      payload: unknown;
      occurred_at: Date | string;
      fact_title: string | null;
    }>(sql`
      select om.member_id, a.id as activity_id, a.type, i.source_kind, a.ref, a.payload, a.occurred_at,
             (${titleWithFactSql('a')} #>> '{}') as fact_title
      from organisation_members om
      join members m on m.id = om.member_id and m.status = 'active'
      join ${identities} i on i.member_id = om.member_id
      join ${activityEvents} a on a.identity_id = i.id
      where om.organisation_id = ${org.id}::uuid and ${notTeam}
        and ${cardActivityWindow}
        and ${memberNotErasedSql(sql`om.member_id`)}
        and ${notErasedIdentitySql(sql`i.id`)}
        and ${activityErasure}
      order by a.occurred_at desc
      limit 1
    `)
  ).rows;
  const contributors = (
    await tx.execute<{ member_id: string; name: unknown; handle: unknown }>(sql`
      select top.member_id, p.attrs->'name' as name, p.attrs->'handle' as handle
      from (
        select om.member_id, count(*) as n
        from organisation_members om
        join members m on m.id = om.member_id and m.status = 'active'
        join ${identities} i on i.member_id = om.member_id
        join ${activityEvents} a on a.identity_id = i.id
        where om.organisation_id = ${org.id}::uuid and ${notTeam}
          and ${cardActivityWindow}
          and ${isContributionSql(sql`a.type`)}
          and ${memberNotErasedSql(sql`om.member_id`)}
          and ${notErasedIdentitySql(sql`i.id`)}
          and ${activityErasure}
        group by om.member_id
      ) top
      join ${memberProfiles} p on p.member_id = top.member_id
      order by top.n desc, top.member_id
      limit ${ORGANISATION_CARD_CONTRIBUTORS}
    `)
  ).rows.flatMap((row) => {
    const name = notAnAddress(row.name) ?? notAnAddress(row.handle);
    return name === undefined ? [] : [{ memberId: row.member_id, name }];
  });

  const latestUrl =
    latest?.ref !== undefined && latest.ref !== null && /^https?:\/\//.test(latest.ref)
      ? latest.ref
      : undefined;
  const place =
    latest === undefined
      ? undefined
      : placeOf(locationOf(latest.source_kind, latest.ref, latest.payload), latest.ref);
  const title =
    latest === undefined ? undefined : (titleOf(latest.payload) ?? latest.fact_title ?? undefined);
  // An organisation is derived from a domain or a GitHub org, so its name is
  // not normally an address; a display name somebody set could still be one.
  const domain = notAnAddress(org.domain);
  const githubLogin = notAnAddress(org.githubLogin);
  const name = notAnAddress(org.name) ?? domain ?? githubLogin ?? 'An organisation';
  return {
    subject: {
      organisation: {
        id: org.id,
        name,
        ...(domain !== undefined ? { domain } : {}),
        ...(githubLogin !== undefined ? { githubLogin } : {}),
        ...(org.employees !== null ? { employees: org.employees } : {}),
        members,
      },
      ...(latest === undefined
        ? {}
        : {
            latest: {
              type: latest.type,
              source: latest.source_kind,
              ...(title !== undefined ? { title } : {}),
              ...(place !== undefined ? { place } : {}),
              occurredAt: iso(latest.occurred_at),
              ...(latestUrl !== undefined ? { url: latestUrl } : {}),
            },
          }),
      contributors: contributors.map((c) => c.name),
      ...(options.publicUrl !== undefined
        ? {
            organisationUrl: `${options.publicUrl.replace(/\/+$/, '')}/organisations/${encodeURIComponent(org.key)}`,
          }
        : {}),
      ...(options.footer !== undefined ? { footer: options.footer } : {}),
    },
    ...(latest === undefined
      ? {}
      : { latestMemberId: latest.member_id, latestActivityId: latest.activity_id }),
    contributors,
  };
}

/**
 * The card for one organisation, as `sendOrganisationCard` would post it now:
 * read outside the lock, then the people on it checked again under it.
 */
export async function loadOrganisationCard(
  run: <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>,
  organisation: string,
  options: { publicUrl?: string; footer?: string } = {},
): Promise<OrganisationCardSubject> {
  const snapshot = await run((tx) => snapshotOrganisationCard(tx, organisation, options));
  return run((tx) => recheckOrganisationCard(tx, snapshot));
}

/**
 * The cheap half, under the workspace lock: the organisation may still be sent
 * (not dissolved, excluded or staff-only since), and nobody the card names, by
 * name or by their latest activity, has been erased since the snapshot. Such a
 * person is dropped from the card rather than failing it.
 */
async function recheckOrganisationCard(
  tx: TenantTx,
  snapshot: OrganisationCardSnapshot,
): Promise<OrganisationCardSubject> {
  await lockWorkspace(tx, 'exclusive', 'routing.organisation.check');
  const settings = await getWorkspaceSettings(tx);
  const org = await sendableOrganisation(tx, snapshot.subject.organisation.id, settings);
  const people = snapshot.contributors.map((c) => c.memberId);
  if (snapshot.latestMemberId !== undefined) people.push(snapshot.latestMemberId);
  if (people.length === 0) return snapshot.subject;
  const allowed = await notErasedActivitySql(tx, {
    memberId: sql`i.member_id`,
    identityId: sql`i.id`,
  });
  const activity = sql`from identities i join activity_events a on a.identity_id = i.id
    where i.member_id = om.member_id and ${notErasedIdentitySql(sql`i.id`)}
    and ${cardActivityWindow} and ${allowed ?? sql`true`}`;
  // Only the three displayed contributors and the latest activity need another read.
  // A surviving member can lose the source account or the affiliation that put them here.
  const visible = (
    await tx.execute<{ member_id: string; name: unknown; handle: unknown; latest: boolean }>(sql`
    select om.member_id, p.attrs->'name' as name, p.attrs->'handle' as handle,
      exists(select 1 ${activity} and a.id = ${snapshot.latestActivityId ?? null}::uuid) as latest
    from organisation_members om join members m on m.id = om.member_id and m.status = 'active'
    left join member_profiles p on p.member_id = om.member_id
    where om.organisation_id = ${org.id}::uuid and om.member_id = any(${sql.param(people)}::uuid[])
      and not om.erasure_pending and ${memberNotErasedSql(sql`om.member_id`)}
      and not ${isOutsideCommunitySetSql(settings, sql`om.member_id`)} and exists(select 1 ${activity})
  `)
  ).rows;
  const { latest, ...rest } = snapshot.subject;
  return {
    ...rest,
    ...(latest && visible.some((r) => r.member_id === snapshot.latestMemberId && r.latest)
      ? { latest }
      : {}),
    contributors: snapshot.contributors.flatMap((contributor) => {
      const row = visible.find((r) => r.member_id === contributor.memberId);
      const name = notAnAddress(row?.name) ?? notAnAddress(row?.handle);
      return name ? [name] : [];
    }),
  };
}

/**
 * Take this organisation's minute, or say how long to wait.
 *
 * The member card keeps its minute in `card_sends`; an organisation's is kept
 * in the audit log instead, because there is nothing about a derived company
 * worth a row of its own that outlives it — `organisations` rows are deleted
 * when they dissolve. A **claim** row is written under the workspace lock, so
 * two concurrent sends cannot both see an empty minute, and a **release** row
 * gives it back when nothing was posted for a reason the caller can fix,
 * as for a member card. A retryable failure is not released: the minute is
 * the only backoff on this path.
 */
export async function claimOrganisationCard(
  tx: TenantTx,
  organisation: string,
  actor: Actor,
  now: Date = new Date(),
  cooldownSeconds: number = ROUTING_TEST_COOLDOWN_SECONDS,
): Promise<{ organisation: SendableOrganisation; claimId: string }> {
  await lockWorkspace(tx, 'exclusive', 'routing.organisation.claim');
  const org = await sendableOrganisation(tx, organisation);
  const since = new Date(now.getTime() - cooldownSeconds * 1000);
  const recent = await tx.execute<{ at: Date | string }>(sql`
    select c.created_at as at from audit_events c
    where c.action = ${ORGANISATION_CARD_CLAIM}
      and c.after->>'status' = 'claimed'
      and c.subjects->>'organisationId' = ${org.id}
      and c.created_at > ${since.toISOString()}::timestamptz
      and not exists (
        select 1 from audit_events r
        where r.action = ${ORGANISATION_CARD_CLAIM}
          and r.created_at >= c.created_at
          and r.subjects->>'claimId' = c.subjects->>'claimId'
          and r.after->>'status' = 'released'
      )
    order by c.created_at desc limit 1`);
  const at = recent.rows[0]?.at;
  if (at !== undefined)
    throw new OrganisationCardCooldownError(
      org.id,
      org.name,
      Math.max(1, cooldownSeconds - Math.floor((now.getTime() - new Date(at).getTime()) / 1000)),
    );
  const claimId = randomUUID();
  await tx.insert(auditEvents).values({
    actorType: actor.type,
    actorId: actor.id ?? null,
    action: ORGANISATION_CARD_CLAIM,
    subjects: { organisationId: org.id, claimId },
    after: { status: 'claimed' },
    createdAt: now,
  });
  return { organisation: org, claimId };
}

/**
 * Post one organisation's card to a channel or to a colleague, on demand: the
 * organisation page's "Send to Slack". Everything `sendMemberCard` promises
 * holds here — the real card with a footer naming the sender, a person
 * destination that must be team (through `directMessageChannel`), no delivery
 * row, the Slack call outside any transaction, one card per organisation per
 * minute taken before anything reaches Slack and given back when nothing was
 * posted for a fixable reason — and the record of a card that went is the
 * same `routing.card_sent` audit row, naming the organisation instead of a
 * member, so usage and History count it alike.
 */
export async function sendOrganisationCard(
  input: SendOrganisationCardInput,
  options: SendOrganisationCardOptions,
): Promise<SendOrganisationCardResult> {
  if (!options.run)
    throw new TypeError('sendOrganisationCard needs a tenant transaction runner to read the graph');
  const normalized = {
    ...input,
    organisation: input.organisation.trim(),
    note: input.note?.trim() || '',
    ...(input.channelId === undefined ? {} : { channelId: input.channelId.trim() }),
    ...(input.userId === undefined ? {} : { userId: input.userId.trim() }),
    ...(input.userEmail === undefined ? {} : { userEmail: input.userEmail.trim().toLowerCase() }),
  };
  if (input.dryRun) return sendOrganisationCardOnce(normalized, options, () => {});
  let retryable = false;
  return idempotentPost(
    options.run,
    {
      tool: 'send_organisation_card',
      key: input.idempotency_key,
      eventId: input.event_id,
      actor: options.actor ?? { type: 'system' },
      input: normalized,
    },
    () =>
      sendOrganisationCardOnce(normalized, options, (error) => {
        retryable = !(error instanceof MessageDeliveryError) || error.retryable;
      }),
    { outcome: (result) => (!result.sent && retryable ? 'retry' : 'complete') },
  );
}

async function sendOrganisationCardOnce(
  input: SendOrganisationCardInput,
  options: SendOrganisationCardOptions,
  onFailure: (error: unknown) => void,
): Promise<SendOrganisationCardResult> {
  const channelId = input.channelId?.trim();
  let userId = input.userId?.trim();
  const userEmail = input.userEmail?.trim();
  if (
    [channelId, userId, userEmail].filter((value) => value !== undefined).length !== 1 ||
    [channelId, userId, userEmail].some((value) => value === '')
  ) {
    throw new MemberCardDestinationError(
      'send an organisation card to exactly one destination: channel_id, user_id or user_email',
    );
  }
  // A `U…` or `D…` passed as the channel is still somebody's direct messages,
  // and would arrive without the team gate a person destination goes through.
  if (channelId !== undefined && channelId !== '' && namesAPerson(channelId)) {
    throw new MemberCardDestinationError(
      `"${channelId}" is a person or a direct message, not a channel; send to a person with user_id, which only reaches your own team`,
    );
  }
  if (
    userId !== undefined &&
    userId !== '' &&
    !SLACK_USER_ID.test(userId) &&
    !TEAMS_USER_ID.test(userId)
  ) {
    throw new MemberCardDestinationError(
      `"${userId}" is not a Slack user id or Microsoft Entra object ID. Choose a colleague with \`connection discover\`.`,
    );
  }
  const run = options.run;
  if (run === undefined)
    throw new TypeError('sendOrganisationCard needs a tenant transaction runner to read the graph');
  if (userEmail !== undefined) {
    userId = await run((tx) => slackUserIdForEmail(tx, input.connectionId, userEmail));
    if (userId === undefined) {
      throw new MemberCardDestinationError(
        'No one on your team has that address on this connection. Sync the roster and check that your sign-in email matches a staff account.',
      );
    }
  }
  const now = (options.now ?? (() => new Date()))();
  if (input.dryRun) {
    const preview = await previewTransaction(run, async (tx) => {
      await claimOrganisationCard(tx, input.organisation, options.actor ?? { type: 'user' }, now);
      if (userId !== undefined) await assertDmDestinationIsTeam(tx, input.connectionId, userId);
      const sender = cardSender(options.senderName);
      const footer = input.note ? `${input.note} — sent by ${sender}` : `Sent by ${sender}`;
      const subject = await loadOrganisationCard(async (fn) => fn(tx), input.organisation, {
        footer,
        ...(options.publicUrl === undefined ? {} : { publicUrl: options.publicUrl }),
      });
      return { id: subject.organisation.id, message: buildOrganisationMessage(subject) };
    });
    const destination = await options.posterFor(input.connectionId);
    return {
      organisationId: preview.id,
      channelId: channelId ?? '',
      ...(userId === undefined ? {} : { userId }),
      sent: false,
      dryRun: true,
      wouldSend: !('skip' in destination),
      preview: preview.message,
      ...('skip' in destination ? { reason: destination.skip } : {}),
    };
  }
  const actor: Actor = options.actor ?? { type: 'user' };
  const claim = await run((tx) => claimOrganisationCard(tx, input.organisation, actor, now));
  const organisationId = claim.organisation.id;
  let posted = false;
  const giveBack = async (): Promise<void> => {
    if (posted) return;
    try {
      await run((tx) =>
        tx.insert(auditEvents).values({
          actorType: actor.type,
          actorId: actor.id ?? null,
          action: ORGANISATION_CARD_CLAIM,
          subjects: { organisationId, claimId: claim.claimId },
          after: { status: 'released' },
          createdAt: (options.now ?? (() => new Date()))(),
        }),
      );
    } catch {
      // A minute's wait, not a fault worth replacing the caller's error with.
    }
  };
  let poster: Awaited<ReturnType<SendOrganisationCardOptions['posterFor']>>;
  try {
    poster = await options.posterFor(input.connectionId);
  } catch (err) {
    await giveBack();
    throw err;
  }
  if ('skip' in poster) {
    await giveBack();
    return { organisationId, channelId: channelId ?? '', sent: false, reason: poster.skip };
  }
  const sender = cardSender(options.senderName);
  const footer =
    input.note === undefined || input.note === ''
      ? `Sent by ${sender}`
      : `${input.note} — sent by ${sender}`;
  try {
    const conversation =
      userId !== undefined && userId !== ''
        ? (await directMessageChannel(run, input.connectionId, userId, poster.poster, () => now))
            .channelId
        : (channelId as string);
    await options.pacer?.pace(conversation);
    const result = await postPrepared(poster.poster, conversation, async () => {
      const snapshot = await run((tx) =>
        snapshotOrganisationCard(tx, organisationId, {
          footer,
          ...(options.publicUrl !== undefined ? { publicUrl: options.publicUrl } : {}),
        }),
      );
      return run(async (tx) => {
        const subject = await recheckOrganisationCard(tx, snapshot);
        if (userId !== undefined) await assertDmDestinationIsTeam(tx, input.connectionId, userId);
        return buildOrganisationMessage(subject);
      });
    });
    posted = true;
    // The record of a card that went, after the send: the member card's
    // `routing.card_sent`, naming the organisation. Retried once with a stable
    // id, never the Slack post.
    let auditFailed = false;
    const audit = {
      id: randomUUID(),
      actorType: actor.type,
      actorId: actor.id ?? null,
      action: 'routing.card_sent',
      subjects: {
        organisationId,
        claimId: claim.claimId,
        connectionId: input.connectionId,
        channelId: conversation,
        ...(userId !== undefined && userId !== '' ? { slackUserId: userId } : {}),
      },
      after: { slackTs: result.ts },
      createdAt: now,
    };
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await run((tx) =>
          tx.insert(auditEvents).values(audit).onConflictDoNothing({ target: auditEvents.id }),
        );
        auditFailed = false;
        break;
      } catch {
        auditFailed = true;
        process.stderr.write(
          `${JSON.stringify({ event: 'routing.card_sent.audit_failed', attempt, willRetry: attempt < 2 })}\n`,
        );
      }
    }
    return {
      organisationId,
      channelId: conversation,
      ...(userId !== undefined && userId !== '' ? { userId } : {}),
      sent: true,
      slackTs: result.ts,
      ...(auditFailed
        ? {
            reason:
              'The destination accepted the card, but its audit record could not be written. Do not resend.',
          }
        : {}),
    };
  } catch (err) {
    onFailure(err);
    if (!(err instanceof MessageDeliveryError) || !err.retryable) await giveBack();
    // Refusals reach the caller as errors on every surface; "Slack was busy"
    // is a reason and a zero exit.
    if (
      err instanceof RoutingDestinationNotTeamError ||
      err instanceof RequestRefusedError ||
      err instanceof OrganisationNotFoundError
    )
      throw err;
    return {
      organisationId,
      channelId: channelId ?? '',
      ...(userId !== undefined && userId !== '' ? { userId } : {}),
      sent: false,
      reason: safeFailureReason(err),
    };
  }
}
