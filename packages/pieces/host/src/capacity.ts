/**
 * The longest deadline any reviewed call gives an admitted child: a recipe or
 * HubSpot read, whose vendor request has its own 60-second timeout. The outer
 * deadline stays this long because no read has been measured against anything
 * shorter, and cutting it would fail a slow page rather than delay it.
 */
export const PIECE_READ_DEADLINE_MS = 300_000;

/**
 * A page is many calls (HubSpot: a search and up to 25 hydrates), so the budget
 * belongs to the job, not the call. Past this no further call of a polling or
 * backfill job is admitted: 900-second expiry, less the longest admitted read,
 * less a minute for the commit. The page defers rather than expiring mid-run.
 */
export const PIECE_JOB_ADMISSION_MS = 540_000;

/** A webhook job expires at 300 seconds, so its reads cannot have the full read deadline. */
export const PIECE_WEBHOOK_READ_DEADLINE_MS = 90_000;

/** The webhook job's budget: 300 seconds, less its longest read, less 30 for the commit. */
export const PIECE_WEBHOOK_ADMISSION_MS = 180_000;

/** Setup calls, which have no job or lease to fit inside, wait this long per call. */
export const PIECE_ADMISSION_WAIT_MS = 80_000;

/**
 * How long a sink write already running may finish after a shutdown. A write killed
 * at the far side's door is ambiguous and goes round again; most finish in seconds,
 * so this keeps the ordinary deploy clean. It must leave time to release the row
 * before the worker stops waiting (`WORKER_STOP_GRACE_MS`; a repo test holds both).
 */
export const SINK_CANCEL_GRACE_MS = 15_000;

/** One process-wide FIFO shared by polling, webhooks, sink writes and setup calls. */
export class PieceCapacity {
  private active = false;
  private readonly waiting: Array<{
    grant(): void;
    cancel(): void;
  }> = [];

  constructor(
    private readonly maxWaiting = 8,
    private readonly defaultWaitMs = PIECE_ADMISSION_WAIT_MS,
  ) {}

  acquire(signal?: AbortSignal, waitMs = this.defaultWaitMs): Promise<(() => void) | null> {
    if (signal?.aborted) return Promise.resolve(null);
    if (!this.active) {
      this.active = true;
      return Promise.resolve(this.release());
    }
    if (this.waiting.length >= this.maxWaiting) return Promise.resolve(null);
    return new Promise((resolve) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', entry.cancel);
      };
      const entry = {
        grant: () => {
          cleanup();
          resolve(this.release());
        },
        cancel: () => {
          const index = this.waiting.indexOf(entry);
          if (index < 0) return;
          this.waiting.splice(index, 1);
          cleanup();
          resolve(null);
        },
      };
      const timer = setTimeout(entry.cancel, waitMs);
      this.waiting.push(entry);
      signal?.addEventListener('abort', entry.cancel, { once: true });
    });
  }

  private release(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      if (next) next.grant();
      else this.active = false;
    };
  }
}

export const pieceCapacity = new PieceCapacity();
