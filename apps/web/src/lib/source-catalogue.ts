import { connectionStartHref } from '../api/browser-session.js';
import type { Connection } from '../api/client.js';
import type { Connector } from '../api/sources.js';

export const kindOf = (c: Connection) => c.connector ?? c.kind;
export const COMMON_ROOM_PUSH = 'commonroom-compat';
export const isPushSource = (kind: string) => kind === 'generic' || kind === COMMON_ROOM_PUSH;
/**
 * May be the one source that holds activity added by hand, which nothing sends
 * to. Its settings decide: a push source can have the same name.
 */
export const isManualSource = (c: Pick<Connection, 'connector' | 'kind' | 'name'>) =>
  (c.connector ?? c.kind) === 'generic' && c.name === 'Manual';
export const COMMON_ROOM_PAUSE_NOTICE =
  'Common Room API pushes still arrive while paused. To stop them, turn off the integration that sends them.';

/** Common Room writes synchronously even when paused. Existing pauses can still be cleared. */
export function canTogglePause(c: Connection) {
  if (c.status === 'paused') return true;
  // Only a reconnect can reactivate a connection that cannot authenticate.
  return (
    c.status !== 'needs_reauth' && c.status !== 'disconnected' && kindOf(c) !== COMMON_ROOM_PUSH
  );
}

/** Where a reconnect starts: OAuth sources and GitHub (whose App install is a redirect). */
export function reconnectHref(c: Connection): string | undefined {
  if (c.health?.fix?.action === 'replace_token') return undefined;
  const kind = kindOf(c);
  if (c.authKind !== 'oauth2' && kind !== 'github') return undefined;
  return connectionStartHref(kind, c.id);
}

/*
 * Only kinds something is read from. A write-only kind (`direction: 'sink'`:
 * Amplitude, Segment, Mixpanel, PostHog Analytics, BigQuery, Salesforce,
 * Snowflake, Postgres, S3, Google Sheets) holds the credential a destination
 * writes with, so it is connected from Destinations and is not on
 * this picker. HubSpot reads and writes, so it is on both.
 */
const CATEGORIES = [
  ['community', 'Community platforms'],
  ['developer', 'Developer'],
  ['data', 'Data and files'],
  ['enrichment', 'Enrichment'],
  ['crm-warehouse', 'CRM'],
] as const;

/**
 * `category` is a registry enum key, not a display label. Use readable words
 * for group headings instead of raw values such as `CRM-WAREHOUSE`.
 */
export const categoryLabel = (category: string) =>
  CATEGORIES.find(([key]) => key === category)?.[1] ?? category;

/**
 * Draw the five named categories in order, then every other category the
 * registry returns. Derive the groups from the rows so a new category stays
 * visible and the grid agrees with the "All" count without editing this file.
 */
export function groupsFor(rows: readonly { category: string }[]): [string, string][] {
  const extra = [...new Set(rows.map((r) => r.category))]
    .filter((key) => !CATEGORIES.some(([known]) => known === key))
    .map((key): [string, string] => [key, categoryLabel(key)]);
  return [...CATEGORIES.map(([key, label]): [string, string] => [key, label]), ...extra].filter(
    ([key]) => rows.some((r) => r.category === key),
  );
}

/** Whether a catalogue kind is only ever written to: a destination's connection. */
export const writesOnly = (connector: { direction: string } | undefined) =>
  connector?.direction === 'sink';

export function sourceOptions(connectors: Connector[], connected: Set<string>) {
  return connectors
    .filter((c) => !writesOnly(c))
    .map((c) => ({
      kind: c.kind,
      name: c.name,
      description: c.description,
      credential: c.credential,
      category: categoryLabel(c.category),
      connected: connected.has(c.kind),
    }));
}
