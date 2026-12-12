/**
 * The database half of billing (ADR 0018): plan columns on
 * `workspace_settings`, one idempotency ledger, and the two directions they are
 * touched from.
 *
 * The split down the middle of this file is a privilege boundary rather than a
 * stylistic one:
 *
 * - **Reads run inside `db.tenant()`**, as `ocmgr_app`, like everything
 *   else the product does. {@link readPlan} is what the gate, the CLI, the
 *   `workspace_stats` tool and the Billing screen all end up calling.
 * - **Writes run as the owner role**, because the app role has no UPDATE
 *   grant on the billing columns (migration 0036). The thing the gate protects
 *   must not be writable by the code the gate guards. There are
 *   two ongoing writers — the `/webhooks/polar` handler and the nightly
 *   `billing.reconcile` job — and both reach them through
 *   {@link createBillingWriter}. Creation also copies a root's plan through
 *   {@link copyWorkspacePlan}, in the system creation transaction.
 *
 * The writer takes a `pg.Pool` and builds the system handle *here* rather than
 * being handed one, so that no caller outside this package has to import
 * `@ocmgr/db/system` in order to record a payment. What it hands back is
 * two functions, each of which names a workspace and sets the GUC before it
 * writes — a much smaller thing to be given than an unscoped drizzle instance,
 * and the reason the import allowlist needs no new entry (AGENTS.md rule 3).
 *
 * Family discovery uses the sweeper's id-only grant, followed by fixed,
 * individually scoped owner reads (billing-family.ts). Reconciliation also
 * re-mirrors stored plans, even when Polar has no new subscription to report.
 *
 * Nothing in this file talks to Polar. Mapping a Polar subscription onto a
 * {@link WorkspacePlan} is `@ocmgr/auth`'s billing module, so the vendor
 * lives behind one import and a move to another one is a rewrite of that file
 * rather than of this one.
 */
import { desc, eq, sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { billingFamilyMembers, billingWorkspaceIds } from './billing-family.js';
import { PLAN_STATUSES, type PlanStatus, polarEvents, workspaceSettings } from './schema/tables.js';
import { createSystemDb } from './system.js';
import { isWorkspaceId, type Tx } from './tenant.js';

export { PLAN_STATUSES, type PlanStatus } from './schema/tables.js';

export function isPlanStatus(value: string): value is PlanStatus {
  return (PLAN_STATUSES as readonly string[]).includes(value);
}

/** What a workspace has paid for, as the plan columns hold it. */
export interface WorkspacePlan {
  tier: 'none' | 'starter' | 'pro';
  includedEvents: number | null;
  status: PlanStatus;
  /** When {@link status} stops being true; `null` when nothing is pending. */
  endsAt: Date | null;
  customerId: string | null;
  subscriptionId: string | null;
}

/** The plan of a workspace nothing has ever billed. */
export const NO_PLAN: WorkspacePlan = {
  tier: 'none',
  includedEvents: null,
  status: 'none',
  endsAt: null,
  customerId: null,
  subscriptionId: null,
};

/**
 * What this workspace has paid for, read from inside a tenant transaction.
 *
 * Returns {@link NO_PLAN} rather than throwing when the settings row is
 * missing. That row is created with the workspace and nothing deletes it, so
 * the case is close to unreachable — but the caller is usually the gate, and a
 * gate that threw where it meant to say "not subscribed" would answer 500 to
 * every request in a workspace instead of 402 to the writes.
 */
export async function readPlan(tx: Tx): Promise<WorkspacePlan> {
  const [row] = await tx
    .select({
      tier: workspaceSettings.planTier,
      includedEvents: workspaceSettings.planIncludedEvents,
      status: workspaceSettings.planStatus,
      endsAt: workspaceSettings.planEndsAt,
      customerId: workspaceSettings.polarCustomerId,
      subscriptionId: workspaceSettings.polarSubscriptionId,
    })
    .from(workspaceSettings)
    .limit(1);
  if (row === undefined) return NO_PLAN;
  return {
    // The check constraint says it is one of the five; this is the belt to that
    // brace, for a database migrated by something other than our migrator.
    tier: row.tier === 'starter' || row.tier === 'pro' ? row.tier : 'none',
    includedEvents: row.includedEvents,
    status: isPlanStatus(row.status) ? row.status : 'none',
    endsAt: row.endsAt,
    customerId: row.customerId,
    subscriptionId: row.subscriptionId,
  };
}

/** Whether this event id has already been acted on, from a tenant transaction. */
export async function polarEventSeen(tx: Tx, eventId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: polarEvents.id })
    .from(polarEvents)
    .where(eq(polarEvents.eventId, eventId))
    .limit(1);
  return row !== undefined;
}

/**
 * The last thing Polar said about this workspace, for `billing status`.
 *
 * `parsed` comes back beside the type because "the last delivery was a
 * `subscription.updated` we could not read" and "the last delivery was a
 * `subscription.updated`" are the two answers somebody looking for a missing
 * plan change most needs told apart.
 */
export async function lastPolarEvent(
  tx: Tx,
): Promise<{ type: string; receivedAt: Date; parsed: boolean } | undefined> {
  const [row] = await tx
    .select({
      type: polarEvents.type,
      receivedAt: polarEvents.receivedAt,
      parsed: polarEvents.parsed,
    })
    .from(polarEvents)
    .orderBy(desc(polarEvents.receivedAt))
    .limit(1);
  return row;
}

/** A field left out of a patch is left alone; an explicit `null` clears it. */
export interface PlanPatch extends Partial<WorkspacePlan> {
  /**
   * The time of the state this patch describes: a subscription's `modified_at`
   * (falling back to `created_at`), or a customer summary's envelope timestamp.
   *
   * When non-null, {@link applyPatch} compares it with the stored `syncedAt`.
   * For the same subscription, an older patch is dropped. For different
   * subscriptions, a live plan wins over a terminal one regardless of time;
   * when both are live or both terminal, an older patch is dropped. Live means
   * `trialing`, `active` or `past_due`. Equal timestamps do not reject a patch.
   * A missing subscription id on either side takes the timestamp comparison.
   *
   * Absent or `null` — for example, a patch that only carries a customer id —
   * skips these ordering checks.
   */
  syncedAt?: Date | null;
}

export interface BillingWriter {
  /**
   * Set some of a workspace's billing columns.
   *
   * Returns whether the workspace is here — `false` means it is gone, which is
   * what a webhook for an uninstalled tenant looks like. A patch dropped for
   * being older than what is stored (see {@link PlanPatch.syncedAt}) is `true`:
   * the workspace was reached and is already ahead of it.
   */
  writePlan(workspaceId: string, patch: PlanPatch): Promise<boolean>;
  mirrorFamilies(): Promise<void>;
  /**
   * Apply one Polar webhook, exactly once.
   *
   * The ledger row and the plan it implies are written in **one transaction**,
   * so the two states a naive handler has — recorded but not applied, applied
   * but not recorded — do not exist. On a duplicate the insert conflicts,
   * nothing is written and `applied` is `false`; the caller answers 200,
   * because a retry that finds the work already done is a success as far as
   * Polar is concerned and a 4xx would make it retry for a day.
   *
   * A `patch` of `undefined` records the event without changing the plan. That
   * is the honest shape for `customer.updated`, which says an address or a name
   * changed at Polar and implies nothing about what is paid for.
   */
  applyPolarEvent(input: {
    workspaceId: string;
    eventId: string;
    type: string;
    patch?: PlanPatch | undefined;
    receivedAt?: Date;
    /**
     * Whether the SDK could read the delivery. Defaults to
     * `true`, which is what every caller with a patch to apply is.
     *
     * `false` records that a delivery of a type this build acts on arrived and
     * could not be read. It never carries a patch — there was nothing to read
     * one out of — and it still consumes the event id, so Polar's retries of
     * the same broken delivery leave one row rather than a day of them.
     */
    parsed?: boolean;
  }): Promise<{ applied: boolean; ignoredChild?: boolean }>;
}

/**
 * The owner-role handle on the billing columns, built from a pool the caller
 * already has. See this file's header for why it is a factory rather than a
 * pair of functions taking a `SystemDb`.
 */
export function createBillingWriter(
  pool: Pool,
  options: {
    mode?: 'off' | 'polar';
    log?: (message: string, fields?: Record<string, unknown>) => void;
  } = {},
): BillingWriter {
  const db = createSystemDb(pool);
  const polar = (options.mode ?? process.env.OCMGR_BILLING) === 'polar';
  async function child(tx: Tx, workspaceId: string) {
    const [settings] = await tx
      .select({ parent: workspaceSettings.billingWorkspaceId })
      .from(workspaceSettings)
      .where(eq(workspaceSettings.workspaceId, workspaceId))
      .limit(1);
    if (!settings?.parent) return false;
    options.log?.('polar answer naming a child workspace ignored', { workspace_id: workspaceId });
    return true;
  }
  async function mirror(tx: Tx, workspaceId: string) {
    const { members } = await billingFamilyMembers(tx);
    for (const member of members) {
      if (member.id !== workspaceId) await copyWorkspacePlan(tx, workspaceId, member.id);
    }
    await enterWorkspace(tx, workspaceId);
  }
  // Same instance-wide transaction lock as additional-workspace creation. A
  // child either copies the new plan or is present when this writer mirrors it.
  async function lock(tx: Tx) {
    await tx.execute(sql`select pg_advisory_xact_lock(1868787058, 1)`);
  }
  return {
    async mirrorFamilies() {
      if (!polar) return;
      const ids = await db.transaction(billingWorkspaceIds);
      for (const id of ids)
        await db.transaction(async (tx) => {
          await lock(tx);
          await enterWorkspace(tx, id);
          const [settings] = await tx
            .select({ parent: workspaceSettings.billingWorkspaceId })
            .from(workspaceSettings)
            .where(eq(workspaceSettings.workspaceId, id))
            .limit(1);
          if (settings && !settings.parent) await mirror(tx, id);
        });
    },
    writePlan(workspaceId, patch) {
      return db.transaction(async (tx) => {
        if (polar) await lock(tx);
        await enterWorkspace(tx, workspaceId);
        if (polar && (await child(tx, workspaceId))) return false;
        const found = (await applyPatch(tx, workspaceId, patch)) !== 'missing';
        if (polar && found) await mirror(tx, workspaceId);
        return found;
      });
    },
    applyPolarEvent(input) {
      return db.transaction(async (tx) => {
        if (polar) await lock(tx);
        await enterWorkspace(tx, input.workspaceId);
        if (polar && (await child(tx, input.workspaceId)))
          return { applied: false, ignoredChild: true };
        /*
         * Does this workspace exist here at all?
         *
         * Asked before the ledger row is written, because the row references
         * `workspaces` and a webhook about an install that was deleted — or a
         * sandbox customer left over from testing — would otherwise raise a
         * foreign-key violation, which `apps/api` renders as a 503 and Polar
         * reads as "retry for a day". There is nothing to apply and nothing to
         * remember, so it is `applied: false` and a 200.
         */
        const [exists] = await tx
          .select({ id: workspaceSettings.workspaceId })
          .from(workspaceSettings)
          .limit(1);
        if (exists === undefined) return { applied: false };
        const recorded = await tx
          .insert(polarEvents)
          .values({
            workspaceId: input.workspaceId,
            eventId: input.eventId,
            type: input.type,
            ...(input.parsed !== undefined ? { parsed: input.parsed } : {}),
            ...(input.receivedAt !== undefined ? { receivedAt: input.receivedAt } : {}),
          })
          .onConflictDoNothing({ target: polarEvents.eventId })
          .returning({ id: polarEvents.id });
        if (recorded.length === 0) return { applied: false };
        /*
         * The delivery is consumed either way: it is in the ledger, and a
         * retry of it will find it there. Whether it moved the plan is a
         * separate question — a `customer.updated` never does, and an event
         * Polar delivered out of order must not.
         */
        if (input.patch !== undefined) await applyPatch(tx, input.workspaceId, input.patch);
        if (polar) await mirror(tx, input.workspaceId);
        return { applied: true };
      });
    },
  };
}

/**
 * `set_config` for the transaction, with the id checked first.
 *
 * `db.tenant()` validates the uuid before it interpolates one and this must
 * too: junk here is caught by the policy's cast, but only as an opaque error
 * from whichever statement happens to run first.
 */
async function enterWorkspace(tx: Tx, workspaceId: string): Promise<void> {
  if (!isWorkspaceId(workspaceId)) {
    throw new TypeError(`workspaceId must be a uuid, got ${workspaceId}`);
  }
  await tx.execute(sql`select set_config('app.workspace_id', ${workspaceId}, true)`);
}

/**
 * What one patch did.
 *
 * `stale` is not a failure and not a no-op worth hiding: the row is there and
 * what was offered is not news about it — an older state of the subscription
 * the columns describe, or the end of a subscription this workspace is not on.
 * The caller counts it as a workspace it reached.
 */
type PatchOutcome = 'written' | 'stale' | 'missing';

/**
 * Statuses in which somebody is on the subscription: it is being trialled, paid
 * or retried.
 *
 * `past_due` is in and `canceled` is out, and that is the point of the list —
 * Polar is still trying to charge a `past_due` card, so it is the subscription
 * the customer is on, while a `canceled` one is over.
 */
const LIVE_STATUSES: readonly PlanStatus[] = ['trialing', 'active', 'past_due'];

function isLivePlan(status: string): boolean {
  return (LIVE_STATUSES as readonly string[]).includes(status);
}

async function applyPatch(tx: Tx, workspaceId: string, patch: PlanPatch): Promise<PatchOutcome> {
  const values = {
    ...(patch.tier !== undefined ? { planTier: patch.tier } : {}),
    ...(patch.includedEvents !== undefined ? { planIncludedEvents: patch.includedEvents } : {}),
    ...(patch.status !== undefined ? { planStatus: patch.status } : {}),
    ...(patch.endsAt !== undefined ? { planEndsAt: patch.endsAt } : {}),
    ...(patch.customerId !== undefined ? { polarCustomerId: patch.customerId } : {}),
    ...(patch.subscriptionId !== undefined ? { polarSubscriptionId: patch.subscriptionId } : {}),
    ...(patch.syncedAt !== undefined ? { planSyncedAt: patch.syncedAt } : {}),
  };
  if (Object.keys(values).length === 0) {
    const [row] = await tx
      .select({ id: workspaceSettings.workspaceId })
      .from(workspaceSettings)
      .where(eq(workspaceSettings.workspaceId, workspaceId))
      .limit(1);
    return row ? 'written' : 'missing';
  }

  /*
   * Is this news?
   *
   * Polar does not order its deliveries, and it retries a failed one with
   * backoff — so a `subscription.updated` from twenty minutes ago can arrive
   * after the `subscription.active` that superseded it. Arrival order is
   * therefore not evidence of anything, and `modified_at` on the object is: a
   * patch describing an older state than the stored one is dropped rather than
   * written, which is the difference between "the last write wins" and "the
   * latest write wins".
   *
   * That comparison is only meaningful **about one subscription**.
   * `plan_synced_at` is one column for the workspace, and a customer can have
   * two subscriptions: the one they left, cancelled *late*, and the one they
   * moved to, created *early* and never modified since. Compared as one clock,
   * the cancellation of the old one is the newer timestamp and overwrites a
   * live plan with `canceled` — a paying workspace locked out, which the
   * nightly reconcile then agrees with, because it writes each subscription in
   * turn through this same comparison.
   *
   * So there are two rules, and which applies depends on whether the patch is
   * about the subscription the columns currently describe:
   *
   * - **The same subscription**: `modified_at` decides, as above.
   * - **A different one, one of them live**: *the end of a subscription this
   *   workspace is not on is not news about this workspace's plan*. A terminal
   *   patch (`canceled`, `none`) is dropped while the stored subscription is
   *   live; anything live is applied over a terminal one, because somebody is
   *   on it and that is the subscription the plan should describe.
   * - **A different one, both on the same side** — two live, or two dead —
   *   falls back to `modified_at`. The nightly reconcile writes every
   *   subscription in Polar's order through this comparison. Arrival order
   *   would let an older terminal subscription overwrite a newer
   *   `plan_ends_at`, shortening paid grace and naming the wrong subscription.
   *   The clock is a poor tiebreak between two Polar objects and a coin toss
   *   is a worse one.
   *
   * The second rule is deliberately not "the newest subscription wins by
   * `created_at`", which would need a column to remember the winner's own
   * `created_at` and would still be wrong the moment Polar backdated one. It is
   * also what makes `customer.state_changed` land: the summary carries the
   * subscription the customer is actually on, which is live.
   *
   * Read in the same transaction as the update, which is what makes two
   * deliveries racing each other resolve rather than interleave: the second
   * transaction blocks on the first's row lock and then re-reads it.
   */
  if (patch.syncedAt !== undefined && patch.syncedAt !== null) {
    const [current] = await tx
      .select({
        syncedAt: workspaceSettings.planSyncedAt,
        status: workspaceSettings.planStatus,
        subscriptionId: workspaceSettings.polarSubscriptionId,
      })
      .from(workspaceSettings)
      .where(eq(workspaceSettings.workspaceId, workspaceId))
      .for('update')
      .limit(1);
    if (current === undefined) return 'missing';
    /*
     * `polar_subscription_id` is which subscription `plan_synced_at` is about:
     * every patch Polar's own objects produce sets the two together
     * (`planFromSubscription`, `planFromCustomerState`), so no second column is
     * needed to say it. A patch that names no subscription — or a workspace
     * that is on none yet — has nothing to be different from, and takes the
     * clock rule.
     */
    const aboutAnother =
      patch.subscriptionId !== undefined &&
      patch.subscriptionId !== null &&
      current.subscriptionId !== null &&
      patch.subscriptionId !== current.subscriptionId;
    const older =
      current.syncedAt !== null && current.syncedAt.getTime() > patch.syncedAt.getTime();
    if (aboutAnother) {
      const patchLive = patch.status !== undefined && isLivePlan(patch.status);
      const currentLive = isLivePlan(current.status);
      // One live and one not: the live one is the plan, whichever arrived
      // first and whatever the two clocks say.
      if (patchLive !== currentLive) {
        if (!patchLive) return 'stale';
      } else if (older) {
        // Both live, or both dead. `modified_at` is all there is.
        return 'stale';
      }
    } else if (older) {
      return 'stale';
    }
  }

  const updated = await tx
    .update(workspaceSettings)
    .set({
      ...values,
      ...(patch.tier !== undefined && patch.includedEvents === undefined
        ? {
            planIncludedEvents: sql`case when plan_tier = ${patch.tier} then plan_included_events else null end`,
          }
        : {}),
      updatedAt: new Date(),
    })
    // Redundant beside the tenant policy, and kept anyway: this transaction is
    // the owner's, and an UPDATE with no WHERE is one typo in `enterWorkspace`
    // away from being every workspace's.
    .where(eq(workspaceSettings.workspaceId, workspaceId))
    .returning({ id: workspaceSettings.workspaceId });
  return updated.length > 0 ? 'written' : 'missing';
}

/**
 * How long a lapsed workspace keeps its writes.
 *
 * Fourteen days from `plan_ends_at`, which is the same fortnight as the trial
 * and not a coincidence: a customer whose card expired while they were on
 * holiday has as long to fix it as they had to decide in the first place. What
 * the window bounds is *writing* — ingest, merges, decisions, routing. Reads,
 * exports and the whole UI never stop, on any status, forever. Nothing is ever
 * deleted for non-payment; see {@link planAccess}.
 */
export const GRACE_DAYS = 14;

/**
 * How long after `plan_ends_at` ingest and background jobs keep running. Past
 * it, `readUsageLimit` answers `capped` (`pausedBy: 'plan_lapsed'`): webhooks
 * are received and held, scheduled polls and backfills park, as at a usage
 * cap. Reads, exports and erasure never stop, and paying resumes everything.
 */
export const PLAN_LAPSE_DAYS = 30;
const GRACE_MS = GRACE_DAYS * 24 * 60 * 60 * 1000;

/**
 * What a workspace on this plan may do, right now.
 *
 * Three states, and the shape of them is the product decision (see
 * `https://ocmgr.com/docs/self-hosting/billing`):
 *
 * - **open** — `trialing` or `active`. Everything works.
 * - **grace** — `past_due`, or `canceled` with time left on `plan_ends_at`.
 *   Everything still works and the UI says why it will not for ever. This is
 *   where a failed card lands, and it is deliberately generous: the customer's
 *   community keeps being ingested while somebody finds a new card.
 * - **locked** — `none`, or past `plan_ends_at + `{@link GRACE_DAYS}. **Writes**
 *   are refused with 402; reads, exports, search, the API keys and the whole UI
 *   keep working, unchanged, indefinitely. Nothing is deleted, ingest simply
 *   stops, and paying starts it again from where it stopped.
 *
 * The last sentence is the one that matters. A community identity graph that
 * deleted itself for non-payment would be a graph nobody could trust with the
 * years of history that make it worth having, and "you can always read and
 * export what is yours" is a promise this product can afford to make.
 *
 * The `endsAt`-based expiry also runs on `active`, which reads oddly and is
 * deliberate: it is the backstop for a lost `subscription.revoked`. A
 * subscription whose period ended a fortnight ago is not active whatever the
 * column says, and the nightly reconcile is the belt to that brace.
 */
export type BillingState = 'open' | 'grace' | 'locked';

export interface BillingAccess {
  state: BillingState;
  /** Whether `/v1` writes and ingest are permitted. Reads always are. */
  writes: boolean;
  status: PlanStatus;
  endsAt: Date | null;
  /** When writes stop, if a clock is running. */
  writesStopAt: Date | null;
  /** One sentence for a banner, or for the 402. `null` when open. */
  message: string | null;
}

export function planAccess(plan: WorkspacePlan = NO_PLAN, now: Date = new Date()): BillingAccess {
  const endsAt = plan.endsAt;
  const stopsAt = endsAt === null ? null : new Date(endsAt.getTime() + GRACE_MS);
  const expired = stopsAt !== null && now.getTime() > stopsAt.getTime();
  const base = { status: plan.status, endsAt, writesStopAt: stopsAt };

  if (plan.status === 'none') {
    return {
      ...base,
      writesStopAt: null,
      state: 'locked',
      writes: false,
      message: 'This workspace has no ocmgr subscription yet.',
    };
  }
  if (expired) {
    return {
      ...base,
      state: 'locked',
      writes: false,
      message:
        plan.status === 'past_due'
          ? 'The last payment did not go through and the grace period has run out.'
          : 'The subscription ended and the grace period has run out.',
    };
  }
  if (plan.status === 'active' || plan.status === 'trialing') {
    return { ...base, state: 'open', writes: true, message: null };
  }
  return {
    ...base,
    state: 'grace',
    writes: true,
    message:
      plan.status === 'past_due'
        ? 'The last payment did not go through. Update the card in the billing portal.'
        : 'The subscription is cancelled and will stop at the end of the paid period.',
  };
}

/** What to do about it, wherever the sentence above is shown. */
export const BILLING_HINT =
  'Settings → Billing has the checkout and the customer portal. Reads, search and export keep working, and nothing is deleted.';

/**
 * Owner-role plan copy, inside the system creation transaction.
 * Scope each read/write separately for FORCE RLS; leave the child selected for
 * initialization. Polar identities belong only to the root and are never copied.
 */
export async function copyWorkspacePlan(tx: Tx, parentId: string, childId: string): Promise<void> {
  await enterWorkspace(tx, parentId);
  const [plan] = await tx
    .select({
      planStatus: workspaceSettings.planStatus,
      planEndsAt: workspaceSettings.planEndsAt,
      planTier: workspaceSettings.planTier,
      planIncludedEvents: workspaceSettings.planIncludedEvents,
      planSyncedAt: workspaceSettings.planSyncedAt,
    })
    .from(workspaceSettings)
    .where(eq(workspaceSettings.workspaceId, parentId))
    .for('share');
  if (!plan) throw new Error('Billing parent settings are missing');
  await enterWorkspace(tx, childId);
  await tx.update(workspaceSettings).set(plan).where(eq(workspaceSettings.workspaceId, childId));
}
