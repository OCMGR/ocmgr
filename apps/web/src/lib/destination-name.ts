import type { Json200 } from '../api/client.js';
import { sourceName } from './language.js';

type Destination = Json200<'list_destinations'>['destinations'][number];

/** "hooks.lattice.dev" for a destination's name, "hooks.lattice.dev/ocmgr" for its line. */
export const destinationHost = (target: string | null): string | undefined => {
  if (target === null) return undefined;
  try {
    return new URL(target).host || undefined;
  } catch {
    return undefined;
  }
};

/** One name for a destination on every screen: its workflow, its host, then its ID. */
export const destinationName = (d: Pick<Destination, 'id' | 'target' | 'config'>): string =>
  d.config?.workflow ?? destinationHost(d.target) ?? d.target ?? d.id;

/**
 * The service a Needs attention item names. A failed delivery carries its
 * destination's ID, because the name lives with the delivery service, and a
 * source carries its kind.
 */
export function attentionService(
  service: string,
  destinations: readonly Destination[] | undefined,
): string {
  const destination = destinations?.find((d) => d.id === service);
  if (destination) return destinationName(destination);
  return /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(service) ? 'Event destination' : sourceName(service);
}
