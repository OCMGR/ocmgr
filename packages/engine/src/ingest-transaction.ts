import {
  fenceSavepoint,
  type GraphFenceMode,
  heldGraphFence,
  MembersBusyError,
  type TenantDb,
  TenantPostCommitError,
  type TenantTx,
} from '@ocmgr/db';
import { pgError } from './errors.js';
import { IdentityMembershipChanged } from './ingest-member-locks.js';

/** A shared-fence writer reached a label/filter definition write; redo it exclusive. */
export class SegmentDefinitionWrite extends Error {}

export interface IngestAttempt {
  lastBusyAttempt: boolean;
}
export interface IngestTransactionOptions {
  /** Merged receipts must roll back to independent jobs, never escalate locks. */
  singleAttempt?: boolean;
  memberBusyRetries?: number;
  /** Keep the prepared page in memory and drain shared writers after local retries. */
  exclusiveOnBusy?: boolean;
  graphMode?: GraphFenceMode;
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
  for (;;) {
    try {
      return await db.tenant(workspaceId, (tx) =>
        commit(tx, mode, { lastBusyAttempt: busy >= (options.memberBusyRetries ?? 0) }),
      );
    } catch (error) {
      if (error instanceof TenantPostCommitError) throw error;
      if (options.singleAttempt) throw error;
      if (error instanceof MembersBusyError) {
        if (busy >= (options.memberBusyRetries ?? 0)) {
          if (!options.exclusiveOnBusy || mode === 'exclusive') throw error;
          // The shared attempt has rolled back. Never upgrade a held fence.
          mode = 'exclusive';
          continue;
        }
        // db.tenant (or the upload savepoint) has rolled back: no attempt fence
        // or member row is held during this bounded, jittered backoff.
        await new Promise((resolve) =>
          setTimeout(resolve, Math.floor(Math.random() * 25 * 2 ** busy++)),
        );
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
      mode = 'exclusive';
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
