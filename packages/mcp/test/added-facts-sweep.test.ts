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
import { changes, readable, readOne, readsOf } from './sweep-reads.js';
import { sweepTools } from './tool-sweep-fixture.js';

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
    const reads = readsOf(ids);
    const addedConnections = new Set<string>();
    const readAll = async () => {
      const results: unknown[] = [];
      for (const read of reads) {
        const added = read[0] === 'get_ops_status' ? addedConnections : undefined;
        results.push(readable(await readOne(call, ws, read), added));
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
