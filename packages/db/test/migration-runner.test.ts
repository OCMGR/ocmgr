import { readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { applyJobIndex } from '../src/job-indexes.js';
import { MIGRATION_PRECONDITIONS, MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';

async function fixture(sql: string) {
  const dir = await mkdtemp(join(tmpdir(), 'ocmgr-migration-runner-'));
  await mkdir(join(dir, 'meta'));
  await writeFile(
    join(dir, 'meta/_journal.json'),
    JSON.stringify({
      entries: [{ idx: 0, when: 1, tag: 'test', breakpoints: true }],
    }),
  );
  await writeFile(join(dir, 'test.sql'), sql);
  return dir;
}

function connection(fail = false, busy = 0) {
  const statements: string[] = [];
  let transaction = false;
  let applied = false;
  let released = false;
  let refusals = busy;
  const client = {
    async query(statement: string) {
      statements.push(statement);
      if (statement.includes('pg_try_advisory_lock'))
        return { rows: [{ locked: refusals-- <= 0 }] };
      if (statement === 'begin') transaction = true;
      if (statement === 'commit' || statement === 'rollback') transaction = false;
      if (statement.includes('CREATE INDEX CONCURRENTLY')) {
        expect(transaction).toBe(false);
        if (fail) throw new Error('interrupted index');
      }
      if (statement.startsWith('insert into drizzle.')) applied = true;
      return {
        rows: statement.startsWith('select created_at') && applied ? [{ created_at: '1' }] : [],
      };
    },
    release() {
      released = true;
    },
  };
  return {
    pool: { connect: async () => client } as unknown as Pool,
    statements,
    released: () => released,
  };
}

describe('migration transaction convention', () => {
  const jobIndex = readFileSync(join(MIGRATIONS_FOLDER, '0313_inbound_retry_lookup.sql'), 'utf8');

  it('installs the maintenance index on every leaf, including internal and dedicated queues', async () => {
    const maintenance = readFileSync(
      join(MIGRATIONS_FOLDER, '0330_pgboss_active_maintenance.sql'),
      'utf8',
    );
    const leaves = [
      { table_name: 'job_common', index_name: 'active_common', partition_bound: 'DEFAULT' },
      { table_name: 'job', index_name: 'active_plain', partition_bound: null },
      {
        table_name: 'j_internal',
        index_name: 'active_internal',
        partition_bound: "FOR VALUES IN ('__pgboss__send-it')",
      },
      {
        table_name: 'j_other',
        index_name: 'active_other',
        partition_bound: "FOR VALUES IN ('test.other')",
      },
    ];
    const client = {
      query: vi.fn().mockResolvedValueOnce({ rows: leaves }).mockResolvedValue({ rows: [] }),
    };
    const execute = vi.fn(async (_sql: string) => {});
    await applyJobIndex(client as unknown as PoolClient, maintenance, 'custom_boss', execute);
    expect(execute).toHaveBeenCalledTimes(leaves.length);
    for (const [i, leaf] of leaves.entries()) {
      expect(execute.mock.calls[i]?.[0]).toContain(`ON "custom_boss"."${leaf.table_name}" (name)`);
      expect(execute.mock.calls[i]?.[0]).toMatch(/WHERE state = 'active'$/);
    }
    // The all-queue exception must not relax the named-queue grammar.
    for (const predicate of ["state = 'completed'", "state = 'active' OR name = 'test.other'"]) {
      await expect(
        applyJobIndex(
          {} as PoolClient,
          maintenance.replace("state = 'active'", predicate),
          'pgboss',
          execute,
        ),
      ).rejects.toThrow('expected a state and queue-name job index predicate');
    }
  });

  it.each(['0323_inbound_workspace_ready.sql', '0324_inbound_subject_heads.sql'])(
    'installs %s only on leaves serving core inbound',
    async (file) => {
      const readyIndex = readFileSync(join(MIGRATIONS_FOLDER, file), 'utf8');
      const client = {
        query: vi
          .fn()
          .mockResolvedValueOnce({
            rows: [
              { table_name: 'job_common', index_name: 'ready_common', partition_bound: 'DEFAULT' },
              {
                table_name: 'j_core',
                index_name: 'ready_core',
                partition_bound: "FOR VALUES IN ('ingest.inbound')",
              },
              {
                table_name: 'j_piece',
                index_name: 'ready_piece',
                partition_bound: "FOR VALUES IN ('piece.inbound')",
              },
            ],
          })
          .mockResolvedValue({ rows: [] }),
      };
      const execute = vi.fn(async (_sql: string) => {});
      await applyJobIndex(client as unknown as PoolClient, readyIndex, 'custom_boss', execute);
      expect(execute).toHaveBeenCalledTimes(2);
      expect(execute.mock.calls[0]?.[0]).toContain('ON "custom_boss"."job_common"');
      expect(execute.mock.calls[1]?.[0]).toContain('ON "custom_boss"."j_core"');
      for (const [sql] of execute.mock.calls) {
        expect(sql).toContain(
          file.endsWith('inbound_subject_heads.sql')
            ? "((coalesce(data->>'workspaceId', '')), (coalesce(group_id, '')), start_after, id)"
            : "((data->>'workspaceId'), start_after, id)",
        );
        expect(sql).toContain(
          "WHERE state < 'active' AND NOT blocked AND name IN ('ingest.inbound')",
        );
      }
    },
  );

  it('defers a job index until pg-boss creates its tables, without executing parent DDL', async () => {
    const dir = await fixture(jobIndex);
    const c = connection();
    try {
      await runMigrations(c.pool, dir);
      expect(c.statements.some((s) => s.startsWith('WITH RECURSIVE tables'))).toBe(true);
      expect(c.statements.some((s) => s.includes('CREATE INDEX'))).toBe(false);
      expect(c.statements).not.toContain('begin');
      expect(c.statements.some((s) => s.startsWith('insert into drizzle.'))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('builds only missing/invalid leaf indexes and preserves a valid index', async () => {
    const client = {
      query: vi
        .fn()
        .mockResolvedValueOnce({
          rows: [
            {
              table_name: 'job_common',
              index_name: 'ocmgr_inbound_retry_idx_a',
              partition_bound: 'DEFAULT',
            },
            {
              table_name: 'j_one',
              index_name: 'ocmgr_inbound_retry_idx_b',
              partition_bound: "FOR VALUES IN ('ingest.inbound')",
            },
            {
              table_name: 'j_two',
              index_name: 'ocmgr_inbound_retry_idx_c',
              partition_bound: "FOR VALUES IN ('piece.inbound')",
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [{ indisvalid: true }] })
        .mockResolvedValueOnce({ rows: [{ indisvalid: false }] })
        .mockResolvedValueOnce({ rows: [] }),
    };
    const execute = vi.fn(async (_sql: string) => {});
    await applyJobIndex(client as unknown as PoolClient, jobIndex, 'custom_boss', execute);
    expect(client.query.mock.calls[0]?.[1]).toEqual(['custom_boss.job', 'ocmgr_inbound_retry_idx']);
    expect(execute.mock.calls.map(([sql]) => sql)).toEqual([
      'DROP INDEX CONCURRENTLY IF EXISTS "custom_boss"."ocmgr_inbound_retry_idx_b"',
      expect.stringContaining(
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS "ocmgr_inbound_retry_idx_b" ON "custom_boss"."j_one"',
      ),
      expect.stringContaining(
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS "ocmgr_inbound_retry_idx_c" ON "custom_boss"."j_two"',
      ),
    ]);
    for (const [sql] of execute.mock.calls.slice(1)) {
      expect(sql).toContain("(name, (data->>'id'))");
      expect(sql).toContain(
        "WHERE state = 'retry' AND name IN ('ingest.inbound', 'piece.inbound')",
      );
    }
  });

  it.each([
    [null, true],
    ['DEFAULT', true],
    ["FOR VALUES IN ('ingest.inbound')", true],
    ["FOR VALUES IN ('piece.inbound')", true],
    ["FOR VALUES IN ('test.other')", false],
    ["FOR VALUES IN ('test.other', 'piece.inbound')", true],
    ["FOR VALUES IN ('ingest.inbound.extra')", false],
  ])('indexes only eligible leaves (bound=%s)', async (partition_bound, eligible) => {
    const client = {
      query: vi
        .fn()
        .mockResolvedValueOnce({
          rows: [{ table_name: 'j_hash', index_name: 'ocmgr_idx_hash', partition_bound }],
        })
        .mockResolvedValue({ rows: [] }),
    };
    const execute = vi.fn(async (_sql: string) => {});
    await applyJobIndex(client as unknown as PoolClient, jobIndex, 'pgboss', execute);
    expect(execute).toHaveBeenCalledTimes(eligible ? 1 : 0);
    // An unrelated leaf does not even need an index validity lookup.
    expect(client.query).toHaveBeenCalledTimes(eligible ? 2 : 1);
    expect(client.query.mock.calls[0]?.[0]).toContain('pg_get_expr(relpartbound, oid)');
    if (eligible) expect(execute.mock.calls[0]?.[0]).toContain('ON "pgboss"."j_hash"');
  });

  it('derives queue names from the template, including escaped SQL literals', async () => {
    const client = {
      query: vi
        .fn()
        .mockResolvedValueOnce({
          rows: [
            {
              table_name: 'j_new',
              index_name: 'ocmgr_idx_new',
              partition_bound: "FOR VALUES IN ('new.queue', 'owner''s.queue')",
            },
            {
              table_name: 'j_old',
              index_name: 'ocmgr_idx_old',
              partition_bound: "FOR VALUES IN ('ingest.inbound')",
            },
          ],
        })
        .mockResolvedValue({ rows: [] }),
    };
    const execute = vi.fn(async (_sql: string) => {});
    await applyJobIndex(
      client as unknown as PoolClient,
      jobIndex.replace("'ingest.inbound', 'piece.inbound'", "'owner''s.queue'"),
      'pgboss',
      execute,
    );
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0]).toContain('ON "pgboss"."j_new"');
  });

  it('refuses a predicate whose queue list does not restrict the whole index', async () => {
    const execute = vi.fn(async (_sql: string) => {});
    await expect(
      applyJobIndex(
        {} as PoolClient,
        jobIndex.replace("'retry' AND name", "'retry' OR name"),
        'pgboss',
        execute,
      ),
    ).rejects.toThrow('expected a state and queue-name job index predicate');
    expect(execute).not.toHaveBeenCalled();
  });

  it('requires the online marker for a pg-boss index template', async () => {
    const dir = await fixture(jobIndex.replace('-- ocmgr:no-transaction\n', ''));
    const c = connection();
    try {
      await expect(runMigrations(c.pool, dir)).rejects.toThrow('require an online migration');
      expect(c.statements.some((s) => s.startsWith('insert into drizzle.'))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps ordinary statements and their ledger entry in a transaction', async () => {
    const dir = await fixture('SELECT 1;--> statement-breakpoint\nSELECT 2;');
    const c = connection();
    try {
      await runMigrations(c.pool, dir);
      expect(c.statements.indexOf('begin')).toBeLessThan(c.statements.indexOf('SELECT 1;'));
      expect(c.statements.findIndex((s) => s.startsWith('insert into drizzle.'))).toBeLessThan(
        c.statements.indexOf('commit'),
      );
      const before = c.statements.length;
      await runMigrations(c.pool, dir);
      expect(c.statements.slice(before)).not.toContain('begin');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('runs a marked online index outside a transaction and records completion', async () => {
    const dir = await fixture(
      '-- ocmgr:no-transaction\nCREATE INDEX CONCURRENTLY example ON example (id);',
    );
    const c = connection();
    try {
      await runMigrations(c.pool, dir);
      expect(c.statements).not.toContain('begin');
      expect(c.statements.some((s) => s.startsWith('insert into drizzle.'))).toBe(true);
      expect(c.released()).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not record a failed online migration and releases its lock and connection', async () => {
    const dir = await fixture(
      '-- ocmgr:no-transaction\nCREATE INDEX CONCURRENTLY example ON example (id);',
    );
    const c = connection(true);
    try {
      await expect(runMigrations(c.pool, dir)).rejects.toThrow('interrupted index');
      expect(c.statements.some((s) => s.startsWith('insert into drizzle.'))).toBe(false);
      expect(c.statements.at(-1)).toContain('pg_advisory_unlock');
      expect(c.released()).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  /*
   * A session blocked inside `pg_advisory_lock()` holds a snapshot, and the
   * holder's `CREATE INDEX CONCURRENTLY` waits for it: Postgres calls that a
   * deadlock and aborts the build (`migration-lock-wait.test.ts` shows it
   * against a real server). The waiter has to wait between statements.
   */
  it('waits for a held lock between statements, never inside one', async () => {
    const dir = await fixture('SELECT 1;');
    const c = connection(false, 2);
    try {
      await runMigrations(c.pool, dir);
      expect(c.statements.filter((s) => s.includes('pg_try_advisory_lock'))).toHaveLength(3);
      expect(c.statements.some((s) => /pg_advisory_lock\(/.test(s))).toBe(false);
      expect(c.statements).toContain('SELECT 1;');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  /**
   * The runner records an online migration only after its last statement, so an
   * interrupted `CREATE INDEX CONCURRENTLY` is re-run on the next boot — and
   * finds the invalid index the interruption left behind. Without a drop first,
   * that is "relation already exists" on every start, and the app migrates
   * before it serves.
   */
  it('every shipped online migration drops each concurrent index before creating it', () => {
    for (const file of readdirSync(MIGRATIONS_FOLDER).filter((f) => f.endsWith('.sql'))) {
      const text = readFileSync(join(MIGRATIONS_FOLDER, file), 'utf8');
      if (!text.startsWith('-- ocmgr:no-transaction')) continue;
      for (const match of text.matchAll(
        /CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+(?:IF\s+NOT\s+EXISTS\s+)?"([^"]+)"/gi,
      )) {
        const drop = text.indexOf(`DROP INDEX CONCURRENTLY IF EXISTS "${match[1]}"`);
        expect(drop, `${file}: ${match[1]}`).toBeGreaterThanOrEqual(0);
        expect(drop, `${file}: ${match[1]}`).toBeLessThan(match.index ?? 0);
      }
    }
  });

  it('builds the covering sink walk successor before retiring its predecessor', () => {
    const text = readFileSync(join(MIGRATIONS_FOLDER, '0358_sink_walk_cover_index.sql'), 'utf8');
    expect(text.startsWith('-- ocmgr:no-transaction\n')).toBe(true);
    const statements = text
      .split('--> statement-breakpoint')
      .map((s) => s.replace(/--[^\n]*/g, '').trim());
    // INCLUDE cannot be represented by this Drizzle version's schema/snapshot.
    expect(statements).toEqual([
      'DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_sink_walk_cover_idx";',
      'CREATE INDEX CONCURRENTLY "outbound_events_sink_walk_cover_idx" ON "outbound_events" USING btree ("workspace_id","created_at","id") INCLUDE ("topic");',
      'DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_sink_walk_idx";',
    ]);
  });

  /*
   * A precondition is keyed by a merged migration's journal `when`.
   * A wrong key would run it before some other migration, or never; one on an
   * online migration would run with no transaction to share.
   */
  it('keys every precondition to the merged, transactional migration it names', () => {
    const journal = JSON.parse(
      readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'),
    ) as { entries: { when: number; tag: string }[] };
    expect(MIGRATION_PRECONDITIONS.size).toBeGreaterThan(0);
    for (const [when, { tag }] of MIGRATION_PRECONDITIONS) {
      const entry = journal.entries.find((e) => e.when === when);
      expect(entry?.tag, String(when)).toBe(tag);
      const text = readFileSync(join(MIGRATIONS_FOLDER, `${tag}.sql`), 'utf8');
      expect(text.startsWith('-- ocmgr:no-transaction'), tag).toBe(false);
    }
  });
});

/** Model only pg's SQLSTATE and session settings; real lock queues are tested beside this. */
function contendedConnection(failures: number, code = '55P03') {
  const calls: { sql: string; timeout: string }[] = [];
  let timeout = '17s';
  let transactionTimeout: string | undefined;
  let remaining = failures;
  let released = false;
  const client = {
    async query(sql: string, args?: unknown[]) {
      calls.push({ sql, timeout });
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (sql === 'show lock_timeout') return { rows: [{ lock_timeout: timeout }] };
      if (sql.includes("set_config('lock_timeout'")) timeout = String(args?.[0]);
      if (sql === 'begin') transactionTimeout = timeout;
      if (sql.startsWith('set local lock_timeout')) timeout = '2000ms';
      if (sql === 'commit' || sql === 'rollback') {
        timeout = transactionTimeout ?? timeout;
        transactionTimeout = undefined;
      }
      if (sql.includes('ALTER TABLE contended') && remaining-- > 0)
        throw Object.assign(new Error('lock unavailable'), { code });
      return { rows: [] };
    },
    release() {
      released = true;
    },
  };
  return {
    pool: { connect: async () => client } as unknown as Pool,
    calls,
    timeout: () => timeout,
    released: () => released,
  };
}

async function runRetries(c: ReturnType<typeof contendedConnection>, dir: string) {
  vi.useFakeTimers();
  const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    // Attach the rejection handler before advancing timers.
    const result = runMigrations(c.pool, dir).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.runAllTimersAsync();
    return {
      error: await result,
      warnings: warnings.mock.calls.map(([message]) => String(message)),
    };
  } finally {
    warnings.mockRestore();
    vi.useRealTimers();
  }
}

describe('DDL lock retries', () => {
  it.each([false, true])(
    'retries lock timeouts with bounded backoff (online=%s)',
    async (online) => {
      const dir = await fixture(
        `${online ? '-- ocmgr:no-transaction\n' : ''}SELECT 1;--> statement-breakpoint\nALTER TABLE contended ADD COLUMN note text;`,
      );
      const c = contendedConnection(2);
      try {
        const result = await runRetries(c, dir);
        expect(result.error).toBeUndefined();
        const alters = c.calls.filter(({ sql }) => sql.includes('ALTER TABLE contended'));
        expect(alters).toHaveLength(3);
        expect(alters.every(({ timeout }) => timeout === '2000ms')).toBe(true);
        // A transactional retry releases ALL previous locks; an online retry
        // must not replay already-committed statements/batches.
        expect(c.calls.filter(({ sql }) => sql.includes('SELECT 1;'))).toHaveLength(online ? 1 : 3);
        expect(c.calls.filter(({ sql }) => sql === 'rollback')).toHaveLength(online ? 0 : 2);
        expect(c.calls.filter(({ sql }) => sql.startsWith('insert into drizzle.'))).toHaveLength(1);
        expect(result.warnings).toEqual([
          expect.stringContaining('retry 1/5 in 250ms'),
          expect.stringContaining('retry 2/5 in 500ms'),
        ]);
        expect(result.warnings.every((message) => !message.includes('ALTER TABLE'))).toBe(true);
        expect(c.timeout()).toBe('17s');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.each([false, true])(
    'stops after five retries without recording completion (online=%s)',
    async (online) => {
      const dir = await fixture(
        `${online ? '-- ocmgr:no-transaction\n' : ''}ALTER TABLE contended ADD COLUMN note text;`,
      );
      const c = contendedConnection(99);
      try {
        const result = await runRetries(c, dir);
        expect(result.error).toMatchObject({ code: '55P03' });
        expect(c.calls.filter(({ sql }) => sql.includes('ALTER TABLE contended'))).toHaveLength(6);
        expect(result.warnings.map((message) => message.split(' in ')[1])).toEqual([
          '250ms',
          '500ms',
          '1000ms',
          '2000ms',
          '2000ms',
        ]);
        expect(c.calls.some(({ sql }) => sql.startsWith('insert into drizzle.'))).toBe(false);
        expect(c.timeout()).toBe('17s');
        expect(c.calls.at(-1)?.sql).toContain('pg_advisory_unlock');
        expect(c.released()).toBe(true);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.each([false, true])(
    'retries a deadlock like a lock timeout, replaying only what Postgres aborted (online=%s)',
    async (online) => {
      const dir = await fixture(
        `${online ? '-- ocmgr:no-transaction\n' : ''}SELECT 1;--> statement-breakpoint\nALTER TABLE contended ADD COLUMN note text;`,
      );
      const c = contendedConnection(1, '40P01');
      try {
        const result = await runRetries(c, dir);
        expect(result.error).toBeUndefined();
        expect(c.calls.filter(({ sql }) => sql.includes('ALTER TABLE contended'))).toHaveLength(2);
        expect(c.calls.filter(({ sql }) => sql.includes('SELECT 1;'))).toHaveLength(online ? 1 : 2);
        expect(c.calls.filter(({ sql }) => sql.startsWith('insert into drizzle.'))).toHaveLength(1);
        expect(result.warnings).toEqual([expect.stringContaining('deadlock; retry 1/5 in 250ms')]);
        expect(c.timeout()).toBe('17s');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.each(['42601', '57014'])('does not retry SQLSTATE %s', async (code) => {
    const dir = await fixture('ALTER TABLE contended ADD COLUMN note text;');
    const c = contendedConnection(99, code);
    try {
      const result = await runRetries(c, dir);
      expect(result.error).toMatchObject({ code });
      expect(c.calls.filter(({ sql }) => sql.includes('ALTER TABLE contended'))).toHaveLength(1);
      expect(result.warnings).toEqual([]);
      expect(c.timeout()).toBe('17s');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('exempts concurrent index operations only, restoring the session timeout after each', async () => {
    const statements = [
      '-- ocmgr:no-transaction\n/* online */ CREATE UNIQUE INDEX CONCURRENTLY probe ON example (id);',
      '-- a comment\nDROP INDEX CONCURRENTLY probe;',
      'REINDEX INDEX CONCURRENTLY probe;',
      '-- CONCURRENTLY in a comment is not an exemption\nALTER TABLE contended ADD COLUMN note text;',
    ];
    const dir = await fixture(statements.join('--> statement-breakpoint\n'));
    const c = contendedConnection(0);
    try {
      await runMigrations(c.pool, dir);
      for (const statement of statements.slice(0, 3))
        expect(c.calls.find(({ sql }) => sql.trim() === statement)?.timeout).toBe('0');
      expect(c.calls.find(({ sql }) => sql.includes('ALTER TABLE contended'))?.timeout).toBe(
        '2000ms',
      );
      expect(c.calls.find(({ sql }) => sql.includes('pg_try_advisory_lock'))?.timeout).toBe('17s');
      expect(c.timeout()).toBe('17s');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
