import type { Json200 } from '../api/client.js';
import manifest from '../ui/source-icons.manifest.json';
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
type Service = { source: string; service: string };
export function attentionService(
  { source, service }: Service,
  destinations: readonly Destination[] | undefined,
): string {
  if (source === 'source_connection') return sourceName(service);
  if (source !== 'remote' && source !== 'routine') return service;
  const destination = destinations?.find((d) => d.id === service);
  if (destination) return destinationName(destination);
  return /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(service)
    ? `Event destination · ${service.slice(0, 8)}`
    : service;
}

/**
 * The stored value for what somebody typed: a service's name in any case. Keep
 * exact values and never guess between two services with the same name.
 */
export function serviceValue(
  value: string,
  items: readonly Service[],
  destinations: readonly Destination[] | undefined,
) {
  if (
    Object.hasOwn(manifest.kinds, value) ||
    items.some((i) => i.service === value) ||
    destinations?.some((d) => d.id === value)
  )
    return value;
  const typed = value.trim().toLowerCase();
  const exact = new Set<string>();
  const folded = new Set<string>();
  function match(name: string, stored: string) {
    if (name === value) exact.add(stored);
    if (name.trim().toLowerCase() === typed) folded.add(stored);
  }
  for (const item of items) match(attentionService(item, destinations), item.service);
  // A previous filter may have taken the source off the current page.
  for (const kind of Object.keys(manifest.kinds)) match(sourceName(kind), kind);
  for (const d of destinations ?? []) match(destinationName(d), d.id);
  const matches = exact.size ? exact : folded;
  return matches.size === 1 ? ([...matches][0] ?? value) : value;
}
