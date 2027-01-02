/**
 * Every connection reads times correctly whatever the server is set to. A
 * plain node-postgres connection answers null for a time that is not written
 * as ISO, which the first test keeps true: it is the reason for the rest.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseClient, databasePool } from '../src/connection.js';
import { databaseUrl, freshDatabase, type TestDatabase, UNUSUAL_SETTINGS } from './harness.js';

const READ = `select timestamptz '2027-02-01T22:30:00Z' as at,
  date_trunc('day', timestamptz '2027-02-01T22:30:00Z') as day,
  (timestamptz '2027-02-01T22:30:00Z')::text as written,
  current_setting('application_name') as name`;
const RIGHT = {
  at: new Date('2027-02-01T22:30:00Z'),
  day: new Date('2027-02-01T00:00:00Z'),
  written: '2027-02-01 22:30:00+00',
  name: 'dates',
};

describe.skipIf(databaseUrl() === null)('a server that writes dates its own way', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase({ settings: UNUSUAL_SETTINGS });
  });
  afterAll(async () => {
    await t?.close();
  });

  it('is misread by a plain connection', async () => {
    const plain = new pg.Client({ connectionString: t.url });
    await plain.connect();
    try {
      const { rows } = await plain.query(READ);
      expect(rows[0]).toMatchObject({ at: null, written: '02/02/2027 04:15:00 +0545' });
    } finally {
      await plain.end();
    }
  });

  it('is read correctly by our pools and clients, which keep their own options', async () => {
    const config = { connectionString: t.url, application_name: 'dates' };
    const pool = databasePool(config);
    const client = databaseClient(config);
    try {
      await client.connect();
      expect((await pool.query(READ)).rows).toEqual([RIGHT]);
      expect((await client.query(READ)).rows).toEqual([RIGHT]);
    } finally {
      await client.end();
      await pool.end();
    }
  });

  it('is read correctly when the login role carries the setting', async () => {
    await t.superuser.query(
      `alter role ocmgr_migrator in database ${t.name} set DateStyle to 'German'`,
    );
    const pool = databasePool({ connectionString: t.url, application_name: 'dates' });
    try {
      expect((await pool.query(READ)).rows).toEqual([RIGHT]);
    } finally {
      await pool.end();
      await t.superuser.query(`alter role ocmgr_migrator in database ${t.name} reset DateStyle`);
    }
  });
});
