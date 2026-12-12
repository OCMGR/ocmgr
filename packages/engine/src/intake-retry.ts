import { AsyncLocalStorage } from 'node:async_hooks';
import { withDatabaseDeadline, withStatementTimeout } from '@ocmgr/db';
import { IntakeUnavailableError, transientDatabaseError } from './errors.js';

export { IntakeUnavailableError } from './errors.js';

const DEFAULT_BUDGET_MS = 6_000;
const MAX_BUDGET_MS = 8_000;
const RESPONSE_MARGIN_MS = 100;
const MIN_ATTEMPT_MS = 100;
let retryActive = false;

export function intakeRetryBudget(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.OCMGR_INTAKE_DB_RETRY_MS ?? DEFAULT_BUDGET_MS);
  return Number.isFinite(value)
    ? Math.max(0, Math.min(MAX_BUDGET_MS, Math.floor(value)))
    : DEFAULT_BUDGET_MS;
}

/** Created once at admission. Slot waits, body reads and every retry consume it. */
export class IntakeDeadline {
  readonly retries: boolean;
  private readonly endsAt: number;
  constructor(
    budgetMs = intakeRetryBudget(),
    private readonly now: () => number = () => performance.now(),
    maxMs = MAX_BUDGET_MS,
  ) {
    const bounded = Number.isFinite(budgetMs)
      ? Math.max(0, Math.min(MAX_BUDGET_MS, Math.floor(budgetMs)))
      : DEFAULT_BUDGET_MS;
    this.retries = bounded !== 0;
    // Zero disables retries, not the request deadline or the first attempt's timeout.
    this.endsAt = now() + Math.min(bounded || DEFAULT_BUDGET_MS, maxMs);
  }
  remainingMs(): number {
    return Math.max(0, this.endsAt - this.now() - RESPONSE_MARGIN_MS);
  }
  /** #485's slot wait uses this cap, reserving a useful attempt after admission. */
  slotWaitMs(configuredMs = 1000): number {
    return Math.max(0, Math.min(configuredMs, this.remainingMs() - MIN_ATTEMPT_MS));
  }
  attemptMs(): number {
    const remaining = Math.floor(this.remainingMs());
    if (remaining < MIN_ATTEMPT_MS) throw new IntakeUnavailableError();
    return Math.min(1000, remaining);
  }
}
const intakeDeadlines = new AsyncLocalStorage<IntakeDeadline>();
export const currentIntakeDeadline = () => intakeDeadlines.getStore();

/** The HTTP boundary cancels database sessions before releasing ingress admission. */
export async function withIntakeDeadline<T>(
  deadline: IntakeDeadline,
  run: () => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new IntakeUnavailableError());
    }, deadline.remainingMs());
  });
  try {
    return await intakeDeadlines.run(deadline, () =>
      withDatabaseDeadline(
        { remainingMs: () => deadline.remainingMs(), signal: controller.signal },
        () => Promise.race([run(), expired]),
      ),
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Retry complete, idempotent transactions; never a statement on an aborted one. */
export function intakeRetry(
  options: {
    deadline?: IntakeDeadline;
    budgetMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    random?: () => number;
  } = {},
) {
  const now = options.now ?? (() => performance.now());
  const deadline =
    options.deadline ?? currentIntakeDeadline() ?? new IntakeDeadline(options.budgetMs, now);
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = options.random ?? Math.random;
  return async <T>(commit: () => Promise<T>): Promise<T> => {
    let attempt = 0;
    for (;;) {
      const attemptMs = deadline.attemptMs();
      const retrying = attempt > 0;
      if (retrying && retryActive) {
        await sleep(Math.min(deadline.remainingMs(), 50 + random() * 50));
        continue;
      }
      try {
        if (retrying) retryActive = true;
        const attemptEndsAt = now() + attemptMs;
        try {
          return await withDatabaseDeadline(
            { remainingMs: () => Math.min(deadline.remainingMs(), attemptEndsAt - now()) },
            () => withStatementTimeout(attemptMs, commit),
          );
        } finally {
          if (retrying) retryActive = false;
        }
      } catch (error) {
        if (!transientDatabaseError(error)) throw error;
        if (!deadline.retries || deadline.remainingMs() < MIN_ATTEMPT_MS)
          throw new IntakeUnavailableError();
        const base = Math.min(2_000, 100 * 2 ** Math.min(attempt++, 5));
        await sleep(Math.min(deadline.remainingMs(), base * (0.5 + random() * 0.5)));
      }
    }
  };
}
