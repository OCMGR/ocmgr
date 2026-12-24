import { randomUUID } from 'node:crypto';
import { agentTextScrubber, memberRef } from '@ocmgr/core';
import { readUsageLimit, schema, type TenantTx, type Tx } from '@ocmgr/db';
import { egressFetch, readJsonBounded } from '@ocmgr/egress';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { and, eq, inArray, isNull, lte, ne, not, sql } from 'drizzle-orm';
import { agentGraph } from './agent-privacy.js';
import {
  CLAIM_DAYS,
  claimProviders,
  isAutomation,
  type ProviderResult,
  type ProviderSend,
  requiresClaim,
  sendProvider,
} from './automation-providers.js';
import {
  RoutineUrl,
  routineHeaders,
  routineMatches,
  routineOutcomeText,
  routineSessionUrl,
  routineText,
} from './claude-routine.js';
import { recordedEventColumns } from './log.js';
import type { TenantRunner } from './publish.js';
import {
  OUTCOME_STARTED_TRIGGER,
  ROUTINE_OUTCOME_EVENT_PREFIX,
  routineRow,
  routineVault,
} from './routine-store.js';
import { agentPersonalData, agentPseudonymous } from './settings.js';
import { reportingReference, routineReportContext } from './workflow-dispatch.js';

const d = schema.routineDeliveries;
const MAX_ATTEMPTS = 8;
const claimDestination = sql`select from routine_destinations r
  where r.id=${d.destinationId} and r.provider in ${claimProviders}`;
const claimCutoff = (now: Date) => sql`${now}::timestamptz - make_interval(days => ${CLAIM_DAYS})`;
type BillingMode = 'off' | 'polar';

/** Connection tests and erasure notices can still run while new event publications wait. */
async function allowedByUsageCap(tx: TenantTx, mode: BillingMode, now: Date) {
  if ((await readUsageLimit(tx, mode, now))?.state !== 'capped') return undefined;
  return sql`(${d.test} or ${d.eventId} in (
    select id::text from outbound_events where topic = 'member.redacted'
  ))`;
}

/** Events read per destination in one scan transaction. */
export const ROUTINE_SCAN_PAGE = 500;
/**
 * Claude accepts 30 API fires an hour per routine (Run now, API fires and
 * one-off re-runs share the count; past it the fire is refused until the
 * hour resets). Due deliveries are released at that pace per destination, so
 * a burst waits its turn instead of spending its eight attempts on 429s.
 */
export const ROUTINE_FIRES_PER_HOUR = 30;
/**
 * Discourse starts at most 10 runs of a workflow a minute by default, and 20
 * across the forum, then drops the rest. Half that leaves room for the error
 * run a failure starts in the same workflow.
 */
export const DISCOURSE_RUNS_PER_MINUTE = 5;
/**
 * Attempts allowed per destination in a rolling window, retries and tests
 * included. With `queueNext`, the sweep also queues the next batch for when the
 * window clears: attempts made a few seconds after one minutely sweep would
 * otherwise hold back the whole of the next one.
 */
const PACE = {
  claude_routine: { limit: ROUTINE_FIRES_PER_HOUR, seconds: 3600, queueNext: false },
  discourse_workflows: { limit: DISCOURSE_RUNS_PER_MINUTE, seconds: 60, queueNext: true },
};
const paced = (provider: string): provider is keyof typeof PACE => Object.hasOwn(PACE, provider);
/**
 * A queued notice that has not been sent a day after it was queued is
 * skipped as `backlog_expired`, like routing's `held_too_long`: a run about a
 * day-old event is rarely what the owner wanted, and a topic busier than the
 * hourly allowance would otherwise build a backlog that only grows staler.
 * Erasure notices, tests, manual retries and rows already attempted are kept.
 * An observed usage-cap hold pauses this clock.
 */
export const ROUTINE_BACKLOG_HOURS = 24;

// Old rows have no per-attempt times: conservatively keep all their attempts
// in the window of the last attempt until that hour passes.
function recentAttempts(now: Date, seconds = 3600) {
  return sql`array(select attempted_at from unnest(
    coalesce(${d.attemptTimes}, case when ${d.status} = 'skipped' then array[]::timestamptz[] else array_fill(${d.lastAttemptAt}, array[${d.attempts}]) end)
  ) as attempted_at where attempted_at > ${now}::timestamptz - make_interval(secs => ${seconds}))`;
}
function backlogExpired(now: Date) {
  return and(
    eq(d.attempts, 0),
    eq(d.test, false),
    eq(d.manual, false),
    isNull(d.usageHeldAt),
    sql`coalesce(${d.backlogExpiresAt}, ${d.createdAt} + make_interval(hours => ${ROUTINE_BACKLOG_HOURS})) < ${now}::timestamptz`,
    sql`${d.eventId} not in (select id::text from outbound_events where topic = 'member.redacted')`,
  );
}
// A billing hold pauses backlog expiry, but cannot extend the callback window.
async function expireClaims(tx: TenantTx, now: Date, id?: string) {
  await tx
    .update(d)
    .set({ status: 'failed', errorCode: 'claim_expired', finishedAt: now })
    .where(
      and(
        id ? eq(d.id, id) : undefined,
        eq(d.status, 'pending'),
        eq(d.test, false),
        isNull(d.consumedAt),
        lte(d.createdAt, claimCutoff(now)),
        sql`exists (${claimDestination})`,
      ),
    );
}

/** Pause the backlog clock while billing holds a notice; resume it only once. */
async function updateUsageHolds(
  tx: TenantTx,
  now: Date,
  capped: Awaited<ReturnType<typeof allowedByUsageCap>>,
  id?: string,
) {
  const pending = and(eq(d.status, 'pending'), id ? eq(d.id, id) : undefined);
  if (capped) {
    await tx
      .update(d)
      .set({ usageHeldAt: now })
      .where(and(pending, not(capped), isNull(d.usageHeldAt)));
  } else {
    await tx
      .update(d)
      .set({
        backlogExpiresAt: sql`coalesce(${d.backlogExpiresAt}, ${d.createdAt} + make_interval(hours => ${ROUTINE_BACKLOG_HOURS}))
        + greatest(interval '0', ${now}::timestamptz - ${d.usageHeldAt})`,
        usageHeldAt: null,
      })
      .where(and(pending, sql`${d.usageHeldAt} is not null`));
  }
}

/**
 * One page of the event log per destination: receipt and delivery commit
 * together, and concurrent scans converge on the receipt's unique key.
 * Only the destination's own topics are read, so a quiet topic is never
 * queued behind a busy one, and other topics leave no receipts. `more` is
 * true when any destination filled its page and has more to read now.
 */
export async function scanRoutineEvents(tx: TenantTx, now = new Date()) {
  const destinations = await tx
    .select()
    .from(schema.routineDestinations)
    .where(isNull(schema.routineDestinations.disabledAt))
    .orderBy(schema.routineDestinations.id)
    .for('share');
  let more = false;
  for (const destination of destinations) {
    if (destination.topics.length === 0) continue;
    const events = await tx
      .select()
      .from(schema.outboundEventRead)
      .where(
        and(
          destination.topics.includes('*')
            ? undefined
            : inArray(schema.outboundEventRead.topic, destination.topics),
          // The selection stays locked through receipt creation. Compare the
          // windows in Postgres so a Date round trip cannot round a cutoff
          // down to milliseconds.
          sql`exists (select 1 from routine_destinations current_destination
            where current_destination.id = ${destination.id}
              and current_destination.disabled_at is null
              and ${schema.outboundEventRead.createdAt} >= greatest(
                coalesce(current_destination.enabled_at, current_destination.created_at),
                (current_destination.topic_enabled_at ->> ${schema.outboundEventRead.topic})::timestamptz))`,
          sql`not exists (select 1 from routine_event_receipts r where r.destination_id = ${destination.id} and r.event_id = ${schema.outboundEventRead.id}::text)`,
        ),
      )
      .orderBy(schema.outboundEventRead.createdAt, schema.outboundEventRead.id)
      .limit(ROUTINE_SCAN_PAGE);
    if (events.length === ROUTINE_SCAN_PAGE) more = true;
    for (const event of events) {
      const [receipt] = await tx
        .insert(schema.routineEventReceipts)
        .values({ destinationId: destination.id, eventId: event.id })
        .onConflictDoNothing()
        .returning();
      if (!receipt) continue;
      if (!destination.topics.includes('*') && !destination.topics.includes(event.topic)) continue;
      if (event.redactedAt || !event.payload) {
        await tx.insert(d).values({
          id: `rd_${randomUUID()}`,
          destinationId: destination.id,
          eventId: event.id,
          status: 'skipped',
          errorCode: 'redacted',
          finishedAt: now,
        });
      } else if (await routineMatches(tx, event, destination.filters[event.topic])) {
        await tx
          .insert(d)
          // Due at the sweep's own clock, which the select below compares
          // against; the column default is Postgres's transaction time, and a
          // Docker or database clock a few ms ahead of this process's would
          // leave the new row not yet due until the next sweep.
          .values({
            id: `rd_${randomUUID()}`,
            destinationId: destination.id,
            routeVersion: destination.routeVersion,
            eventId: event.id,
            nextAttemptAt: now,
          });
      }
    }
  }
  return { more };
}

/** One scan page, then the deliveries due now, or in `startAfter` seconds, within each allowance. */
export async function sweepRoutines(tx: TenantTx, now = new Date(), billing: BillingMode = 'off') {
  await scanRoutineEvents(tx, now);
  const stalled = and(
    eq(d.status, 'sending'),
    sql`${d.lastAttemptAt} < ${now}::timestamptz - interval '5 minutes'`,
  );
  // Only a claim protects against repeating a call whose response was lost.
  await tx
    .update(d)
    .set({ status: 'pending', nextAttemptAt: now, errorCode: null, finishedAt: null })
    .where(
      and(
        stalled,
        // A test is never claimed, so a repeat could start a second run.
        eq(d.test, false),
        isNull(d.consumedAt),
        sql`${d.attempts} < ${MAX_ATTEMPTS}`,
        sql`${d.createdAt} > ${claimCutoff(now)}`,
        sql`exists (${claimDestination} and r.disabled_at is null and r.route_version=${d.routeVersion})`,
      ),
    );

  await tx
    .update(d)
    .set({
      status: sql`case when consumed_at is null then 'failed' else 'success' end`,
      errorCode: sql`case when consumed_at is null then 'outcome_unknown' end`,
      finishedAt: now,
    })
    .where(stalled);
  const capped = await allowedByUsageCap(tx, billing, now);
  await expireClaims(tx, now);
  await updateUsageHolds(tx, now, capped);
  await tx
    .update(d)
    .set({ status: 'skipped', errorCode: 'backlog_expired', finishedAt: now })
    .where(and(eq(d.status, 'pending'), backlogExpired(now)));
  const recent = Object.entries(PACE).map(
    ([provider, { limit, seconds, queueNext }]) => sql`
      select ${d.destinationId} as destination_id, ${limit}::int - sum(cardinality(${recentAttempts(now, seconds)}))::int as remaining,
        ${queueNext ? sql`${limit}::int` : sql`null::int`} as next_batch,
        ceil(extract(epoch from max(${d.lastAttemptAt}) - ${now}::timestamptz) + ${seconds}::int)::int as clears_in
      from ${d}
      where ${d.lastAttemptAt} > ${now}::timestamptz - make_interval(secs => ${seconds})
      and ${d.destinationId} in (select id from routine_destinations where provider=${provider})
      group by ${d.destinationId}`,
  );
  const limits = Object.entries(PACE).map(
    ([provider, { limit }]) => sql`when ${provider} then ${limit}::int`,
  );
  const due = await tx.execute<{ id: string; start_after: number | null }>(sql`
    with recent as (${sql.join(recent, sql` union all `)}), ranked as (
      select ${d.id} as id, ${d.nextAttemptAt} as next_attempt_at,
        row_number() over (
          partition by ${d.destinationId}
          order by ${d.test} desc, ${d.nextAttemptAt}, ${d.id}
        ) as position,
        coalesce(recent.remaining, (select case provider ${sql.join(limits, sql` `)} end
          from routine_destinations r where r.id=${d.destinationId})) as allowed,
        recent.next_batch, recent.clears_in
      from ${d}
      left join recent on recent.destination_id = ${d.destinationId}
      where ${d.status} = 'pending' and ${d.nextAttemptAt} <= ${now}::timestamptz
        ${capped ? sql`and ${capped}` : sql``}
    )
    select id, case when position > allowed then clears_in end as start_after from ranked
    where allowed is null or position <= greatest(allowed, next_batch)
    order by start_after nulls first, next_attempt_at, id
    limit 500`);
  return due.rows.map((row) => ({
    id: row.id,
    ...(row.start_after === null ? {} : { startAfter: row.start_after }),
  }));
}
export function routineRetryAt(attempt: number, retryAfter: string | null, now: Date) {
  const exponential = Math.min(3600_000, 30_000 * 2 ** Math.min(20, Math.max(0, attempt - 1)));
  const seconds = retryAfter && /^\d+(\.\d+)?$/.test(retryAfter) ? Number(retryAfter) * 1000 : NaN;
  const parsed = retryAfter ? Date.parse(retryAfter) - now.getTime() : NaN;
  const requested = Number.isFinite(seconds) ? seconds : Number.isFinite(parsed) ? parsed : 0;
  const deadline = new Date(now.getTime() + Math.max(exponential, requested));
  // An unrepresentable date is an invalid Retry-After, not a reason to lose the row.
  return Number.isNaN(deadline.getTime()) ? new Date(now.getTime() + exponential) : deadline;
}
/** Fixed target, pinned public DNS in deny mode, no redirects and no raw error/response retention. */
export async function deliverRoutine(
  run: TenantRunner,
  id: string,
  options: { fetch?: typeof fetch; now?: Date; billing?: BillingMode } = {},
) {
  const prepared = await run(async (tx) => {
    const [candidate] = await tx
      .select({ destinationId: d.destinationId })
      .from(d)
      .where(eq(d.id, id));
    if (!candidate) return null;
    // Lock in the same order as destination edits. Serializing claims here makes
    // stale/overlapping sweep results harmless, across processes as well as jobs.
    await lockVault(tx, 'shared');
    const destination = await routineRow(tx, candidate.destinationId, { lockForUpdate: true });
    // Read after the lock, so an attempt is never timed earlier than it can be sent.
    const now = options.now ?? new Date();
    const capped = await allowedByUsageCap(tx, options.billing ?? 'off', now);
    const claim = requiresClaim(destination.provider);
    if (claim) await expireClaims(tx, now, id);
    await updateUsageHolds(tx, now, capped, id);
    // The first send follows edits. An automatic retry stays on the route it attempted.
    await tx
      .update(d)
      .set({ status: 'failed', errorCode: 'route_changed', finishedAt: now })
      .where(
        and(
          eq(d.id, id),
          eq(d.status, 'pending'),
          isNull(d.consumedAt),
          sql`${d.attempts} > 0`,
          ne(d.routeVersion, destination.routeVersion),
        ),
      );
    await tx
      .update(d)
      .set({ status: 'skipped', errorCode: 'backlog_expired', finishedAt: now })
      .where(and(eq(d.id, id), eq(d.status, 'pending'), backlogExpired(now)));
    if (paced(destination.provider)) {
      const { limit, seconds } = PACE[destination.provider];
      const usage = await tx.execute<{ fired: number }>(sql`
      select coalesce(sum(cardinality(${recentAttempts(now, seconds)})), 0)::int as fired
      from ${d} where ${d.destinationId} = ${destination.id}
        and ${d.lastAttemptAt} > ${now}::timestamptz - make_interval(secs => ${seconds})`);
      if ((usage.rows[0]?.fired ?? 0) >= limit) return null;
    }
    const [row] = await tx
      .update(d)
      .set({
        status: 'sending',
        attempts: sql`${d.attempts} + 1`,
        lastAttemptAt: now,
        attemptTimes: recentAttempts(now),
      })
      .where(and(eq(d.id, id), eq(d.status, 'pending'), lte(d.nextAttemptAt, now), capped))
      .returning();
    if (!row) return null;
    async function skip(code: string) {
      await tx
        .update(d)
        .set({ status: 'skipped', errorCode: code, finishedAt: now })
        .where(eq(d.id, id));
      return null;
    }
    if (row.consumedAt) {
      await tx
        .update(d)
        .set({ status: 'success', finishedAt: now, errorCode: null })
        .where(eq(d.id, id));
      return null;
    }
    if (destination.disabledAt) return skip('disabled');
    if (destination.provider === 'claude_routine' && !RoutineUrl.safeParse(destination.url).success)
      return skip('invalid_url');
    let topic = 'test',
      subject: string | undefined;
    let text: string;
    const personal = await agentPersonalData(tx);
    const pseudonymous = await agentPseudonymous(tx);
    const memberName = async (id: unknown) => {
      if (!personal || typeof id !== 'string') return undefined;
      const [profile] = await tx
        .select({ attrs: schema.memberProfiles.attrs })
        .from(schema.memberProfiles)
        .where(eq(schema.memberProfiles.memberId, id));
      return typeof profile?.attrs.name === 'string' ? profile.attrs.name : undefined;
    };
    if (row.test)
      text = `DATUM TEST — this is a connection test, not a community event. Confirm that the Datum connector is available. Do not perform community actions or fetch this test ID.\nTest id: ${row.eventId}`;
    else if (row.eventId.startsWith(ROUTINE_OUTCOME_EVENT_PREFIX)) {
      // The entry is the source of the subject: erasure clears its member.
      const entries = schema.outcomeCases;
      const [entry] = await tx
        .select({ memberId: entries.memberId, activityId: entries.activityId })
        .from(entries)
        .where(eq(entries.id, row.eventId.slice(ROUTINE_OUTCOME_EVENT_PREFIX.length)));
      if (!entry?.memberId) return skip('redacted');
      topic = OUTCOME_STARTED_TRIGGER;
      subject = pseudonymous ? memberRef(entry.memberId) : entry.memberId;
      text = routineOutcomeText(
        { memberId: entry.memberId, activityId: entry.activityId },
        personal,
        destination.instructions,
        await memberName(entry.memberId),
        pseudonymous,
      );
      if (pseudonymous) {
        const graph = await agentGraph(tx, [entry.memberId]);
        text = agentTextScrubber(graph.members, true)(text);
      }
    } else {
      const [event] = await tx
        .select(recordedEventColumns)
        .from(schema.outboundEventRead)
        .where(eq(schema.outboundEventRead.id, row.eventId));
      if (!event || event.redactedAt || !event.payload) return skip('redacted');
      if (
        (!destination.topics.includes('*') && !destination.topics.includes(event.topic)) ||
        !(await routineMatches(tx, event, destination.filters[event.topic]))
      )
        return skip('filtered');
      const name = await memberName(event.payload.member_id);
      topic = event.topic;
      if (typeof event.payload.member_id === 'string')
        subject = pseudonymous ? memberRef(event.payload.member_id) : event.payload.member_id;
      text = routineText(event, personal, destination.instructions, name, pseudonymous);
      if (pseudonymous) {
        const graph = await agentGraph(
          tx,
          typeof event.payload.member_id === 'string' ? [event.payload.member_id] : [],
        );
        text = agentTextScrubber(graph.members, true)(text);
      }
    }
    const provider = destination.provider;
    if (!isAutomation(provider) && provider !== 'claude_routine') return skip('invalid_url');
    // n8n, Zapier and Discourse must claim each delivery through the callback, which is refused
    // while workflows are off. Sending anyway would only start runs that fail and retry.
    if (claim && process.env.OCMGR_WORKFLOWS === 'off') return skip('workflows_off');
    if (!row.test && provider === 'claude_routine')
      text += await routineReportContext(tx, destination.id, row.eventId, id);
    // Vault fence shared (or held exclusive): only excludes erasure and rotation (ADR 0053).
    const vault = await routineVault().forWorkspace(tx);
    const token = vault
      .decrypt('routine_destinations', 'token_enc', destination.id, destination.tokenEnc)
      .toString();
    await tx.update(d).set({ routeVersion: destination.routeVersion }).where(eq(d.id, id));
    let send: ProviderSend | undefined;
    if (isAutomation(provider)) {
      const ref = row.test
        ? undefined
        : await reportingReference(tx, 'routine', destination.id, row.eventId, id, {
            reissueClaim: claim && row.attempts > 1 && row.routeVersion === null,
          });
      const config = destination.providerConfig;
      if (
        config.reporter_key &&
        ((!ref && !row.test) ||
          !(
            await tx.execute(
              sql`select 1 from api_keys where id=${config.reporter_key} and revoked_at is null and cardinality(scopes)=0`,
            )
          ).rows.length)
      )
        return skip('reporter_unavailable');
      if (provider === 'chatgpt_workspace_agent' && ref && config.reporter_key)
        text += `\nUse the paired Datum reporter for this reference only: ${JSON.stringify(ref)}`;
      send = {
        provider,
        config,
        ...(destination.hookId ? { hookId: destination.hookId } : {}),
        secrets: JSON.parse(token),
        id: ref?.delivery ?? id,
        destination: destination.id,
        text,
        topic,
        eventId: row.eventId,
        ...(subject ? { memberRef: subject } : {}),
        tracking: !!ref,
        steps: ref?.steps ?? [],
        test: row.test,
      };
    }
    // Only an attempt that is about to be sent uses the allowance.
    await tx
      .update(d)
      .set({ attemptTimes: sql`array_append(${d.attemptTimes}, ${now}::timestamptz)` })
      .where(eq(d.id, id));
    return { url: destination.url, token, text, attempts: row.attempts, send };
  });
  if (!prepared) return;
  const fired: ProviderResult = prepared.send
    ? await sendProvider(prepared.send, options.fetch)
    : await fireRoutine(prepared, options.fetch);
  let status: typeof d.$inferSelect.status = fired.outcome === 'retry' ? 'pending' : fired.outcome;
  const { code, sessionUrl, retryAfter } = fired;
  const completedAt = options.now ?? new Date();
  if (status === 'pending' && prepared.attempts >= MAX_ATTEMPTS) status = 'failed';
  await run(async (tx) => {
    await tx
      .update(d)
      .set({
        status: sql`case when consumed_at is not null then 'success' else ${status} end`,
        errorCode: sql`case when consumed_at is not null then null else ${code} end`,
        sessionUrl: sessionUrl ?? null,
        sessionId: fired.sessionId ?? null,
        ...(fired.providerRun ? { providerRun: fired.providerRun, checkAfter: completedAt } : {}),
        nextAttemptAt: routineRetryAt(prepared.attempts, retryAfter, completedAt),
        finishedAt:
          status === 'pending'
            ? sql`case when consumed_at is not null then now() end`
            : completedAt,
      })
      .where(and(eq(d.id, id), eq(d.status, 'sending'), eq(d.attempts, prepared.attempts)));
  });
}
/**
 * One POST to a routine's fire URL, and nothing else: no row is read or written.
 *
 * Retry a 429, 5xx or a connection failure that precedes the HTTP request.
 * The receiver's body is never kept — only the session link, and only when it
 * is the bounded public URL `routineSessionUrl` accepts.
 */
export async function fireRoutine(
  prepared: { url: string; token: string; text: string },
  fetchImpl?: typeof fetch,
): Promise<{
  outcome: 'success' | 'retry' | 'failed';
  code: string | null;
  sessionUrl?: string;
  sessionId?: string;
  retryAfter: string | null;
}> {
  try {
    const response = await (fetchImpl ?? egressFetch(undefined, undefined, { kind: 'routine' }))(
      prepared.url,
      {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
        headers: { ...routineHeaders(prepared.token), 'content-type': 'application/json' },
        body: JSON.stringify({ text: prepared.text }),
      },
    );
    if (response.ok) {
      // HTTP success is final even when the optional session link cannot be read.
      let sessionUrl: string | undefined, sessionId: string | undefined;
      try {
        const body = await readJsonBounded(response, { maxBytes: 16384, timeoutMs: 5000 });
        sessionUrl = routineSessionUrl(body);
        const sid = (body as { claude_code_session_id?: unknown })?.claude_code_session_id;
        if (
          typeof sid === 'string' &&
          /^session_[a-zA-Z0-9_-]{1,200}$/.test(sid) &&
          !sid.includes(prepared.token) &&
          (!(body as { claude_code_session_url?: unknown }).claude_code_session_url || sessionUrl)
        )
          sessionId = sid;
      } catch {
        /* Never retry a successful fire. */
      }
      if (sessionUrl?.includes(prepared.token)) sessionUrl = undefined;
      return {
        outcome: 'success',
        code: null,
        ...(sessionUrl ? { sessionUrl } : {}),
        ...(sessionId ? { sessionId } : {}),
        retryAfter: null,
      };
    }
    // Record the known result even if the transport cannot finish cancelling its body.
    void response.body?.cancel().catch(() => undefined);
    return {
      outcome: response.status === 429 || response.status >= 500 ? 'retry' : 'failed',
      code: `http_${response.status}`,
      retryAfter: response.headers.get('retry-after'),
    };
  } catch (error) {
    // Fetch exposes the OS failure on cause. Never infer dispatch from an error message.
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    if (
      cause instanceof Error &&
      'code' in cause &&
      typeof cause.code === 'string' &&
      [
        'ENOTFOUND',
        'EAI_AGAIN',
        'ECONNREFUSED',
        'ENETUNREACH',
        'EHOSTUNREACH',
        'UND_ERR_CONNECT_TIMEOUT',
        'CERT_HAS_EXPIRED',
        'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
        'ERR_TLS_CERT_ALTNAME_INVALID',
      ].includes(cause.code)
    ) {
      return { outcome: 'retry', code: 'connection_failed', retryAfter: null };
    }
    // Fire has no idempotency key. A lost response may already have started a session.
    return { outcome: 'failed', code: 'outcome_unknown', retryAfter: null };
  }
}
/** Only the restricted sweeper can delete history, and RLS enforces the cutoff. */
export async function pruneRoutineDeliveries(tx: Tx) {
  const result = await tx.execute(sql`delete from routine_deliveries where id in (
    select id from routine_deliveries where finished_at < now() - interval '30 days' order by finished_at, id limit 1000
  ) returning id`);
  return result.rows.length;
}
