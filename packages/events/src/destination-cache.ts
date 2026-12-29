import type { Destination } from '@hookdeck/outpost-sdk/models/components';

/** Only publication policy metadata; never credentials, config or attempt history. */
export type PublicationDestination = Pick<
  Destination,
  'id' | 'type' | 'topics' | 'disabledAt' | 'metadata'
> & { insecureWebhook: boolean };
export const DESTINATION_CACHE_TTL_MS = 5_000;
const CAPACITY = 1000;
interface Entry {
  until: number;
  value: Promise<PublicationDestination[]>;
}
const entries = new Map<string, Entry>();

export function invalidatePublicationDestinations(key: string) {
  entries.delete(key);
}

/** Process-shared across clients. Entry identity fences reads racing writes or eviction. */
export async function publicationDestinations(
  key: string,
  load: () => Promise<PublicationDestination[]>,
  fresh = false,
): Promise<PublicationDestination[]> {
  if (fresh) entries.delete(key);
  const previous = entries.get(key);
  if (previous && previous.until > Date.now()) {
    entries.delete(key);
    entries.set(key, previous);
    return previous.value;
  }
  const entry: Entry = { until: Infinity, value: Promise.resolve([]) };
  entries.delete(key);
  entries.set(key, entry);
  if (entries.size > CAPACITY) entries.delete(entries.keys().next().value as string);
  entry.value = (async () => {
    try {
      const destinations = await load();
      // A mutation invalidated this request while it was in flight. Its answer
      // must not drive a skip, wildcard rewrite or subsequent cached read.
      if (entries.get(key) !== entry) return publicationDestinations(key, load);
      entry.until = Date.now() + DESTINATION_CACHE_TTL_MS;
      return destinations;
    } catch (error) {
      if (entries.get(key) === entry) entries.delete(key);
      throw error;
    }
  })();
  return entry.value;
}
