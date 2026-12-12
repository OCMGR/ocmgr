/**
 * The pipeline's queues (ADR 0003).
 *
 * | queue | dedupe | retry | policy |
 * |---|---|---|---|
 * | `match.identity` (ws, identity) | identity | 3 | short, 2 |
 * | `profile.derived` (ws) | workspace | 3 | short, 1 |
 * | `profile.recompute` (ws, members[]) | — | 3 | standard, 2 |
 * | `avatars.hash` (ws, connection?) | connection | 2 | short, 1 |
 * | `judgment.shadow` (ws, pairs[]) | — | 0 | standard, 1 |
 * | `keys.rebuild` (ws) | workspace | 5 | exclusive, 1 |
 *
 * `keys.rebuild` brings a workspace's stored blocking keys to the current
 * key version, page by page (`key-version.ts`). It is enqueued for every
 * workspace that is behind when a core worker starts
 * (`enqueueBehindKeyRebuilds`) and by `match.identity` when it finds
 * its workspace behind, in which case the match defers itself until the
 * rebuild is done rather than scoring stale keys.
 *
 * **Nothing here changes what the matcher decides.** `match.identity` runs
 * exactly the call `ocmgr match --identity <id>` runs, on exactly the
 * scope the CLI would give it, and every command in `ocmgr match`,
 * `ocmgr profiles rebuild` and `ocmgr avatars hash` still does its
 * whole job synchronously at a terminal. What the queue changes is *when* the
 * work happens, not what it produces.
 *
 * The queue lets a matcher merge update routing:
 * **a merge the matcher makes can relabel the cards already posted about that
 * person.** `route.relabel` fires from every human merge path and cannot fire
 * from `ocmgr match --all`, because that call can change tens of thousands
 * of members in one transaction and enqueuing a relabel per member from inside
 * it is the flood the pre-filter exists to prevent. With one identity per job,
 * each merged pair is its own small unit and can enqueue its own relabel with
 * the coalescing key already doing the work.
 *
 * Network work runs as system jobs. `hashAvatars` waits on
 * the network between writes — that is the whole shape of it, and it is why the
 * CLI honours `--dry-run` by skipping writes rather than by rolling one
 * transaction back — so holding a tenant transaction for its run would sit on a
 * pooled connection under a 30-second statement timeout for as long as the
 * internet took. It opens its own, per step, exactly as `route.deliver` does
 * (see the header of `routing-jobs.ts`). `judgment.shadow` is a system job for
 * exactly the same reason and no other: a judgment provider is the internet,
 * and `match.identity` holds the workspace's graph fence.
 */
import { lockWorkspace, MembersBusyError, type TenantDb, type TenantTx } from '@ocmgr/db';
import {
  defineJob,
  defineSystemJob,
  enqueueRequest,
  type JobContext,
  JobDeferredError,
  type TenantJobDefinition,
} from '@ocmgr/jobs';
import { withSpan } from '@ocmgr/telemetry';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { attributionMayMove } from './attribution.js';
import { hashAvatars } from './avatars.js';
import {
  BACKGROUND_FENCE_MAX_DEFERRAL_MS,
  backgroundFenceDelaySeconds,
  backgroundGraphFence,
} from './background-fence.js';
import { chunk } from './chunk.js';
import { prepareEmployerCounts } from './employer-counts.js';
import { pgError } from './errors.js';
import { IdentityMembershipChanged } from './ingest-member-locks.js';
import { SegmentDefinitionWrite } from './ingest-transaction.js';
import { pendingShadowPairs, runShadowJudgments, type ShadowPair } from './judgment.js';
import { stateBreakdown } from './judgment-state.js';
import { keysBehind, keysNeedRebuild, rebuildStaleKeys } from './key-version.js';
import { type MatchReport, matchIdentities } from './match.js';
import type { MatchTiming } from './match-timing.js';
import {
  MATCHER_BUSY_DEFERRALS,
  MatcherBusyError,
  matcherBusyDelay,
  matcherMustWait,
} from './matcher-busy.js';
import { DERIVED_PROFILE_DEBOUNCE_SECONDS, refreshDerivedProfiles } from './profile-derived.js';
import { recomputeProfiles } from './profiles.js';

export const MatchIdentityPayload = z.object({
  workspaceId: z.uuid(),
  identityId: z.uuid(),
  /** Consecutive matcher mutex misses; independent of queue retries/key parking. */
  busyDeferrals: z.int().min(1).max(MATCHER_BUSY_DEFERRALS).optional(),
  /**
   * How many times this match has been parked waiting for its workspace's
   * keys to be rebuilt. For the log; a park is not an attempt.
   */
  deferrals: z.int().min(0).max(1_000_000).optional(),
  /**
   * Parked: re-sent with a distant `startAfter` while the workspace's keys
   * are behind, for `keys.rebuild` to release when its walk ends.
   * `releaseParked` finds parked jobs by this flag.
   */
  parked: z.literal(true).optional(),
});
export type MatchIdentityPayload = z.infer<typeof MatchIdentityPayload>;

export const KeysRebuildPayload = z.object({ workspaceId: z.uuid() });
export type KeysRebuildPayload = z.infer<typeof KeysRebuildPayload>;

/**
 * How long a parked `match.identity` sleeps before it looks again by itself:
 * 30 to 60 minutes, at random. It is the backstop for a rebuild that never
 * finishes, not the way a match normally resumes: `keys.rebuild` releases a
 * workspace's parked matches the moment its walk ends. Frequent, synchronised
 * retries would flood the queue and delay other tenants' matches.
 */
export function keysParkSeconds(random: () => number = Math.random): number {
  return Math.round(1800 + random() * 1800);
}

/**
 * Enqueue `keys.rebuild` for stale keys or live observations with no keys. A core
 * worker calls it once when it starts, which is what makes an upgrade (or a
 * restore, or the redeploy after a rollback) rebuild every workspace without
 * an operator: the workspace list comes through the sweeper role's one
 * column of `workspaces` (migration 0058), and each workspace's answer from
 * the version and keyless probes in a transaction of its own.
 */
export async function enqueueBehindKeyRebuilds(
  db: TenantDb,
  enqueue: (workspaceId: string) => Promise<unknown>,
): Promise<{ workspaces: number; enqueued: number; countsDeferred: number }> {
  const ids = await db.sweeper(async (tx) =>
    (await tx.execute<{ id: string }>(sql`select id from workspaces order by id`)).rows.map(
      (r) => r.id,
    ),
  );
  let enqueued = 0;
  let countsDeferred = 0;
  for (const id of ids) {
    if (await db.tenant(id, (tx) => keysNeedRebuild(tx))) {
      // The walk bootstraps the employer counts itself (rebuildStaleKeys).
      await enqueue(id);
      enqueued += 1;
      continue;
    }
    // Bootstrap independently of matching, including workspaces with current
    // keys after an upgrade. Commit releases the exclusive fence before jobs run.
    // Optional work: a failure must not skip the next workspaces' rebuild
    // checks, and analytics.refresh retries a cold projection hourly.
    try {
      await db.tenant(id, prepareEmployerCounts);
    } catch {
      countsDeferred += 1;
    }
  }
  return { workspaces: ids.length, enqueued, countsDeferred };
}

/**
 * One call's worth of pairs per job, and **only the signals** with each.
 *
 * The payload carries `stateBreakdown`'s output rather than the matcher's whole
 * `ScoreBreakdown`, and that is a privacy boundary rather than a size one: a
 * `SignalContribution` carries `evidence`, and an email signal's evidence is
 * the address, in words (`packages/core/src/score.ts`). A job payload lives in
 * `pgboss.job` and then in `pgboss.archive` — tables `redact_member()` does not
 * reach and `docs/compliance/data-retention.md` does not list — so the only
 * thing that may travel on one is what would have been sent to the provider
 * anyway. Stripping it here also keeps `judgment-state.ts` the one place that
 * decides what leaves the instance.
 *
 * A single identity's neighbourhood produces a handful of grey pairs, so
 * fifteen is more than one `match.identity` normally has to say. When it has
 * more, the rest go on further jobs of fifteen, up to
 * `JUDGMENT_SHADOW_MAX_JOBS` of them.
 */
export const JUDGMENT_SHADOW_BATCH = 15;

/**
 * The most `judgment.shadow` jobs one `match.identity` may enqueue: 300 new
 * questions, twenty calls against the cap. An account whose neighbourhood is a
 * whole community (a shared company domain, a common name) must not turn one
 * ingested row into a fan-out as wide as the grey area; what is past the bound
 * is asked about when that identity is matched again, or by `ocmgr match`,
 * whose own pass has its own budget.
 */
export const JUDGMENT_SHADOW_MAX_JOBS = 20;

export const JudgmentShadowPayload = z.object({
  workspaceId: z.uuid(),
  pairs: z
    .array(
      z.object({
        a: z.uuid(),
        b: z.uuid(),
        /** `stateBreakdown`'s rows: signal, outcome, variant. Nothing else. */
        signals: z.array(
          z.object({
            signal: z.string().min(1).max(64),
            outcome: z.enum(['agree', 'disagree', 'missing']),
            variant: z.string().max(64).optional(),
          }),
        ),
      }),
    )
    .min(1)
    .max(JUDGMENT_SHADOW_BATCH),
});
export type JudgmentShadowPayload = z.infer<typeof JudgmentShadowPayload>;

/** How many members one `profile.recompute` job carries. */
export const PROFILE_BATCH = 200;

export const ProfileRecomputePayload = z.object({
  workspaceId: z.uuid(),
  memberIds: z.array(z.uuid()).min(1).max(PROFILE_BATCH),
  deferredSince: z.iso.datetime().optional(),
  /** The shared path met work that needs the whole graph; do not try it again. */
  exclusive: z.boolean().optional(),
});
export type ProfileRecomputePayload = z.infer<typeof ProfileRecomputePayload>;

export const AvatarsHashPayload = z.object({
  workspaceId: z.uuid(),
  connectionId: z.uuid().optional(),
  deferredSince: z.iso.datetime().optional(),
  limit: z.int().min(1).max(10_000).optional(),
});
export type AvatarsHashPayload = z.infer<typeof AvatarsHashPayload>;

/**
 * What the worker supplies that the engine cannot work out for itself.
 *
 * `relabel` is optional and is the arrow this whole file exists to draw: it is
 * `routingJobs(...).relabel`, handed in rather than imported, so the pipeline
 * queues do not depend on routing's and a process that runs one without the
 * other is a process where the arrow simply is not drawn.
 */
export interface PipelineRuntime {
  /**
   * Ask for the posted cards about these members to be re-rendered.
   *
   * It is handed the *job's own* transaction, and that is not a convenience:
   * `match.identity` is a tenant job, so a callback that opened a second
   * `db.tenant` would be one pooled connection asking for another while
   * holding the workspace advisory lock. If other jobs fill the pool while
   * waiting on that lock, none can release a connection and the holder cannot
   * finish. Whatever this callback needs to read, it reads here.
   */
  relabel?: (
    tx: TenantTx,
    ctx: JobContext,
    workspaceId: string,
    memberIds: readonly string[],
  ) => Promise<void>;
}

export function pipelineJobs(runtime: PipelineRuntime = {}) {
  const derived = defineJob({
    name: 'profile.derived',
    schema: z.object({ workspaceId: z.string().uuid() }),
    queue: { policy: 'short', retryLimit: 3, retryDelay: 10, retryBackoff: true, notify: true },
    work: { localConcurrency: 1, pollingIntervalSeconds: 1 },
    // `short` keeps the first pending job, including its startAfter. Later
    // sends do not move it earlier or postpone it; active jobs can send a successor.
    sendOptions: (payload) => ({
      singletonKey: payload.workspaceId,
      startAfter: DERIVED_PROFILE_DEBOUNCE_SECONDS,
    }),
    run: async (tx, payload, ctx) => {
      const result = await refreshDerivedProfiles(tx);
      // Short coalesces pending jobs only, so an active batch can schedule its
      // successor. Dirty rows, not the singleton job's data, own the work.
      if (result.remaining)
        await ctx.enqueue(
          derived,
          payload,
          result.busy ? { startAfter: backgroundFenceDelaySeconds() } : undefined,
        );
      ctx.log('pipeline: derived profiles refreshed', result);
    },
  });
  /**
   * Recompute the golden record for a batch of members.
   *
   * `recomputeProfiles` is idempotent by construction — it rebuilds each
   * profile from the observations and overrides that exist now, and bumps a
   * version — so a retry, a duplicate and a job that raced another are all the
   * same answer written twice. That is what lets this be a plain `standard`
   * queue with no singleton: coalescing would save a write and cost the
   * complexity of a key that is a list of ids.
   */
  const recompute = defineJob({
    name: 'profile.recompute',
    schema: ProfileRecomputePayload,
    queue: { retryLimit: 3, retryDelay: 10, retryBackoff: true, notify: true },
    // The same shape as `match.identity` below, and for the same reason: every
    // merge that queue makes sends one of these, so a backfill that matches at
    // the database's pace and rebuilds profiles at the poll's would be a
    // backfill whose golden records lag behind its graph.
    work: {
      localConcurrency: 2,
      batchSize: 25,
      burstWhenBatchFull: true,
      pollingIntervalSeconds: 1,
      notifyPollingIntervalSeconds: 5,
    },
    run: async (tx, payload: ProfileRecomputePayload, ctx: JobContext) => {
      const now = ctx.now();
      // Retain the first deferral across resends so continuous ingest cannot
      // starve post-merge profiles and attribution indefinitely.
      const resend = (exclusive = payload.exclusive) =>
        ctx.enqueue<ProfileRecomputePayload>(
          recompute,
          {
            ...payload,
            deferredSince: payload.deferredSince ?? now.toISOString(),
            ...(exclusive ? { exclusive } : {}),
          },
          { startAfter: backgroundFenceDelaySeconds() },
        );
      /*
       * Beside ingest, when the merge has no attribution to move (ADR 0053).
       * Every merge the matcher makes sends one of these with no coalescing.
       * Under sustained ingest, exclusive requests would queue ahead of
       * deliveries. The shared path is ingest's own deferred recompute: member
       * rows locked in UUID order, membership re-read under them, organisations
       * and coworker segments left to the coalesced `profile.derived`.
       */
      if (payload.exclusive !== true && !(await attributionMayMove(tx, payload.memberIds))) {
        await lockWorkspace(tx, 'shared', 'profile.recompute');
        const overdue =
          payload.deferredSince !== undefined &&
          now.getTime() - Date.parse(payload.deferredSince) >= BACKGROUND_FENCE_MAX_DEFERRAL_MS;
        try {
          // A savepoint, so a refusal part-way leaves this transaction able to
          // end cleanly with nothing written. The fence itself cannot be
          // upgraded here; the exclusive redo is another job.
          const result = await tx.transaction((nested) =>
            recomputeProfiles(
              Object.assign(nested, { workspaceId: tx.workspaceId }),
              payload.memberIds,
              {
                deferDerived: true,
                // A hot member must not make this job hold the shared fence while
                // it waits; after a minute it waits, as a delivery does at its cap.
                tryMemberLocks: !overdue,
              },
            ),
          );
          // Sent before this transaction commits; the five-second debounce is
          // the margin, and the hourly recovery reads the dirty rows either way.
          await ctx.enqueue(derived, { workspaceId: payload.workspaceId });
          ctx.log('pipeline: profiles recomputed', { members: result.members, fence: 'shared' });
        } catch (error) {
          // A member held by another writer, or merged again while this job
          // waited for its row: come back and read who is active then.
          if (error instanceof MembersBusyError || error instanceof IdentityMembershipChanged)
            await resend();
          // Ingest's own two reasons to redo a shared commit under the
          // exclusive fence: a segment definition write, and a deadlock.
          else if (error instanceof SegmentDefinitionWrite || pgError(error)?.code === '40P01')
            await resend(true);
          else throw error;
        }
        return;
      }
      if (!(await backgroundGraphFence(tx, 'profile.recompute', payload.deferredSince, now))) {
        await resend();
        return;
      }
      const result = await recomputeProfiles(tx, payload.memberIds, { membershipChanged: true });
      ctx.log('pipeline: profiles recomputed', { members: result.members });
    },
  });

  /**
   * Ask a judgment provider about the pairs a `match.identity` left grey, and
   * store what comes back (ADR 0035, Phase B).
   *
   * A **system** job, for `avatars.hash`'s reason exactly: its middle step is
   * the internet. `runShadowJudgments` opens a short transaction per step —
   * the provider and its key, the identities, one per reserved call, the
   * insert — and makes every request between them, so no tenant transaction is
   * held across a round trip and the workspace's graph fence is not held at
   * all. That is what "a provider outage never fails or stalls a match" means
   * once the provider is slow rather than absent: the match committed before
   * this job was fetched.
   *
   * `retryLimit: 0`, because there is nothing here to retry. The pass already
   * has two attempts and a breaker inside it, every answer it did get is
   * already stored, and a pair nobody asked about is absent by design — a
   * second job would spend more of the cap for the same silence.
   */
  const judgmentShadow = defineSystemJob({
    name: 'judgment.shadow',
    schema: JudgmentShadowPayload,
    // Long enough for the pass's own worst case (two attempts of six seconds
    // and a capped Retry-After, once per call) and no longer.
    queue: { policy: 'standard', retryLimit: 0, expireInSeconds: 300 },
    // One at a time in this process. The cap is a row lock either way, and a
    // second slot would only buy a second way to spend it.
    work: { localConcurrency: 1 },
    run: async (payload: JudgmentShadowPayload, ctx: JobContext) => {
      const pairs: ShadowPair[] = payload.pairs.map((p) => ({
        a: p.a,
        b: p.b,
        // Already stripped; `stateBreakdown` is idempotent over its own output.
        breakdown: { signals: p.signals },
      }));
      const judged = await runShadowJudgments(ctx.db, payload.workspaceId, pairs, {
        now: ctx.now(),
        onBreak: (error) =>
          ctx.log('pipeline: judgment circuit breaker opened', { kind: error.kind }),
      });
      if (judged === null) return;
      ctx.log('pipeline: judgments recorded', {
        pairs: judged.pairs,
        reused: judged.reused,
        judged: judged.judged,
        calls: judged.calls,
        failures: judged.failures,
        breaker_open: judged.breakerOpen,
      });
    },
  });

  /**
   * Bring one workspace's stored keys to the current key version
   * (`rebuildStaleKeys`).
   *
   * A **system** job, because the whole point is many short transactions
   * rather than one: each page of identities is its own `db.tenant`, holding
   * the graph fence for that page only, so merges, review decisions, tags and
   * backfill pages in the workspace wait at most a page, and memory is a page
   * of observations whatever the workspace's size. Rebuilding all identities
   * in one transaction would hold the fence and risk exhausting the worker's
   * heap before recording progress.
   *
   * `exclusive` with the workspace as the key: one rebuild per workspace,
   * queued or running, across every worker, and the enqueues from worker
   * starts and deferred matches coalesce into it. Resumable without a cursor
   * of its own: a page rebuilds only identities holding a row not at the
   * current version, so a retry after a crash walks past what is done.
   *
   * A walk that ends still behind means something is writing old rows as it
   * goes (an older release in a rolling deploy): walk again, twice, then fail
   * so the retry's backoff waits for the deploy to finish.
   */
  const keysRebuild = defineSystemJob({
    name: 'keys.rebuild',
    schema: KeysRebuildPayload,
    queue: {
      policy: 'exclusive',
      retryLimit: 5,
      retryDelay: 30,
      retryBackoff: true,
      // A million-identity workspace is minutes of pages; pg-boss must not
      // decide it has hung and start a second walk beside it (which would be
      // correct, since every page is fenced, and wasted).
      expireInSeconds: 4 * 60 * 60,
      // But a walk whose worker died (OOM, a crash, a lost host) must not
      // hold the workspace's one `exclusive` slot, and so its matching, for
      // those four hours: the worker refreshes the heartbeat every 30 s while
      // the walk runs, and pg-boss fails a job
      // that stops refreshing within a minute; its retry resumes the walk.
      heartbeatSeconds: 60,
    },
    // One walk at a time in this process: memory is one page per walk.
    work: { localConcurrency: 1 },
    sendOptions: (payload: KeysRebuildPayload) => ({ singletonKey: payload.workspaceId }),
    run: async (payload: KeysRebuildPayload, ctx: JobContext) => {
      const tenant = <T>(fn: (tx: TenantTx) => Promise<T>) =>
        ctx.db.tenant(payload.workspaceId, fn);
      for (let pass = 1; pass <= 3; pass += 1) {
        const report = await rebuildStaleKeys(tenant, {
          onPage: (page) => {
            if (page.identities > 0)
              ctx.log('keys: page rebuilt', {
                identities: page.identities,
                keys: page.keys,
                fence_ms: page.fenceMs,
              });
            // Ids only: which accounts to look at, never what they hold.
            if (page.unkeyable.length > 0)
              ctx.log('keys: identities written without every key', {
                identity_ids: page.unkeyable.join(','),
              });
          },
        });
        if (report.rebuilt)
          ctx.log('keys: rebuilt', {
            pass,
            pages: report.pages,
            identities: report.identities,
            keys: report.keys,
            unkeyable: report.unkeyable,
            keyless: report.keyless,
            max_fence_ms: report.maxFenceMs,
            ms: report.ms,
          });
        if (!report.behind) {
          // The matches that waited for this walk run now, spread out.
          const released = (await ctx.release?.('match.identity', payload.workspaceId)) ?? 0;
          if (released > 0) ctx.log('keys: parked matches released', { released });
          // Check once more while this job is still active: `exclusive`
          // refuses any keys.rebuild sent since
          // the walk's last check, and an old-format row written in that
          // tail would park the next match with no walk queued. Take another
          // pass here instead.
          if (!(await ctx.db.tenant(payload.workspaceId, (tx) => keysBehind(tx)))) return;
        }
      }
      throw new Error('keys are still behind after three walks: something is writing old key rows');
    },
  });

  /**
   * Match one identity and its blocking neighbourhood.
   *
   * The scope is a single identity, which is the scope `ocmgr match
   * --identity <id>` gives the same call: `matchIdentities` loads the
   * neighbourhood itself, so a job is one account and everything it could
   * plausibly be. Idempotent — a pair already linked is `redundant` and a pair
   * already refused is `blockedByNegative` — so a retry costs a read and writes
   * nothing.
   *
   * `policy: 'short'` with the identity as the `singletonKey`, which is the
   * pair that makes coalescing work at all: on a `standard` queue a
   * `singletonKey` without `singletonSeconds` is silently a no-op, so a
   * re-ingest of one page would enqueue the same identity twenty times.
   *
   * **Two at a time.** Jobs that link serialise on the workspace advisory
   * lock. Their pooled connections are shared with profile recomputes and
   * HTTP requests in `serve --embedded-worker`, so concurrency must leave
   * capacity for that work. Callbacks share the job's transaction to avoid
   * waiting for another connection while holding the lock (`PipelineRuntime`).
   *
   * **A batch that bursts, and NOTIFY.** Without bursting, a pg-boss slot takes
   * one fetch per polling interval, limiting throughput regardless of database
   * capacity. `batchSize: 25` with `burstWhenBatchFull` fetches again without
   * delay while every fetch comes back full. A backlog drains at the handler's
   * pace and the first short fetch ends the burst. Each slot holds one pooled
   * connection at a time. `notify: true` wakes a slot when ingest enqueues, so
   * the poll can be a slow backstop.
   *
   * Blocking caps keep common key values from loading the whole community
   * for one match. `link()` reuses an existing link when both sides of a pair
   * race to create it. `burstWhenReadyExceeds` is unsuitable here: it reads a
   * count pg-boss caches for a minute, so it engages a minute late.
   *
   * The two slots stay busy for the length of a backlog. In `serve
   * --embedded-worker`, HTTP requests share that pool and can wait behind jobs
   * for a connection. A batch of 25 is also 25 rows marked active at once, so
   * a worker that dies mid-batch leaves them to `expireInSeconds`; each job is
   * idempotent.
   */
  const self: { matchIdentity?: TenantJobDefinition<MatchIdentityPayload> } = {};
  /*
   * A workspace whose keys are behind is not matched on them. This match
   * asks for the rebuild, **parks** (re-sends itself once, flagged, with a
   * distant `startAfter`) and succeeds: nothing
   * is lost, because the job is the unit of work, and no attempt is spent.
   * `keys.rebuild` releases the workspace's parked matches when its walk ends.
   *
   * Exact, with no window: a match parked before the walk's release is
   * released by it; one that parks after the release finds the keys current
   * on the check below and releases the workspace's parked matches itself
   * (its own among them). A walk that never finishes leaves each parked
   * match to wake on its own in 30-60 minutes, look, and park again: one new
   * job row per parked match per half hour or more. Repeat ingests of a
   * parked identity coalesce into it (the queue's singleton key).
   */
  const parkUntilKeysCurrent = async (
    tx: TenantTx,
    payload: MatchIdentityPayload,
    ctx: JobContext,
  ) => {
    await ctx.enqueue(keysRebuild, { workspaceId: payload.workspaceId });
    const deferrals = (payload.deferrals ?? 0) + 1;
    const wait = keysParkSeconds();
    if (self.matchIdentity !== undefined)
      await ctx.enqueue<MatchIdentityPayload>(
        self.matchIdentity,
        {
          workspaceId: payload.workspaceId,
          identityId: payload.identityId,
          deferrals,
          parked: true,
        },
        { startAfter: wait },
      );
    // The walk may have ended, and released, between the probe and the park.
    const released = (await keysBehind(tx))
      ? 0
      : ((await ctx.release?.('match.identity', payload.workspaceId)) ?? 0);
    ctx.log('pipeline: match parked until the keys are rebuilt', {
      identity_id: payload.identityId,
      deferrals,
      wait_seconds: wait,
      ...(released > 0 ? { released } : {}),
    });
  };
  const matchIdentity = defineJob({
    name: 'match.identity',
    schema: MatchIdentityPayload,
    queue: { policy: 'short', retryLimit: 3, retryDelay: 15, retryBackoff: true, notify: true },
    work: {
      localConcurrency: 2,
      batchSize: 25,
      burstWhenBatchFull: true,
      pollingIntervalSeconds: 1,
      notifyPollingIntervalSeconds: 5,
    },
    sendOptions: (payload: MatchIdentityPayload) => ({
      // Repeated sends at the same deferral coalesce. A separate continuation
      // key keeps a fresh ingest from swallowing the count and starving this job,
      // just as inbound's member-busy deferrals do. Parking resets this suffix.
      singletonKey:
        `${payload.workspaceId}:${payload.identityId}` +
        (payload.busyDeferrals ? `:busy:${payload.busyDeferrals}` : ''),
    }),
    run: (tx, payload: MatchIdentityPayload, ctx: JobContext) => matchScope(tx, [payload], ctx),
    /*
     * An import queues one job per new account, thousands at once. Matching
     * each separately would take the graph fence and load overlapping
     * neighbourhoods repeatedly. One fetch's worth for a workspace is matched
     * as one scope: one fence, one load (`ocmgr match --identity a b c` does
     * the same).
     */
    runBatch: (tx, payloads: MatchIdentityPayload[], ctx: JobContext) =>
      matchScope(tx, payloads, ctx),
  });
  /** One identity, or one fetch's worth from a single workspace. */
  async function matchScope(
    tx: TenantTx,
    payloads: MatchIdentityPayload[],
    ctx: JobContext,
  ): Promise<void> {
    const first = payloads[0];
    if (first === undefined) return;
    const workspaceId = first.workspaceId;
    /*
     * Phase B's pairs leave this transaction on a job rather than being
     * asked about inside it (ADR 0035). This handler holds the
     * workspace's graph fence and a pooled connection; a judgment provider
     * is somebody else's HTTPS endpoint, so waiting on it would extend that
     * critical section. The enqueue is the same "safe to be a little late"
     * argument the two arrows below make, with more force: nothing reads a
     * judgment.
     */
    let handed: ShadowPair[] = [];
    /*
     * No vault fence: `judgmentProviderFor` reads workspace settings and the
     * environment, and nothing this handler calls reads or writes a vault
     * credential. Taking the fence would make matches wait behind unrelated
     * vault work. With no vault read there is no vault -> graph order to keep
     * (packages/db/src/workspace-lock.ts).
     */
    // Two one-row index probes, once, before the graph fence: a workspace
    // mid-rebuild defers here without queueing behind a page, and
    // `matchIdentities` is told not to ask again (`keysChecked`).
    if (await keysBehind(tx)) {
      for (const payload of payloads) await parkUntilKeysCurrent(tx, payload, ctx);
      return;
    }
    let report: MatchReport;
    let timing: MatchTiming | undefined;
    try {
      report = await matchIdentities(tx, [...new Set(payloads.map((p) => p.identityId))], {
        keysChecked: true,
        onTiming: (phases) => {
          timing = phases;
        },
        tryMatcherLock: !matcherMustWait(payloads),
        onJudgmentPairs: (pairs) => {
          handed = pairs;
        },
      });
    } catch (error) {
      if (!(error instanceof MatcherBusyError)) throw error;
      // Throw through db.tenant, releasing the graph fence and connection first.
      // The runner settles this fetch successfully only after every send succeeds.
      throw new JobDeferredError(async () => {
        const delayMs = matcherBusyDelay();
        const options = { startAfter: delayMs / 1000 };
        // Fresh ingest and an older continuation can be in the same fetch.
        // Keep the oldest one's progress toward its guaranteed turn.
        const next = new Map<string, MatchIdentityPayload>();
        for (const payload of payloads) {
          const count = (payload.busyDeferrals ?? 0) + 1;
          if (count > (next.get(payload.identityId)?.busyDeferrals ?? 0))
            next.set(payload.identityId, { ...payload, busyDeferrals: count });
        }
        if (ctx.enqueueMany && next.size > 1) {
          await ctx.enqueueMany(
            [...next.values()].map((p) => enqueueRequest(matchIdentity, p, options)),
          );
        } else {
          for (const p of next.values()) await ctx.enqueue(matchIdentity, p, options);
        }
        ctx.log('pipeline: matcher busy; batch deferred', {
          identities: payloads.length,
          delay_ms: delayMs,
          phases_ms: timing,
          links: 0,
        });
      });
    }
    const tailStarted = performance.now();
    try {
      await withSpan(
        'match.post_match',
        'INTERNAL',
        {
          'match.operation': 'post_match',
          'match.scoped': report.scoped,
          'match.identities': report.identities,
          'match.links': report.links.total,
        },
        async () => {
          /*
           * Which of them still need asking is decided *before* they are cut into
           * jobs. Cutting first would send the same best-first fifteen on every
           * re-match of a busy neighbourhood, even if all were already answered,
           * leaving the pairs past them unreachable. The check is reads only, in
           * this transaction (a second `db.tenant` from inside a
           * tenant job is the pool deadlock `PipelineRuntime` describes), and the
           * pairs that need asking go out fifteen to a job, at most
           * `JUDGMENT_SHADOW_MAX_JOBS` jobs.
           */
          const pending =
            handed.length === 0
              ? []
              : await pendingShadowPairs(tx, handed, {
                  limit: JUDGMENT_SHADOW_BATCH * JUDGMENT_SHADOW_MAX_JOBS,
                  now: ctx.now(),
                });
          for (const batch of chunk(pending, JUDGMENT_SHADOW_BATCH)) {
            await ctx.enqueue(judgmentShadow, {
              workspaceId,
              pairs: batch.map((p) => ({ a: p.a, b: p.b, signals: stateBreakdown(p.breakdown) })),
            });
          }
          if (report.mergedMembers.length === 0 && report.review.created === 0) return;
          ctx.log('pipeline: matched an identity', {
            identity_id: first.identityId,
            ...(payloads.length > 1 ? { identities: payloads.length } : {}),
            links: report.links.total,
            merged: report.mergedMembers.length,
            review: report.review.created,
          });
          if (report.mergedMembers.length === 0) return;
          /*
           * The two arrows a merge owes, enqueued *after* the match rather than
           * done inside it.
           *
           * A golden record built from two accounts' observations is not the one
           * built from either, and a card in a channel names whoever the graph
           * thought that person was when it was posted. Both are the merge's
           * consequences rather than part of it, and both are safe to be a little
           * late — which is exactly what a queue is for.
           */
          for (const memberIds of chunk(report.mergedMembers, PROFILE_BATCH))
            await ctx.enqueue(recompute, { workspaceId, memberIds });
          await runtime.relabel?.(tx, ctx, workspaceId, report.mergedMembers);
        },
      );
    } finally {
      ctx.log('pipeline: match pass timing', {
        identities_in_scope: report.scoped,
        identities_loaded: report.identities,
        links: report.links.total,
        phases_ms: { ...timing, post_match: performance.now() - tailStarted },
      });
    }
  }

  /**
   * Hash the avatars that have none yet.
   *
   * A **system** job, because its middle step is the internet: `hashAvatars`
   * fetches an image, decodes it and writes a row, over and over, and a tenant
   * transaction held across that would hold a pooled connection for the length
   * of somebody else's CDN. It opens its own transaction per write, through
   * `ctx.db.tenant`, so the boundary is the same one — crossed many times
   * instead of once.
   *
   * The SSRF guard travels with the function rather than with the caller:
   * `fetchImage` resolves every hostname and refuses a private address, follows
   * a bounded number of redirects and re-checks each one, caps the body and
   * caps the decoded pixel count. A job runs the same code the CLI does, so
   * there is no second, weaker path to the same fetch.
   *
   * Bounded and resumable by design: it takes the identities with no hash yet,
   * so a job that dies half way leaves the rest for the next one and a job that
   * runs twice finds nothing to do the second time. It does **not** re-enqueue
   * itself to finish a leftover: an avatar the host refuses stays a candidate
   * for ever (there is no hash to write and nothing to say there never will
   * be), so a job that re-sent itself while work remained would be a loop with
   * no exit. The next ingest sends the next one.
   */
  const avatars = defineSystemJob({
    name: 'avatars.hash',
    schema: AvatarsHashPayload,
    // Two attempts, well spaced. A failure here is nearly always a source that
    // is down, and the work is resumable, so the next run picks up whatever
    // this one did not reach rather than this one trying six times.
    queue: {
      policy: 'short',
      retryLimit: 2,
      retryDelay: 300,
      retryBackoff: true,
      // A first backfill of a large community is thousands of images at a
      // polite pace. pg-boss's default would decide the job had hung and hand
      // it to a second worker while the first was still fetching.
      expireInSeconds: 3600,
    },
    // One at a time in this process: the pass is already concurrent inside
    // (`concurrency`, and a per-host delay), and two of them would be two
    // clients ignoring each other's politeness.
    work: { localConcurrency: 1 },
    // At most one run a minute per connection, and never a lost last one: a
    // send in a minute that already had a run is queued for the next minute
    // (pg-boss's debounce), and `short` drops it if one is already waiting.
    // Each run reads every avatar observation the connection holds to find
    // the new ones, and every webhook delivery that creates an account sends
    // one. Coalescing avoids repeated whole-connection scans during an import.
    sendOptions: (payload: AvatarsHashPayload) => ({
      singletonKey: `${payload.workspaceId}:${payload.connectionId ?? 'all'}`,
      // A continuation already did the throttled scan. Omitting the slot
      // avoids losing its retry to that same minute's throttle index.
      ...(payload.deferredSince ? {} : { singletonSeconds: 60, singletonNextSlot: true }),
    }),
    run: async (payload: AvatarsHashPayload, ctx: JobContext) => {
      const result = await hashAvatars(ctx.db, payload.workspaceId, {
        ...(payload.connectionId !== undefined ? { connectionId: payload.connectionId } : {}),
        ...(payload.limit !== undefined ? { limit: payload.limit } : {}),
        log: (message, fields) => ctx.log(message, fields),
        beforeWrite: (tx) =>
          backgroundGraphFence(tx, 'avatars.hash', payload.deferredSince, ctx.now()),
      });
      if (result.deferred) {
        await ctx.enqueue<AvatarsHashPayload>(
          avatars,
          { ...payload, deferredSince: payload.deferredSince ?? ctx.now().toISOString() },
          {
            startAfter: backgroundFenceDelaySeconds(),
          },
        );
        return;
      }
      ctx.log('pipeline: avatars hashed', {
        hashed: result.hashed,
        placeholders: result.placeholders,
        unavailable: result.unavailable,
      });
    },
  });

  self.matchIdentity = matchIdentity;
  return { matchIdentity, recompute, derived, avatars, judgmentShadow, keysRebuild };
}
