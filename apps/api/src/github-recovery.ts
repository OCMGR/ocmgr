import type { MiddlewareHandler } from 'hono';

/** One background writer per API process; the queue coalesces across processes. */
export function githubRecoveryNotifier(
  enqueue: (failedAt: string) => Promise<void>,
  options: {
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    warn?: () => void;
  } = {},
) {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref();
      }));
  let pending: Promise<void> | undefined;
  let nextAt = 0;
  return (failedAt = new Date(now()).toISOString()): Promise<void> => {
    if (pending) return pending;
    if (now() < nextAt) return Promise.resolve();
    pending = (async () => {
      // A 25-second failover can prevent the first write. Retry for 31 seconds
      // in the background; never make a 503 wait for Postgres to recover.
      for (let attempt = 0; attempt < 6; attempt++) {
        if (attempt) await sleep(1000 * 2 ** (attempt - 1));
        try {
          await enqueue(failedAt);
          nextAt = now() + 300_000;
          return;
        } catch {
          // No error details: a queue error can contain connection credentials.
        }
      }
      nextAt = now() + 30_000;
      options.warn?.();
    })().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}

/** Register outside intake admission so exhausted request deadlines cannot cancel the marker. */
export function githubRecoveryMiddleware(notify: () => Promise<void>): MiddlewareHandler {
  return async (c, next) => {
    await next();
    if (
      c.req.method === 'POST' &&
      /^\/webhooks\/github\/[^/]+(?:\/[^/]+)?$/.test(c.req.path) &&
      c.res.status >= 500 &&
      c.res.status < 600
    ) {
      void notify().catch(() => undefined);
    }
  };
}
