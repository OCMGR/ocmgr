import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isOAuthBusyError } from '@ocmgr/connector-oauth';
import {
  type BackfillPage,
  type Connector,
  type ConnectorContext,
  connectorPollIntervalMs,
  connectorPollingEnabled,
  PieceCredentialError,
} from '@ocmgr/core';
import {
  type GraphFenceMode,
  lockWorkspace,
  MembersBusyError,
  readUsageLimit,
  schema,
  type TenantDb,
  type TenantTx,
} from '@ocmgr/db';
import {
  CAP_DEFER_MAX_SECONDS,
  capDeferralsField,
  defineSystemJob,
  type JobContext,
  usageCapped,
} from '@ocmgr/jobs';
import {
  callPiece,
  isPieceCancelledError,
  isPieceCapacityError,
  mapPieceResult,
  PIECE_BUSY_MESSAGE,
  PIECE_JOB_ADMISSION_MS,
  type PieceConfig,
  type PieceRuntime,
  pieceConfigSchema,
  pieceMapping,
  pollHubSpot,
  reconcileTypeformAll,
  runRecipe,
  signedWebhookFingerprint,
  subscribeSignedWebhook,
  typeformRequest,
  unsubscribeSignedWebhook,
} from '@ocmgr/pieces-host';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { and, eq, inArray, lte, not, sql } from 'drizzle-orm';
import { z } from 'zod';
import { storedConnectorSettings } from './connector-config.js';
import { BackfillJobError, failureIdentity } from './errors.js';
import { preparedPieceWebhookUrl } from './hookdeck.js';
import { recordInbound } from './inbound.js';
import { ingest } from './ingest.js';
import { lockIngestMembers } from './ingest-page-locks.js';
import { type IngestAttempt, ingestTransaction } from './ingest-transaction.js';
import { rebuildKeys, recentExcludedDomains } from './keys.js';
import { resolveConnectionCredentials } from './oauth.js';
import { assertPieceGrant } from './piece-checkpoint.js';
import {
  clearWalkHold,
  failedWalk,
  heldWalk,
  isOptionalWalk,
  noteWalkSkips,
  walkSkipNoun,
  walkSkipWarning,
} from './piece-optional-walk.js';
import {
  mergePieceLifecycle,
  PIECE_RATE_LIMIT_MESSAGE,
  PIECE_WALK_WARNING_KEY,
  PieceStateConflictError,
  pieceSourceFailed,
  readPieceStore,
  writePieceStore,
} from './piece-store.js';
import { recomputeProfiles } from './profiles.js';
import { finishIngestRun, PARTIAL_READ } from './runs.js';
import { missingSetupInputs } from './setup-inputs.js';
import { runTonePass } from './tone.js';
import type { ToneEvent } from './tone-state.js';

const stoppedConnection = (status: string) =>
  ['paused', 'disconnected', 'needs_reauth'].includes(status);
/**
 * A successful native poll returns a connection in `error` to `active`. Each six-hourly
 * try gets one attempt. If the connection was already in `error`, the runner
 * dead-letters the scheduled head on its first failure. Previously pg-boss
 * retried it eight times, giving nine attempts per try and 36 failed runs a day
 * per broken connection on Fly Test. A piece source gets the same: `piece.poll`
 * waits this long after a failure when the source was already failing.
 */
export const ERROR_POLL_INTERVAL_MS = 6 * 60 * 60000;
/**
 * Whether a piece source was already broken before this poll: its connection is
 * in `error` (a failed backfill), or its last poll recorded a failure. Busy is
 * local pressure and says nothing about the source.
 */
function sourceFailing(loaded: {
  connection: { status: string };
  state?: { lastError: string | null } | undefined;
  store: Record<string, unknown>;
}) {
  return (
    loaded.connection.status === 'error' ||
    pieceSourceFailed(loaded.state?.lastError ?? null, loaded.store[PIECE_WALK_WARNING_KEY])
  );
}
export interface PieceJobRuntime extends PieceRuntime {
  onToneEvents?(ctx: JobContext, workspaceId: string, ids: readonly string[]): Promise<void>;
  billingMode?: 'off' | 'polar';
  /** Native community sources share the durable poll clock and page queue. */
  nativeBackfill?: import('@ocmgr/jobs').JobDefinition<
    import('./backfill-jobs.js').BackfillPagePayload
  >;
  mappingFor?: typeof pieceMapping;
  connectorFor(row: { kind: string; config: Record<string, unknown> }): Connector | undefined;
  publicUrl?: string;
  dispatch(
    ctx: JobContext,
    workspaceId: string,
    effects: { connectionId: string; activityIds: string[]; identityIds: string[] },
  ): Promise<void>;
}
export async function pollPiece(
  db: TenantDb,
  workspaceId: string,
  connectionId: string,
  runtime: PieceJobRuntime,
  onToneEvents?: (ids: string[]) => Promise<void>,
  signal?: AbortSignal,
  onPollClock?: (clock: string, phase: 'healthy' | 'failing' | 'effects') => void,
) {
  const loaded = await db.tenant(workspaceId, async (tx) => {
    const [connection] = await tx
      .select()
      .from(schema.connections)
      .where(eq(schema.connections.id, connectionId))
      .for('share');
    if (
      !connection ||
      typeof connection.config.connector !== 'string' ||
      !connection.config.connector.startsWith('piece:')
    )
      return null;
    return { connection, ...(await readPieceStore(tx, connectionId)) };
  });
  if (!loaded) return null;
  const pending = PieceEffects.safeParse(loaded.store['ocmgr:effects']);
  if (loaded.pollClock)
    onPollClock?.(
      loaded.pollClock,
      pending.success ? 'effects' : sourceFailing(loaded) ? 'failing' : 'healthy',
    );
  if (pending.success) return pending.data;
  // Already-committed effects remain recoverable, but no new provider I/O is
  // authorised by a queued job after the source has stopped.
  if (stoppedConnection(loaded.connection.status)) return null;
  // A failed subscription can be cooling down before the applied lifecycle
  // config matches the requested one. A connection edit or OAuth grant makes
  // the clock due explicitly.
  if (loaded.state && loaded.state.nextPollAt > new Date()) return null;
  // Look again later when there is nothing to poll yet.
  const park = () =>
    db.tenant(workspaceId, (tx) =>
      tx
        .update(schema.pieceStates)
        .set({ nextPollAt: new Date(Date.now() + 15 * 60000), lastError: null })
        .where(
          and(
            eq(schema.pieceStates.connectionId, connectionId),
            sql`${schema.pieceStates.nextPollAt} = ${loaded.pollClock ?? null}::timestamptz`,
          ),
        ),
    );
  const mapping = (runtime.mappingFor ?? pieceMapping)(String(loaded.connection.config.connector)),
    config = pieceConfigSchema(mapping).parse(storedConnectorSettings(loaded.connection.config));
  // OAuth precedes form selection. Do not subscribe or refresh credentials for
  // an unfinished setup; removing a selected form still disables its old subscription.
  if (mapping.id === 'typeform' && config.form_mode !== 'all' && !config.form_id) {
    if (!loaded.state?.enabled) {
      await park();
      return null;
    }
    config.enabled = false;
  }
  const credentials = await resolveConnectionCredentials(
    (fn) => db.tenant(workspaceId, fn),
    loaded.connection,
    runtime.connectorFor,
    signal === undefined ? {} : { signal },
  );
  // A setup nobody finished has nothing to poll with, and failing every few
  // minutes says nothing its setup status does not. These are the credentials
  // this poll reads anyway, so it costs no second read, and a refresh token has
  // already become a session or failed for real. `enabled`
  // alone proves nothing: a recipe-poll mapping (Zoom) has no lifecycle call, so
  // its first poll records it with no credential ever used. Only a trigger the
  // lifecycle runs can hold something this path alone can remove at the vendor.
  const connector = runtime.connectorFor(loaded.connection);
  const checkGrant = async (tx: import('@ocmgr/db').TenantTx) => {
    if (connector?.authenticatedPieceCursor)
      await assertPieceGrant(tx, connectionId, loaded.connection.routingScopeGeneration);
  };
  if (connector?.authenticatedPieceCursor) await db.tenant(workspaceId, checkGrant);
  const holdsTrigger =
    loaded.state?.enabled &&
    mapping.piece.triggers.some((t) => ['WEBHOOK', 'POLLING', 'signed-webhook'].includes(t.kind));
  if (
    !holdsTrigger &&
    connector !== undefined &&
    missingSetupInputs(loaded.connection, connector, credentials).length > 0
  ) {
    await park();
    return null;
  }
  const now = new Date(),
    runId = randomUUID();
  const ctx: ConnectorContext<PieceConfig> = {
    connectionId,
    ingestRunId: runId,
    config,
    credentials,
    now: () => now.toISOString(),
    pieceStore: loaded.store,
    deferRateLimits: true,
    pieceAdmissionDeadline: Date.now() + PIECE_JOB_ADMISSION_MS,
    ...(signal === undefined ? {} : { signal }),
  };
  // Disabling must still remove stored subscriptions even when gateway state needs repair.
  // Only a subscribing mapping hands the URL to the vendor. A gateway mapping
  // (HubSpot) polls without it, so rotating its secret must not stop the polls.
  const subscribes = mapping.piece.triggers.some(
    (t) => t.kind === 'WEBHOOK' || t.kind === 'signed-webhook',
  );
  const webhookUrl =
    config.enabled && subscribes
      ? preparedPieceWebhookUrl(
          String(loaded.connection.config.connector),
          connectionId,
          credentials,
          runtime.publicUrl,
        )
      : undefined;
  let store = loaded.store;
  let revision = loaded.revision;
  let completedIngest = false;
  /** A walk has pages left. Not the same as `!completedIngest`: some pieces have nothing to poll. */
  let unfinished = false;
  let nextPollAt = new Date(now.getTime() + 15 * 60000);
  // A signed webhook's subscription carries the gateway URL and the signing key;
  // rotating either must resubscribe, or the vendor posts where nothing listens.
  const fingerprint = signedWebhookFingerprint(mapping, credentials, webhookUrl);
  const changed =
    loaded.state?.enabled !== config.enabled ||
    !isDeepStrictEqual(loaded.state?.config ?? {}, config) ||
    (config.enabled && fingerprint !== undefined && loaded.store['ocmgr:webhook'] !== fingerprint);
  const page: BackfillPage = { fragments: [], activities: [], nextCursor: null, stats: {} };
  const typeformAll = mapping.id === 'typeform' && config.form_mode === 'all';
  if (typeformAll) {
    const reconciled = await reconcileTypeformAll(
      ctx,
      webhookUrl,
      fingerprint,
      typeformRequest(mapping, ctx, runtime),
    );
    unfinished = !reconciled.complete;
    store = reconciled.store;
    page.stats = reconciled.page.stats;
    nextPollAt = new Date(now.getTime() + (reconciled.complete ? 15 * 60000 : 1000));
    // Preserve subscription intent/results independently of the final ingest
    // config fence, exactly as the ordinary webhook lifecycle does below.
    // A concurrent disable must still know which stable vendor tags to delete.
    ({ store, revision } = await db.tenant(workspaceId, (tx) =>
      mergePieceLifecycle(tx, connectionId, {
        previous: loaded.store,
        lifecycle: store,
        config,
        ...(connector?.authenticatedPieceCursor
          ? { grantGeneration: loaded.connection.routingScopeGeneration }
          : {}),
      }),
    ));
  }
  if (changed && !typeformAll) {
    for (const trigger of mapping.piece.triggers.filter(
      (t) => t.kind === 'WEBHOOK' || t.kind === 'POLLING',
    )) {
      if (loaded.state?.enabled) {
        const disabled = await callPiece(
          mapping,
          { ...ctx, config: { ...loaded.state.config } as PieceConfig },
          {
            kind: 'trigger-disable',
            name: trigger.name,
            // A webhook trigger names its subscription by its props (Typeform's
            // form, Calendly's scope): the config it was enabled with.
            propsValue: { ...loaded.state.config },
            store,
            ...(webhookUrl ? { webhookUrl } : {}),
          },
          runtime,
        );
        store = disabled.store;
      }
      if (config.enabled) {
        const enabled = await callPiece(
          mapping,
          ctx,
          {
            kind: 'trigger-enable',
            name: trigger.name,
            propsValue: config,
            store,
            ...(webhookUrl ? { webhookUrl } : {}),
          },
          runtime,
        );
        store = enabled.store;
      }
    }
    if (fingerprint !== undefined) {
      if (loaded.state?.enabled)
        store = await unsubscribeSignedWebhook(
          mapping,
          { ...ctx, config: { ...loaded.state.config } as PieceConfig },
          store,
          runtime,
        );
      const { 'ocmgr:webhook': _previous, ...rest } = store;
      store = rest;
      if (config.enabled) {
        store = await subscribeSignedWebhook(mapping, ctx, store, webhookUrl, runtime);
        store = { ...store, 'ocmgr:webhook': fingerprint };
      }
    }
    if (mapping.id === 'hubspot') {
      store = Object.fromEntries(
        Object.entries(store).filter(([key]) => !key.startsWith('hubspot:')),
      );
    }
    // First polling window starts now; historical data is an explicit backfill.
    store = Object.fromEntries(
      Object.entries(store).filter(
        ([key]) => !key.startsWith('ocmgr:cursor:') && !key.startsWith('ocmgr:due:'),
      ),
    );
    store = { ...store, 'ocmgr:since': now.toISOString(), 'ocmgr:cursor': null };
    /*
     * What the vendor now holds is written down before anything else can
     * fail. The subscription a trigger-enable or a signed subscribe just made
     * exists only in `store` until a commit records it, and the commit below
     * comes after a poll, an ingest and a revision check — any of which can
     * throw (a vendor timeout, an inbound delivery bumping the store, a worker
     * killed mid-page). Left to that commit, a failure forgets the new
     * subscription: the retry sees the old state, runs the lifecycle again,
     * and the first subscription is orphaned at the vendor, still posting.
     *
     * Recorded whatever the connection's config says now: `piece_states`
     * holds what was enabled at the vendor, and a later edit is reconciled
     * against exactly that on the next run. Only the keys this lifecycle
     * changed are applied, onto whatever store a concurrent writer left.
     */
    ({ store, revision } = await db.tenant(workspaceId, (tx) =>
      mergePieceLifecycle(tx, connectionId, {
        previous: loaded.store,
        lifecycle: store,
        config,
        ...(connector?.authenticatedPieceCursor
          ? { grantGeneration: loaded.connection.routingScopeGeneration }
          : {}),
      }),
    ));
  }
  if (config.enabled && mapping.id === 'hubspot') {
    const outcome = await pollHubSpot(mapping, { ...ctx, pieceStore: store }, runtime);
    page.fragments.push(...outcome.page.fragments);
    page.crmAssertions = outcome.page.crmAssertions;
    store = outcome.store;
    completedIngest = outcome.complete;
    unfinished = !outcome.complete;
    nextPollAt = new Date(now.getTime() + (outcome.complete ? 15 * 60000 : 1000));
  }
  let walkError: string | null = null;
  if (config.enabled && mapping.id !== 'hubspot') {
    const pollTriggers = mapping.piece.triggers.filter(
      (t) => t.kind === 'POLLING' || t.kind === 'recipe-poll',
    );
    completedIngest = pollTriggers.length > 0;
    let soonest: Date | null = null;
    for (const [index, trigger] of pollTriggers.entries()) {
      // One cursor per trigger: Zoom polls registrants and attendance as four
      // walks, and one shared cursor would hand each the other's position. The
      // first keeps the key every existing connection already has.
      const cursorKey = index === 0 ? 'ocmgr:cursor' : `ocmgr:cursor:${trigger.name}`;
      // With several walks, each keeps its own cadence: a finished walk is not
      // restarted every second because another one is still mid-page.
      const dueKey = `ocmgr:due:${trigger.name}`;
      const optionalWalk = isOptionalWalk(trigger);
      const skipNoun = walkSkipNoun(trigger);
      // Before the cadence check: a walk not due yet still has something to say.
      if (skipNoun) walkError = walkSkipWarning(store, trigger.name, skipNoun) ?? walkError;
      const due = typeof store[dueKey] === 'string' ? new Date(store[dueKey] as string) : null;
      if (
        pollTriggers.length > 1 &&
        (store[cursorKey] ?? null) === null &&
        due !== null &&
        due > now
      ) {
        if (soonest === null || due < soonest) soonest = due;
        continue;
      }
      const held = optionalWalk ? heldWalk(store, trigger.name, now) : null;
      if (held) {
        walkError = held.error ?? walkError;
        if (soonest === null || held.until < soonest) soonest = held.until;
        continue;
      }
      let mapped: BackfillPage;
      if (trigger.kind === 'POLLING') {
        const outcome = await callPiece(
          mapping,
          { ...ctx, pieceStore: store },
          { kind: 'trigger-poll', name: trigger.name, propsValue: config },
          runtime,
        );
        mapped = mapPieceResult(mapping, trigger.stream, outcome.result, ctx);
        store = outcome.store;
        nextPollAt = new Date(now.getTime() + trigger.cadence_minutes * 60000);
      } else {
        if (!trigger.recipe) throw new Error('Missing polling recipe');
        const recipe = structuredClone(trigger.recipe);
        if (mapping.id === 'posthog')
          recipe.props.queryParams = {
            ...(recipe.props.queryParams as object),
            after: store['ocmgr:since'] ?? now.toISOString(),
          };
        let outcome: Awaited<ReturnType<typeof runRecipe>>;
        try {
          outcome = await runRecipe(
            mapping,
            recipe,
            { ...ctx, pieceStore: store },
            store[cursorKey],
            runtime,
          );
        } catch (error) {
          // A stopping worker has no opinion about this walk, so it earns no hold.
          if (!optionalWalk || isPieceCancelledError(error)) throw error;
          const failed = failedWalk(trigger, error, now);
          // A failure says more than a skip count; a rate limit says nothing.
          walkError = failed.message ?? walkError;
          store = { ...store, ...failed.patch };
          if (failed.until && (soonest === null || failed.until < soonest)) soonest = failed.until;
          continue;
        }
        mapped = outcome.page;
        completedIngest &&= outcome.cursor === null;
        unfinished ||= outcome.cursor !== null;
        store = {
          ...outcome.store,
          [cursorKey]: outcome.cursor,
          'ocmgr:since':
            outcome.cursor === null
              ? (store['ocmgr:cycleStart'] ?? now.toISOString())
              : store['ocmgr:since'],
          'ocmgr:cycleStart':
            outcome.cursor === null ? null : (store['ocmgr:cycleStart'] ?? now.toISOString()),
        };
        if (outcome.cursor !== null) nextPollAt = new Date(now.getTime() + 1000);
        else nextPollAt = new Date(now.getTime() + trigger.cadence_minutes * 60000);
        if (pollTriggers.length > 1)
          store = {
            ...store,
            [dueKey]: outcome.cursor === null ? nextPollAt.toISOString() : null,
          };
        if (optionalWalk) store = clearWalkHold(store, trigger.name);
        if (skipNoun) {
          store = noteWalkSkips(store, trigger.name, outcome.page.stats, outcome.cursor === null);
          walkError = walkSkipWarning(store, trigger.name, skipNoun) ?? walkError;
        }
      }
      page.fragments.push(...mapped.fragments);
      page.activities.push(...mapped.activities);
      if (mapped.labels) page.labels = [...(page.labels ?? []), ...mapped.labels];
      if (mapped.presence) page.presence = [...(page.presence ?? []), ...mapped.presence];
      if (mapped.events) page.events = [...(page.events ?? []), ...mapped.events];
      // The soonest trigger decides: one walk mid-page must not wait for another's cadence.
      if (soonest === null || nextPollAt < soonest) soonest = nextPollAt;
    }
    if (soonest !== null) nextPollAt = soonest;
  }
  let toneEvents: ToneEvent[] = [];
  const commitPage = async (
    tx: TenantTx,
    mode: GraphFenceMode,
    { lastBusyAttempt }: IngestAttempt,
  ) => {
    // A source can stop between attempts, before ingest replaces these events.
    toneEvents = [];
    let ingestPage = page;
    if (
      page.presence ||
      page.crmAssertions ||
      page.gamification ||
      page.quizResults ||
      page.attendance
    )
      // Vault fence shared: only excludes erasure and rotation (ADR 0053).
      await lockVault(tx, 'shared');
    // Graph fence shared: member writes are locked; derived work is deferred (ADR 0053).
    // Labels too: a definition write throws SegmentDefinitionWrite and retries exclusive.
    await lockWorkspace(tx, mode, 'piece.poll');
    const lockedMembers = new Set(
      (
        await lockIngestMembers(tx, connectionId, page, {
          noWait: mode === 'shared' && !lastBusyAttempt,
          ...(mode === 'shared' && lastBusyAttempt ? { timeoutMs: 2000 } : {}),
        })
      ).values(),
    );
    const [current] = await tx
      .select()
      .from(schema.connections)
      .where(eq(schema.connections.id, connectionId))
      // This commit updates health/checkpoints, never a connection key. Keep
      // config, status and grant writers excluded without blocking FK KEY SHARE.
      .for('no key update');
    if (
      !current ||
      (connector?.authenticatedPieceCursor &&
        current.routingScopeGeneration !== loaded.connection.routingScopeGeneration) ||
      JSON.stringify(current.config) !== JSON.stringify(loaded.connection.config)
    )
      throw new Error('Piece connection changed; retry');
    // A stop is an operator choice, not a credential failure. Keep the page
    // and its checkpoint unapplied; activation will make the poll due again.
    if (stoppedConnection(current.status)) return null;
    await tx
      .update(schema.pieceStates)
      .set({ enabled: config.enabled, config, nextPollAt, lastError: walkError })
      .where(eq(schema.pieceStates.connectionId, connectionId));
    // A trigger's poll is incremental: a live path for tag-filtered routing.
    // Usage counts it the same way as `backfill`.
    await tx.insert(schema.ingestRuns).values({ id: runId, connectionId, kind: 'poll' });
    if (
      mapping.id === 'posthog' &&
      (await readUsageLimit(tx, runtime.billingMode ?? 'off', now))?.state === 'capped' &&
      (page.fragments.length || page.activities.length)
    ) {
      // A mixed PostHog page must keep presence moving without discarding the
      // activity half when its poll cursor advances. Replay this durable copy
      // after the cap lifts through the ordinary inbound recovery sweep.
      await recordInbound(tx, {
        connectionId,
        providerEventId: `usage-deferred:${runId}`,
        verified: true,
        adapter: 'usage-deferred',
        now,
        // A durable copy the source never sent: it carries no transient body
        // (ADR 0038), so a deferred page is replayed unjudged rather than
        // leaving message words in the transport log beyond ADR 0021's copy.
        raw: Buffer.from(
          JSON.stringify({
            fragments: page.fragments,
            activities: page.activities.map(({ body: _words, ...metadata }) => metadata),
            ...(page.labels ? { labels: page.labels } : {}),
          }),
        ),
      });
      ingestPage = { ...page, fragments: [], activities: [], labels: [] };
    }
    const applied = await ingest(
      tx,
      {
        connectionId,
        ingestRunId: runId,
        deferDerived: true,
        fragments: ingestPage.fragments,
        activities: ingestPage.activities,
        labels: ingestPage.labels ?? [],
        onToneEvents: (events) => {
          toneEvents = events;
        },
        crmAssertions: ingestPage.crmAssertions,
        ...(ingestPage.presence ? { presence: ingestPage.presence } : {}),
        ...(ingestPage.gamification ? { gamification: ingestPage.gamification } : {}),
        ...(ingestPage.quizResults ? { quizResults: ingestPage.quizResults } : {}),
        ...(ingestPage.attendance ? { attendance: ingestPage.attendance } : {}),
        ...(ingestPage.events ? { events: ingestPage.events } : {}),
      },
      lockedMembers,
    );
    await rebuildKeys(tx, applied.touchedIdentityIds, {
      excludedDomains: await recentExcludedDomains(tx),
    });
    if (applied.touchedIdentityIds.length) {
      const identities = await tx
        .select({ id: schema.identities.memberId })
        .from(schema.identities)
        .where(inArray(schema.identities.id, applied.touchedIdentityIds));
      await recomputeProfiles(tx, [...new Set(identities.map((i) => i.id))], {
        deferDerived: true,
        lockedMembers,
      });
    }
    await finishIngestRun(tx, runId, {
      status: 'succeeded',
      // Usage becomes live only after the first complete walk committed.
      completedIngest,
      counts: {
        observations: applied.observations,
        erasedDropped: applied.erasedDropped,
        activityEvents: applied.activityEvents,
        ...(!config.enabled || unfinished ? PARTIAL_READ : {}),
      },
    });
    // A successfully committed poll is a run even when the provider returned
    // no new contributions. Keep the connection health clock separate from
    // activity occurred-at and presence-source coverage.
    const committedAt = new Date();
    await tx
      .update(schema.connections)
      .set({ lastSuccessAt: committedAt, updatedAt: committedAt })
      .where(eq(schema.connections.id, connectionId));
    const effects = {
      id: runId,
      connectionId,
      activityIds: applied.activityEventIds,
      identityIds: applied.createdIdentityIds,
      rematchIdentityIds: applied.rematchIdentityIds,
    };
    await writePieceStore(tx, connectionId, revision, {
      ...store,
      // A committed walk can carry a warning without failing the poll.
      ...(walkError || store[PIECE_WALK_WARNING_KEY]
        ? { [PIECE_WALK_WARNING_KEY]: walkError }
        : {}),
      'ocmgr:effects': effects,
    });
    return effects;
  };
  const committed = await ingestTransaction(db, workspaceId, commitPage, {
    memberBusyRetries: 3,
    exclusiveOnBusy: true,
  });
  // Dispatch and acknowledgement may still fail after this schedule commits.
  // The poll itself succeeded, so a later dispatch failure is not a broken source.
  if (committed) onPollClock?.(nextPollAt.toISOString(), 'effects');
  await runTonePass(db, workspaceId, toneEvents, {
    ...(onToneEvents ? { onWritten: onToneEvents } : {}),
  });
  return committed;
}
const PieceEffects = z.strictObject({
  id: z.uuid(),
  connectionId: z.uuid(),
  activityIds: z.array(z.uuid()),
  identityIds: z.array(z.uuid()),
  // Optional so legacy effects without this field can still recover.
  rematchIdentityIds: z.array(z.uuid()).optional(),
});
export async function acknowledgePieceEffects(
  db: TenantDb,
  workspaceId: string,
  connectionId: string,
  id: string,
) {
  return db.tenant(workspaceId, async (tx) => {
    const current = await readPieceStore(tx, connectionId);
    const effects = PieceEffects.safeParse(current.store['ocmgr:effects']);
    if (effects.success && effects.data.id === id)
      await writePieceStore(tx, connectionId, current.revision, {
        ...current.store,
        'ocmgr:effects': null,
      });
  });
}
/** A credential error is written to tell somebody what to do; anything else may carry provider text. */
function pollFailureReason(error: unknown): string {
  return error instanceof PieceCredentialError
    ? error.message
    : 'Piece invocation failed; verify credentials and installed pin.';
}
export function pieceJobs(runtime: PieceJobRuntime) {
  const poll = defineSystemJob({
    name: 'piece.poll',
    schema: z.strictObject({
      workspaceId: z.uuid(),
      connectionId: z.uuid(),
      ...capDeferralsField,
    }),
    queue: {
      policy: 'singleton',
      retryLimit: 5,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 900,
    },
    work: { localConcurrency: 2, groupConcurrency: 1, includeMetadata: true },
    sendOptions: (p) => ({
      singletonKey: `${p.workspaceId}:${p.connectionId}`,
      group: { id: `${p.workspaceId}:${p.connectionId}` },
    }),
    run: async (p, ctx) => {
      const collectingPresence =
        runtime.billingMode === 'polar' &&
        (await ctx.db.tenant(p.workspaceId, async (tx) => {
          const config = (
            await tx
              .select({ config: schema.connections.config })
              .from(schema.connections)
              .where(eq(schema.connections.id, p.connectionId))
          )[0]?.config;
          return (
            config?.connector === 'piece:posthog' &&
            config.presenceEnabled === true &&
            (await readUsageLimit(tx, 'polar', ctx.now()))?.pausedBy !== 'plan_lapsed'
          );
        }));
      // The sweep sends a poll whenever the source is due, so a capped poll
      // parks the source rather than queueing a copy of itself: a copy per
      // sweep would each re-send themselves for the life of the cap.
      if (
        !collectingPresence &&
        (await usageCapped(ctx, p.workspaceId, runtime.billingMode, (tx) =>
          tx
            .update(schema.pieceStates)
            .set({ nextPollAt: new Date(ctx.now().getTime() + CAP_DEFER_MAX_SECONDS * 1000) })
            .where(
              and(
                eq(schema.pieceStates.connectionId, p.connectionId),
                lte(schema.pieceStates.nextPollAt, ctx.now()),
              ),
            ),
        ))
      )
        return;
      let pollClock: string | undefined;
      let failing = false;
      let dispatching = false;
      try {
        const effects = await pollPiece(
          ctx.db,
          p.workspaceId,
          p.connectionId,
          runtime,
          async (ids) => {
            await runtime.onToneEvents?.(ctx, p.workspaceId, ids);
          },
          ctx.signal,
          (clock, phase) => {
            pollClock = clock;
            failing = phase === 'failing';
            dispatching = phase === 'effects';
          },
        );
        if (effects) {
          await runtime.dispatch(ctx, p.workspaceId, effects);
          await acknowledgePieceEffects(ctx.db, p.workspaceId, p.connectionId, effects.id);
        }
      } catch (error) {
        const cancelled = isPieceCancelledError(error);
        // A refresh that never started is local pressure too, and says nothing.
        const refreshBusy = isOAuthBusyError(error);
        const membersBusy = error instanceof MembersBusyError;
        // Before anything else touches the database: this may be its failure.
        ctx.log(
          cancelled
            ? 'piece: poll cancelled'
            : refreshBusy || membersBusy
              ? 'piece: poll deferred'
              : 'piece: poll failed',
          { connection_id: p.connectionId, ...failureIdentity(error) },
        );
        const capacity = isPieceCapacityError(error) || refreshBusy || membersBusy;
        // Neither dispatch nor losing a store race to a webhook tests the provider.
        const local = dispatching || error instanceof PieceStateConflictError;
        const retryAfter =
          error instanceof Error && 'retryAfterSeconds' in error
            ? Number(error.retryAfterSeconds)
            : NaN;
        const providerDelay = Number.isFinite(retryAfter);
        // #97's policy for native sources: a source already broken when this job
        // first read it gets one attempt per ERROR_POLL_INTERVAL_MS and no queue
        // retries. A retry may see the failure this job's first attempt recorded;
        // that is a healthy source's first failure and still comes back in minutes.
        const abandon =
          failing &&
          !local &&
          !capacity &&
          !cancelled &&
          !providerDelay &&
          (ctx.retryCount ?? 0) === 0;
        const seconds = abandon
          ? ERROR_POLL_INTERVAL_MS / 1000
          : membersBusy
            ? 1 + Math.floor(Math.random() * 5)
            : providerDelay
              ? retryAfter
              : 300;
        if (pollClock !== undefined)
          await ctx.db.tenant(p.workspaceId, (tx) =>
            tx
              .update(schema.pieceStates)
              .set({
                // A stop says nothing about the source, so what was true before stays.
                ...(local || cancelled || refreshBusy || membersBusy
                  ? {}
                  : {
                      lastError: capacity
                        ? PIECE_BUSY_MESSAGE
                        : providerDelay
                          ? PIECE_RATE_LIMIT_MESSAGE
                          : pollFailureReason(error),
                    }),
                nextPollAt: new Date(
                  ctx.now().getTime() + Math.max(1, Math.min(86400, seconds)) * 1000,
                ),
              })
              .where(
                and(
                  eq(schema.pieceStates.connectionId, p.connectionId),
                  // Keep a newer deadline or an operator's wakeup. The DB clock
                  // retains microseconds even for a newly created source.
                  sql`${schema.pieceStates.nextPollAt} = ${pollClock}::timestamptz`,
                ),
              ),
          );
        // `nextPollAt` brings it back through the sweep; no retry is owed for local pressure.
        if (capacity) return;
        const failed = new Error('Piece polling failed; inspect connection state');
        // The sweep brings it back in six hours; the runner dead-letters this one.
        if (abandon) throw new BackfillJobError(failed, { permanent: true });
        throw failed;
      }
    },
  });
  const sweep = defineSystemJob({
    name: 'piece.sweep',
    schema: z.strictObject({}),
    queue: { policy: 'singleton', retryLimit: 0 },
    work: { localConcurrency: 1 },
    run: async (_p, ctx) => {
      const due = await ctx.db.sweeper((tx) => {
        const now = ctx.now();
        const states = schema.pieceStates;
        const candidates = () =>
          tx
            .select({
              workspaceId: states.workspaceId,
              connectionId: states.connectionId,
            })
            .from(states);
        // Use separate bounded index scans so a poll backlog cannot starve
        // allowance edits for sources whose next automatic poll is in the future.
        return candidates()
          .where(and(lte(states.nextPollAt, now), not(states.releaseBudgetHolds)))
          .orderBy(states.nextPollAt, states.connectionId)
          .limit(500)
          .unionAll(
            candidates()
              .where(sql`${states.releaseBudgetHolds}`)
              .orderBy(states.nextPollAt, states.connectionId)
              .limit(500),
          );
      });
      for (const row of due) {
        let reservedAt: Date | undefined;
        const native = await ctx.db.tenant(row.workspaceId, async (tx) => {
          const [connection] = await tx
            .select()
            .from(schema.connections)
            .where(eq(schema.connections.id, row.connectionId))
            .for('share');
          const connector = connection ? runtime.connectorFor(connection) : undefined;
          // Pieces retain their trigger lifecycle. Durable native state alone
          // never opts a file import or a historical walker into recurring I/O.
          if (connector?.name.startsWith('piece:')) {
            if (connection && !stoppedConnection(connection.status)) return null;
            // Stopped rows must not occupy every due slot on every sweep.
            // Hold the status lock until parked so activation's wakeup wins.
            await tx
              .update(schema.pieceStates)
              .set({ nextPollAt: new Date(ctx.now().getTime() + 15 * 60000) })
              .where(
                and(
                  eq(schema.pieceStates.connectionId, row.connectionId),
                  lte(schema.pieceStates.nextPollAt, ctx.now()),
                ),
              );
            return false;
          }
          const [state] = await tx
            .select()
            .from(schema.pieceStates)
            .where(eq(schema.pieceStates.connectionId, row.connectionId))
            .for('update');
          if (!state) return false;
          // This marker belongs to the native source's scheduler. Consume it
          // under the config lock, after the queue accepted the release, so a
          // failure or another allowance edit is seen on a later sweep.
          let released = 0;
          if (
            connection?.config.connector === 'circle' &&
            state.releaseBudgetHolds &&
            typeof connection.config.monthlyRequestBudget === 'number' &&
            runtime.nativeBackfill &&
            ctx.releaseBudgetHolds
          ) {
            released = await ctx.releaseBudgetHolds(
              runtime.nativeBackfill.name,
              row.workspaceId,
              row.connectionId,
              connection.config.monthlyRequestBudget,
            );
            await tx
              .update(schema.pieceStates)
              .set({ releaseBudgetHolds: false })
              .where(eq(schema.pieceStates.connectionId, row.connectionId));
          }
          if (state.nextPollAt > ctx.now()) return false;
          const interval = connector?.polling
            ? Math.min(connectorPollIntervalMs(connector), 15 * 60000)
            : 24 * 60 * 60000;
          reservedAt = new Date(
            ctx.now().getTime() +
              (connection?.status === 'error'
                ? Math.max(interval, ERROR_POLL_INTERVAL_MS)
                : interval),
          );
          await tx
            .update(schema.pieceStates)
            .set({
              nextPollAt: reservedAt,
            })
            .where(eq(schema.pieceStates.connectionId, row.connectionId));
          return (
            released === 0 &&
            connection &&
            connector &&
            !stoppedConnection(connection.status) &&
            connectorPollingEnabled(connector, connection.config)
          );
        });
        if (native === null) await ctx.enqueue(poll, row);
        else if (native && runtime.nativeBackfill) {
          try {
            await ctx.enqueue(runtime.nativeBackfill, { ...row, deferrals: 0, scheduled: true });
          } catch (error) {
            // Failed sends are eligible at the next sweep; a process crash is
            // recovered after the short lease, not after a daily poll interval.
            if (reservedAt)
              await ctx.db.tenant(row.workspaceId, (tx) =>
                tx
                  .update(schema.pieceStates)
                  .set({ nextPollAt: ctx.now() })
                  .where(
                    and(
                      eq(schema.pieceStates.connectionId, row.connectionId),
                      eq(schema.pieceStates.nextPollAt, reservedAt as Date),
                    ),
                  ),
              );
            throw error;
          }
        }
      }
    },
  });
  return { poll, sweep };
}
