/**
 * The hosted read-only switch: what the control plane last said about this
 * instance's subscription, and the one place that decides what it stops.
 *
 * Billing itself lives in the control plane. A hosted instance serves one
 * customer, so there is one answer per instance rather than one per workspace.
 * The control plane sends two dates and the instance compares them with its own
 * clock, so the switch still turns on time if the control plane is unreachable.
 *
 * - No row, or both dates empty: nothing is stopped.
 * - From `readOnlyAt`: every write is refused with 402. Reads, search, export and
 *   erasure never stop, and nothing is deleted.
 * - From `pausedAt`: ingest and background jobs stop too. Webhooks are still
 *   received and held, and a new state starts everything again.
 *
 * A self-hosted instance never asks: callers pass `hosted: false` and no query runs.
 */
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { hostingState } from './schema/ops.js';
import { createSystemDb } from './system.js';
import type { Tx } from './tenant.js';

export const HOSTING_STATUSES = ['active', 'past_due', 'canceled'] as const;
export type HostingStatus = (typeof HOSTING_STATUSES)[number];

export interface HostingState {
  status: HostingStatus;
  readOnlyAt: Date | null;
  pausedAt: Date | null;
  manageUrl: string | null;
  /** When the control plane signed it. Only strictly newer timestamps replace the stored state. */
  sentAt: Date;
}

/** `null` until the control plane has sent one. */
export async function readHostingState(tx: Tx): Promise<HostingState | null> {
  const [row] = await tx
    .select({
      status: hostingState.status,
      readOnlyAt: hostingState.readOnlyAt,
      pausedAt: hostingState.pausedAt,
      manageUrl: hostingState.manageUrl,
      sentAt: hostingState.sentAt,
    })
    .from(hostingState)
    .limit(1);
  return row === undefined ? null : { ...row, status: row.status as HostingStatus };
}

export interface HostingAccess {
  /** `grace` works in full; it says a date is set, or a payment is owed. */
  state: 'open' | 'grace' | 'read_only';
  writes: boolean;
  /** `null` on a self-hosted instance, and until the control plane has sent a state. */
  status: HostingStatus | null;
  readOnlyAt: Date | null;
  manageUrl: string | null;
  /** Text for a notice or the 402. `null` when open. */
  message: string | null;
}

export const OPEN_ACCESS: HostingAccess = {
  state: 'open',
  writes: true,
  status: null,
  readOnlyAt: null,
  manageUrl: null,
  message: null,
};

export function hostingAccess(state: HostingState | null, now: Date = new Date()): HostingAccess {
  if (state === null) return OPEN_ACCESS;
  const { status, readOnlyAt, manageUrl } = state;
  const base = { status, readOnlyAt, manageUrl };
  if (readOnlyAt !== null && now.getTime() >= readOnlyAt.getTime()) {
    const reason =
      status === 'past_due'
        ? 'The last payment did not go through and the grace period has run out.'
        : 'The subscription ended and the grace period has run out.';
    return {
      ...base,
      state: 'read_only',
      writes: false,
      message:
        state.pausedAt !== null && now >= state.pausedAt
          ? `${reason} Imports and routine deliveries are paused. Webhooks expire after 14 days.`
          : reason,
    };
  }
  if (status === 'active' && readOnlyAt === null)
    return { ...base, state: 'open', writes: true, message: null };
  return {
    ...base,
    state: 'grace',
    writes: true,
    message:
      status === 'past_due'
        ? 'The last payment did not go through. Update the payment method.'
        : 'The subscription has ended. Renew to keep writing after the grace period.',
  };
}

export const HOSTING_HINT =
  'Pay or renew from Settings → Usage. Reads, search and export keep working, and normal retention periods still apply.';

/**
 * Whether ingest and background movement are stopped. The caller parks the work
 * rather than dropping it. `hosted` false answers without a query.
 */
export async function movementPaused(
  tx: Tx,
  hosted: boolean | undefined,
  now: Date = new Date(),
): Promise<boolean> {
  if (hosted !== true) return false;
  const pausedAt = (await readHostingState(tx))?.pausedAt;
  return pausedAt != null && now.getTime() >= pausedAt.getTime();
}

export interface HostingWriter {
  /** Store a state. `false` means the same or a newer timestamp is already stored. */
  write(state: HostingState): Promise<boolean>;
}

/** The owner-role handle; the app role has no write grant on the row. */
export function createHostingWriter(pool: Pool): HostingWriter {
  const db = createSystemDb(pool);
  return {
    async write(state) {
      const values = { ...state, receivedAt: new Date() };
      const written = await db
        .insert(hostingState)
        .values(values)
        .onConflictDoUpdate({
          target: hostingState.singleton,
          set: values,
          setWhere: sql`${hostingState.sentAt} < excluded.sent_at`,
        })
        .returning({ singleton: hostingState.singleton });
      return written.length > 0;
    },
  };
}
