/**
 * Internal page enqueueing for independent, immediately runnable singleton jobs.
 * The opted-in ingestion and sink callers have pure sendOptions functions and
 * flat data. Preparation happens before each chunk's atomic insert; this is not
 * a replacement for arbitrary stateful enqueue loops. Queue timestamps may tie.
 */
import { randomUUID } from 'node:crypto';
import type { PgBoss, SendOptions } from 'pg-boss';
import type { JobDefinition } from './define.js';
import {
  inboundReceipt,
  isInboundDeferral,
  isInboundQueue,
  queuedInboundIds,
  sendInbound,
} from './inbound-singleton.js';
import { tracedPayload } from './trace-context.js';

export type BatchEnqueue = <P>(
  job: JobDefinition<P>,
  payloads: readonly P[],
  /** Observes each acknowledged attempt, including a coalesced singleton. */
  acknowledged?: (id: string | null) => void,
  optionsFor?: (payload: P) => SendOptions,
) => Promise<(string | null)[]>;

interface Enqueuer {
  enqueue<P>(job: JobDefinition<P>, payload: P, options?: SendOptions): Promise<string | null>;
  enqueueBatch?: BatchEnqueue;
}

/** Contexts without a batch implementation retain the ordinary enqueue loop. */
export const enqueueBatch = async <P>(
  context: Enqueuer,
  job: JobDefinition<P>,
  payloads: readonly P[],
  acknowledged?: (id: string | null) => void,
  optionsFor?: (payload: P) => SendOptions,
): Promise<(string | null)[]> => {
  if (context.enqueueBatch)
    return optionsFor
      ? context.enqueueBatch(job, payloads, acknowledged, optionsFor)
      : context.enqueueBatch(job, payloads, acknowledged);
  const ids: (string | null)[] = [];
  for (const payload of payloads) {
    const id = optionsFor
      ? await context.enqueue(job, payload, optionsFor(payload))
      : await context.enqueue(job, payload);
    ids.push(id);
    acknowledged?.(id);
  }
  return ids;
};

function plainData(value: unknown): value is Record<string, unknown> {
  if (
    value === null ||
    typeof value !== 'object' ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    return false;
  return Reflect.ownKeys(value).every((key) => {
    const property = Object.getOwnPropertyDescriptor(value, key);
    return typeof key === 'string' && property !== undefined && 'value' in property;
  });
}

function compatible(payload: unknown, options: SendOptions): boolean {
  // These callers send flat identifiers/flags. Other serialization behavior,
  // scheduling, custom databases, and per-job retry overrides stay with send.
  if (
    !plainData(payload) ||
    Object.hasOwn(payload, 'toJSON') ||
    !Object.values(payload).every(
      (value) =>
        value === null ||
        value === undefined ||
        typeof value === 'string' ||
        typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value)),
    )
  )
    return false;
  if (
    Object.keys(options).some(
      (key) => key !== 'singletonKey' && key !== 'group' && key !== 'priority',
    )
  )
    return false;
  // insert carries priority just like send; preserve send's integer validation
  // and valid-prefix behavior for unsupported values by taking the fallback.
  if (Object.hasOwn(options, 'priority') && !Number.isInteger(options.priority)) return false;
  if (typeof options.singletonKey !== 'string' || options.singletonKey.length === 0) return false;
  if (options.group === undefined) return true;
  const group = options.group;
  return (
    plainData(group) &&
    Object.keys(group).every((key) => key === 'id' || key === 'tier') &&
    typeof group.id === 'string' &&
    group.id.length > 0 &&
    (!Object.hasOwn(group, 'tier') || (typeof group.tier === 'string' && group.tier.length > 0))
  );
}

function atomicRejection(error: unknown): boolean {
  // Server-reported data/constraint errors, deadlocks and serialization
  // failures establish that the INSERT rolled back. A connection error (even after a successful commit) is not a
  // reason to resend: a skipped singleton may already have become active.
  if (error === null || typeof error !== 'object') return false;
  const pg = error as { severity?: unknown; code?: unknown };
  return (
    pg.severity === 'ERROR' &&
    typeof pg.code === 'string' &&
    (/^(22|23)[A-Z0-9]{3}$/.test(pg.code) || pg.code === '40P01' || pg.code === '40001')
  );
}

export function createBatchEnqueuer(boss: PgBoss, schema = 'pgboss'): BatchEnqueue {
  return async (job, payloads, acknowledged, optionsFor) => {
    const sendOptions = (payload: (typeof payloads)[number]) => ({
      ...job.sendOptions?.(payload as never),
      ...optionsFor?.(payload),
    });
    const ids: (string | null)[] = [];
    const accept = (id: string | null) => {
      ids.push(id);
      acknowledged?.(id);
    };
    const send = async (payload: unknown, options: SendOptions) =>
      accept(
        await (isInboundQueue(job.name)
          ? sendInbound(boss, schema, job.name, tracedPayload(payload), options)
          : boss.send(job.name, tracedPayload(payload), options)),
      );
    for (let offset = 0; offset < payloads.length; offset += 500) {
      const chunk = payloads.slice(offset, offset + 500);
      const prepared: { payload: (typeof chunk)[number]; options: SendOptions }[] = [];
      const keys = new Set<string>();
      let canBatch =
        chunk.length > 1 && (job.queue?.policy === 'short' || job.queue?.policy === 'stately');
      for (const [index, payload] of chunk.entries()) {
        let options: SendOptions;
        try {
          options = sendOptions(payload);
        } catch (error) {
          // A default-options failure still leaves the same accepted prefix.
          for (const entry of prepared) await send(entry.payload, entry.options);
          throw error;
        }
        prepared.push({ payload, options });
        canBatch &&=
          compatible(payload, options) &&
          !keys.has(options.singletonKey ?? '') &&
          !(isInboundQueue(job.name) && isInboundDeferral(payload as object));
        if (!canBatch) {
          // Do not pre-evaluate the rest of an unsupported batch: send's
          // validation and its first error keep their original order.
          for (const entry of prepared) await send(entry.payload, entry.options);
          for (const remaining of chunk.slice(index + 1))
            await send(remaining, sendOptions(remaining));
          break;
        }
        keys.add(options.singletonKey ?? '');
      }
      if (!canBatch) continue;
      // UUIDv7: one millisecond timestamp per chunk, a 12-bit caller-order
      // counter (at most 500 rows), and 62 random bits retaining the variant.
      // Assign before sorting locks; neither fetch order nor acknowledgements
      // should inherit singleton-key order. created_on orders separate inserts.
      const timestamp = Date.now().toString(16).padStart(12, '0');
      const jobs = prepared.map(({ payload, options }, index) => ({
        id: `${timestamp.slice(0, 8)}-${timestamp.slice(8)}-7${index.toString(16).padStart(3, '0')}-${randomUUID().slice(19)}`,
        data: tracedPayload(payload),
        ...options,
      }));
      const queued = isInboundQueue(job.name)
        ? await queuedInboundIds(
            boss,
            schema,
            prepared.flatMap(({ payload }) => {
              const id = inboundReceipt(payload as object).id;
              return id ? [id] : [];
            }),
          )
        : new Set<string>();
      const ready = jobs.filter((entry) => !queued.has(inboundReceipt(entry.data).id ?? ''));
      if (!ready.length) {
        for (const _entry of jobs) accept(null);
        continue;
      }
      let accepted: string[] | null;
      try {
        // Acquire overlapping singleton locks in the same order in every
        // producer. Keep jobs in caller order for IDs and acknowledgements.
        const lockOrder = [...ready].sort((a, b) => {
          const left = a.singletonKey ?? '';
          const right = b.singletonKey ?? '';
          return left < right ? -1 : left > right ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });
        accepted = await boss.insert(job.name, lockOrder, { returnId: true });
      } catch (error) {
        if (!atomicRejection(error)) throw error;
        // The batch wrote nothing. Individual native sends restore the old
        // valid-prefix behavior, including the exact error at the bad item.
        for (const entry of prepared) await send(entry.payload, entry.options);
        continue;
      }
      const inserted = new Set(accepted);
      for (const entry of jobs) accept(inserted.has(entry.id) ? entry.id : null);
    }
    return ids;
  };
}
