import type { SinkOutcome } from './sinks.js';

export interface AnalyticsAdmission {
  /** Last moment a request may start and still finish inside the delivery's lease. */
  admissionDeadline?: number;
  /** One cutoff per write when separately leased deliveries share a request. */
  admissionDeadlines?: readonly number[];
}

function expired(): SinkOutcome {
  return {
    status: 'retry',
    seconds: 1,
    paced: true,
    reason: 'Analytics admission expired',
    waitReason: 'admission_deadline',
  };
}

/** A later request could outlive the lease and undo a subsequent erasure. */
export function analyticsAdmissionExpired(ctx: AnalyticsAdmission): SinkOutcome | undefined {
  return ctx.admissionDeadline === undefined || Date.now() < ctx.admissionDeadline
    ? undefined
    : expired();
}

export type SendPart<T> = (rows: readonly T[]) => Promise<SinkOutcome[]>;

/**
 * Recheck each subset before dispatch. Adapters build a fresh wire object per
 * write, so filtering and splitting preserve the association without sending
 * lease data to the vendor. A repeated user ID need not have the same cutoff.
 */
export function sendAdmitted<T extends object>(
  ctx: AnalyticsAdmission,
  items: readonly T[],
  send: (rows: readonly T[], resend: SendPart<T>) => Promise<SinkOutcome[]>,
): Promise<SinkOutcome[]> {
  const cutoffs = ctx.admissionDeadlines;
  const deadlines = cutoffs && new Map(items.map((item, i) => [item, cutoffs[i]]));
  const dispatch: SendPart<T> = async (rows) => {
    if (!rows.length) return [];
    if (!deadlines) {
      const held = analyticsAdmissionExpired(ctx);
      return held ? rows.map(() => held) : send(rows, dispatch);
    }
    const now = Date.now();
    const live = rows.filter((row) => now < (deadlines.get(row) ?? 0));
    if (live.length === rows.length) return send(rows, dispatch);
    const outcomes = live.length ? await send(live, dispatch) : [];
    let next = 0;
    return rows.map((row) => (row === live[next] ? (outcomes[next++] as SinkOutcome) : expired()));
  };
  return dispatch(items);
}
