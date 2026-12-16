/** Optional delivery-service reads must never hold configuration operations hostage. */
export const DESTINATION_READ_BUDGET_MS = 3_000;

export async function destinationRead<T>(load: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => load(controller.signal)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error('Destination read budget expired');
          reject(error);
          controller.abort(error);
        }, DESTINATION_READ_BUDGET_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
