import { SourceKind } from '@ocmgr/core';
import type { Connection } from '../api/client.js';
import { sourceName } from './language.js';
import { connectionActivitySource } from './pulse.js';

/**
 * Every source kind a routing rule can watch: what `SourceKind` names, less the
 * two that never carry activity (`self` is a member's own claim, `enrichment`
 * a provider's profile). `generic` is in it: a Push API or webhook source's
 * activity is matched like any other.
 */
export const ROUTABLE_SOURCES: readonly string[] = SourceKind.options.filter(
  (kind) => kind !== 'self' && kind !== 'enrichment',
);

export interface SourceOption {
  value: string;
  label: string;
}

/** The connection names worth saying beside a kind: those that are not just its name again. */
function labelFor(kind: string, names: readonly string[]): string {
  const base = sourceName(kind);
  const extra = [...new Set(names)].filter((n) => n.trim().toLowerCase() !== base.toLowerCase());
  if (extra.length === 0) return base;
  const shown = extra.slice(0, 3).join(', ');
  return `${base} (${extra.length > 3 ? `${shown} and ${extra.length - 3} more` : shown})`;
}

/**
 * The source kinds this workspace's own connections deliver activity as, most
 * accounts first. A piece connection (HubSpot, Typeform…) and a generic push
 * both arrive as `generic`, so they share one option, labelled with the
 * connections' names: a rule on `generic` watches all of them.
 */
export function connectedSources(
  connections: readonly Connection[],
  showPaused = false,
): SourceOption[] {
  const byKind = new Map<string, { names: string[]; accounts: number; allPaused: boolean }>();
  for (const c of connections) {
    if (c.internal || c.direction === 'sink' || (c.connector ?? c.kind) === 'teams') continue;
    const kind = connectionActivitySource(c.kind);
    if (!ROUTABLE_SOURCES.includes(kind)) continue;
    const entry = byKind.get(kind) ?? { names: [], accounts: 0, allPaused: true };
    entry.allPaused &&= c.status === 'paused' || c.health?.state === 'paused';
    entry.names.push(c.name);
    entry.accounts += c.identityCount ?? 0;
    byKind.set(kind, entry);
  }
  return [...byKind]
    .sort(
      ([a, x], [b, y]) =>
        y.accounts - x.accounts || ROUTABLE_SOURCES.indexOf(a) - ROUTABLE_SOURCES.indexOf(b),
    )
    .map(([kind, { names, allPaused }]) => ({
      value: kind,
      label: labelFor(kind, names) + (showPaused && allPaused ? ' · Paused' : ''),
    }));
}

/**
 * The Source select's two groups: the kinds connected here, then the rest a
 * rule may still be written for ahead of connecting them. A source the draft
 * already holds is always an option, even one outside both lists, so the
 * select never draws "any source" over a rule saved for one source.
 */
export function routingSourceGroups(
  connections: readonly Connection[],
  held: string,
): { connected: SourceOption[]; other: SourceOption[] } {
  const connected = connectedSources(connections, true);
  const known = new Set(connected.map((o) => o.value));
  const other = ROUTABLE_SOURCES.filter((kind) => !known.has(kind)).map((kind) => ({
    value: kind,
    label: sourceName(kind),
  }));
  if (held !== '' && !known.has(held) && !ROUTABLE_SOURCES.includes(held))
    other.push({ value: held, label: sourceName(held) });
  return { connected, other };
}

/**
 * The source a new rule starts on: the workspace's busiest connected source,
 * since a rule on an unconnected source would match nothing. With nothing
 * connected yet it stays GitHub, the first source most communities connect.
 */
export function defaultRoutingSource(connections: readonly Connection[]): string {
  return connectedSources(connections)[0]?.value ?? 'github';
}

/**
 * The one source every event in view came from, when there is one. The
 * Activity feed's "Send these to Slack…" hands it over when the view is not
 * already filtered by source, so a rule copied from a tag filter on a Push API
 * source watches that source rather than the form's default.
 */
export function uniformSource(events: readonly { source: string }[]): string | undefined {
  const first = events[0]?.source;
  if (first === undefined) return undefined;
  return events.every((e) => e.source === first) && ROUTABLE_SOURCES.includes(first)
    ? first
    : undefined;
}
