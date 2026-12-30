/**
 * A product analytics project, as far as a customer could see into it: users
 * with their properties and events, and the users somebody asked to delete.
 * It is Amplitude's own interface, so the reviewed transport is what writes.
 */
type Properties = Record<string, unknown>;
interface Identify {
  user_id: string;
  user_properties?: { $set?: Properties; $unset?: Properties };
}
interface Tracked {
  user_id: string;
  insert_id: string;
  event_type: string;
  event_properties?: Properties;
}

export class FarAnalytics {
  readonly users = new Map<string, Properties>();
  /** By insert ID, which is what the vendor drops a repeat on. */
  readonly events = new Map<string, Tracked>();
  readonly deleted = new Set<string>();
  /** Users written to after their deletion was accepted, which takes for ever. */
  readonly lateWrites: string[] = [];

  receive(path: string, body: string): unknown {
    if (path === '/identify') {
      const sent = JSON.parse(
        new URLSearchParams(body).get('identification') ?? '[]',
      ) as Identify[];
      for (const { user_id: id, user_properties: change } of sent) {
        if (this.gone(id)) continue;
        const now = { ...this.users.get(id), ...change?.$set };
        for (const name of Object.keys(change?.$unset ?? {})) delete now[name];
        this.users.set(id, now);
      }
      return { code: 200 };
    }
    if (path === '/2/httpapi' || path === '/batch') {
      for (const event of (JSON.parse(body) as { events: Tracked[] }).events)
        if (!this.gone(event.user_id) && !this.events.has(event.insert_id))
          this.events.set(event.insert_id, event);
      return { code: 200 };
    }
    if (path === '/api/2/deletions/users') {
      const { user_ids: ids = [] } = (body ? JSON.parse(body) : {}) as { user_ids?: string[] };
      for (const id of ids) {
        this.deleted.add(id);
        this.users.delete(id);
        for (const [key, event] of this.events) if (event.user_id === id) this.events.delete(key);
      }
      return [{ day: '2026-12-01', status: 'staging', amplitude_ids: [] }];
    }
    throw new Error(`Unexpected analytics request: ${path}`);
  }

  private gone(id: string): boolean {
    if (this.deleted.has(id)) this.lateWrites.push(id);
    return this.deleted.has(id);
  }
}
