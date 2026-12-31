/**
 * Every number Datum shows, compared with one worked out separately.
 *
 * Each seed builds a small community full of awkward cases, works out the
 * answers in plain code from its bare rows (`numbers/facts.ts`), and asks
 * Datum the same questions through its tools. A difference names the question,
 * the expected answer and Datum's.
 *
 * For a longer search over new communities: NUMBERS_SEEDS=1000-1050.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { seededRandom } from '../../db/test/interleave.js';
import { awkwardCommunity } from './numbers/community.js';
import { askDatum, Comparison, dayOf, readFacts } from './numbers/facts.js';
import { checkActivity, checkMembers, checkOrganisations, checkThreads } from './numbers/lists.js';
import { checkDigest, checkHome, checkMetrics } from './numbers/reports.js';
import { checkSegments } from './numbers/segments.js';

const range = process.env.NUMBERS_SEEDS?.split('-').map(Number);
const [from = 4, to = from] = range ?? [];
const SEEDS = Array.from({ length: to - from + 1 }, (_, n) => from + n);
const samples = range ? { activity: 40, segments: 150 } : { activity: 12, segments: 30 };

async function compare(t: TestDatabase, ws: string, seed: number): Promise<Comparison> {
  const ask = askDatum(t, ws);
  const facts = await readFacts(t, ws);
  const { rows } = await t.superuser.query<{
    id: string;
    kind: string;
    config: { teamId?: string; org?: string };
  }>('select id, kind, config from connections where workspace_id = $1', [ws]);
  // GitHub's thread names are unique everywhere, Slack's within one workspace.
  const places = new Map(
    rows.map((row) => [row.id, row.kind === 'github' ? 'github' : (row.config.teamId ?? row.id)]),
  );
  const c = new Comparison();
  // Two connections read one Slack workspace, and two read one GitHub organisation.
  const events = facts.stored.map((a) => {
    const config = rows.find((row) => row.id === a.connection)?.config;
    return `${config?.teamId ?? config?.org ?? a.connection} ${a.externalId}`;
  });
  c.same('activity stored once', new Set(events).size, events.length);
  await Promise.all([
    checkHome(c, ask, facts),
    checkDigest(c, ask, facts),
    checkMetrics(c, ask, facts),
    checkMembers(c, ask, facts),
    checkThreads(c, ask, facts),
    checkOrganisations(c, ask, facts),
    checkActivity(c, ask, facts, seededRandom(seed), { samples: samples.activity, places }),
    checkSegments(c, ask, facts, seededRandom(seed + 1), samples.segments),
  ]);
  return c;
}

describe.skipIf(databaseUrl() === null)('numbers worked out twice', () => {
  let t: TestDatabase | undefined;
  afterEach(async () => {
    await t?.close();
    t = undefined;
  });

  it.each(SEEDS)('agree for community %i', async (seed) => {
    const fresh = await freshDatabase();
    t = fresh;
    const ws = await awkwardCommunity(fresh, seed, (id) => askDatum(fresh, id));
    const started = dayOf(Date.now() * 1000);
    let c = await compare(fresh, ws, seed);
    // Midnight UTC during the checks moves every "today": ask again after it.
    if (c.differences.length > 0 && dayOf(Date.now() * 1000) !== started)
      c = await compare(fresh, ws, seed);
    expect(c.differences).toEqual([]);
    expect(c.checks).toBeGreaterThan(400);
  });
});
