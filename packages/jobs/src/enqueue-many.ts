/**
 * One insert for independent follow-ups across short-policy queues. This is a
 * narrow pg-boss 12.30 compatibility seam: inherit the persisted queue defaults
 * just as plans.insertJobs does, and let its indexes coalesce pending jobs.
 * Throttles (especially singletonNextSlot), custom executors and other options
 * stay on native send. No transaction client or tenant pool escapes here.
 */
import { randomUUID } from 'node:crypto';
import type { Db, PgBoss, SendOptions } from 'pg-boss';
import type { JobDefinition, QueueConfig } from './define.js';
import { isInboundQueue, sendInbound } from './inbound-singleton.js';
import { notifyInserted } from './notify.js';
import { tracedPayload } from './trace-context.js';

export interface EnqueueRequest {
  readonly name: string;
  readonly payload: unknown;
  readonly policy: QueueConfig['policy'];
  readonly options: SendOptions;
}

/** Type-check each payload against its own definition before erasing the type. */
export function enqueueRequest<P>(
  job: JobDefinition<P>,
  payload: P,
  options: SendOptions = {},
): EnqueueRequest {
  return {
    name: job.name,
    payload,
    policy: job.queue?.policy,
    options: { ...job.sendOptions?.(payload as never), ...options },
  };
}

export type EnqueueMany = (requests: readonly EnqueueRequest[]) => Promise<(string | null)[]>;

function compatible(request: EnqueueRequest): boolean {
  const { payload, options, policy } = request;
  if (isInboundQueue(request.name)) return false;
  if (policy !== 'short' || !payload || Object.getPrototypeOf(payload) !== Object.prototype)
    return false;
  // Only the flat identifiers/flags used by dispatch; preserve send's
  // serialization and validation order for everything else.
  if (
    Reflect.ownKeys(payload).some((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(payload, key);
      if (typeof key !== 'string' || key === 'toJSON' || !descriptor || !('value' in descriptor))
        return true;
      const value: unknown = descriptor.value;
      return !(
        value == null ||
        typeof value === 'string' ||
        typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value))
      );
    })
  )
    return false;
  return (
    Object.keys(options).every((key) => key === 'singletonKey' || key === 'startAfter') &&
    typeof options.singletonKey === 'string' &&
    options.singletonKey.length > 0 &&
    (options.startAfter === undefined ||
      (typeof options.startAfter === 'number' &&
        Number.isFinite(options.startAfter) &&
        options.startAfter >= 0))
  );
}

export function createManyEnqueuer(boss: PgBoss, schema: string, executor?: Db): EnqueueMany {
  const db = executor ?? boss.getDb();
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('unexpected pg-boss schema');
  // Target the partitioned parent, so a queue moved out of job_common still
  // reaches its own indexes. A LEFT JOIN makes a missing queue fail the NOT
  // NULL defaults instead of silently dropping that queue's requests.
  const statement = `
    WITH inserted AS (
      INSERT INTO ${schema}.job (
        id, name, data, singleton_key, start_after, keep_until,
        retry_limit, retry_delay, retry_backoff, retry_delay_max,
        expire_seconds, deletion_seconds, policy, dead_letter, heartbeat_seconds
      )
      SELECT j.id, j.name, j.data, j.key, now() + j.delay * interval '1 second',
        now() + (j.delay + q.retention_seconds) * interval '1 second',
        q.retry_limit, q.retry_delay, q.retry_backoff, q.retry_delay_max,
        q.expire_seconds, q.deletion_seconds, q.policy, q.dead_letter, q.heartbeat_seconds
      FROM json_to_recordset($1::json) AS j(id uuid, name text, data jsonb, key text, delay double precision)
      LEFT JOIN ${schema}.queue q ON q.name = j.name
      ORDER BY j.name COLLATE "C", j.key COLLATE "C", j.id
      ON CONFLICT DO NOTHING
      RETURNING id, name, start_after
    )
    SELECT i.id, CASE WHEN q.notify AND i.start_after <= now() THEN i.name END AS wake_queue
    FROM inserted i JOIN ${schema}.queue q ON q.name = i.name
  `;
  return async (requests) => {
    const ids: (string | null)[] = [];
    let pending: EnqueueRequest[] = [];
    const flush = async () => {
      if (!pending.length) return;
      const rows = pending.map((request) => ({
        id: randomUUID(),
        name: request.name,
        data: tracedPayload(request.payload),
        key: request.options.singletonKey,
        delay: request.options.startAfter ?? 0,
      }));
      // Never resend on an ambiguous response. The durable inbound receipt
      // remains undispatched and owns recovery, just as for native sends.
      const result = await db.executeSql(statement, [JSON.stringify(rows)]);
      notifyInserted(
        boss,
        db,
        result.rows.flatMap((row: { wake_queue?: string }) =>
          row.wake_queue ? [row.wake_queue] : [],
        ),
      );
      const accepted = new Set(result.rows.map((row: { id: string }) => row.id));
      ids.push(...rows.map((row) => (accepted.has(row.id) ? row.id : null)));
      pending = [];
    };
    const keys = new Set<string>();
    for (const request of requests) {
      const key = JSON.stringify([request.name, request.options.singletonKey]);
      // A repeated key must preserve the first payload, not UUID sort order.
      if (keys.has(key)) {
        await flush();
        keys.clear();
      }
      if (compatible(request)) {
        pending.push(request);
        keys.add(key);
        if (pending.length === 1000) {
          await flush();
          keys.clear();
        }
      } else {
        await flush();
        keys.clear();
        ids.push(
          await (isInboundQueue(request.name)
            ? sendInbound(boss, schema, request.name, tracedPayload(request.payload), {
                ...request.options,
                ...(executor ? { db: executor } : {}),
              })
            : boss.send(request.name, tracedPayload(request.payload), {
                ...request.options,
                ...(executor ? { db: executor } : {}),
              })),
        );
      }
    }
    await flush();
    return ids;
  };
}
