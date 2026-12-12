/** Short-lived operational snapshots, shared by request-scoped Outpost clients. */
export const DELIVERY_STATS_TTL_MS = 60_000;
export const DELIVERY_STATS_BUDGET_MS = 2_000;
export const DELIVERY_STATS_CACHE_CAPACITY = 1_000;

interface Entry<T> {
  tenant: string;
  until: number;
  pending: boolean;
  value: Promise<T>;
}
export class DeliveryStatsCache<T> {
  private readonly entries = new Map<string, Entry<T>>();

  invalidate(tenant: string): void {
    for (const [key, entry] of this.entries) if (entry.tenant === tenant) this.entries.delete(key);
  }

  async read(
    tenant: string,
    selector: string,
    load: (signal: AbortSignal) => Promise<T>,
    now: () => number = Date.now,
  ): Promise<T> {
    const key = JSON.stringify([tenant, selector]);
    const previous = this.entries.get(key);
    if (previous && (previous.pending || previous.until > now())) {
      this.entries.delete(key);
      this.entries.set(key, previous);
      return previous.value;
    }
    this.entries.delete(key);
    if (this.entries.size >= DELIVERY_STATS_CACHE_CAPACITY) {
      // Never evict a live flight and start a second request for its key.
      const oldest = [...this.entries].find(([, entry]) => !entry.pending);
      if (!oldest) throw new Error('Delivery statistics cache is busy');
      this.entries.delete(oldest[0]);
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error('Delivery statistics budget expired');
        reject(error);
        controller.abort(error);
      }, DELIVERY_STATS_BUDGET_MS);
    });
    const entry: Entry<T> = {
      tenant,
      until: 0,
      pending: true,
      value: Promise.resolve(undefined as T),
    };
    this.entries.set(key, entry);
    entry.value = (async () => {
      try {
        // The signal reaches the SDK transport. The race also bounds a broken
        // transport which fails to settle after cancellation.
        const value = await Promise.race([
          Promise.resolve().then(() => load(controller.signal)),
          deadline,
        ]);
        if (this.entries.get(key) === entry) {
          entry.pending = false;
          entry.until = now() + DELIVERY_STATS_TTL_MS;
        }
        return value;
      } catch (error) {
        if (this.entries.get(key) === entry) this.entries.delete(key);
        throw error;
      } finally {
        clearTimeout(timer);
      }
    })();
    return entry.value;
  }
}
