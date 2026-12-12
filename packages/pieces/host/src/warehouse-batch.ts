import type { ConnectorContext } from '@ocmgr/core';
import type { PieceConfig } from './connector.js';
import { pieceFailureClass, pieceFailureDetails } from './runtime.js';
import { invokeSinkAction, type SinkInvocation, type SinkOutcome } from './sinks.js';

export type WarehouseDispatch = ((
  ctx: ConnectorContext<PieceConfig>,
  input: SinkInvocation,
) => Promise<SinkOutcome>) & { settled?: (id: string) => void };

type Pending = {
  ctx: ConnectorContext<PieceConfig>;
  input: SinkInvocation;
  resolve: (o: SinkOutcome) => void;
};
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
};
const fields = (row: Pending) => row.input.tokens.fields as Record<string, unknown>;
const columns = (row: Pending) => Object.keys(fields(row)).sort();
// Legacy direct callers have no claim metadata. Engine deliveries always do.
// After an unproven batch failure, never regroup its innocent neighbours with
// the bad row: their already-spent attempt buys isolation on every later pass.
const firstAttempt = (row: Pending) => (row.input.delivery?.claim?.attempt ?? 1) === 1;
const key = (row: Pending) =>
  canonical([
    row.ctx.connectionId,
    row.input.delivery?.sinkId,
    row.input.sink.id,
    row.input.action,
    row.ctx.config,
    row.ctx.credentials,
    row.input.delivery?.requestProtocol ?? 1,
    columns(row),
  ]);
// Conservative envelope budgets, below PostgreSQL's 65,535 parameters,
// Snowflake's 1 MB statement recommendation and BigQuery's 10 MB request cap.
// Include repeated column/type/binding overhead, not just value bytes. A lone
// oversized row retains the ordinary adapter's validation/outcome semantics.
const size = (row: Pending) =>
  Buffer.byteLength(JSON.stringify(fields(row))) * 4 +
  columns(row).reduce((n, c) => n + Buffer.byteLength(c) * 4 + 256, 0);
const limit = (row: Pending) => (row.input.sink.sink.adapter === 'bigquery' ? 8_000_000 : 900_000);

async function send(group: Pending[]): Promise<SinkOutcome> {
  const head = group[0];
  if (!head) throw new Error('Empty warehouse batch');
  const { warehouseDispatch: _dispatch, ...runtime } = head.input.runtime ?? {};
  const earliest = Math.min(...group.map((row) => row.ctx.pieceAdmissionDeadline ?? Infinity));
  const signals = group.flatMap((row) => (row.ctx.signal ? [row.ctx.signal] : []));
  if (Date.now() >= earliest || signals.some((signal) => signal.aborted))
    return {
      status: 'retry',
      seconds: 1,
      paced: true,
      reason: 'Warehouse batch admission expired',
      waitReason: 'admission_deadline',
    };
  try {
    return await invokeSinkAction(
      {
        ...head.ctx,
        ...(Number.isFinite(earliest) ? { pieceAdmissionDeadline: earliest } : {}),
        ...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
      },
      {
        ...head.input,
        runtime,
        ...(group.length > 1
          ? {
              rows: group.map(fields),
              batchDeliveries: group.flatMap((row) =>
                row.input.delivery ? [row.input.delivery] : [],
              ),
              deliveryIds: group.map((row) => row.input.delivery?.id ?? ''),
            }
          : {}),
      },
    );
  } catch (error) {
    const snowflake = pieceFailureDetails(error)?.snowflake;
    return {
      status: 'retry',
      seconds: 60,
      reason: `Warehouse batch failed (${pieceFailureClass(error)})`,
      failureClass: pieceFailureClass(error),
      ...(snowflake ? { snowflake } : {}),
    };
  }
}

/** Finite participants batch only work already fetched. Every claim keeps its
 * own completion promise. S3's immutable per-delivery objects never enter here. */
export function createWarehouseBatcher(deliveryIds?: string[]): WarehouseDispatch {
  const remaining = deliveryIds ? new Set(deliveryIds) : undefined;
  let waiting: Pending[] = [];
  let scheduled = false;
  const flush = async () => {
    const pending = waiting;
    waiting = [];
    scheduled = false;
    while (pending.length) {
      const head = pending.shift();
      if (!head) break;
      const group = [head];
      let bytes = size(head);
      const signature = key(head);
      const subjects = new Set([fields(head)[head.input.sink.sink.key_property]]);
      for (let i = 0; i < pending.length && group.length < 500; ) {
        const row = pending[i];
        if (!row) break;
        const subject = fields(row)[row.input.sink.sink.key_property];
        if (
          firstAttempt(head) &&
          firstAttempt(row) &&
          key(row) === signature &&
          !subjects.has(subject) &&
          (group.length + 1) * columns(head).length <= 60_000 &&
          bytes + size(row) <= limit(head)
        ) {
          group.push(row);
          subjects.add(subject);
          bytes += size(row);
          pending.splice(i, 1);
        } else i++;
      }
      const outcome = await send(group);
      if (group.length > 1 && outcome.status !== 'ok' && outcome.rolledBack) {
        // A confirmed atomic rollback spent no additional attempt. Do not
        // bisect: each original row now takes its ordinary call under its lease.
        for (const row of group) row.resolve(await send([row]));
      } else {
        const result: SinkOutcome =
          group.length > 1 && outcome.status === 'skipped'
            ? {
                status: 'retry',
                seconds: 60,
                reason: `Warehouse batch completion unproven (${outcome.failureClass ?? 'unknown'})`,
                ...(outcome.failureClass ? { failureClass: outcome.failureClass } : {}),
                ...(outcome.snowflake ? { snowflake: outcome.snowflake } : {}),
              }
            : outcome;
        for (const row of group) row.resolve(result);
      }
    }
  };
  const ready = () => {
    if ((!remaining || remaining.size === 0) && waiting.length && !scheduled) {
      scheduled = true;
      // No fill timer: dispatch on readiness, even for a single pending row.
      queueMicrotask(() => {
        void flush();
      });
    }
  };
  const dispatch: WarehouseDispatch = (ctx, input) =>
    new Promise((resolve) => {
      waiting.push({ ctx, input, resolve });
      remaining?.delete(input.delivery?.id ?? '');
      ready();
    });
  dispatch.settled = (id) => {
    remaining?.delete(id);
    ready();
  };
  return dispatch;
}
