/**
 * The credential read joins the connection to its workspace's key, in one
 * statement, so that it needs no lock. It runs before nearly every
 * connector call, so it stays two primary-key probes however many connections a
 * database holds.
 */
import { randomBytes } from 'node:crypto';
import { createDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { readCredentials, setCredentials } from '../src/credentials.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const workspaces = benchmark ? 200 : 4;
const perWorkspace = benchmark ? 50 : 4;
type Plan = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: Plan[];
};
const bind = (text: string, values: unknown[]) =>
  sql.join(
    text
      .split(/(\$\d+)/)
      .map((part) =>
        /^\$\d+$/.test(part) ? sql`${sql.param(values[Number(part.slice(1)) - 1])}` : sql.raw(part),
      ),
    sql``,
  );
const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];

beforeEach(() => {
  vi.stubEnv('OCMGR_MASTER_KEYS', `test:${randomBytes(32).toString('base64')}`);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

it.skipIf(databaseUrl() === null)(
  'reads one connection and its key through two primary keys, at a bounded cost',
  { timeout: benchmark ? 600_000 : 120_000 },
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    try {
      let target: { ws: string; id: string } | undefined;
      for (let w = 0; w < workspaces; w += 1) {
        const ws = await seedWorkspace(t.system);
        await t.db.tenant(ws, async (tx) => {
          for (let c = 0; c < perWorkspace; c += 1) {
            const id = await seedConnection(tx);
            await setCredentials(tx, id, { apiKey: `key-${c}` });
            target = { ws, id };
          }
        });
      }
      if (!target) throw new Error('no connection seeded');
      await t.superuser.query('analyze connections; analyze workspace_keys');
      const { ws, id } = target;
      measured.statements.length = 0;
      expect(await db.tenant(ws, (tx) => readCredentials(tx, id))).toEqual({
        apiKey: `key-${perWorkspace - 1}`,
      });
      const read = measured.statements.find((s) => s.text.includes('"workspace_keys"'));
      if (!read) throw new Error('the credential read did not join the key');
      // One statement: no key read apart from it, and no lock of any kind.
      expect(measured.statements.filter((s) => s.text.includes('"credentials_enc"'))).toHaveLength(
        1,
      );
      expect(measured.statements.some((s) => s.text.includes('pg_advisory'))).toBe(false);
      const plan = await db.tenant(ws, async (tx) => {
        const { rows } = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
          sql`explain (analyze, buffers, format json) ${bind(read.text, read.values)}`,
        );
        return rows[0]?.['QUERY PLAN'][0]?.Plan as Plan;
      });
      const scans = nodes(plan).filter((node) => node['Relation Name']);
      expect(scans.map((node) => node['Relation Name']).sort()).toEqual([
        'connections',
        'workspace_keys',
      ]);
      if (benchmark) {
        expect(scans.map((node) => node['Node Type'])).toEqual(
          expect.not.arrayContaining(['Seq Scan']),
        );
        expect(plan['Shared Hit Blocks'] + plan['Shared Read Blocks']).toBeLessThan(40);
      }
    } finally {
      await t.close();
    }
  },
);
