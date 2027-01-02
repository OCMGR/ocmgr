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
import { TOOLS_BY_NAME } from '../src/tools/index.js';
import { sweep, sweepTools } from './tool-sweep-fixture.js';

/** What adding a job title may change, by tool. Anything below a path is allowed with it. */
const EXPECTED: Record<string, readonly string[]> = {
  explore: ['.stats'],
  export_activity: ['.content.events.*.actorTitle'],
  export_members: ['.content.members.*.attrs.title'],
  get_member: ['.profile.title', '.provenance'],
  // The queue and the connections are the instance's own, added facts included.
  get_ops_status: ['.connections', '.events'],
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

/** A stored export as data, and source lists without the rows they mark as internal. */
function readable(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value), (key, entry: unknown) => {
    // How large an answer was and how long it took are not about the member.
    if (key === 'bytes' || key === 'duration_ms') return undefined;
    if (key === 'content' && typeof entry === 'string' && entry.startsWith('{'))
      return JSON.parse(entry);
    if (key === 'connections' && Array.isArray(entry))
      return entry.filter((row: { internal?: boolean }) => row.internal !== true);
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
      ['search_members', { source: ['self', 'enrichment', 'generic'] }],
    );
    const readAll = async () => {
      const results: unknown[] = [];
      for (const [name, args] of reads)
        results.push(
          await call(ws, name, args, false).then(readable, (error: Error) => error.message),
        );
      const card = await t.db.tenant(ws, (tx) => loadMemberCard(tx, ids.member));
      return { results, card };
    };
    await readAll();
    const first = await readAll();
    const before = await readAll();
    await t.db.tenant(ws, async (tx) => {
      for (const source of ['manual', 'api:clay', 'enrichment:pdl'])
        await addIdentityFragment(tx, {
          memberId: ids.member,
          source,
          field: 'title',
          value: 'Organizer',
        });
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
