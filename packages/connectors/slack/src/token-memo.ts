import { createHash } from 'node:crypto';

/**
 * A small per-process memo for Slack answers that a webhook delivery would
 * otherwise ask for every time. Connection IDs are globally unique tenant-owned
 * IDs. Include one alongside a hash of the token so connections never share
 * answers, and rotation starts empty without retaining secrets as keys.
 * Concurrent callers share one request; failures are not kept. A zero TTL
 * shares only in-flight requests, for metadata used in access decisions.
 */
export class TokenMemo<T> {
  private readonly entries = new Map<string, { at?: number; value: Promise<T> }>();

  constructor(
    private readonly ttlMs: number,
    private readonly limit = 1000,
    private readonly clock: () => number = Date.now,
  ) {}

  get(connectionId: string, token: string, key: string, load: () => Promise<T>): Promise<T> {
    const id = JSON.stringify([
      connectionId,
      createHash('sha256').update(token).digest('hex'),
      key,
    ]);
    const now = this.clock();
    const hit = this.entries.get(id);
    if (hit && (hit.at === undefined || now - hit.at < this.ttlMs)) return hit.value;
    this.entries.delete(id);
    const value = Promise.resolve().then(load);
    const entry: { at?: number; value: Promise<T> } = { value };
    this.entries.set(id, entry);
    void value.then(
      () => {
        if (this.entries.get(id) !== entry) return;
        if (this.ttlMs === 0) this.entries.delete(id);
        else entry.at = this.clock();
      },
      () => {
        if (this.entries.get(id) === entry) this.entries.delete(id);
      },
    );
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return value;
  }
}
