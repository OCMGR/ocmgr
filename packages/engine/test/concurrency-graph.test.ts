/**
 * Imports, matching, merges, undos, labels and erasure started together, in
 * orders a seed decides (packages/db/test/interleave.ts), with a worker or a
 * request stopped partway in some of them.
 *
 * The seeds below run on every check. For a longer search:
 *
 *   CONCURRENCY_SEEDS=1000-1400 pnpm exec vitest run --root packages/engine \
 *     --project '*integration*' test/concurrency-graph.test.ts
 *
 * and add a seed that finds something to `SEEDS`, with what it found.
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { Interleaver, seededRandom } from '../../db/test/interleave.js';
import { KINDS, type Kind, LINK_KINDS, World } from './concurrency-world.js';

// Match "hand pick remove" before "hand pick".
const byLength = [...KINDS].sort((a, b) => b.length - a.length);
const range = process.env.CONCURRENCY_SEEDS?.split('-').map(Number);
const SEEDS =
  range === undefined
    ? Array.from({ length: Math.floor(KINDS.length / 2) }, (_, n) => n + 1)
    : Array.from(
        { length: (range[1] ?? (range[0] as number)) - (range[0] as number) + 1 },
        (_, n) => (range[0] as number) + n,
      );
/** Stop starting seeds after this long, for a search with a time limit. */
const LIMIT_MS = Number(process.env.CONCURRENCY_SECONDS ?? 600) * 1000;

describe.skipIf(databaseUrl() === null)('graph operations in every order', () => {
  let t: TestDatabase;
  let i: Interleaver;
  const open = async () => {
    t = await freshDatabase();
    i = new Interleaver(t.url, t.superuser);
    await World.watch(t);
  };
  const shut = async () => {
    await i?.close();
    await t?.close();
  };
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `orders:${randomBytes(32).toString('base64')}`);
    // Sign-ups are credited, and who made them looked at again, only while links are on.
    vi.stubEnv('OCMGR_LINKS', 'on');
    vi.stubEnv('OCMGR_WORKFLOWS', 'on');
    await open();
  });
  afterAll(async () => {
    await shut();
    vi.unstubAllEnvs();
  });

  it('keeps every rule', async () => {
    const started = Date.now();
    const failures: unknown[] = [];
    let ran = 0;
    /** How often each operation ended how, so a search that refuses everything shows. */
    const ended = new Map<string, number>();
    const spent = () => Date.now() - started > LIMIT_MS;
    /** One world. A `sure` one starts each burst with that operation and stops none. */
    const play = async (seed: number, sure?: Kind) => {
      if (ran > 0 && ran % 40 === 0) {
        await shut();
        await open();
      }
      ran += 1;
      const random = seededRandom(seed);
      // An import from Common Room tells nobody, so nothing here listens to it.
      const migration =
        process.env.CONCURRENCY_MIGRATION || sure === 'migrate' ? true : seed % 7 === 5;
      const forceSets =
        sure === 'organisation set' || process.env.CONCURRENCY_OFTEN === 'organisation set';
      const listeners = {
        labels:
          process.env.CONCURRENCY_LABELS || sure === 'merge' || sure === 'hand pick remove'
            ? true
            : seed % 5 === 3,
        sets: seed % 4 === 0 || forceSets,
        attention:
          seed % 10 === 0 || sure === 'attention' || process.env.CONCURRENCY_OFTEN === 'attention',
        // Every third seed also writes a customer's warehouse.
        warehouse: process.env.CONCURRENCY_WAREHOUSE ? true : seed % 3 === 0,
        // And every third another one their product analytics.
        analytics: process.env.CONCURRENCY_ANALYTICS ? true : seed % 3 === 1,
        slack: process.env.CONCURRENCY_SLACK ? true : seed % 4 === 1,
        routine: process.env.CONCURRENCY_ROUTINE ? true : seed % 4 === 2,
        // The rest write their CRM.
        crm: process.env.CONCURRENCY_CRM ? true : seed % 3 === 2,
        links:
          process.env.CONCURRENCY_LINKS || (sure && LINK_KINDS.includes(sure))
            ? true
            : seed % 4 >= 2,
        outcomes: process.env.CONCURRENCY_OUTCOMES || sure === 'outcome' ? true : seed % 4 < 2,
        enrichment:
          process.env.CONCURRENCY_ENRICH || sure === 'enrich' ? true : (seed % 4) % 2 === 1,
      };
      const world = await World.create(
        t,
        i,
        random,
        `s${seed}`,
        migration && !(sure && sure !== 'migrate') ? { migration, sets: forceSets } : listeners,
      );
      const bursts = 2 + Math.floor(random() * 2);
      const traces: string[][] = [];
      for (let burst = 0; burst < bursts; burst++) {
        const turn = sure ? KINDS.indexOf(sure) : (seed - 1) * 2 + burst;
        const ops = await world.ops(2 + Math.floor(random() * 3), turn);
        world.log.push(`-- together: ${ops.map((op) => op.name).join(' | ')}`);
        const { results, trace, crashed } = await i.run(
          ops.map((op) => op.run),
          {
            seed: seed * 31 + burst,
            ...(random() < 0.35 && !sure
              ? {
                  crash: {
                    op: Math.floor(random() * ops.length),
                    statement: Math.floor(random() ** 2 * 120),
                    when: random() < 0.5 ? 'before' : 'after',
                  },
                }
              : {}),
          },
        );
        traces.push(trace);
        world.note(ops, results, crashed);
        if (random() < 0.5) {
          world.log.push('-- settle');
          await world.settle();
        }
      }
      await world.settle();
      for (const line of world.log) {
        const kind = byLength.find((name) => line.startsWith(name));
        const how = / (\w+)( \w*Error: .*)?$/.exec(line)?.[1];
        if (kind) ended.set(`${kind}: ${how}`, (ended.get(`${kind}: ${how}`) ?? 0) + 1);
      }
      await world.check();
      for (const line of world.log.filter((line) =>
        /^(credited by|outcome of|enrichment|migration) /.test(line),
      )) {
        const [what, n] = line.split(': ') as [string, string];
        ended.set(what, (ended.get(what) ?? 0) + Number(n));
      }
      if (world.problems.length) {
        const failure = { seed, sure, problems: world.problems.slice(0, 6), log: world.log };
        failures.push(failure);
        if (process.env.CONCURRENCY_OUT)
          appendFileSync(
            process.env.CONCURRENCY_OUT,
            `${JSON.stringify({ ...failure, traces })}\n`,
          );
      }
    };
    for (const seed of SEEDS) {
      if (spent()) break;
      await play(seed, process.env.CONCURRENCY_SURE as Kind | undefined);
    }
    // The short run is no use for an operation that it never gets to work, and
    // which ones a stop or a refusal hits moves with every statement added.
    const missing = () => KINDS.filter((kind) => !ended.has(`${kind}: done`));
    if (range === undefined)
      for (let again = 0; again < 5; again++)
        for (const kind of missing())
          if (!spent()) await play(1000 + again * KINDS.length + KINDS.indexOf(kind), kind);
    if (range)
      process.stderr.write(
        `${ran} seeds, ${failures.length} with problems\n${[...ended]
          .sort()
          .map(([k, n]) => `  ${k} ${n}\n`)
          .join('')}`,
      );
    expect(failures).toEqual([]);
    if (range === undefined) expect(missing()).toEqual([]);
  }, 900_000);
});
