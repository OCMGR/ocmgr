import type { Actor } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { failureSummary, MemberErasedError } from './errors.js';

export interface ErasureRefusalContext {
  actor: Actor;
  surface: 'rest' | 'mcp' | 'cli' | 'job' | 'compat' | 'zapier';
  /** Tool/command name or route template, never a URL or user-supplied argument. */
  path: string;
  /**
   * The refused call was a dry run (`--dry-run`, or a tool's `dry_run`). No row
   * is written: a dry run writes nothing, whatever it is refused for, which is
   * the promise AGENTS.md makes of every `--dry-run`. The caller
   * still gets the dated `CONFLICT`.
   */
  dryRun?: boolean;
}

/**
 * Whether a tool call's raw arguments asked for a dry run. Tools spell it
 * `dry_run` (the MCP/REST convention) or `dryRun` (older inputs); anything but
 * the boolean `true` is a real call.
 */
export function isDryRunArgs(args: unknown): boolean {
  if (typeof args !== 'object' || args === null) return false;
  const record = args as Record<string, unknown>;
  return record.dry_run === true || record.dryRun === true;
}

/** Where a failed refusal audit is reported: stderr, never stdout (the MCP stdio transport). */
function reportAuditFailure(error: unknown): void {
  // The structure, never the driver's message: it carries the failed insert's
  // parameters, which name the refused member.
  process.stderr.write(
    `ocmgr: could not record a member.write_refused audit row: ${JSON.stringify(
      failureSummary(error),
    )}\n`,
  );
}

/**
 * Called only at a surface's error boundary, AFTER the refused transaction has
 * rolled back. `run` must open a fresh db.tenant transaction; never pass the
 * transaction that raised the error. No payload, error details, or caller reason
 * is accepted: the tombstone supplies the only subject and erasure timestamp.
 *
 * It never throws. The refusal is the answer the caller is owed; an audit write
 * that fails (a lost connection, a full disk) is reported on stderr and must not
 * turn a `CONFLICT` into an internal error, an MCP tool error into a transport
 * failure, or a job's erased-member failure into a different one.
 * Resolves `true` when the row was written.
 */
export async function auditErasureRefusal(
  run: <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>,
  error: unknown,
  context: ErasureRefusalContext,
  onAuditError: (error: unknown) => void = reportAuditFailure,
): Promise<boolean> {
  if (!(error instanceof MemberErasedError)) return false;
  if (context.dryRun === true) return false;
  try {
    await run(async (tx) => {
      await tx.insert(schema.auditEvents).values({
        actorType: context.actor.type,
        actorId: context.actor.id ?? null,
        action: 'member.write_refused',
        subjects: {
          memberId: error.memberId,
          erased_at: error.erasedAt,
          surface: context.surface,
          path: context.path,
        },
        reason: 'Erasure is permanent; writes to this member are refused.',
      });
    });
    return true;
  } catch (auditError) {
    onAuditError(auditError);
    return false;
  }
}
