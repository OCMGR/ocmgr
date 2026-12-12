// Match the server's two rendering slots so Home's six pins do not race each
// other. This is only client pacing; the server independently enforces its cap.
let active = 0;
const waiting: (() => void)[] = [];

export async function withReportRenderer<T>(
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (active >= 2) await new Promise<void>((resolve) => waiting.push(resolve));
  else active++;
  try {
    signal?.throwIfAborted();
    return await run();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}
