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
import { KINDS, World } from './concurrency-world.js';

const range = process.env.CONCURRENCY_SEEDS?.split('-').map(Number);
const SEEDS =
  range === undefined
    ? Array.from({ length: KINDS.length / 2 }, (_, n) => n + 1)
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
    for (const seed of SEEDS) {
      if (Date.now() - started > LIMIT_MS) break;
      if (ran > 0 && ran % 40 === 0) {
        await shut();
        await open();
      }
      ran += 1;
      const random = seededRandom(seed);
      const world = await World.create(t, i, random, `s${seed}`, {
        // Every third seed also writes a customer's warehouse.
        warehouse: process.env.CONCURRENCY_WAREHOUSE ? true : seed % 3 === 0,
      });
      const bursts = 2 + Math.floor(random() * 2);
      const traces: string[][] = [];
      for (let burst = 0; burst < bursts; burst++) {
        const ops = await world.ops(2 + Math.floor(random() * 3), (seed - 1) * 2 + burst);
        world.log.push(`-- together: ${ops.map((op) => op.name).join(' | ')}`);
        const { results, trace, crashed } = await i.run(
          ops.map((op) => op.run),
          {
            seed: seed * 31 + burst,
            ...(random() < 0.35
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
        const kind = KINDS.find((name) => line.startsWith(name));
        const how = / (\w+)( \w*Error: .*)?$/.exec(line)?.[1];
        if (kind) ended.set(`${kind}: ${how}`, (ended.get(`${kind}: ${how}`) ?? 0) + 1);
      }
      await world.check();
      if (world.problems.length) {
        const failure = { seed, problems: world.problems.slice(0, 6), log: world.log };
        failures.push(failure);
        if (process.env.CONCURRENCY_OUT)
          appendFileSync(
            process.env.CONCURRENCY_OUT,
            `${JSON.stringify({ ...failure, traces })}\n`,
          );
      }
    }
    if (range)
      process.stderr.write(
        `${ran} seeds, ${failures.length} with problems\n${[...ended]
          .sort()
          .map(([k, n]) => `  ${k} ${n}\n`)
          .join('')}`,
      );
    expect(failures).toEqual([]);
    // The short run is no use for an operation that it never gets to work.
    if (range === undefined)
      expect(KINDS.filter((kind) => !ended.has(`${kind}: done`))).toEqual([]);
  }, 900_000);
});
