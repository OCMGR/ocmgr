/**
 * Calls every read-only tool on a workspace from `tool-sweep-fixture.ts`, and
 * says which parts of the answers moved. The tests that use it change something
 * in between that must not show, or show only where they say.
 */
import { expect } from 'vitest';
import { publicError } from '../src/public-error.js';
import { TOOLS_BY_NAME } from '../src/tools/index.js';
import { type Ids, sweep, type sweepTools } from './tool-sweep-fixture.js';

export type Read = readonly [name: string, args: Record<string, unknown>];

// The privacy fixture also exercises missing ids and features unavailable to this caller.
export const SHARED_REFUSALS: Record<string, string> = {
  list_gateway_actions: 'NOT_FOUND',
  get_gateway_request: 'NOT_FOUND',
  get_workflow_run: 'NOT_FOUND',
  get_outcome_report: 'NOT_FOUND',
  get_attention_item: 'NOT_FOUND',
  get_delivery_attempt: 'NOT_FOUND',
  get_organisation_set: 'NOT_FOUND',
  inspect_migration: 'NOT_FOUND',
  list_run_link_addresses: 'FORBIDDEN',
  get_attention_preferences: 'FORBIDDEN',
  get_db_statements: 'FORBIDDEN',
  list_discovered_targets: 'USAGE', // The GitHub connection has no credentials.
  get_destination: 'CONFIG',
  get_scim_connection: 'CONFIG',
  list_sso_domains: 'CONFIG',
  get_sso_provider: 'CONFIG',
  test_sso_provider: 'CONFIG',
  list_enterprise_clients: 'CONFIG',
  list_trusted_issuers: 'CONFIG',
};

export const REFUSALS: Record<string, string> = {
  ...SHARED_REFUSALS,
  get_community_action: 'NOT_FOUND',
  get_inbound_event: 'NOT_FOUND',
  get_routing_rule: 'NOT_FOUND',
  get_sink: 'NOT_FOUND',
  get_migration_report: 'NOT_FOUND',
  get_migration_status: 'NOT_FOUND',
  list_migration_records: 'NOT_FOUND',
  check_link_slug: 'CONFIG',
  explain_attribution: 'CONFIG',
  get_attribution_report: 'CONFIG',
  get_tracked_link: 'CONFIG',
  get_tracked_link_qr: 'CONFIG',
  list_conversion_attributions: 'CONFIG',
  list_link_clicks: 'CONFIG',
  list_member_link_clicks: 'CONFIG',
  list_tracked_links: 'CONFIG',
};

/** A stored export as data, and source lists without the rows they mark as internal. */
export function readable(value: unknown, addedConnections?: ReadonlySet<string>): unknown {
  return JSON.parse(JSON.stringify(value), (key, entry: unknown) => {
    // How large an answer was and how long it took are not about the member.
    if (key === 'bytes' || key === 'duration_ms') return undefined;
    if (key === 'content' && typeof entry === 'string' && entry.startsWith('{'))
      return JSON.parse(entry);
    if (key === 'connections' && Array.isArray(entry)) {
      // Ops includes internal connections. Only the three just created may be new.
      if (addedConnections)
        return entry.filter((row: { id: string }) => !addedConnections.has(row.id));
      return entry.filter((row: { internal?: boolean }) => row.internal !== true);
    }
    return entry;
  });
}

export function changes(before: unknown, after: unknown, path = '', out = new Set<string>()) {
  if (JSON.stringify(before) === JSON.stringify(after)) return out;
  if (before && after && typeof before === 'object' && typeof after === 'object') {
    const [a, b] = [before, after] as Record<string, unknown>[];
    for (const key of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]))
      changes(a?.[key], b?.[key], `${path}.${Array.isArray(before) ? '*' : key}`, out);
  } else out.add(path);
  return out;
}

/** Every read-only tool, with more of a member than the sweep's own arguments ask for. */
export function readsOf(ids: Ids): Read[] {
  return [
    ...Object.entries(sweep(ids)).filter(
      (entry): entry is [string, Record<string, unknown>] =>
        !('skip' in entry[1]) && TOOLS_BY_NAME.get(entry[0])?.annotations.readOnlyHint === true,
    ),
    ['get_member', { id: ids.member, fields: ['emails', 'urls', 'profile', 'provenance'] }],
    ['export_members', { format: 'json' }],
    ['search_members', { filters: { source: 'generic' } }],
  ];
}

/** One answer, or the message of the refusal that the fixture is known to give. */
export async function readOne(
  call: ReturnType<typeof sweepTools>['call'],
  ws: string,
  [name, args]: Read,
  refusals: Readonly<Record<string, string>> = REFUSALS,
): Promise<unknown> {
  const refusal = refusals[name];
  let result: unknown;
  try {
    result = await call(ws, name, args, false);
  } catch (error) {
    const { code, message } = publicError(error);
    expect(code, `${name}: ${message}`).toBe(refusal);
    return message;
  }
  expect(refusal, name).toBeUndefined();
  // These reads return the stored failure of the delivery or run as data.
  if (['get_inbound_event', 'get_migration_report', 'get_migration_status'].includes(name)) {
    expect(result, name).toMatchObject({ id: args.id });
    TOOLS_BY_NAME.get(name)?.output.parse(result);
  } else expect(result, name).not.toHaveProperty('error');
  // Explore returns each nested read's error as data.
  if (name === 'explore') {
    for (const read of (result as { value: unknown[] }).value)
      expect(read, name).not.toHaveProperty('error');
  }
  return result;
}
