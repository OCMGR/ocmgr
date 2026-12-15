/**
 * `ocmgr sink …` and the sink half of `ocmgr jobs status`, through the compiled
 * binary (ADR 0031).
 *
 * The engine's suites cover delivery and `apps/api/test/sinks.test.ts` covers
 * the same capabilities over HTTP. This is the third column of the parity
 * matrix being *run*: the commands exist, refuse what the tools' schemas refuse,
 * answer the same questions the tools answer, and render a bad call as the exit
 * code and error shape AGENTS.md promises.
 *
 * A subprocess rather than a function call, for `segments-cli`'s reason: a flag
 * commander never registered, a `--json` payload on stderr and an error class
 * that reaches the top level as `INTERNAL` are all invisible to one.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  MIGRATOR,
  MIGRATOR_PASSWORD,
  type TestDatabase,
} from '../../db/test/harness.js';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const BIN = join(ROOT, 'packages', 'cli', 'dist', 'bin.js');
const ZIP = join(ROOT, 'packages', 'connectors', 'slack', 'test', 'fixtures', 'export.zip');

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

describe.skipIf(databaseUrl() === null)('ocmgr sink', () => {
  let t: TestDatabase;
  let dbName: string;
  let env: Record<string, string>;
  let memberId: string;

  const cli = (args: string[]): Result => {
    const r = spawnSync(process.execPath, [BIN, ...args], {
      encoding: 'utf8',
      env: { ...process.env, OCMGR_WORKSPACE: undefined, DATABASE_URL: undefined, ...env },
    });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  const ok = <T = Record<string, unknown>>(args: string[]): T => {
    const r = cli([...args, '--json']);
    if (r.code !== 0) throw new Error(`exit ${r.code} for ${args.join(' ')}:\n${r.stderr}`);
    return JSON.parse(r.stdout) as T;
  };

  const fail = (args: string[]) => {
    const r = cli([...args, '--json']);
    const parsed = JSON.parse(r.stderr.trim().split('\n').pop() ?? '{}') as {
      error: { code: string; message: string; hint?: string };
    };
    return { code: r.code, error: parsed.error };
  };

  beforeAll(async () => {
    expect(existsSync(BIN)).toBe(true);
    t = await freshDatabase();
    dbName = `cf_sink_${randomUUID().replaceAll('-', '')}`;
    await t.superuser.query(`create database ${dbName} owner ${MIGRATOR}`);
    const u = new URL(databaseUrl() as string);
    u.pathname = `/${dbName}`;
    u.username = MIGRATOR;
    u.password = MIGRATOR_PASSWORD;
    env = { DATABASE_URL: u.toString() };
    ok(['migrate']);
    const ws = ok<{ id: string }>(['workspace', 'create', '--name', `Sinks ${Date.now()}`]);
    env = { ...env, OCMGR_WORKSPACE: ws.id };
    // A community, so there is a real member to ask about.
    const conn = ok<{ id: string }>([
      'connection',
      'create',
      '--kind',
      'slack-export',
      '--config',
      JSON.stringify({ path: ZIP }),
    ]);
    ok(['ingest', conn.id]);
    ok(['profiles', 'rebuild']);
    const found = ok<{ members: { memberId: string }[] }>(['members', 'search', '--limit', '1']);
    memberId = found.members[0]?.memberId as string;
    expect(memberId).toBeTruthy();
  });

  afterAll(async () => {
    if (t !== undefined) {
      await t.superuser
        .query(`drop database if exists ${dbName} with (force)`)
        .catch(() => undefined);
      await t.close();
    }
  });

  it('passes --expected-sink to HubSpot conflict recovery', () => {
    const [delivery, member, sink] = [randomUUID(), randomUUID(), randomUUID()];
    expect(
      ok<{ expected_sink_id: string; dry_run: boolean }>([
        'sink',
        'resolve-hubspot-conflict',
        delivery,
        '--retired-member',
        member,
        '--retired-contact',
        '4207',
        '--expected-sink',
        sink,
        '--dry-run',
      ]),
    ).toMatchObject({ expected_sink_id: sink, dry_run: true });
  });

  it('lists nothing, and says so as data', () => {
    expect(ok<{ sinks: unknown[] }>(['sink', 'list']).sinks).toEqual([]);
  });

  it('omits the dead create --enabled flag and refuses it as an unknown option', () => {
    const help = cli(['sink', 'create', '--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).not.toContain('--enabled');
    const result = fail([
      'sink',
      'create',
      'Disabled',
      '--mapping',
      'hubspot',
      '--connection',
      randomUUID(),
      '--enabled',
    ]);
    expect(result.code).toBe(2);
    expect(result.error.code).toBe('USAGE');
    expect(result.error.message).toMatch(/unknown option.*--enabled/);
    expect(ok<{ sinks: unknown[] }>(['sink', 'list']).sinks).toEqual([]);
  });

  it('refuses a mapping the catalogue does not have, at the call that would store it', () => {
    const r = fail([
      'sink',
      'create',
      'Typo → HubSpot',
      '--mapping',
      'hubsopt',
      '--connection',
      randomUUID(),
    ]);
    expect(r.code).toBe(2);
    expect(r.error.code).toBe('USAGE');
    // The message lists what does exist, which is the whole point of refusing
    // here rather than at the first delivery.
    expect(r.error.message).toMatch(/hubspot/);
  });

  /**
   * An empty topic list is not "all of them".
   *
   * The tools' schema takes `.min(1)`; a sink stored with none keeps its
   * `enabled: true`, reads as live in `sink list`, and delivers nothing for
   * ever with no row anywhere saying why.
   */
  it('refuses a sink subscribed to no topics', () => {
    for (const args of [
      ['sink', 'create', 'Nothing', '--mapping', 'hubspot', '--connection', randomUUID()],
      ['sink', 'update', randomUUID()],
    ]) {
      const r = fail([...args, '--topics', '']);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.error.code, args.join(' ')).toBe('USAGE');
      expect(r.error.message).toMatch(/no topics/);
    }
  });

  it('refuses a status nothing has, and a sink this workspace does not have', () => {
    const status = fail(['sink', 'deliveries', '--status', 'lost']);
    expect(status.code).toBe(2);
    expect(status.error.code).toBe('USAGE');

    const missing = fail(['sink', 'show', randomUUID()]);
    expect(missing.code).toBe(3);
    expect(missing.error.code).toBe('NOT_FOUND');
    expect(missing.error.hint).toMatch(/sink list/);
  });

  it('answers "where did a copy of this person go" at a terminal too', () => {
    // The same extra read the tool and the route make when a member is named:
    // the deliveries say what each attempt did, `records` says where a copy of
    // somebody ended up, and a terminal must be able to ask the second.
    const page = ok<{ deliveries: unknown[]; records?: unknown[] }>([
      'sink',
      'deliveries',
      '--member',
      memberId,
    ]);
    expect(page.records).toEqual([]);
    // And not when nobody was named: it is one more indexed read, for a
    // question that was not asked.
    expect(ok<{ records?: unknown[] }>(['sink', 'deliveries']).records).toBeUndefined();
  });

  it('accepts recent-attempt pages and refuses invalid time or offsets', () => {
    expect(
      ok(['sink', 'deliveries', '--since', '2026-10-15T00:00:00.000Z', '--offset', '0']),
    ).toMatchObject({ deliveries: [], total: 0 });
    for (const args of [
      ['--since', 'yesterday'],
      ['--offset', '-1'],
      ['--offset', '1.5'],
    ]) {
      expect(fail(['sink', 'deliveries', ...args])).toMatchObject({
        code: 2,
        error: { code: 'USAGE' },
      });
    }
  });

  it('carries the sink block in `jobs status`, which is where the docs send people', () => {
    const status = ok<{
      sinks: {
        sinks: number;
        enabled: number;
        pending: number;
        skipped: number;
        failed: number;
        oldestPendingSeconds: number | null;
      };
    }>(['jobs', 'status']);
    expect(status.sinks).toMatchObject({
      sinks: 0,
      enabled: 0,
      pending: 0,
      skipped: 0,
      failed: 0,
    });
    expect(status.sinks.oldestPendingSeconds).toBeNull();
  });

  /*
   * `jobs status` is `get_ops_status`'s CLI column and must include the same
   * backup and event-backlog data, including `.backups.lastRestoreTest`.
   */
  it('carries the backups and events blocks get_ops_status has', () => {
    const status = ok<{
      backups: { known: boolean; last: unknown; ageHours: unknown; lastRestoreTest: unknown };
      events: Record<string, unknown> & { delivery: unknown };
    }>(['jobs', 'status']);
    expect(status.backups).toEqual({
      known: true,
      last: null,
      ageHours: null,
      lastRestoreTest: null,
    });
    expect(status.events).toHaveProperty('delivery', null);
    expect(status.events).toHaveProperty('oldestWaitingOccurredAt', expect.any(String));
  });
  /**
   * `backfill` writes a record for every member the filter selects,
   * into a system this instance does not own, and the delivery rows name
   * nobody. The row goes in beside the cursor move, so "the walk started" and
   * "who started it" are one fact — and at a terminal the actor is a person.
   *
   * Backfill is the one of the three that reaches no network, so it is the one
   * this surface can prove end to end without a fake CRM.
   */
  it('live-check dry-run prints the complete plan through the CLI without credentials', () => {
    const connection = ok<{ id: string }>([
      'connection',
      'create',
      '--kind',
      'piece:hubspot',
      '--config',
      JSON.stringify({ connector: 'piece:hubspot' }),
    ]);
    const sink = ok<{ id: string }>([
      'sink',
      'create',
      'Live check plan',
      '--mapping',
      'hubspot',
      '--connection',
      connection.id,
    ]);
    const plan = ok<{ ok: null; dryRun: boolean; steps: { status: string }[] }>([
      'sink',
      'live-check',
      sink.id,
      '--dry-run',
    ]);
    expect(plan.ok).toBeNull();
    expect(plan.dryRun).toBe(true);
    expect(plan.steps).toHaveLength(3);
    expect(plan.steps.every((step) => step.status === 'planned')).toBe(true);
  });

  /*
   * drive.file: a Google Sheets connection is created without a
   * spreadsheet, and `verify` is what creates one. Under `--dry-run` it must
   * still create nothing and talk to nobody: the connection keeps no
   * spreadsheet_id, and no credential was needed to say so.
   */
  it('creates a Sheets sink with no spreadsheet, and verify --dry-run creates none', () => {
    const connection = ok<{ id: string }>([
      'connection',
      'create',
      '--kind',
      'piece:google-sheets',
      '--config',
      JSON.stringify({ connector: 'piece:google-sheets' }),
    ]);
    const sink = ok<{ id: string }>([
      'sink',
      'create',
      'Members → Sheet',
      '--mapping',
      'google-sheets',
      '--connection',
      connection.id,
    ]);
    expect(ok<{ dryRun: boolean }>(['sink', 'verify', sink.id, '--dry-run'])).toMatchObject({
      dryRun: true,
    });
    const shown = ok<{ config: Record<string, unknown> }>(['connection', 'show', connection.id]);
    expect(shown.config.spreadsheet_id).toBeUndefined();
  });

  it('writes an audit row naming who asked for a backfill', () => {
    const connection = ok<{ id: string }>([
      'connection',
      'create',
      '--kind',
      'piece:s3',
      '--config',
      JSON.stringify({ connector: 'piece:s3', bucket: 'community-export' }),
      // No `--secret`: the credentials are the vault's business and a backfill
      // reaches nothing. What is under test is the row the cursor move writes.
    ]);
    const sink = ok<{ id: string }>([
      'sink',
      'create',
      'Everybody → S3',
      '--mapping',
      's3',
      '--connection',
      connection.id,
    ]);
    expect(fail(['sink', 'backfill', sink.id])).toMatchObject({
      code: 2,
      error: { code: 'USAGE' },
    });
    ok(['sink', 'verify', sink.id]);
    ok(['sink', 'update', sink.id, '--enable']);
    const send = ['sink', 'send', sink.id, '--member', memberId];
    expect(fail(send)).toMatchObject({ error: { code: 'USAGE' } });
    expect(ok([...send, '--dry-run'])).toMatchObject({ queued: 0, plan: { count: 1 } });
    const result = ok([...send, '--confirm', '--idempotency-key', 'cli-selected']);
    expect(result).toMatchObject({ queued: 1 });
    expect(ok([...send, '--confirm', '--idempotency-key', 'cli-selected'])).toMatchObject({
      ...result,
      replayed: true,
      idempotency_replayed: true,
    });
    ok(['sink', 'backfill', sink.id]);

    const trail = ok<{
      events: { action: string; actor: { type: string }; subjects: Record<string, unknown> }[];
    }>(['audit', 'list', '--action', 'sink.backfill_started']);
    expect(trail.events).toHaveLength(1);
    expect(trail.events[0]?.actor).toMatchObject({ type: 'operator', id: expect.any(String) });
    expect(trail.events[0]?.subjects).toMatchObject({ sinkId: sink.id, mapping: 's3' });
  });

  it('previews and closes a held erasure, and refuses anything else', async () => {
    const url = new URL(databaseUrl() as string);
    url.pathname = `/${dbName}`;
    const pool = new pg.Pool({ connectionString: url.toString() });
    const ids = { sink: randomUUID(), held: randomUUID(), ordinary: randomUUID() };
    try {
      const connection = ok<{ connections: { id: string }[] }>(['connection', 'list'])
        .connections[0]?.id;
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query(`select set_config('app.workspace_id', $1, true)`, [
          env.OCMGR_WORKSPACE,
        ]);
        await client.query(
          `insert into sinks (id, name, kind, mapping, connection_id) values ($1, 'Held', 'warehouse', 'snowflake', $2)`,
          [ids.sink, connection],
        );
        await client.query(
          `insert into sink_deliveries (id, sink_id, member_id, event_id, action, last_error) values
           ($1, $3, $4, $5, 'redact', 'The vendor refused this erasure: credentials rejected'),
           ($2, $3, $4, $6, 'redact', null)`,
          [ids.held, ids.ordinary, ids.sink, memberId, randomUUID(), randomUUID()],
        );
        await client.query('commit');
      } finally {
        client.release();
      }
      const listed = ok<{ deliveries: { id: string }[] }>([
        'sink',
        'deliveries',
        '--sink',
        ids.sink,
        '--held-erasures',
      ]);
      expect(listed.deliveries.map((row) => row.id)).toEqual([ids.held]);
      const args = ['sink', 'close-erasure', ids.held];
      const preview = ok<{ status: string; warning: string }>(args);
      expect(preview.status).toBe('preview');
      expect(preview.warning).toContain('Snowflake');
      expect(ok<{ status: string }>([...args, '--confirm', '--dry-run']).status).toBe('preview');
      expect(fail([...args, '--confirm']).error.message).toMatch(/reason/);
      expect(ok<{ status: string }>([...args, '--confirm', '--reason', 'TICKET-1']).status).toBe(
        'closed',
      );
      expect(ok<{ status: string }>([...args, '--confirm', '--reason', 'TICKET-1']).status).toBe(
        'already_closed',
      );
      const refused = fail(['sink', 'close-erasure', ids.ordinary, '--confirm', '--reason', 'x']);
      expect(refused.code).toBe(6);
      expect(refused.error.message).toMatch(/cannot be closed/);
    } finally {
      await pool.end();
    }
  });
  it('previews and confirms analytics erasure as the terminal operator, requiring and auditing a reason', async () => {
    const url = new URL(databaseUrl() as string);
    url.pathname = `/${dbName}`;
    const pool = new pg.Pool({ connectionString: url.toString() });
    const delivery = randomUUID();
    const sink = randomUUID();
    try {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query(`select set_config('app.workspace_id', $1, true)`, [
          env.OCMGR_WORKSPACE,
        ]);
        await client.query(
          `insert into sinks (id, name, kind, subject, mapping, connection_id)
          select $1::uuid, $1::text, 'analytics', 'activity', 'amplitude', id from connections limit 1`,
          [sink],
        );
        await client.query(
          `insert into sink_deliveries (id, sink_id, member_id, event_id, action, last_error, next_attempt_at, deletion, far_id)
          values ($1, $2, $3, $4, 'redact', 'awaiting_admin_confirmation', '9999-01-01', $5, 'ada@example.com')`,
          [
            delivery,
            sink,
            memberId,
            randomUUID(),
            JSON.stringify({
              state: 'awaiting_admin_confirmation',
              userIds: ['ada@example.com'],
              vendorStatus: 'unknown',
              confirmation: { userIds: ['ada@example.com'] },
            }),
          ],
        );
        await client.query('commit');
      } finally {
        client.release();
      }
      const args = [
        'sink',
        'close-erasure',
        delivery,
        '--action',
        'confirm_vendor_deletion',
        '--actor',
        'erasure-admin',
      ];
      expect(ok<{ status: string }>(args).status).toBe('preview');
      expect(fail([...args, '--confirm']).error.message).toMatch(/reason/);
      expect(ok(['sink', 'deliveries', '--sink', sink, '--requested-erasures'])).toMatchObject({
        total: 0,
        deliveries: [],
      });
      const text = cli(['sink', 'deliveries', '--sink', sink, '--held-erasures']);
      expect(text.stdout).toContain('Confirming asks Amplitude to delete everything');
      expect(text.stdout).toContain('ada@example.com');
      // A direct terminal is the trusted operator, including its JSON surface.
      expect(ok(['sink', 'deliveries', '--sink', sink, '--member', memberId])).toMatchObject({
        deliveries: [
          {
            farId: 'ada@example.com',
            deletion: {
              userIds: ['ada@example.com'],
              confirmation: { userIds: ['ada@example.com'] },
            },
          },
        ],
        records: expect.arrayContaining([expect.objectContaining({ farId: 'ada@example.com' })]),
      });
      expect(ok<{ status: string }>([...args, '--confirm', '--reason', 'TICKET-CLI']).status).toBe(
        'confirmed',
      );
      expect(ok<{ status: string }>([...args, '--confirm', '--reason', 'TICKET-CLI']).status).toBe(
        'already_confirmed',
      );
      const audit = await pool.query(
        `select actor_type, actor_id, after from audit_events where action = 'sink.erasure_confirmed' and subjects->>'deliveryId' = $1`,
        [delivery],
      );
      expect(audit.rows).toEqual([
        expect.objectContaining({
          actor_type: 'operator',
          actor_id: 'erasure-admin',
          after: expect.objectContaining({ reason: 'TICKET-CLI' }),
        }),
      ]);
    } finally {
      await pool.end();
    }
  });

  it('creates native analytics settings and previews without verification or a worker', () => {
    const connection = ok<{ id: string }>([
      'connection',
      'create',
      '--kind',
      'amplitude',
      '--config',
      '{"region":"eu"}',
    ]);
    const sink = ok<{ id: string; kind: string; subject: string; config: { user_key: string } }>([
      'sink',
      'create',
      'Analytics CLI',
      '--mapping',
      'amplitude',
      '--connection',
      connection.id,
      '--config',
      '{"user_key":"member_id"}',
    ]);
    expect(sink).toMatchObject({
      kind: 'analytics',
      subject: 'activity',
      config: { user_key: 'member_id' },
    });
    const preview = ok<{
      dryRun: boolean;
      preview: { users: number; events: number; groups: number };
    }>(['sink', 'backfill', sink.id, '--preview']);
    expect(preview.dryRun).toBe(true);
    expect(preview.preview.users).toBeGreaterThan(0);
    expect(preview.preview.groups).toBe(0);
    expect(ok(['sink', 'show', sink.id])).toMatchObject({ enabled: false, backfill: {} });
  });
});
