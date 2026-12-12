/**
 * A transaction is one pg client, which serves one query at a time. pg 8
 * queues a second query and warns once the queue is two deep; pg 9 refuses
 * concurrency. The warning guard catches only a third query in flight, so
 * this test records every query sent to a busy client by usage reads and
 * organisation filter compilation.
 */
import pg from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { organisationPredicate } from '../src/organisation-filter.js';
import { segmentPredicate } from '../src/segment-filter.js';
import { getUsage } from '../src/usage.js';

let t: TestDatabase;
let ws: string;

beforeAll(async () => {
  if (databaseUrl() === null) return;
  t = await freshDatabase();
  ws = await seedWorkspace(t.system);
});
afterAll(async () => {
  await t?.close();
});

async function busyWhile(fn: () => Promise<unknown>): Promise<string[]> {
  type Internals = { activeQuery?: unknown; _activeQuery?: unknown; _queryQueue?: unknown[] };
  const busy: string[] = [];
  const query = pg.Client.prototype.query;
  const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const self = this as unknown as Internals;
    if (self._activeQuery || (self._queryQueue?.length ?? 0) > 0) {
      const text = args[0] as { text?: unknown } | string;
      busy.push(String(typeof text === 'string' ? text : text?.text).slice(0, 80));
    }
    return (query as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof query);
  try {
    await fn();
  } finally {
    spy.mockRestore();
  }
  return busy;
}

const KEYS = ['domain:acme.io', 'github:acme', 'domain:example.org'];

it.skipIf(databaseUrl() === null)('getUsage reads its two months one query at a time', async () => {
  const busy = await busyWhile(() => t.db.tenant(ws, (tx) => getUsage(tx, 'polar')));
  expect(busy).toEqual([]);
});

it.skipIf(databaseUrl() === null)(
  'the organisation filter resolves keys and branches one query at a time',
  async () => {
    const busy = await busyWhile(() =>
      t.db.tenant(ws, (tx) =>
        organisationPredicate(tx, {
          all: [
            { field: 'organisation.key', op: 'any_of', value: KEYS },
            {
              any: [
                { field: 'organisation.key', op: 'none_of', value: KEYS },
                { field: 'organisation.key', op: 'any_of', value: KEYS.slice(1) },
              ],
            },
          ],
        }),
      ),
    );
    expect(busy).toEqual([]);
  },
);

it.skipIf(databaseUrl() === null)(
  'the segment filter resolves organisation keys one query at a time',
  async () => {
    const busy = await busyWhile(() =>
      t.db.tenant(ws, (tx) =>
        segmentPredicate(tx, {
          filter: { field: 'organisation.key', op: 'any_of', value: KEYS },
        }),
      ),
    );
    expect(busy).toEqual([]);
  },
);
