/**
 * Facts somebody adds to a member are stored on identity rows of their own
 * (`packages/engine/src/carriers.ts`), which are not accounts the person holds.
 * Every read is called before and after such facts are added, and may change
 * only where the facts themselves belong: a count or a list of accounts or
 * sources that moves has read the rows without the shared account rule.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addIdentityFragment, loadMemberCard, recomputeProfiles } from '@ocmgr/engine';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { publicError } from '../src/public-error.js';
import { TOOLS_BY_NAME } from '../src/tools/index.js';
import { sweep, sweepTools } from './tool-sweep-fixture.js';

/** What adding a job title may change, by tool. Anything below a path is allowed with it. */
const EXPECTED: Record<string, readonly string[]> = {
  explore: ['.stats'],
  export_activity: ['.content.events.*.actorTitle'],
  export_members: ['.content.members.*.attrs.title'],
  get_member: ['.profile.title', '.provenance'],
  get_ops_status: ['.events'],
  get_organisation: ['.people.*.title'],
  list_activity: ['.events.*.actorTitle'],
  list_audit: ['.events', '.total'],
  list_events: ['.events'],
  workspace_stats: [
    '.identities.provenance',
    '.identities.total',
    '.observations',
    '.pulse.recentEvents.*.actorTitle',
  ],
};

// The privacy fixture also exercises missing ids and features unavailable to this caller.
const REFUSALS: Record<string, string> = {
  list_gateway_actions: 'NOT_FOUND',
  get_gateway_request: 'NOT_FOUND',
  get_workflow_run: 'NOT_FOUND',
  get_outcome_report: 'NOT_FOUND',
  get_community_action: 'NOT_FOUND',
  get_attention_item: 'NOT_FOUND',
  get_delivery_attempt: 'NOT_FOUND',
  get_inbound_event: 'NOT_FOUND',
  get_organisation_set: 'NOT_FOUND',
  get_routing_rule: 'NOT_FOUND',
  get_sink: 'NOT_FOUND',
  get_migration_report: 'NOT_FOUND',
  get_migration_status: 'NOT_FOUND',
  inspect_migration: 'NOT_FOUND',
  list_migration_records: 'NOT_FOUND',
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
function readable(value: unknown, addedConnections?: ReadonlySet<string>): unknown {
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

function changes(before: unknown, after: unknown, path = '', out = new Set<string>()) {
  if (JSON.stringify(before) === JSON.stringify(after)) return out;
  if (before && after && typeof before === 'object' && typeof after === 'object') {
    const [a, b] = [before, after] as Record<string, unknown>[];
    for (const key of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]))
      changes(a?.[key], b?.[key], `${path}.${Array.isArray(before) ? '*' : key}`, out);
  } else out.add(path);
  return out;
}

describe.skipIf(databaseUrl() === null)('facts added to a member', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_LINKS', 'off');
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await t?.close();
  });

  it('change no count or list of accounts or sources, on any read', async () => {
    const { call, fixture } = sweepTools(t, mkdtempSync(join(tmpdir(), 'ocmgr-facts-')));
    const { ws, ids } = await fixture('standard');
    await t.db.tenant(ws, (tx) => recomputeProfiles(tx, [ids.member, ids.other]));
    const reads = Object.entries(sweep(ids)).filter(
      ([name, args]) => !('skip' in args) && TOOLS_BY_NAME.get(name)?.annotations.readOnlyHint,
    );
    reads.push(
      ['get_member', { id: ids.member, fields: ['emails', 'urls', 'profile', 'provenance'] }],
      ['export_members', { format: 'json' }],
      ['search_members', { filters: { source: 'generic' } }],
    );
    const addedConnections = new Set<string>();
    const readAll = async () => {
      const results: unknown[] = [];
      for (const [name, args] of reads) {
        const refusal = REFUSALS[name];
        let result: unknown;
        try {
          result = await call(ws, name, args, false);
        } catch (error) {
          const { code, message } = publicError(error);
          expect(code, `${name}: ${message}`).toBe(refusal);
          results.push(message);
          continue;
        }
        expect(refusal, name).toBeUndefined();
        expect(result, name).not.toHaveProperty('error');
        // Explore returns each nested read's error as data.
        if (name === 'explore') {
          for (const read of (result as { value: unknown[] }).value)
            expect(read, name).not.toHaveProperty('error');
        }
        results.push(readable(result, name === 'get_ops_status' ? addedConnections : undefined));
      }
      // Only these filters explicitly ask for facts. Generic must still select accounts.
      for (const source of ['self', 'enrichment']) {
        const members = addedConnections.size
          ? [{ memberId: ids.member, sources: ['github'], identityCount: 1 }]
          : [];
        expect(
          await call(ws, 'search_members', { filters: { source } }, false),
          source,
        ).toMatchObject({ members, total: members.length });
      }
      const card = await t.db.tenant(ws, (tx) => loadMemberCard(tx, ids.member));
      return { results, card };
    };
    await readAll();
    const first = await readAll();
    const before = await readAll();
    await t.db.tenant(ws, async (tx) => {
      for (const source of ['manual', 'api:clay', 'enrichment:pdl']) {
        const fact = await addIdentityFragment(tx, {
          memberId: ids.member,
          source,
          field: 'title',
          value: 'Organizer',
        });
        addedConnections.add(fact.connectionId);
      }
    });
    const after = await readAll();

    const unexpected = reads.flatMap(([name], n) => {
      // Clocks and generated ids move between two reads of the same data too.
      const moving = changes(first.results[n], before.results[n]);
      return [...changes(before.results[n], after.results[n])]
        .filter((path) => !moving.has(path))
        .filter((path) => !EXPECTED[name]?.some((p) => path === p || path.startsWith(`${p}.`)))
        .map((path) => `${name}${path}`);
    });
    expect(unexpected).toEqual([]);
    // The title is the proof that the facts arrived.
    expect(after.card).toEqual({
      ...before.card,
      member: { ...before.card.member, title: 'Organizer' },
    });
    expect(before.results.filter((result) => typeof result === 'object').length).toBeGreaterThan(
      60,
    );
  });
});
