import { debuglog } from 'node:util';
import {
  type FenceSite,
  fenceSavepoint,
  type GraphFenceMode,
  heldGraphFence,
  lockWorkspace,
  MembersBusyError,
  type TenantDb,
  TenantPostCommitError,
  type TenantTx,
  tryLockWorkspace,
} from '@ocmgr/db';
import { recordMetric } from '@ocmgr/telemetry';
import { sql } from 'drizzle-orm';
import { pgError } from './errors.js';
import { IdentityMembershipChanged } from './ingest-member-locks.js';

/** A shared-fence writer reached a label/filter definition write; redo it exclusive. */
export class SegmentDefinitionWrite extends Error {}

/** Local contention: no receipt or graph writes committed; queued intake defers. */
export class IngestFenceBusyError extends Error {
  constructor(readonly boundedWait = false) {
    super('The graph fence is busy; retry the prepared ingest later');
    this.name = 'IngestFenceBusyError';
  }
}

/** Keep vault -> graph -> member order. Only a starvation turn queues, for at most 1s. */
export async function lockIngestGraph(
  tx: TenantTx,
  mode: GraphFenceMode,
  site: FenceSite,
  boundedWait = false,
) {
  if (mode === 'shared') return lockWorkspace(tx, mode, site);
  if (boundedWait) {
    const previous = await tx.execute<{ timeout: string }>(
      sql`select current_setting('lock_timeout') as timeout`,
    );
    await tx.execute(sql`set local lock_timeout = '1s'`);
    try {
      await lockWorkspace(tx, 'exclusive', site);
    } catch (error) {
      // Only this graph acquisition's timeout is local fence pressure. The
      // transaction is aborted; rollback restores its settings and all locks.
      if (pgError(error)?.code === '55P03') throw new IngestFenceBusyError(true);
      throw error;
    }
    await tx.execute(
      sql`select set_config('lock_timeout', ${previous.rows[0]?.timeout ?? '0'}, true)`,
    );
    return;
  }
  if (!(await tryLockWorkspace(tx, 'exclusive', site))) throw new IngestFenceBusyError();
}

// A stopped worker must release its slot even during the longest retry delay.
function backoff(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    if (signal?.aborted) done();
    else signal?.addEventListener('abort', done, { once: true });
  });
}

type EscalationReason = 'members_busy' | 'membership_changed' | 'segment_definition' | 'deadlock';
const EXCLUSIVE_FENCE_BUDGET_MS = 10_000;
const debug = debuglog('ocmgr:ingest');

export interface IngestAttempt {
  lastBusyAttempt: boolean;
}
export interface IngestTransactionOptions {
  /** Merged receipts must roll back to independent jobs, never escalate locks. */
  singleAttempt?: boolean;
  memberBusyRetries?: number;
  /** Keep the prepared page in memory and attempt exclusive after local retries. */
  exclusiveOnBusy?: boolean;
  graphMode?: GraphFenceMode;
  /** Time spent retrying exclusive acquisition; short-lived inbound slots use 1s. */
  exclusiveFenceBudgetMs?: number;
  connectionKind?: string;
  signal?: AbortSignal | undefined;
  log?: ((message: string, fields?: Record<string, unknown>) => void) | undefined;
}

/** Bounded shared evaluations may change memberships, but never the definition
 * or its workspace-wide refresh markers. Retry only the database commit.
 * Provider reads and post-commit dispatch stay outside this callback. */
export async function ingestTransaction<T>(
  db: Pick<TenantDb, 'tenant'>,
  workspaceId: string,
  commit: (tx: TenantTx, mode: GraphFenceMode, attempt: IngestAttempt) => Promise<T>,
  options: IngestTransactionOptions = {},
) {
  // Retry only the prepared database commit. Ownership can move while the
  // matcher holds the shared graph fence; release all locks before re-reading.
  let mode: GraphFenceMode = options.graphMode ?? 'shared';
  let busy = 0;
  let ownershipRetries = 0;
  let exclusiveStarted: number | undefined;
  let fenceMisses = 0;
  const fenceBudgetMs = options.exclusiveFenceBudgetMs ?? EXCLUSIVE_FENCE_BUDGET_MS;
  const escalate = (reason: EscalationReason) => {
    mode = 'exclusive';
    exclusiveStarted = performance.now();
    recordMetric('datum.inbound.fence_escalations', 1, {
      reason,
      ...(options.connectionKind ? { 'connector.kind': options.connectionKind } : {}),
    });
    (options.log ?? debug)('inbound: graph fence escalated', {
      level: 'debug',
      reason,
      connection_kind: options.connectionKind ?? 'unknown',
    });
  };
  // The inbound job escalates after repeated member-busy deferrals too.
  if (mode === 'exclusive') escalate('members_busy');
  const assertAttempt = () => {
    if (options.signal?.aborted) throw new IngestFenceBusyError();
  };
  for (;;) {
    assertAttempt();
    if (exclusiveStarted !== undefined && performance.now() - exclusiveStarted >= fenceBudgetMs)
      throw new IngestFenceBusyError();
    try {
      return await db.tenant(workspaceId, async (tx) => {
        assertAttempt();
        const result = await commit(tx, mode, {
          lastBusyAttempt: busy >= (options.memberBusyRetries ?? 0),
        });
        // A job observed stopped must roll back this attempt before returning to COMMIT.
        assertAttempt();
        return result;
      });
    } catch (error) {
      if (error instanceof TenantPostCommitError) throw error;
      assertAttempt();
      if (options.singleAttempt) throw error;
      if (error instanceof IngestFenceBusyError) {
        // One bounded queue turn per job, never a series of one-second convoys.
        if (error.boundedWait) throw error;
        exclusiveStarted ??= performance.now();
        const remaining = fenceBudgetMs - (performance.now() - exclusiveStarted);
        if (remaining <= 0) throw error;
        // The failed tenant transaction has ended, releasing vault, graph,
        // upload and row locks. Each retry must use the caller's tenant handle.
        const delay = Math.min(2000, 50 * 2 ** Math.min(fenceMisses++, 6) * (0.5 + Math.random()));
        await backoff(Math.min(delay, remaining), options.signal);
        continue;
      }
      if (error instanceof MembersBusyError) {
        if (busy >= (options.memberBusyRetries ?? 0)) {
          if (!options.exclusiveOnBusy || mode === 'exclusive') throw error;
          // The shared attempt has rolled back. Never upgrade a held fence.
          escalate('members_busy');
          continue;
        }
        // db.tenant (or the upload savepoint) has rolled back: no attempt fence
        // or member row is held during this bounded, jittered backoff.
        await backoff(Math.floor(Math.random() * 25 * 2 ** busy++), options.signal);
        continue;
      }
      if (mode === 'exclusive') throw error;
      if (error instanceof IdentityMembershipChanged && ownershipRetries++ < 2) continue;
      if (
        !(error instanceof IdentityMembershipChanged) &&
        !(error instanceof SegmentDefinitionWrite) &&
        pgError(error)?.code !== '40P01'
      )
        throw error;
      escalate(
        error instanceof IdentityMembershipChanged
          ? 'membership_changed'
          : error instanceof SegmentDefinitionWrite
            ? 'segment_definition'
            : 'deadlock',
      );
    }
  }
}

/** Upload intake already belongs to the caller's tenant transaction. A failed
 * attempt must roll back its fence, member locks and writes before retrying;
 * never upgrade a held shared fence. Successful locks live until outer commit.
 * Call before the caller acquires graph/member/connection locks. */
export function ingestSavepoint<T>(
  tx: TenantTx,
  commit: (nested: TenantTx, mode: GraphFenceMode, attempt: IngestAttempt) => Promise<T>,
  options: IngestTransactionOptions = {},
) {
  return ingestTransaction(
    {
      tenant: (_workspaceId, run) =>
        fenceSavepoint(() =>
          tx.transaction((nested) => run(Object.assign(nested, { workspaceId: tx.workspaceId }))),
        ),
    },
    tx.workspaceId,
    commit,
    options,
  );
}

export async function requireSegmentDefinitionWrite(tx: TenantTx) {
  if ((await heldGraphFence(tx)) === 'shared') throw new SegmentDefinitionWrite();
}
