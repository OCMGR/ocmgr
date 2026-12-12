const RELOAD_KEY = 'ocmgr:chunk-reload-at';
const RELOAD_WINDOW_MS = 60_000;
type ReloadStorage = Pick<Storage, 'getItem' | 'setItem'>;

/** Record before reloading. Without durable storage, refuse rather than risk a loop. */
export function claimChunkReload(storage: () => ReloadStorage, now: () => number): boolean {
  try {
    const store = storage();
    const time = now();
    const previous = store.getItem(RELOAD_KEY);
    if (
      previous !== null &&
      Number.isFinite(Number(previous)) &&
      time - Number(previous) < RELOAD_WINDOW_MS
    )
      return false;
    store.setItem(RELOAD_KEY, String(time));
    return true;
  } catch {
    return false;
  }
}

export function reloadForMissingChunk(): boolean {
  if (!claimChunkReload(() => window.sessionStorage, Date.now)) return false;
  window.location.reload();
  return true;
}

export function isChunkImportError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Loading chunk [\w-]+ failed/i.test(
      error.message,
    )
  );
}

export async function importRouteChunk<T>(importer: () => Promise<T>): Promise<T> {
  try {
    return await importer();
  } catch (error) {
    if (isChunkImportError(error)) reloadForMissingChunk();
    throw error;
  }
}
