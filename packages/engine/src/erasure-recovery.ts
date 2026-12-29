import type { TenantDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { failureIdentity } from './errors.js';
import { redactMember } from './redact.js';

/** An erasure this young may still be running: its first transaction alone may take five minutes. */
export const ERASURE_RECOVERY_MINUTES = 15;
/**
 * How far back to look. The outbound log keeps a notice for at least 90 days,
 * so within this window a missing notice means it was never written.
 */
export const ERASURE_RECOVERY_DAYS = 60;
/** Each one takes the graph fence alone; the rest wait for the next hour. */
const PER_WORKSPACE = 20;

/**
 * Finish the erasures that stopped between their two transactions.
 *
 * The first transaction clears the person's values; the second removes what was
 * derived from them (matching keys, labels) and writes `member.redacted`, which
 * is what every sink and destination that holds a copy acts on. A deploy, a
 * crash or a timeout between the two left all of that undone until somebody
 * erased the same member again. `redactMember` already finishes such an erasure
 * when it runs again, and changes nothing else, so this only has to find them:
 * an audit row newer than the member's last notice.
 */
export async function finishInterruptedErasures(
  db: TenantDb,
  workspaceIds: readonly string[],
  options: {
    now?: () => Date;
    log?: ((message: string, fields?: Record<string, unknown>) => void) | undefined;
  } = {},
): Promise<{ finished: number; failure: unknown }> {
  const now = options.now ?? (() => new Date());
  let finished = 0;
  let failure: unknown;
  for (const workspaceId of workspaceIds) {
    try {
      const { rows } = await db.tenant(workspaceId, (tx) =>
        tx.execute<{ member_id: string }>(sql`
          with notices as (
            select payload->>'member_id' as member_id, max(occurred_at) as at
            from outbound_events where topic = 'member.redacted' group by 1
          )
          select a.subjects->>'memberId' as member_id
          from audit_events a
          left join notices n on n.member_id = a.subjects->>'memberId'
          where a.action = 'member.redacted'
            -- A tombstoned duplicate is finished by the erasure it came with.
            and not a.subjects ? 'tombstoneOf'
            and a.created_at > ${now()}::timestamptz - make_interval(days => ${ERASURE_RECOVERY_DAYS})
            and a.created_at < ${now()}::timestamptz - make_interval(mins => ${ERASURE_RECOVERY_MINUTES})
            and (n.at is null or a.created_at > n.at)
          group by 1
          order by min(a.created_at)
          limit ${PER_WORKSPACE}`),
      );
      for (const { member_id: memberId } of rows) {
        try {
          await redactMember(db, workspaceId, {
            memberId,
            reason: 'Finished automatically: this erasure was interrupted.',
            actor: { type: 'system' },
          });
          finished += 1;
        } catch (error) {
          failure ??= error;
          options.log?.('Interrupted erasure could not be finished', {
            workspaceId,
            memberId,
            failure: failureIdentity(error),
          });
        }
      }
    } catch (error) {
      failure ??= error;
    }
  }
  return { finished, failure };
}
