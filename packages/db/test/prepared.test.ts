import { performance } from 'node:perf_hooks';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { estimateDisproved, setRole, withPlanRecovery } from '../src/plan-recovery.js';
import {
  nameableWithoutParameters,
  nameHotStatements,
  nameHotStatementsOnPool,
  PLAN_RECOVERY_UNNAMED,
  PREPARED_DECAY_INTERVAL,
  PREPARED_EVICTIONS_PER_MINUTE,
  PREPARED_MAX_NAMED,
  PREPARED_MAX_TRACKED,
  PREPARED_MIN_SEEN,
  preparedStatementStats,
  preparedStatementsEnabled,
  resetPreparedStatements,
  statementName,
  withoutPlanRecoveryMarker,
} from '../src/prepared.js';
import { type Tx, tolerateLostConnections } from '../src/tenant.js';
import { databaseUrl, freshDatabase, type TestDatabase } from './harness.js';

describe('which statements get a name', () => {
  beforeEach(() => resetPreparedStatements());

  it('removes only the recovery suffix when inspecting captured SQL', () => {
    for (const text of [
      'explain (format json) select workspace_id from "member_tags"',
      'select count(*)::int as n from ( select id from "members" limit $1 ) workspace_sample',
      'select bool_or(c.reltuples < 0) as never from pg_catalog.pg_class c',
      "select current_setting('enable_nestloop') as nestloop, current_setting('jit') as jit",
      "select set_config('enable_nestloop','off',true)",
    ]) {
      expect(withoutPlanRecoveryMarker(`${text} ${PLAN_RECOVERY_UNNAMED}`)).toBe(text);
      expect(withoutPlanRecoveryMarker(`${text}\n ${PLAN_RECOVERY_UNNAMED}\n `)).toBe(text);
      expect(withoutPlanRecoveryMarker(text)).toBe(text);
    }
    // Do not strip other comments, an embedded marker, or additional SQL:
    // those must still fail exact proof-shape and statement-count assertions.
    for (const text of [
      ' select 1 /* another comment */\n',
      `select '${PLAN_RECOVERY_UNNAMED}'`,
      `select 1 ${PLAN_RECOVERY_UNNAMED}; select 2`,
    ]) {
      expect(withoutPlanRecoveryMarker(text)).toBe(text);
    }
  });

  it('names a text only once it has been sent often enough, and keeps the name', () => {
    const text = 'select 1 where $1 = $1';
    for (let i = 1; i < PREPARED_MIN_SEEN; i += 1) expect(statementName(text)).toBeUndefined();
    const name = statementName(text);
    expect(name).toMatch(/^o0_[0-9a-f]{20}$/);
    expect(statementName(text)).toBe(name);
    expect(statementName('select 2 where $1 = $1')).toBeUndefined();
  });

  it('still names a text first sent after thousands of one-off texts', () => {
    const early = 'select early where $1 = $1';
    for (let i = 0; i < PREPARED_MIN_SEEN; i += 1) statementName(early);
    const earlyName = statementName(early);
    expect(earlyName).toBeDefined();
    // One text per arity, each sent once: what `in (...)` lists and multi-row
    // inserts look like to the counter.
    for (let n = 0; n < PREPARED_MAX_TRACKED + 10; n += 1) statementName(`select ${n} in ($1)`);
    const late = 'update late set a = $1 where id = $2';
    for (let i = 1; i < PREPARED_MIN_SEEN; i += 1) expect(statementName(late)).toBeUndefined();
    expect(statementName(late)).toMatch(/^o0_[0-9a-f]{20}$/);
    expect(statementName(early)).toBe(earlyName);
    const stats = preparedStatementStats();
    expect(stats.named).toBe(2);
    expect(stats.forgotten).toBeGreaterThan(0);
    expect(stats.tracked).toBeLessThan(PREPARED_MAX_TRACKED);
  });

  it('keeps recent counts when an unrelated text triggers eviction', () => {
    const hot = 'select hot where $1 = $1';
    statementName(hot);
    for (let n = 1; n < PREPARED_MAX_TRACKED; n++) statementName(`select ${n} in ($1)`);
    for (let n = 1; n < PREPARED_MIN_SEEN - 1; n++) expect(statementName(hot)).toBeUndefined();
    statementName('select newcomer where $1 = $1');
    expect(statementName(hot)).toBeDefined();
    expect(preparedStatementStats().tracked).toBeLessThanOrEqual(PREPARED_MAX_TRACKED);
  });

  function fillCap() {
    for (let n = 0; n < PREPARED_MAX_NAMED; n++)
      for (let i = 0; i < PREPARED_MIN_SEEN; i++) statementName(`select ${n} where $1 = $1`);
  }

  function promote(text: string) {
    let name: string | undefined;
    for (let i = 0; i <= PREPARED_MIN_SEEN; i++) name = statementName(text);
    expect(name).toBeDefined();
    return name ?? '';
  }

  it('reports the cap once, retains bounded candidates, and lets a late hot text win', () => {
    const log = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      fillCap();
      const late = 'select late where $1 = $1';
      for (let i = 0; i < PREPARED_MIN_SEEN; i++) expect(statementName(late)).toBeUndefined();
      // Equal counts do not evict; the next use makes it hotter.
      expect(statementName(late)).toBeDefined();
      expect(statementName('select 0 where $1 = $1')).toBeUndefined();
      for (let n = 0; n <= PREPARED_MAX_TRACKED; n++)
        expect(statementName(`select late${n} where $1 = $1`)).toBeUndefined();
      expect(preparedStatementStats()).toMatchObject({
        named: PREPARED_MAX_NAMED,
        evictions: 1,
        refusedAtCap: PREPARED_MAX_TRACKED + PREPARED_MIN_SEEN + 2,
      });
      expect(preparedStatementStats().tracked).toBeLessThanOrEqual(PREPARED_MAX_TRACKED);
      expect(preparedStatementStats().forgotten).toBeGreaterThan(0);
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });

  it('limits evictions to twenty in any rolling minute', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(10_000);
    try {
      fillCap();
      for (let i = 0; i < PREPARED_EVICTIONS_PER_MINUTE; i++)
        promote(`select hot${i} where $1 = $1`);
      const waiting = 'select waiting where $1 = $1';
      for (let i = 0; i < 30; i++) expect(statementName(waiting)).toBeUndefined();
      expect(preparedStatementStats().evictions).toBe(PREPARED_EVICTIONS_PER_MINUTE);
      now.mockReturnValue(69_999);
      expect(statementName(waiting)).toBeUndefined();
      now.mockReturnValue(70_000);
      expect(statementName(waiting)).toBeDefined();
      expect(preparedStatementStats().evictions).toBe(PREPARED_EVICTIONS_PER_MINUTE + 1);
    } finally {
      now.mockRestore();
    }
  });

  it('decays past popularity so a formerly hot text can lose its slot', () => {
    fillCap();
    for (let n = 0; n < PREPARED_MAX_NAMED; n++)
      for (let i = 0; i < 10; i++) statementName(`select ${n} where $1 = $1`);
    for (let i = 0; i < PREPARED_DECAY_INTERVAL * 2; i++) statementName('select 1 where $1 = $1');
    promote('select now_hot where $1 = $1');
    expect(preparedStatementStats().evictions).toBe(1);
    expect(statementName('select 0 where $1 = $1')).toBeUndefined();
  });

  it('prints truncated top texts once at the cap only when debug is enabled', () => {
    const log = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.stubEnv('OCMGR_DB_PREPARED_DEBUG', '1');
    try {
      const hot = `select $1 /* ${'x'.repeat(300)} */`;
      for (let i = 0; i < 100; i++) statementName(hot);
      fillCap();
      const line = log.mock.calls.find(([line]) => String(line).startsWith('ocmgr: top named'));
      const top = JSON.parse(String(line?.[0]).slice('ocmgr: top named statements: '.length));
      expect(top).toHaveLength(10);
      expect(top[0]).toEqual({ count: 100, text: hot.slice(0, 160) });
      expect(log).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllEnvs();
      log.mockRestore();
    }
  });

  function fakeClient() {
    const parsedStatements: Record<string, string> = {};
    const server = new Set<string>();
    const sent = vi.fn((first: string | { text: string; name?: string }, ...args: unknown[]) => {
      const callback =
        typeof args.at(-1) === 'function'
          ? (args.at(-1) as (e: unknown, r?: unknown) => void)
          : undefined;
      const result = Promise.resolve().then(() => {
        const text = typeof first === 'string' ? first : first.text;
        const name = typeof first === 'string' ? undefined : first.name;
        if (text.startsWith('DEALLOCATE')) {
          const retired = text.split('"')[1] ?? '';
          expect(server.delete(retired)).toBe(true);
        } else if (name !== undefined) {
          if (!Object.hasOwn(parsedStatements, name)) {
            expect(server.has(name)).toBe(false);
            server.add(name);
            parsedStatements[name] = text;
          }
          expect(server.has(name)).toBe(true);
        }
        return { rows: [] };
      });
      if (callback !== undefined) {
        void result.then((r) => callback(null, r), callback);
        return undefined;
      }
      return result;
    });
    const client = { connection: { parsedStatements }, query: sent } as unknown as pg.PoolClient;
    nameHotStatements(client);
    return { client, sent, parsedStatements };
  }

  it('deallocates retired names once per holder, before reusing the same digest', async () => {
    const text = 'select 0 where $1 = $1';
    fillCap();
    const name = statementName(text) ?? '';
    const a = fakeClient(),
      b = fakeClient(),
      untouched = fakeClient();
    await a.client.query(text, [1]);
    await b.client.query(text, [1]);
    // Make every other slot hotter than this one, then evict it.
    for (let n = 1; n < PREPARED_MAX_NAMED; n++)
      for (let i = 0; i < 10; i++) statementName(`select ${n} where $1 = $1`);
    for (let i = 0; i < 10; i++) statementName('select replacement where $1 = $1');
    expect(preparedStatementStats().evictions).toBe(1);
    // Re-admit before either holder has cleaned up: name equality must not
    // hide the retirement of its previous allocation.
    for (let i = 0; i < 12; i++) statementName(text);
    expect(statementName(text)).toBe(name);
    await a.client.query(text, [2]);
    await a.client.query(text, [3]);
    await new Promise<void>((resolve, reject) =>
      b.client.query(text, [2], (error) => (error ? reject(error) : resolve())),
    );
    await b.client.query('begin');
    await untouched.client.query(text, [4]);
    for (const holder of [a, b]) {
      expect(holder.sent.mock.calls.filter(([q]) => q === `DEALLOCATE "${name}"`)).toHaveLength(1);
      expect(holder.parsedStatements[name]).toBe(text);
    }
    expect(
      untouched.sent.mock.calls.some(([q]) => typeof q === 'string' && q.startsWith('DEALLOCATE')),
    ).toBe(false);
  });

  it('cleans up before an unnamed query, but lets a failed transaction roll back first', async () => {
    fillCap();
    const holder = fakeClient();
    const text = 'select 0 where $1 = $1';
    await holder.client.query(text, [1]);
    for (let n = 1; n < PREPARED_MAX_NAMED; n++) statementName(`select ${n} where $1 = $1`);
    for (let i = 0; i < 8; i++) statementName('select replacement where $1 = $1');
    await holder.client.query('rollback');
    expect(holder.sent.mock.calls.at(-1)?.[0]).toBe('rollback');
    await holder.client.query('begin');
    expect(holder.sent.mock.calls.at(-2)?.[0]).toMatch(/^DEALLOCATE "o0_/);
    expect(holder.sent.mock.calls.at(-1)?.[0]).toBe('begin');
  });

  it('retires an invalidated generation after rollback and prepares the new prefix', async () => {
    const holder = fakeClient();
    const text = 'select $1::int as generation_probe';
    const oldName = promote(text);
    await holder.client.query(text, [1]);
    holder.sent.mockImplementationOnce(() =>
      Promise.reject({ code: '0A000', message: 'cached plan must not change result type' }),
    );
    await expect(holder.client.query(text, [1])).rejects.toMatchObject({ code: '0A000' });
    await holder.client.query('rollback');
    await holder.client.query(text, [1]);
    expect(holder.sent.mock.calls.at(-2)?.[0]).toBe(`DEALLOCATE "${oldName}"`);
    expect(holder.sent.mock.calls.at(-1)?.[0]).toMatchObject({
      name: oldName.replace('o0_', 'o1_'),
    });
  });

  it.each(['promise', 'callback'] as const)(
    'stops naming after a missing statement (%s)',
    async (mode) => {
      const holder = fakeClient();
      const text = 'select $1::int as pooler_probe';
      promote(text);
      holder.sent.mockImplementationOnce((_first, ...args) => {
        const error = { code: '26000', message: 'prepared statement does not exist' };
        const cb = args.at(-1);
        if (typeof cb === 'function') {
          queueMicrotask(() => cb(error));
          return undefined;
        }
        return Promise.reject(error);
      });
      const failed =
        mode === 'promise'
          ? holder.client.query(text, [1])
          : new Promise((resolve, reject) =>
              holder.client.query(text, [1], (error, result) =>
                error ? reject(error) : resolve(result),
              ),
            );
      await expect(failed).rejects.toMatchObject({ code: '26000' });
      expect(preparedStatementStats().stopped).toBe(true);
      await holder.client.query(text, [1]);
      expect(holder.sent.mock.calls.at(-1)?.[0]).toBe(text);
    },
  );

  it('serializes queries arriving while retirement cleanup is in flight', async () => {
    fillCap();
    const holder = fakeClient();
    await holder.client.query('select 0 where $1 = $1', [1]);
    for (let n = 1; n < PREPARED_MAX_NAMED; n++) statementName(`select ${n} where $1 = $1`);
    for (let i = 0; i < 8; i++) statementName('select replacement where $1 = $1');
    await Promise.all([
      holder.client.query('begin'),
      new Promise<void>((resolve, reject) =>
        holder.client.query('select 42', (error) => (error ? reject(error) : resolve())),
      ),
      holder.client.query('rollback'),
    ]);
    expect(holder.sent.mock.calls.slice(-4).map(([q]) => q)).toEqual([
      expect.stringMatching(/^DEALLOCATE/),
      'begin',
      'select 42',
      'rollback',
    ]);
  });

  it('names a text without parameters only when it is one query', () => {
    expect(nameableWithoutParameters('select "id" from "connections"')).toBe(true);
    expect(nameableWithoutParameters('  WITH next AS (select 1) update t set a = 1;\n')).toBe(true);
    expect(nameableWithoutParameters('begin')).toBe(false);
    expect(nameableWithoutParameters('savepoint s1')).toBe(false);
    expect(nameableWithoutParameters('listen jobs')).toBe(false);
    expect(nameableWithoutParameters('select 1; select 2')).toBe(false);
    expect(nameableWithoutParameters("set local lock_timeout = '250ms'")).toBe(false);
  });

  it('is on unless the environment says off', () => {
    expect(preparedStatementsEnabled({})).toBe(true);
    expect(preparedStatementsEnabled({ OCMGR_DB_PREPARED_STATEMENTS: 'off' })).toBe(false);
  });

  it('keeps every recovery probe and setting unnamed after repeated transactions', async () => {
    const dialect = new PgDialect();
    const sent = vi.fn(async (config: { text: string; name?: string }) => {
      if (config.text.startsWith('explain'))
        return {
          rows: [{ 'QUERY PLAN': [{ Plan: { 'Plan Rows': 20, 'Relation Name': 'tags' } }] }],
        };
      if (config.text.includes('pg_catalog.pg_class')) return { rows: [{ never: true }] };
      if (config.text.includes('member_labels_sample')) return { rows: [{ n: 160 }] };
      if (config.text.includes('current_setting')) return { rows: [{ nestloop: 'on', jit: 'on' }] };
      return { rows: [] };
    });
    const client = { query: sent } as unknown as pg.PoolClient;
    nameHotStatements(client);
    // Match drizzle's query-config/values call, with a fresh memo per transaction.
    // Go beyond both our promotion threshold and PostgreSQL's first five plans.
    for (let i = 0; i < PREPARED_MIN_SEEN + 10; i++) {
      const tx = {
        execute(query: SQL) {
          const { sql: text, params } = dialect.sqlToQuery(query);
          return client.query({ text }, params);
        },
      } as unknown as Tx;
      await setRole(tx, 'ocmgr_app', '30s', { 'app.workspace_id': `workspace-${i}` });
      for (const select of [
        sql`select workspace_id from "tags"`,
        sql`select workspace_id from "tags" where workspace_id = ${`workspace-${i}`}`,
      ]) {
        const probe = { select, label: 'member_labels_sample' };
        expect(await estimateDisproved(tx, probe)).toBe(true);
        // A memo hit must not introduce a different path to named statements.
        expect(await estimateDisproved(tx, probe)).toBe(true);
      }
      await withPlanRecovery(tx, 'joins', async () => undefined);
    }
    expect(sent).toHaveBeenCalledTimes((PREPARED_MIN_SEEN + 10) * 9);
    for (const [config] of sent.mock.calls) expect(config.name, config.text).toBeUndefined();
    expect(preparedStatementStats()).toMatchObject({ tracked: 0, named: 0 });

    // The exemption belongs to the probes, not the tables they read.
    const ordinary = 'select workspace_id from "tags" where workspace_id = $1';
    for (let i = 0; i < PREPARED_MIN_SEEN; i++) await client.query({ text: ordinary }, ['ws']);
    expect(sent.mock.lastCall?.[0].name).toMatch(/^o0_[0-9a-f]{20}$/);
  });
});

describe.skipIf(databaseUrl() === null)('named statements on a pooled connection', () => {
  let t: TestDatabase;
  let pool: pg.Pool;

  beforeAll(async () => {
    t = await freshDatabase();
    pool = tolerateLostConnections(new pg.Pool({ connectionString: t.url, max: 1 }));
  });
  beforeEach(() => resetPreparedStatements());
  afterAll(async () => {
    await pool?.end();
    await t?.close();
  });

  const preparedNames = async (): Promise<string[]> =>
    (
      await pool.query<{ name: string }>(
        `select name from pg_prepared_statements where name like 'o%' order by name`,
      )
    ).rows.map((row) => row.name);

  it('prepares a repeated statement once and leaves rare and parameterless ones alone', async () => {
    const client = await pool.connect();
    try {
      for (let i = 0; i < PREPARED_MIN_SEEN + 3; i += 1) {
        const { rows } = await client.query<{ n: number }>('select $1::int + 1 as n', [i]);
        expect(rows[0]?.n).toBe(i + 1);
        // drizzle's shape: a config object with the values beside it.
        const array = await client.query({ text: 'select $1::int * 2', rowMode: 'array' }, [i]);
        expect(array.rows[0]).toEqual([i * 2]);
      }
      await client.query('select $1::text', ['once']);
      await client.query('select 1');
    } finally {
      client.release();
    }
    expect(await preparedNames()).toHaveLength(2);
  });

  it('prepares a repeated query that has no parameters, and leaves transaction control alone', async () => {
    const before = (await preparedNames()).length;
    const client = await pool.connect();
    try {
      for (let i = 0; i < PREPARED_MIN_SEEN + 2; i += 1) {
        await client.query('begin');
        const { rows } = await client.query<{ n: number }>('select 41 + 1 as n');
        expect(rows[0]?.n).toBe(42);
        const both = await client.query('select 1 as a; select 2 as b');
        expect(Array.isArray(both)).toBe(true);
        await client.query('commit');
      }
    } finally {
      client.release();
    }
    expect((await preparedNames()).length).toBe(before + 1);
  });

  it('names callback-style queries, which is how pool.query reaches a client', async () => {
    const before = (await preparedNames()).length;
    for (let i = 0; i < PREPARED_MIN_SEEN + 2; i += 1) {
      const { rows } = await pool.query<{ n: number }>('select $1::int - 1 as n', [i]);
      expect(rows[0]?.n).toBe(i - 1);
    }
    expect((await preparedNames()).length).toBe(before + 1);
    await expect(pool.query('select $1::int / 0', [1])).rejects.toMatchObject({ code: '22012' });
  });

  it('covers the clients a foreign pool already holds', async () => {
    const foreign = new pg.Pool({ connectionString: t.url, max: 1 });
    try {
      await foreign.query('select 1');
      nameHotStatementsOnPool(foreign, {});
      for (let i = 0; i < PREPARED_MIN_SEEN + 2; i += 1)
        await foreign.query('select $1::int + 100 as n', [i]);
      const { rows } = await foreign.query<{ name: string }>(
        `select name from pg_prepared_statements where name like 'o%'`,
      );
      expect(rows).toHaveLength(1);
      const off = new pg.Pool({ connectionString: t.url, max: 1 });
      try {
        nameHotStatementsOnPool(off, { OCMGR_DB_PREPARED_STATEMENTS: 'off' });
        for (let i = 0; i < PREPARED_MIN_SEEN + 2; i += 1)
          await off.query('select $1::int + 200 as n', [i]);
        const none = await off.query(
          `select name from pg_prepared_statements where name like 'o%'`,
        );
        expect(none.rows).toHaveLength(0);
      } finally {
        await off.end();
      }
    } finally {
      await foreign.end();
    }
  });

  it('frees retired server names in a transaction and reuses a digest on both clients', async () => {
    const foreign = new pg.Pool({ connectionString: t.url, max: 2 });
    nameHotStatementsOnPool(foreign, {});
    const a = await foreign.connect();
    const b = await foreign.connect();
    try {
      for (let n = 0; n < PREPARED_MAX_NAMED; n++)
        for (let i = 0; i < PREPARED_MIN_SEEN; i++) statementName(`select ${n} where $1 = $1`);
      const text = 'select 0 where $1 = $1';
      const originalName = statementName(text);
      await a.query(text, [1]);
      await b.query(text, [1]);
      for (let n = 1; n < PREPARED_MAX_NAMED; n++)
        for (let i = 0; i < 10; i++) statementName(`select ${n} where $1 = $1`);
      await a.query('begin');
      for (let i = 0; i < 10; i++) statementName('select replacement where $1 = $1');
      // First holder frees it while the text is retired.
      const absent = await a.query('select name from pg_prepared_statements where name = $1', [
        originalName,
      ]);
      expect(absent.rows).toEqual([]);
      await a.query('commit');
      for (let i = 0; i < 12; i++) statementName(text);
      expect(statementName(text)).toBe(originalName);
      // The second holder still has the old parse; both must prepare cleanly.
      await a.query(text, [2]);
      await new Promise<void>((resolve, reject) =>
        b.query(text, [2], (error) => (error ? reject(error) : resolve())),
      );
      for (const client of [a, b]) {
        const present = await client.query(
          'select name from pg_prepared_statements where name = $1',
          [originalName],
        );
        expect(present.rows).toEqual([{ name: originalName }]);
      }
    } finally {
      a.release();
      b.release();
      await foreign.end();
    }
  });

  it('moves to a new generation when a migration changes a result type', async () => {
    const client = await pool.connect();
    try {
      await client.query('create table prepared_probe (id int primary key, value int)');
      await client.query('insert into prepared_probe values (1, 1)');
      const text = 'select * from prepared_probe where id = $1';
      for (let i = 0; i < PREPARED_MIN_SEEN + 1; i += 1) await client.query(text, [1]);
      const before = statementName(text);
      await client.query('alter table prepared_probe alter column value type text');
      await expect(client.query(text, [1])).rejects.toMatchObject({ code: '0A000' });
      const after = statementName(text);
      expect(after).not.toBe(before);
      expect((await client.query(text, [1])).rows).toEqual([{ id: 1, value: '1' }]);
    } finally {
      client.release();
    }
  });
});
