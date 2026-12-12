/**
 * The guard catches the second query in flight on one client, not only the
 * third. pg 8.23 warns only when a query is sent with another already queued
 * behind the active one, so `Promise.all` of two queries on a transaction
 * would pass a warning-only guard.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from './harness.js';
import { takePgConcurrentQueryWarnings } from './pg-concurrency-guard.js';

describe.skipIf(databaseUrl() === null)('pg concurrency guard', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('records two queries in flight on one client', async () => {
    takePgConcurrentQueryWarnings();
    const client = await t.superuser.connect();
    try {
      await Promise.all([client.query('select 1'), client.query('select 2')]);
    } finally {
      client.release();
    }
    const seen = takePgConcurrentQueryWarnings();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('select 2');
  });

  it('records nothing for queries sent one at a time', async () => {
    takePgConcurrentQueryWarnings();
    const client = await t.superuser.connect();
    try {
      await client.query('select 1');
      await client.query('select 2');
    } finally {
      client.release();
    }
    // Two clients at once are two connections, not one busy one.
    await Promise.all([t.superuser.query('select 3'), t.superuser.query('select 4')]);
    expect(takePgConcurrentQueryWarnings()).toEqual([]);
  });
});
