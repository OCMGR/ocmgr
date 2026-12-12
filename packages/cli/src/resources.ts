/** Release every acquired handle in reverse order, retaining the action's error. */
export async function withResources<T>(
  run: (defer: (close: () => unknown) => void) => Promise<T>,
): Promise<T> {
  const cleanup: Array<() => unknown> = [];
  let failed = false;
  try {
    return await run((close) => cleanup.push(close));
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    let cleanupError: unknown;
    for (const close of cleanup.reverse()) {
      try {
        await close();
      } catch (error) {
        cleanupError ??= error;
      }
    }
    // biome-ignore lint/correctness/noUnsafeFinally: Never replace an action error with a cleanup error.
    if (!failed && cleanupError !== undefined) throw cleanupError;
  }
}
