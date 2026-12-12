/** Database-backed PG17 coverage. Do not run alongside shared-machine load tests. */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  type TestDatabase,
} from '../../../packages/db/test/harness.js';

const run = promisify(execFile);
describe.skipIf(databaseUrl() === null)('Outpost daily retention on PG17', () => {
  let t: TestDatabase;
  let env: NodeJS.ProcessEnv;
  const sweep = () =>
    run('sh', [fileURLToPath(new URL('../../../deploy/events/retain.sh', import.meta.url))], {
      env,
      timeout: 120_000,
    });
  beforeAll(async () => {
    t = await freshDatabase();
    const connection = new pg.Client({ connectionString: databaseUrl() as string });
    env = {
      ...process.env,
      PGHOST: connection.host,
      PGPORT: String(connection.port),
      PGDATABASE: t.name,
      PGUSER: connection.user,
      PGPASSWORD: typeof connection.password === 'string' ? connection.password : undefined,
      PGOPTIONS: '-c role=ocmgr_outpost',
      EVENT_LOG_RETENTION_DAYS: '14',
      RETENTION_ONCE: '1',
    };
    await t.superuser.query(`
      SET ROLE ocmgr_outpost;
      CREATE TABLE outpost.events (id text NOT NULL, time timestamptz NOT NULL, PRIMARY KEY(time,id)) PARTITION BY RANGE(time);
      CREATE TABLE outpost.events_default PARTITION OF outpost.events DEFAULT;
      CREATE TABLE outpost.attempts (id text NOT NULL, time timestamptz NOT NULL, event_time timestamptz NOT NULL, PRIMARY KEY(time,id)) PARTITION BY RANGE(time);
      CREATE TABLE outpost.attempts_default PARTITION OF outpost.attempts DEFAULT;
      RESET ROLE;
    `);
  });
  afterAll(async () => {
    await t?.close();
  });

  it('creates all 36 UTC leaves as the runtime owner, with tuned reloptions, and reruns without DDL', async () => {
    await sweep();
    const leaves = (
      await t.superuser.query(`SELECT c.relname, c.reloptions, r.rolname FROM pg_class c
      JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_roles r ON r.oid=c.relowner
      WHERE n.nspname='outpost' AND c.relname ~ '^(events|attempts)_p[0-9]{8}$'`)
    ).rows;
    expect(leaves).toHaveLength(36);
    for (const leaf of leaves) {
      expect(leaf.rolname).toBe('ocmgr_outpost');
      expect(leaf.reloptions).toEqual(
        expect.arrayContaining([
          'autovacuum_vacuum_scale_factor=0.02',
          'autovacuum_vacuum_threshold=1000',
          'autovacuum_vacuum_insert_scale_factor=0.05',
        ]),
      );
    }
    expect((await sweep()).stderr).not.toContain('created.');
    await t.superuser.query(`SET ROLE ocmgr_outpost;
      INSERT INTO outpost.events VALUES ('recent', now()), ('old-default', now()-interval '20 days'), ('boundary-old', now()-interval '14 days 1 second'), ('future-default', now()+interval '8 days');
      INSERT INTO outpost.attempts VALUES ('retry', now(), now()-interval '15 days'), ('recent', now(), now()), ('boundary-old', now()-interval '14 days 1 second', now()), ('old-default', now()-interval '20 days', now());
      RESET ROLE;`);
    await sweep();
    expect((await t.superuser.query('SELECT id FROM outpost.events ORDER BY id')).rows).toEqual([
      { id: 'future-default' },
      { id: 'recent' },
    ]);
    expect((await t.superuser.query('SELECT id FROM outpost.attempts')).rows).toEqual([
      { id: 'recent' },
    ]);
  });

  it('drops only truly expired bounds, retries a locked leaf, and leaves no detached orphan', async () => {
    await t.superuser.query(`SET ROLE ocmgr_outpost;
      CREATE TABLE outpost.events_p20000101 PARTITION OF outpost.events FOR VALUES FROM ('2000-01-01') TO ('2000-01-02');
      INSERT INTO outpost.events VALUES ('ancient', '2000-01-01');
      -- An old-looking name does not authorize deletion of a future range.
      CREATE TABLE outpost.events_p20000102 PARTITION OF outpost.events FOR VALUES FROM ('2100-01-01') TO ('2100-01-02');
      RESET ROLE;`);
    const blocker = await t.superuser.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT * FROM outpost.events_p20000101');
      const result = await sweep();
      expect(result.stderr).toContain('busy or over budget');
      expect(
        (await t.superuser.query("SELECT to_regclass('outpost.events_p20000101') AS child")).rows[0]
          ?.child,
      ).not.toBeNull();
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    await sweep();
    expect(
      (
        await t.superuser.query(
          "SELECT to_regclass('outpost.events_p20000101') AS old, to_regclass('outpost.events_p20000102') AS future",
        )
      ).rows[0],
    ).toEqual({ old: null, future: 'outpost.events_p20000102' });
  });

  it('keeps a dependent view and drops other expired leaves in the same sweep', async () => {
    await t.superuser.query(`SET ROLE ocmgr_outpost;
      CREATE TABLE outpost.events_p19990101 PARTITION OF outpost.events FOR VALUES FROM ('1999-01-01') TO ('1999-01-02');
      CREATE VIEW outpost.expired_report AS SELECT id FROM outpost.events_p19990101;
      CREATE TABLE outpost.events_p19990102 PARTITION OF outpost.events FOR VALUES FROM ('1999-01-02') TO ('1999-01-03');
      RESET ROLE;`);
    try {
      const result = await sweep();
      expect(result.stderr).toContain('dependent objects prevent its drop');
      expect(
        (
          await t.superuser.query(`SELECT
        'outpost.events_p19990101'::regclass::text AS kept,
        'outpost.expired_report'::regclass::text AS report,
        to_regclass('outpost.events_p19990102') AS expired,
        inhparent::regclass::text AS parent FROM pg_inherits
        WHERE inhrelid = 'outpost.events_p19990101'::regclass`)
        ).rows,
      ).toEqual([
        {
          kept: 'outpost.events_p19990101',
          report: 'outpost.expired_report',
          expired: null,
          parent: 'outpost.events',
        },
      ]);
    } finally {
      await t.superuser.query('DROP VIEW outpost.expired_report');
    }
  });
  it('defers a populated default day without rejecting writes or leaving an exclusion constraint', async () => {
    // Simulate upgrading a populated default: return yesterday's empty range.
    await t.superuser.query(`DO $$ DECLARE child text := 'events_p' || to_char((now() AT TIME ZONE 'UTC')::date-1,'YYYYMMDD');
      BEGIN EXECUTE format('DROP TABLE outpost.%I', child); END $$;
      INSERT INTO outpost.events VALUES ('legacy', now()-interval '1 day');`);
    expect((await sweep()).stderr).toContain('default contains this day');
    await t.superuser.query("INSERT INTO outpost.events VALUES ('late', now()-interval '1 day')");
    expect(
      (
        await t.superuser.query(
          "SELECT id FROM outpost.events_default WHERE id IN ('legacy','late') ORDER BY id",
        )
      ).rows,
    ).toEqual([{ id: 'late' }, { id: 'legacy' }]);
    expect(
      (await t.superuser.query("SELECT 1 FROM pg_constraint WHERE conname='retention_exclude_day'"))
        .rowCount,
    ).toBe(0);
  });
  // Load the shipped functions without running another retention sweep. This
  // lets failures stop at the exact DDL boundary under test.
  const partitionSql = readFileSync(
    new URL('../../../deploy/events/partitions.sql', import.meta.url),
    'utf8',
  );
  const maintenanceFunctions = partitionSql.slice(
    partitionSql.indexOf('CREATE FUNCTION pg_temp.'),
    partitionSql.indexOf('-- The runtime and retention login'),
  );

  it('refuses an old partition bound on a different timestamp column', async () => {
    const client = await t.superuser.connect();
    try {
      await client.query("BEGIN; SET LOCAL ROLE ocmgr_outpost; SET LOCAL timezone='UTC'");
      await client.query(maintenanceFunctions);
      await client.query(`CREATE TABLE outpost.other_clock (time timestamptz, event_time timestamptz) PARTITION BY RANGE(event_time);
        CREATE TABLE outpost.other_clock_default PARTITION OF outpost.other_clock DEFAULT;
        CREATE TABLE outpost.other_clock_p20000101 PARTITION OF outpost.other_clock FOR VALUES FROM ('2000-01-01') TO ('2000-01-02');
        INSERT INTO outpost.other_clock VALUES (now(), '2000-01-01');
        SAVEPOINT before_expiry`);
      await expect(
        client.query("SELECT pg_temp.expire_delivery_day('other_clock', 'other_clock_p20000101')"),
      ).rejects.toThrow('Unsupported delivery partition layout');
      await client.query('ROLLBACK TO SAVEPOINT before_expiry');
      expect((await client.query('SELECT 1 FROM outpost.other_clock_p20000101')).rowCount).toBe(1);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
  it.each(['events', 'attempts'])(
    'rolls back a %s exclusion after a preparation crash, with no recovery sweep',
    async (parent) => {
      const client = await t.superuser.connect();
      const admin = await t.superuser.connect();
      // Backend termination can also emit an idle-connection error before release.
      client.on('error', () => {});
      let creation: Promise<unknown> | undefined;
      try {
        await client.query(maintenanceFunctions);
        const {
          rows: [target],
        } = await client.query(`SELECT pg_backend_pid() AS pid,
          to_char((now() AT TIME ZONE 'UTC')::date+4,'YYYY-MM-DD') AS day`);
        await admin.query(`CREATE FUNCTION outpost.pause_prepared_day() RETURNS event_trigger
          LANGUAGE plpgsql AS $$ BEGIN
            IF EXISTS (SELECT 1 FROM pg_constraint
              WHERE conrelid IN ('outpost.events_default'::regclass, 'outpost.attempts_default'::regclass)
                AND conname='retention_exclude_day' AND NOT convalidated) THEN
              PERFORM pg_advisory_lock(684693, 15);
              PERFORM pg_advisory_unlock(684693, 15);
            END IF;
          END $$;
          CREATE EVENT TRIGGER pause_prepared_day ON ddl_command_end
            WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION outpost.pause_prepared_day();
          SELECT pg_advisory_lock(684693, 15);`);
        await client.query("SET ROLE ocmgr_outpost; SET timezone='UTC'");
        // The event trigger pauses the real function after ADD CHECK and before
        // VALIDATE/CREATE. Observe the pause before terminating its backend.
        creation = client
          .query('SELECT pg_temp.ensure_delivery_day($1, $2::date)', [parent, target.day])
          .then(
            () => null,
            (error: unknown) => error,
          );
        await expect
          .poll(
            async () =>
              (
                await admin.query('SELECT wait_event FROM pg_stat_activity WHERE pid=$1', [
                  target.pid,
                ])
              ).rows[0]?.wait_event,
          )
          .toBe('advisory');
        expect(
          (await admin.query('SELECT pg_terminate_backend($1, 5000) AS stopped', [target.pid]))
            .rows[0]?.stopped,
        ).toBe(true);
        expect(await creation).toMatchObject({ code: '57P01' });
        expect(
          (
            await admin.query(
              "SELECT count(*)::int AS n FROM pg_constraint WHERE conname ~ '^retention_exclude_'",
            )
          ).rows[0]?.n,
        ).toBe(0);
        expect(
          (
            await admin.query('SELECT to_regclass($1) AS leaf', [
              `outpost.${parent}_p${target.day.replaceAll('-', '')}`,
            ])
          ).rows[0]?.leaf,
        ).toBeNull();
        // CHECK enforcement depends on the row timestamp, not wall clock.
        // Sending the excluded day's timestamp models its arrival without
        // advancing the server clock or running any recovery/retention code.
        await admin.query('SET ROLE ocmgr_outpost');
        await admin.query(
          `INSERT INTO outpost.${parent} VALUES
          ($1, $2::timestamptz${parent === 'attempts' ? ', $2::timestamptz' : ''})`,
          [`after-crash-${parent}`, target.day],
        );
        expect(
          (
            await admin.query(`SELECT id FROM outpost.${parent}_default WHERE id=$1`, [
              `after-crash-${parent}`,
            ])
          ).rowCount,
        ).toBe(1);
      } finally {
        // Also unblock a failed assertion, so no test backend is left waiting.
        await admin.query('RESET ROLE; SELECT pg_advisory_unlock(684693, 15)');
        if (creation) await creation;
        client.release(true);
        await admin.query(
          'DROP EVENT TRIGGER IF EXISTS pause_prepared_day; DROP FUNCTION IF EXISTS outpost.pause_prepared_day()',
        );
        admin.release();
      }
    },
  );

  it('rolls back preparation when leaf creation fails', async () => {
    const client = await t.superuser.connect();
    try {
      await client.query("BEGIN; SET LOCAL ROLE ocmgr_outpost; SET LOCAL timezone='UTC'");
      await client.query(maintenanceFunctions);
      const {
        rows: [target],
      } = await client.query(`SELECT
        to_char(current_date+5,'YYYY-MM-DD') AS day,
        'events_p' || to_char(current_date+5,'YYYYMMDD') AS child`);
      // A name collision fails CREATE after the exclusion has been validated.
      await client.query(`CREATE TABLE outpost.${target.child} (id text)`);
      await client.query('SELECT pg_temp.ensure_delivery_day($1, $2::date)', [
        'events',
        target.day,
      ]);
      await client.query('SELECT pg_temp.ensure_delivery_day($1, $2::date)', [
        'attempts',
        target.day,
      ]);
      expect(
        (
          await client.query(
            "SELECT to_regclass('outpost.attempts_p' || to_char($1::date,'YYYYMMDD')) AS sibling",
            [target.day],
          )
        ).rows[0]?.sibling,
      ).not.toBeNull();
      expect(
        (
          await client.query(
            "SELECT count(*)::int AS n FROM pg_constraint WHERE conname='retention_exclude_day'",
          )
        ).rows[0]?.n,
      ).toBe(0);
      await client.query('INSERT INTO outpost.events VALUES ($1, $2::timestamptz)', [
        'after-create-failure',
        target.day,
      ]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('uses a validated exclusion to skip the second default scan on PG17', async () => {
    const client = await t.superuser.connect();
    try {
      await client.query(`BEGIN; SET LOCAL ROLE ocmgr_outpost; SET LOCAL timezone='UTC';
        INSERT INTO outpost.events SELECT 'scan-proof-' || n, current_date+interval '100 days'
          FROM generate_series(1,1000) n;`);
      const {
        rows: [day],
      } = await client.query(`SELECT
        to_char(current_date+6,'YYYY-MM-DD') AS start,
        to_char(current_date+7,'YYYY-MM-DD') AS finish,
        'events_p' || to_char(current_date+6,'YYYYMMDD') AS child`);
      const scans = async () =>
        Number(
          (
            await client.query(
              "SELECT pg_stat_get_xact_numscans('outpost.events_default'::regclass) AS n",
            )
          ).rows[0]?.n,
        );
      const before = await scans();
      await client.query(`LOCK TABLE ONLY outpost.events IN ACCESS EXCLUSIVE MODE NOWAIT;
        LOCK TABLE ONLY outpost.events_default IN ACCESS EXCLUSIVE MODE NOWAIT;
        ALTER TABLE outpost.events_default ADD CONSTRAINT retention_exclude_day
          CHECK (time < '${day.start}'::timestamptz OR time >= '${day.finish}'::timestamptz) NOT VALID;
        ALTER TABLE outpost.events_default VALIDATE CONSTRAINT retention_exclude_day;`);
      const validated = await scans();
      // Ensure the counter observes the first scan; no performance/timing gate.
      expect(validated).toBeGreaterThan(before);
      await client.query(`CREATE TABLE outpost.${day.child} PARTITION OF outpost.events
        FOR VALUES FROM ('${day.start}') TO ('${day.finish}')
        WITH (autovacuum_vacuum_scale_factor=0.02, autovacuum_vacuum_threshold=1000, autovacuum_vacuum_insert_scale_factor=0.05)`);
      expect(await scans()).toBe(validated);
      await client.query(
        'ALTER TABLE outpost.events_default DROP CONSTRAINT retention_exclude_day',
      );
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it.each([1, 3])(
    'defers a large default %i days ahead without leaving a write-rejecting proof',
    async (offset) => {
      const day = (
        await t.superuser.query(
          `SELECT to_char((now() AT TIME ZONE 'UTC')::date+$1::int,'YYYYMMDD') AS d`,
          [offset],
        )
      ).rows[0]?.d as string;
      await t.superuser.query(`DROP TABLE outpost.events_p${day};
      SET ROLE ocmgr_outpost;
      INSERT INTO outpost.events SELECT 'pad-' || n || repeat('x', 1000), now()+interval '30 days'
        FROM generate_series(1, 40000) n;
      RESET ROLE;`);
      try {
        const client = await t.superuser.connect();
        try {
          await client.query("BEGIN; SET LOCAL ROLE ocmgr_outpost; SET LOCAL timezone='UTC'");
          await client.query(maintenanceFunctions);
          // Include index probes: the default primary key starts with time.
          // Compare before and after: the xact counters also hold this pooled
          // backend's earlier, not yet flushed scans.
          const scans = async () =>
            Number(
              (
                await client.query(`SELECT sum(pg_stat_get_xact_numscans(oid))::int AS scans
              FROM pg_class WHERE oid = 'outpost.events_default'::regclass OR oid IN
              (SELECT indexrelid FROM pg_index WHERE indrelid = 'outpost.events_default'::regclass)`)
              ).rows[0]?.scans,
            );
          const before = await scans();
          await client.query('SELECT pg_temp.ensure_delivery_day($1, current_date + $2::int)', [
            'events',
            offset,
          ]);
          expect(await scans()).toBe(before);
        } finally {
          await client.query('ROLLBACK');
          client.release();
        }
        expect((await sweep()).stderr).toContain('default is too large to scan under a lock');
        expect(
          (await t.superuser.query(`SELECT to_regclass('outpost.events_p${day}') AS leaf`)).rows[0]
            ?.leaf,
        ).toBeNull();
        expect(
          (
            await t.superuser.query(
              "SELECT count(*)::int AS n FROM pg_constraint WHERE conname ~ '^retention_exclude_'",
            )
          ).rows[0]?.n,
        ).toBe(0);
        await t.superuser.query('INSERT INTO outpost.events VALUES ($1, $2::date)', [
          `large-default-live-${offset}`,
          day,
        ]);
      } finally {
        await t.superuser.query("DELETE FROM outpost.events_default WHERE id LIKE 'pad-%'");
      }
    },
  );
});
