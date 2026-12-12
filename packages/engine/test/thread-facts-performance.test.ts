/** Thread-fact pages must not pay one database round trip per conversation. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ThreadFact } from '@ocmgr/core';
import { createDb, schema, type TenantDb } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { writeThreadFacts } from '../src/thread-facts.js';
import { measurePool } from './measure-pool.js';

describe.skipIf(databaseUrl() === null)('thread fact page write cost', () => {
  let t: TestDatabase;
  let db: TenantDb;
  let measured: ReturnType<typeof measurePool>;
  let ws: string;
  let connection: string;
  const facts: ThreadFact[] = Array.from({ length: 501 }, (_, i) => ({
    threadRef: `slack:C1:${i}.000001`,
    title: `Question ${i}`,
    url: null,
    answeredAt: null,
    answerCount: 0,
    origin: 'slack',
    postedAt: '2026-09-21T12:00:00Z',
    rootExternalId: null,
    source: 'tightknit',
  }));
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    connection = await t.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));
    measured = measurePool(t.pool);
    db = createDb(measured.pool);
  });
  afterAll(async () => t?.close());

  it('batches new, changed and replayed facts and preserves last-fact-wins', async () => {
    const timings: Record<string, { ms: number; inserts: number }> = {};
    for (const mode of ['new', 'changed', 'replay'] as const) {
      measured.statements.length = 0;
      const page = mode === 'new' ? facts : facts.map((f) => ({ ...f, answerCount: 1 }));
      // This duplicate crosses the batch boundary; its last value must win.
      const first = page[0];
      if (!first) throw new Error('missing fixture');
      const last = { ...first, title: 'Last title' };
      const start = performance.now();
      const result = await db.tenant(ws, (tx) => writeThreadFacts(tx, connection, [...page, last]));
      const inserts = measured.statements.filter((s) => /insert into "thread_facts"/.test(s.text));
      timings[mode] = { ms: performance.now() - start, inserts: inserts.length };
      expect(result).toEqual({ written: mode === 'replay' ? 0 : facts.length, erasedDropped: 0 });
    }
    console.info('thread-facts-performance', JSON.stringify(timings));
    writeFileSync(join(tmpdir(), 'ocmgr-thread-facts-performance.json'), JSON.stringify(timings));
    const saved = await db.tenant(ws, (tx) => tx.select().from(schema.threadFacts));
    expect(saved).toHaveLength(facts.length);
    expect(saved.find((f) => f.threadRef === facts[0]?.threadRef)?.title).toBe('Last title');
    expect(saved.every((f) => f.answerCount === 1)).toBe(true);
    for (const timing of Object.values(timings)) expect(timing.inserts).toBe(2);
  });
});
