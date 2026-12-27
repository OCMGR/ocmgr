import { z } from 'zod';
import { stripTrailingCharacters } from './normalise/suffix.js';

/** Registry metadata lives in the contract so ingest need not load connector implementations. */
export const ConnectorIdScope = z.enum(['global', 'instance']);
export type ConnectorIdScope = z.infer<typeof ConnectorIdScope>;
export const CONNECTOR_ID_SCOPES = {
  github: 'global',
  slack: 'global',
  teams: 'instance',
  tightknit: 'instance',
  'slack-workflows': 'instance',
  'slack-export': 'global',
  discord: 'global',
  stackoverflow: 'global',
  dev: 'global',
  meetup: 'global',
  luma: 'global',
  // One connection reads one subreddit; its ids are Reddit usernames, which
  // name the same person in every subreddit (`author:<name>`).
  'piece:reddit': 'global',
  // A commenter's YouTube channel id names the same channel everywhere.
  'piece:youtube': 'global',
  discourse: 'instance',
  vanilla: 'instance',
  flarum: 'instance',
  verint: 'instance',
  bettermode: 'instance',
  circle: 'instance',
  'gainsight-cc': 'instance',
  gradual: 'instance',
  bevy: 'instance',
  csv: 'instance',
  generic: 'instance',
  commonroom: 'instance',
  enrichment: 'instance',
  bigquery: 'instance',
  amplitude: 'instance',
  segment: 'instance',
  mixpanel: 'instance',
  'posthog-analytics': 'instance',
} as const satisfies Record<string, ConnectorIdScope>;

/** Other catalogue pieces and synthetic fixtures always have connection-local ids. */
export function connectorIdScope(kind: string): ConnectorIdScope | undefined {
  const declared = CONNECTOR_ID_SCOPES[kind as keyof typeof CONNECTOR_ID_SCOPES];
  if (declared) return declared;
  if (kind.startsWith('piece:') || kind.startsWith('fixture-')) return 'instance';
  return undefined;
}

/** The stored selector names the connector; legacy rows without one name their source kind. */
function selectorOf(connection: { kind: string; config: Record<string, unknown> }): string {
  const selector = connection.config.connector;
  return typeof selector === 'string' ? selector : connection.kind;
}

/** Unknown/legacy compatibility selectors cannot establish global identity. */
export function connectionIdScope(connection: {
  kind: string;
  config: Record<string, unknown>;
}): ConnectorIdScope {
  return connectorIdScope(selectorOf(connection)) ?? 'instance';
}

/**
 * The namespace a global id lives in: every connection whose namespace is the
 * same shares one tombstone. For a native kind it is the source kind the
 * connector writes (the Slack Web API and a Slack export are both `slack`).
 * `piece:reddit` writes source kind `generic`, which every other mapping and
 * generic push shares, so its namespace is the piece kind instead. `null` for
 * an instance kind: its namespace is the connection itself.
 */
export function connectionIdNamespace(connection: {
  kind: string;
  config: Record<string, unknown>;
}): string | null {
  const selector = selectorOf(connection);
  if (connectorIdScope(selector) !== 'global') return null;
  return selector === 'slack-export' ? 'slack' : selector;
}

/** Every stored selector that resolves to `namespace`, legacy source-kind rows included. */
export function idNamespaceSelectors(namespace: string): string[] {
  return Object.entries(CONNECTOR_ID_SCOPES)
    .filter(
      ([kind, scope]) =>
        scope === 'global' &&
        connectionIdNamespace({ kind, config: { connector: kind } }) === namespace,
    )
    .map(([kind]) => kind);
}

/**
 * For an instance kind, the config keys that name *which* provider instance a
 * connection reads — a forum's base URL, a Circle community, a Bettermode
 * network. Two connections of one kind whose values agree read the same
 * people under the same ids, so an erasure tombstone on one holds on the
 * other (ADR 0016). Each key is also one of that connector's
 * `identityScopeKeys`, which is what stops a connection being repointed after
 * the fact; `test/connector-id-scope.test.ts` keeps the two in step. Kinds
 * absent here (CSV, generic push, Common Room, catalogue pieces) have no
 * instance identity in their config, and their namespace stays the connection.
 */
export const CONNECTOR_INSTANCE_KEYS = {
  teams: ['tenantId', 'teamId'],
  tightknit: ['communityName'],
  'slack-workflows': ['teamId', 'appId', 'workflowId'],
  discourse: ['baseUrl'],
  vanilla: ['baseUrl'],
  flarum: ['baseUrl'],
  verint: ['baseUrl'],
  gradual: ['baseUrl'],
  bevy: ['baseUrl'],
  'gainsight-cc': ['baseUrl', 'region'],
  bettermode: ['networkId', 'region'],
  circle: ['communityId'],
} as const satisfies Partial<Record<keyof typeof CONNECTOR_ID_SCOPES, readonly string[]>>;

/**
 * The instance an instance-scoped connection reads, as its selector and the
 * canonical values of its instance keys (`canonicalInstanceValue`), or `null`
 * when the kind has none or a value is missing — in which case the connection
 * is its own namespace. Canonical values are never stored; they are
 * computed at comparison time.
 */
export function connectionInstance(connection: { kind: string; config: Record<string, unknown> }): {
  selector: string;
  values: Record<string, string>;
} | null {
  const selector = selectorOf(connection);
  const keys = instanceKeysOf(selector);
  if (keys.length === 0) return null;
  const values: Record<string, string> = {};
  for (const key of keys) {
    const value = connection.config[key];
    if (typeof value !== 'string' || value.trim() === '') return null;
    values[key] = instanceKeyValue(selector, key, value);
  }
  return { selector, values };
}

/**
 * Whether two `connectionInstance` results read the same instance for the
 * erasure scope: the same selector and every key equal under
 * `canonicalInstanceValue`, the comparison `updateConnection` uses too
 * (ADR 0016). Lower-casing paths or dropping queries would make tombstones
 * apply across distinct forums.
 */
export function sameConnectionInstance(
  a: { selector: string; values: Record<string, string> },
  b: { selector: string; values: Record<string, string> },
): boolean {
  if (a.selector !== b.selector) return false;
  return Object.keys(a.values).every((key) => a.values[key] === b.values[key]);
}

/** The instance keys a selector declares; empty when it has none. */
export function instanceKeysOf(selector: string): readonly string[] {
  return (
    (CONNECTOR_INSTANCE_KEYS[selector as keyof typeof CONNECTOR_INSTANCE_KEYS] as
      | readonly string[]
      | undefined) ?? []
  );
}

/**
 * How two spellings of one instance value compare — the **one** function the
 * erasure scope (`erasedSourceIdentities`) and `updateConnection`'s refusal to
 * repoint a connection both use. An http(s) URL is reduced to
 * its host, path and query: the scheme dropped, a leading `www.` dropped, the
 * host lower-cased, a default port (80, 443) dropped, trailing slashes on the
 * path dropped and the fragment dropped, so `http://www.Forum.example:80/` and
 * `https://forum.example` are one forum. The path keeps its case, because URL
 * paths are case-sensitive and two sub-path forums may differ only in case,
 * and a non-empty query is kept, because it can name the instance (Vanilla's
 * `index.php?p=/` form). Any other value (a Circle community id,
 * a region) is trimmed and lower-cased. A second *hostname* for the same forum
 * is not recognised: an alias is a different instance here, and ADR 0016 says
 * so.
 */
export function canonicalInstanceValue(value: string): string {
  const trimmed = value.trim();
  const url = httpUrl(trimmed);
  if (url) return `${hostPort(url)}${stripTrailingCharacters(url.pathname, '/')}${url.search}`;
  return stripTrailingCharacters(trimmed.toLowerCase(), '/');
}

function httpUrl(value: string): URL | null {
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    return new URL(value);
  } catch {
    // Not a URL after all: the caller falls through to the plain comparison.
    return null;
  }
}

/** Bettermode uses the exact GraphQL network ID in its token request and every account key. */
function instanceKeyValue(selector: string, key: string, value: string): string {
  return selector === 'bettermode' && key === 'networkId' ? value : canonicalInstanceValue(value);
}

function hostPort(url: URL): string {
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const port = url.port === '' || url.port === '80' || url.port === '443' ? '' : `:${url.port}`;
  return `${host}${port}`;
}

/**
 * Whether changing an instance value from `before` to `after` moves an https
 * URL to plain http. `updateConnection` refuses it on an existing connection
 * even when the two name the same instance: a credentialed connection that
 * was reading over TLS should not quietly stop. Creation may
 * still name an http URL.
 */
export function isSchemeDowngrade(before: unknown, after: unknown): boolean {
  return (
    typeof before === 'string' &&
    typeof after === 'string' &&
    /^https:\/\//i.test(before.trim()) &&
    /^http:\/\//i.test(after.trim())
  );
}

/**
 * Whether `before` and `after` name the same instance for `key` of
 * `selector`. Keys that are not instance keys keep exact comparison: this
 * widens nothing but the spellings `canonicalInstanceValue` already treats as
 * one instance.
 */
export function sameInstanceValue(
  selector: string,
  key: string,
  before: unknown,
  after: unknown,
): boolean {
  if (
    instanceKeysOf(selector).includes(key) &&
    typeof before === 'string' &&
    typeof after === 'string'
  )
    return instanceKeyValue(selector, key, before) === instanceKeyValue(selector, key, after);
  return JSON.stringify(before) === JSON.stringify(after);
}
