/**
 * End-to-end through the compiled binary against the Docker Postgres: migrate
 * an empty database, create a workspace and two Slack-export connections from
 * the committed fixture, ingest, match (the duplicate accounts link), rebuild
 * profiles, and read stats/export back. Also the error contract: JSON errors
 * on stderr with the documented exit codes.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  MIGRATOR,
  MIGRATOR_PASSWORD,
  type TestDatabase,
} from '../../db/test/harness.js';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const ROOT = join(import.meta.dirname, '..', '..', '..');
const BIN = join(ROOT, 'packages', 'cli', 'dist', 'bin.js');
const ZIP = join(ROOT, 'packages', 'connectors', 'slack', 'test', 'fixtures', 'export.zip');

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

function cli(args: string[], env: Record<string, string | undefined>): Result {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    env: { ...process.env, OCMGR_WORKSPACE: undefined, DATABASE_URL: undefined, ...env },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function ok<T = Record<string, unknown>>(args: string[], env: Record<string, string>): T {
  const r = cli([...args, '--json'], env);
  if (r.code !== 0) throw new Error(`exit ${r.code} for ${args.join(' ')}:\n${r.stderr}`);
  return JSON.parse(r.stdout) as T;
}

function fail(args: string[], env: Record<string, string | undefined>) {
  const r = cli([...args, '--json'], env);
  const parsed = JSON.parse(r.stderr.trim().split('\n').pop() ?? '{}') as {
    error: { code: string; message: string; hint?: string };
  };
  return { code: r.code, stdout: r.stdout, error: parsed.error };
}

describe.skipIf(databaseUrl() === null)('ocmgr CLI', () => {
  let t: TestDatabase;
  let dbName: string;
  let env: Record<string, string>;
  let ws: string;
  /** The workspace the spike test leaves behind, with a populated review queue. */
  let spiked: string;
  let connA: string;
  let connB: string;

  beforeAll(async () => {
    expect(existsSync(BIN)).toBe(true);
    t = await freshDatabase();
    dbName = `cf_cli_${randomUUID().replaceAll('-', '')}`;
    await t.superuser.query(`create database ${dbName} owner ${MIGRATOR}`);
    const u = new URL(databaseUrl() as string);
    u.pathname = `/${dbName}`;
    u.username = MIGRATOR;
    u.password = MIGRATOR_PASSWORD;
    env = { DATABASE_URL: u.toString() };
  });
  afterAll(async () => {
    if (t !== undefined) {
      await t.superuser
        .query(`drop database if exists ${dbName} with (force)`)
        .catch(() => undefined);
      await t.close();
    }
  });

  it('migrate applies the migrations once', () => {
    const files = readdirSync(join(ROOT, 'packages', 'db', 'migrations')).filter((f) =>
      f.endsWith('.sql'),
    ).length;
    const first = ok(['migrate'], env);
    expect(first.newlyApplied).toBe(files);
    const second = ok(['migrate'], env);
    expect(second.newlyApplied).toBe(0);
    expect(second.migrationsApplied).toBe(files);
  });

  it('workspace create prints an id', () => {
    const r = ok<{ id: string; slug: string }>(
      ['workspace', 'create', '--name', 'Smoke Test'],
      env,
    );
    expect(r.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.slug).toBe('smoke-test');
    ws = r.id;
    env = { ...env, OCMGR_WORKSPACE: ws };
  });

  it('workspace create reports a taken slug as CONFLICT, not DATABASE', () => {
    // A different name, the same slug: the collision is the caller's to fix,
    // so it must not arrive as "check DATABASE_URL".
    const dup = fail(['workspace', 'create', '--name', 'smoke test'], env);
    expect(dup.code).toBe(6);
    expect(dup.error.code).toBe('CONFLICT');
    expect(dup.error.message).toContain('smoke-test');
    expect(dup.error.hint).toMatch(/--slug/);

    // And the flag the hint names is the way out.
    const withSlug = ok<{ slug: string }>(
      ['workspace', 'create', '--name', 'smoke test', '--slug', 'smoke-test-2'],
      env,
    );
    expect(withSlug.slug).toBe('smoke-test-2');
  });

  it('connection setup describes inputs and human steps', () => {
    const r = ok<{ inputs: Array<{ name: string }>; humanSteps: Array<{ human_url: string }> }>(
      ['connection', 'setup', 'github'],
      env,
    );
    expect(r.inputs.map((i) => i.name)).toEqual([
      'app_id',
      'client_id',
      'client_secret',
      'webhook_secret',
      'pem',
      'org',
      'token',
    ]);
    expect(r.humanSteps[0]?.human_url).toContain('registering-a-github-app-from-a-manifest');
    expect(r.humanSteps.some((step) => step.human_url.includes('github.com/settings/tokens'))).toBe(
      true,
    );
  });

  it('connection create validates config and stores the connector name', () => {
    const bad = fail(['connection', 'create', '--kind', 'github', '--config', '{}'], env);
    expect(bad.code).toBe(2);
    expect(bad.error.code).toBe('USAGE');
    expect(bad.error.message).toMatch(/org/);

    const dry = ok(
      [
        'connection',
        'create',
        '--kind',
        'slack-export',
        '--config',
        JSON.stringify({ path: ZIP }),
        '--dry-run',
      ],
      env,
    );
    expect(dry.dryRun).toBe(true);

    const a = ok<{ id: string; config: Record<string, unknown>; missingCredentials: string[] }>(
      [
        'connection',
        'create',
        '--kind',
        'slack-export',
        '--name',
        'export A',
        '--config',
        JSON.stringify({ path: ZIP }),
      ],
      env,
    );
    expect(a.config).toMatchObject({
      path: ZIP,
      connector: 'slack-export',
      storeMessageText: false,
    });
    expect(a.missingCredentials).toEqual([]);
    connA = a.id;
    const b = ok<{ id: string }>(
      [
        'connection',
        'create',
        '--kind',
        'slack-export',
        '--name',
        'export B',
        '--config',
        JSON.stringify({ path: ZIP }),
      ],
      env,
    );
    connB = b.id;

    const list = ok<{ connections: Array<{ id: string; connector: string }> }>(
      ['connection', 'list'],
      env,
    );
    expect(list.connections.map((c) => c.id).sort()).toEqual([connA, connB].sort());
    expect(list.connections[0]?.connector).toBe('slack-export');

    // The fixture ZIP is outside the import directory: a terminal reads it, but
    // a queued run would not, and verify says so rather than only "ok".
    const importDir = join(tmpdir(), `ocmgr-smoke-imports-${randomUUID()}`);
    const verify = ok<{ ok: boolean; warnings?: string[] }>(['connection', 'verify', connA], {
      ...env,
      OCMGR_IMPORT_DIR: importDir,
    });
    expect(verify.ok).toBe(true);
    expect(verify.warnings).toEqual([expect.stringContaining(`outside ${join(importDir, ws)}`)]);
    expect(verify.warnings?.[0]).toContain(`ocmgr connection update ${connA}`);
  });

  /**
   * `connection verify` on a Slack connection prints
   * `ocmgr connection update <id> --config \'{"teamId":"T…"}\'`, and this is
   * that command actually doing it, through the compiled binary and the real
   * connector schema.
   *
   * The other half of the loop — verify then reporting `teamIdMatches: true` —
   * needs Slack to answer `auth.test`, so it lives in the connector\'s recorded
   * fixture test (`packages/connectors/slack/test/api.test.ts`). What is proved
   * here is that the config `verify` reads is the config this command wrote.
   */
  it('connection update merges into the stored config, and --replace does not', () => {
    const created = ok<{ id: string; config: Record<string, unknown> }>(
      ['connection', 'create', '--kind', 'slack', '--name', 'api', '--config', '{"history":false}'],
      env,
    );
    const slackConn = created.id;
    expect(created.config).toMatchObject({ history: false, connector: 'slack' });

    // A dry run reports the real change and writes none of it.
    const dry = ok<{ dryRun: boolean; changed: string[] }>(
      ['connection', 'update', slackConn, '--config', '{"teamId":"T0ACME"}', '--dry-run'],
      env,
    );
    expect(dry.dryRun).toBe(true);
    expect(dry.changed).toEqual(['teamId']);
    const afterDry = ok<{ connections: Array<{ id: string; teamId?: string }> }>(
      ['connection', 'list'],
      env,
    );
    expect(afterDry.connections.find((c) => c.id === slackConn)?.teamId).toBeUndefined();

    const updated = ok<{ config: Record<string, unknown>; changed: string[] }>(
      ['connection', 'update', slackConn, '--config', '{"teamId":"T0ACME"}'],
      env,
    );
    // Merged: `history` was never mentioned and is still there, and the
    // connector name the row was created with survives.
    expect(updated.config).toMatchObject({
      teamId: 'T0ACME',
      history: false,
      connector: 'slack',
    });
    expect(updated.changed).toEqual(['teamId']);

    // It really is stored, which is what `verify` reads back as configuredTeamId.
    const listed = ok<{ connections: Array<{ id: string; teamId?: string }> }>(
      ['connection', 'list'],
      env,
    );
    expect(listed.connections.find((c) => c.id === slackConn)?.teamId).toBe('T0ACME');
    expect(listed.connections.find((c) => c.id === slackConn)).not.toHaveProperty('config');
    expect(listed.connections.find((c) => c.id === slackConn)).not.toHaveProperty('credentials');

    expect(
      ok<{ changed: string[] }>(
        ['connection', 'update', slackConn, '--config', '{"teamId":"T0ACME"}'],
        env,
      ).changed,
    ).toEqual([]);

    // `null` unsets a key; `--replace` drops everything not sent.
    expect(
      ok<{ config: Record<string, unknown> }>(
        ['connection', 'update', slackConn, '--config', '{"teamId":null}'],
        env,
      ).config.teamId,
    ).toBeUndefined();
    const replaced = ok<{ config: Record<string, unknown> }>(
      [
        'connection',
        'update',
        slackConn,
        '--replace',
        '--config',
        '{"history":true,"teamId":"T0ACME"}',
      ],
      env,
    );
    expect(replaced.config).toMatchObject({ history: true, teamId: 'T0ACME', connector: 'slack' });

    // A config the connector\'s own schema rejects, at the call that broke it.
    const bad = fail(['connection', 'update', slackConn, '--config', '{"teamId":""}'], env);
    expect(bad.code).toBe(2);
    expect(bad.error.code).toBe('USAGE');

    // A credential is refused rather than silently dropped by the schema.
    const secret = fail(
      ['connection', 'update', slackConn, '--config', '{"token":"xoxb-nope"}'],
      env,
    );
    expect(secret.code).toBe(2);
    expect(secret.error.code).toBe('USAGE');
    expect(secret.error.hint).toMatch(/SLACK_BOT_TOKEN/);
    expect(JSON.stringify(secret.error)).not.toContain('xoxb-nope');

    const missing = fail(
      ['connection', 'update', '00000000-0000-4000-8000-000000000000', '--config', '{}'],
      env,
    );
    expect(missing.code).toBe(3);
    expect(missing.error.code).toBe('NOT_FOUND');
  });

  it('ingest runs the importer to completion and is idempotent', () => {
    const r = ok<Record<string, number | boolean | null>>(['ingest', connA, '--pages', '1'], env);
    expect(r.connector).toBe('slack-export');
    expect(r.done).toBe(true);
    expect(r.identitiesCreated).toBe(2);
    // 5 messages/reactions/joins plus the `deactivated` event for Bob's
    // deleted account (packages/connectors/slack/test/export.test.ts).
    expect(r.activityEvents).toBe(7);
    expect(r.nextCursor).toBeNull();
    const again = ok<Record<string, number>>(['ingest', connA], env);
    expect(again.identitiesCreated).toBe(0);
    expect(again.observations).toBe(0);
    expect(again.activityEventsSkipped).toBe(7);
    // A dry run does the real work in a rolled-back transaction, so it reports
    // what the pages would do — and leaves nothing behind.
    const dry = ok<Record<string, unknown>>(['ingest', connB, '--dry-run'], env);
    expect(dry.dryRun).toBe(true);
    expect(dry.ingestRunId).toBeNull();
    expect(dry.identitiesCreated).toBe(2);
    expect(dry.activityEvents).toBe(7);
    const afterDry = ok<{ identities: { total: number } }>(['stats'], env);
    expect(afterDry.identities.total).toBe(2);
    ok(['ingest', connB], env);
  });

  it('avatars hash is wired up and reports an empty scope as zero work', () => {
    // Deliberately scoped to a connection that has nothing, so the smoke test
    // stays hermetic: the fetching itself is covered against a real Postgres
    // with an injected fetcher in packages/engine/test/avatars.test.ts.
    const r = ok<{ candidates: number; fetched: number; remaining: number }>(
      ['avatars', 'hash', '--connection', '00000000-0000-0000-0000-000000000000'],
      env,
    );
    expect(r).toMatchObject({ candidates: 0, fetched: 0, remaining: 0 });

    // `--dry-run` is a root option, so the subcommand has to read it through
    // `optsWithGlobals`; assert it arrives rather than that help lists it.
    const dry = ok<{ dryRun?: boolean; candidates: number }>(
      ['avatars', 'hash', '--connection', '00000000-0000-0000-0000-000000000000', '--dry-run'],
      env,
    );
    expect(dry.candidates).toBe(0);

    const help = cli(['avatars', 'hash', '--help'], env);
    expect(help.stdout).toMatch(/--limit/);
    expect(help.stdout).toMatch(/--connection/);
  });

  it('previews and applies the same links when key counts need a recount', async () => {
    const url = new URL(databaseUrl() as string);
    url.pathname = `/${dbName}`;
    const owner = new pg.Client({ connectionString: url.toString() });
    await owner.connect();
    try {
      // A stale over-cap count suppresses the real fixture pairs unless scoring
      // sees the preview's own recount. Neither recount nor links may persist.
      const stale = await owner.query(
        'update identity_key_counts set n = 1000000 where workspace_id = $1',
        [ws],
      );
      expect(stale.rowCount).toBeGreaterThan(0);
      const dry = ok<{ dryRun: boolean; links: { total: number } }>(['match', '--dry-run'], env);
      expect(dry.dryRun).toBe(true);
      expect(dry.links.total).toBe(2);
      const rows = await owner.query('select n from identity_key_counts where workspace_id = $1', [
        ws,
      ]);
      expect(rows.rows.every((row) => row.n === 1000000)).toBe(true);
    } finally {
      await owner.end();
    }
    const r = ok<{
      links: { total: number; byMethod: Record<string, number> };
      candidates: number;
    }>(['match', '--all'], env);
    expect(r.links.byMethod).toEqual({ probabilistic: 2 });
    const stats = ok<{ links: { open: number } }>(['stats'], env);
    expect(stats.links.open).toBe(2);
  });

  /**
   * A dry run cannot rebuild keys an older key version wrote (each page would
   * commit), and scoring them answers a question nobody asked, so it refuses
   * unless told to. A real run rebuilds first.
   */
  it('match --dry-run refuses stale keys unless --allow-stale-keys, and a real match rebuilds them', async () => {
    // As a pre-upgrade release left them: on the CLI's own database.
    const u = new URL(databaseUrl() as string);
    u.pathname = `/${dbName}`;
    const owner = new pg.Client({ connectionString: u.toString() });
    await owner.connect();
    try {
      const stamped = await owner.query(
        'update identity_keys set key_version = null where workspace_id = $1',
        [ws],
      );
      expect(stamped.rowCount).toBeGreaterThan(0);
    } finally {
      await owner.end();
    }
    const refused = fail(['match', '--dry-run'], env);
    expect(refused.code).toBe(4);
    expect(refused.error.code).toBe('DATABASE');
    expect(refused.error.hint).toContain('--allow-stale-keys');
    const stale = ok<{ dryRun: boolean; keysBehind?: boolean }>(
      ['match', '--dry-run', '--allow-stale-keys'],
      env,
    );
    expect(stale).toMatchObject({ dryRun: true, keysBehind: true });
    expect(fail(['match', '--allow-stale-keys'], env).error.code).toBe('USAGE');
    const real = ok<{ keysRebuilt?: { rebuilt: boolean; behind: boolean } }>(
      ['match', '--all'],
      env,
    );
    expect(real.keysRebuilt).toMatchObject({ rebuilt: true, behind: false });
    const after = ok<{ dryRun: boolean; keysBehind?: boolean }>(['match', '--dry-run'], env);
    expect(after.keysBehind).toBeUndefined();
  });

  it('profiles rebuild and stats/export read back the graph', () => {
    const p = ok<{ members: number }>(['profiles', 'rebuild'], env);
    expect(p.members).toBe(2);
    const s = ok<{
      identities: { total: number; bySource: Record<string, number>; provenance: number };
      members: {
        active: number;
        tombstone: number;
        multiIdentity: number;
        community: number;
        bySource: Record<string, number>;
      };
      review: { open: number };
    }>(['stats'], env);
    expect(s.identities).toEqual({ total: 4, accounts: 4, bySource: { slack: 4 }, provenance: 0 });
    // No team domains set, so "the community" is everybody — which is what a
    // fresh workspace should report, and the state a customer stays in until
    // they tell us which addresses are their own.
    expect(s.members).toEqual({
      active: 2,
      tombstone: 2,
      multiIdentity: 2,
      community: 2,
      bySource: { slack: 2 },
    });
    expect(s.review.open).toBe(0);

    const csv = cli(['export', '--format', 'csv'], env);
    expect(csv.code).toBe(0);
    const lines = csv.stdout.trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(
      'member_id,name,handle,email,company,title,location_city,identity_count,identities',
    );
    expect(csv.stdout).toContain('Alice Example,alice,alice@acme.io');
    const json = ok<{ members: Array<{ identities: unknown[] }> }>(
      ['export', '--format', 'json'],
      env,
    );
    expect(json.members).toHaveLength(2);
    expect(json.members.every((m) => m.identities.length === 2)).toBe(true);

    const text = cli(['stats'], env);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain('identities:\n  total: 4');
  });

  it('review export-html writes a self-contained file and --json prints the queue', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-review-'));
    tempDirs.push(dir);
    const file = join(dir, 'queue.html');
    const r = ok<{ file: string; items: unknown[]; total: number; limit: number }>(
      ['review', 'export-html', '--out', file, '--limit', '10'],
      env,
    );
    expect(r.file).toBe(file);
    expect(r.total).toBe(0);
    expect(r.items).toEqual([]);
    const html = readFileSync(file, 'utf8');
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('No open review items');
    expect(html).not.toMatch(/<script src=|<link /);
    // Owner-only, and a second run refuses to replace the page it wrote.
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const again = fail(['review', 'export-html', '--out', file, '--limit', '10'], env);
    expect(again.code).toBe(2);
    expect(again.error.hint).toMatch(/--force/);
    expect(readFileSync(file, 'utf8')).toBe(html);
    // --force replaces the fixed output path while keeping it owner-only.
    writeFileSync(file, 'stale', { mode: 0o644 });
    chmodSync(file, 0o644);
    ok(['review', 'export-html', '--out', file, '--limit', '10', '--force'], env);
    expect(readFileSync(file, 'utf8').startsWith('<!doctype html>')).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const dry = cli(['review', 'export-html', '--out', join(dir, 'never.html'), '--dry-run'], env);
    expect(dry.code).toBe(0);
    expect(existsSync(join(dir, 'never.html'))).toBe(false);
    const bad = fail(['review', 'export-html', '--status', 'weird'], env);
    expect(bad.code).toBe(2);
  });

  it('spike --fixture runs the whole pipeline into a fresh workspace', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-spike-'));
    tempDirs.push(dir);
    const dry = ok<{ dryRun: boolean; steps: string[] }>(
      ['spike', '--name', 'Spike Smoke', '--fixture', '500', '--out', dir, '--dry-run'],
      env,
    );
    expect(dry.dryRun).toBe(true);
    expect(dry.steps).toContain('ingest fixture-csv (all pages)');

    const nothing = fail(['spike', '--name', 'Nothing'], env);
    expect(nothing.code).toBe(2);
    expect(nothing.error.hint).toMatch(/--fixture/);

    const oldReview = join(dir, 'spike-smoke.review-queue.html');
    writeFileSync(oldReview, 'previous report');
    chmodSync(oldReview, 0o644);

    const r = ok<{
      workspaceId: string;
      slug: string;
      identities_by_source: Record<string, number>;
      deterministic_links: { total: number; by_rule: Record<string, number> };
      probabilistic_auto_links: number;
      review_open: number;
      members: number;
      singletons: number;
      top_signals: Array<{ signal: string }>;
      timings_ms: Record<string, number>;
      review_html: string;
      summary_json: string;
      fixture: { db_truth: { precision: number; uncovered: number }; harness: { ms: number } };
      ingest: Array<{ kind: string; pages: number; identitiesCreated: number }>;
    }>(['spike', '--name', 'Spike Smoke', '--fixture', '500', '--out', dir, '--limit', '20'], env);
    expect(r.slug).toBe('spike-smoke');
    expect(r.workspaceId).toMatch(/^[0-9a-f-]{36}$/);
    // One connection per fixture connector, second Slack workspace and second
    // forum included: the database pipeline has to see the
    // same-kind cross-connection pairs the in-memory harness sees.
    expect(r.ingest.map((i) => i.kind)).toEqual([
      'fixture-slack',
      'fixture-slack-2',
      'fixture-discourse',
      'fixture-discourse-2',
      'fixture-github',
      'fixture-csv',
    ]);
    for (const kind of ['fixture-slack-2', 'fixture-discourse-2']) {
      const run = r.ingest.find((i) => i.kind === kind);
      expect(run?.identitiesCreated, `${kind} ingested nothing`).toBeGreaterThan(0);
    }
    expect(Object.keys(r.identities_by_source).sort()).toEqual([
      'csv',
      'discourse',
      'github',
      'slack',
    ]);
    expect(r.deterministic_links.total).toBeGreaterThan(0);
    expect(r.deterministic_links.by_rule.verified_email).toBeGreaterThan(0);
    expect(r.probabilistic_auto_links).toBeGreaterThan(0);
    expect(r.review_open).toBeGreaterThan(0);
    expect(r.members).toBeGreaterThan(r.singletons);
    expect(r.top_signals.length).toBeGreaterThan(0);
    expect(r.timings_ms.match).toBeGreaterThan(0);
    expect(r.fixture.db_truth.uncovered).toBe(0);
    expect(r.fixture.db_truth.precision).toBeGreaterThanOrEqual(0.98);
    expect(statSync(r.summary_json).mode & 0o777).toBe(0o600);
    expect(statSync(r.review_html).mode & 0o777).toBe(0o600);
    const html = readFileSync(r.review_html, 'utf8');
    expect(html.match(/<article class="item"/g)?.length).toBe(Math.min(20, r.review_open));
    // Masked: no email-shaped token survives except the j***@domain form.
    const raw = html.match(/[A-Za-z0-9._%+-]{2,}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? [];
    expect(raw.filter((e) => !e.includes('***@'))).toEqual([]);

    const q = ok<{ items: Array<{ a: { emails: string[] }; signals: unknown[] }>; total: number }>(
      [
        'review',
        'export-html',
        '--workspace',
        r.workspaceId,
        '--out',
        join(dir, 'q.html'),
        '--limit',
        '5',
      ],
      env,
    );
    expect(q.total).toBe(r.review_open);
    expect(q.items).toHaveLength(Math.min(5, r.review_open));
    spiked = r.workspaceId;
  });

  /**
   * The other half of the parity rule (ADR 0019): the MCP smoke test proves the
   * tools, and this proves the commands behind them run the same code — the
   * decision below lands as `method: review`, actor `user`, exactly as the tool
   * writes it with actor `api`.
   */
  it('members and review commands read the graph and decide an item', () => {
    const at = (args: string[]) => [...args, '--workspace', spiked];

    const found = ok<{ members: Array<{ memberId: string; sources: string[] }>; total: number }>(
      at(['members', 'search', '--limit', '5']),
      env,
    );
    expect(found.total).toBeGreaterThan(0);
    const memberId = found.members[0]?.memberId as string;

    const compact = ok<{ emails?: string[]; identities: unknown[] }>(
      at(['members', 'show', memberId]),
      env,
    );
    expect(compact.emails).toBeUndefined();
    expect(compact.identities.length).toBeGreaterThan(0);
    const full = ok<{ emails?: string[] }>(
      at(['members', 'show', memberId, '--fields', 'emails']),
      env,
    );
    expect(Array.isArray(full.emails)).toBe(true);

    const explained = ok<{ links: unknown[]; identities: unknown[] }>(
      at(['members', 'explain', memberId]),
      env,
    );
    expect(explained.identities.length).toBeGreaterThan(0);

    ok<{ events: unknown[] }>(at(['activity', '--limit', '5']), env);

    const queue = ok<{ items: Array<{ id: string }>; total: number }>(
      at(['review', 'list', '--limit', '1']),
      env,
    );
    expect(queue.total).toBeGreaterThan(0);
    const itemId = queue.items[0]?.id as string;

    const needsDecision = fail(at(['review', 'decide', itemId]), env);
    expect(needsDecision.code).toBe(2);
    expect(needsDecision.error.message).toMatch(/--merge/);

    const dryRun = ok<{ dryRun: boolean; status: string }>(
      at(['review', 'decide', itemId, '--merge', '--reason', 'dry run', '--dry-run']),
      env,
    );
    expect(dryRun.dryRun).toBe(true);
    const stillOpen = ok<{ items: Array<{ id: string }> }>(
      at(['review', 'list', '--limit', '1']),
      env,
    );
    expect(stillOpen.items[0]?.id).toBe(itemId);

    const decided = ok<{ status: string; linkId?: string; alreadyDecided: boolean }>(
      at(['review', 'decide', itemId, '--merge', '--reason', 'smoke: same person']),
      env,
    );
    expect(decided.status).toBe('accepted');
    expect(decided.alreadyDecided).toBe(false);

    const accepted = ok<{ total: number }>(at(['review', 'list', '--status', 'accepted']), env);
    expect(accepted.total).toBe(1);

    const fragment = ok<{ observationsWritten: number; linked: boolean }>(
      at([
        'members',
        'add-fragment',
        memberId,
        '--source',
        'manual',
        '--field',
        'title',
        '--value',
        'Community lead',
      ]),
      env,
    );
    expect(fragment.observationsWritten).toBe(1);
    expect(fragment.linked).toBe(true);

    const impostor = fail(
      at([
        'members',
        'add-fragment',
        memberId,
        '--source',
        'slack',
        '--field',
        'title',
        '--value',
        'Impostor',
      ]),
      env,
    );
    expect(impostor.code).toBe(2);
    expect(impostor.error.code).toBe('USAGE');

    const missing = fail(at(['members', 'show', '00000000-0000-0000-0000-000000000000']), env);
    expect(missing.code).toBe(3);
    expect(missing.error.code).toBe('NOT_FOUND');
  });

  it('fails with structured errors and exit codes', () => {
    const noDb = fail(['stats'], { ...env, DATABASE_URL: undefined });
    expect(noDb.code).toBe(2);
    expect(noDb.error).toMatchObject({ code: 'CONFIG' });
    expect(noDb.error.hint).toMatch(/DATABASE_URL/);

    const noWs = fail(['stats'], { ...env, OCMGR_WORKSPACE: undefined });
    expect(noWs.code).toBe(2);
    expect(noWs.error.code).toBe('USAGE');

    const missing = fail(['ingest', '00000000-0000-0000-0000-000000000000'], env);
    expect(missing.code).toBe(3);
    expect(missing.error.code).toBe('NOT_FOUND');

    // An absent organisation is NOT_FOUND (exit 3), not an internal error.
    const noOrg = fail(['organisations', 'tag', 'domain:nobody.test', 'customer'], env);
    expect(noOrg.code).toBe(3);
    expect(noOrg.error.code).toBe('NOT_FOUND');
    expect(noOrg.error.message).toMatch(/domain:nobody\.test/);

    const usage = cli(['export', '--format', 'xml'], env);
    expect(usage.code).toBe(2);

    // A connector that cannot read its source is exit 5, not "file a bug".
    const broken = ok<{ id: string }>(
      [
        'connection',
        'create',
        '--kind',
        'slack-export',
        '--name',
        'missing zip',
        '--config',
        JSON.stringify({ path: join(tmpdir(), 'does-not-exist-cf.zip') }),
      ],
      env,
    );
    const connectorFailure = fail(['ingest', broken.id], env);
    expect(connectorFailure.code).toBe(5);
    expect(connectorFailure.error.code).toBe('CONNECTOR');
    expect(connectorFailure.error.message).toMatch(/slack-export/);
    // The connection is marked so `connection list` can find what is broken.
    const listed = ok<{ connections: Array<{ id: string; status: string }> }>(
      ['connection', 'list'],
      env,
    );
    expect(listed.connections.find((c) => c.id === broken.id)?.status).toBe('error');

    // A secret in --config is silently dropped by the connector's schema, so it
    // has to be refused where it is written, naming the variable to export.
    const secret = fail(
      [
        'connection',
        'create',
        '--kind',
        'github',
        '--config',
        JSON.stringify({ org: 'x', token: 'ghp_notarealtoken' }),
      ],
      env,
    );
    expect(secret.code).toBe(2);
    expect(secret.error.code).toBe('USAGE');
    expect(secret.error.hint).toMatch(/GITHUB_TOKEN/);
    expect(JSON.stringify(secret.error)).not.toContain('ghp_notarealtoken');

    // Two scopes, one run: say so rather than quietly picking one.
    const bothScopes = fail(
      ['match', '--all', '--identity', '00000000-0000-0000-0000-000000000000'],
      env,
    );
    expect(bothScopes.code).toBe(2);
    expect(bothScopes.error.code).toBe('USAGE');

    // --dry-run must not write the file it names.
    const dir = mkdtempSync(join(tmpdir(), 'cf-export-'));
    tempDirs.push(dir);
    const file = join(dir, 'members.csv');
    const dryExport = ok<{ dryRun: boolean; file: string }>(
      ['export', '--format', 'csv', '--out', file, '--dry-run'],
      env,
    );
    expect(dryExport.dryRun).toBe(true);
    expect(existsSync(file)).toBe(false);
    ok(['export', '--format', 'csv', '--out', file], env);
    expect(existsSync(file)).toBe(true);

    // Commander's own usage errors keep the JSON error contract.
    const unknownOption = fail(['stats', '--nope'], env);
    expect(unknownOption.code).toBe(2);
    expect(unknownOption.error.code).toBe('USAGE');
    expect(unknownOption.error.message).toMatch(/--nope/);

    const help = cli(['--help'], env);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('ingest');
  });

  it('doctor reports the whole installation, through the real binary', () => {
    const result = cli(['doctor', '--json'], env);
    const r = JSON.parse(result.stdout) as {
      ok: boolean;
      checks: { name: string; status: string; ok: boolean; docs_url: string; hint?: string }[];
      summary: { ok: number; failed: number; skipped: number };
    };
    expect(result.code).toBe(r.ok ? 0 : 1);
    // Source checkouts do not install the image's optional public piece pins.
    // All other checks must pass; installer and image tests verify those pins.
    for (const failed of r.checks.filter((c) => !c.ok && c.status !== 'skipped')) {
      expect(failed.name, JSON.stringify(failed)).toBe('pieces');
      expect(failed.hint).toBeTruthy();
    }
    const byName = Object.fromEntries(r.checks.map((c) => [c.name, c.status]));
    // The database half must actually have run; an all-skipped report would
    // pass `ok: true` while proving nothing.
    for (const name of ['postgres', 'extensions', 'migrations', 'app_role', 'rls']) {
      expect(byName[name], name).toBe('ok');
    }
    expect(r.checks.every((c) => c.docs_url.startsWith('https://'))).toBe(true);
  });

  it('doctor --init writes a file and re-running it changes nothing', () => {
    // Use the compiled binary because Node claims `--env-file` wherever it
    // appears in argv, so the flag must be `--out`. Only a real process
    // exercises that argument parsing.
    const dir = mkdtempSync(join(tmpdir(), 'cf-smoke-env-'));
    tempDirs.push(dir);
    const path = join(dir, '.env');
    const first = ok<{ created: boolean; added: string[] }>(
      ['doctor', '--init', '--out', path],
      env,
    );
    expect(first.created).toBe(true);
    expect(first.added).toContain('DATABASE_URL');
    const written = readFileSync(path, 'utf8');
    // Compose must read the generated URL literally, including dollar signs.
    expect(written).toMatch(/^DATABASE_URL='postgres:\/\/[^'\r\n]+'$/m);
    const settings = parseEnv(written);
    expect(settings.POSTGRES_PASSWORD).toBeTruthy();
    expect(new pg.Client({ connectionString: settings.DATABASE_URL })).toMatchObject({
      host: 'db',
      port: 5432,
      user: settings.POSTGRES_USER,
      database: settings.POSTGRES_DB,
      password: settings.POSTGRES_PASSWORD,
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);

    const second = ok<{ created: boolean; added: string[]; kept: string[] }>(
      ['doctor', '--init', '--out', path],
      env,
    );
    expect(second.created).toBe(false);
    expect(second.added).toEqual([]);
    expect(readFileSync(path, 'utf8')).toBe(written);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('doctor fails, and exits non-zero, when the database is not there', () => {
    const r = cli(['doctor', '--json'], {
      DATABASE_URL: 'postgres://nobody:nobody@127.0.0.1:1/nothing',
      OCMGR_WORKSPACE: undefined,
    });
    expect(r.code).not.toBe(0);
    const report = JSON.parse(r.stdout) as {
      ok: boolean;
      checks: { name: string; status: string; detail?: string; hint?: string }[];
    };
    expect(report.ok).toBe(false);
    const postgres = report.checks.find((c) => c.name === 'postgres');
    expect(postgres?.status).toBe('failed');
    expect(postgres?.hint).toBeTruthy();
    // The checks behind it are reported as blocked, not as repeated copies of the
    // same connection error: extensions, migrations, app_role, rls, auth_role, vault.
    expect(
      report.checks.filter((c) => c.detail?.includes('Postgres is unreachable')).map((c) => c.name),
    ).toEqual(['extensions', 'migrations', 'app_role', 'rls', 'auth_role', 'vault']);
  });

  it('migrate --dry-run fails loudly when the database is unreachable', () => {
    const r = fail(['migrate'], {
      DATABASE_URL: 'postgres://nobody:nobody@127.0.0.1:1/nothing',
      OCMGR_WORKSPACE: undefined,
    });
    expect(r.code).toBe(4);
    expect(r.error.code).toBe('DATABASE');
  });
  // -------------------------------------------------------------------------
  // The bootstrap: handing the instance to a human
  // -------------------------------------------------------------------------

  /** The environment an instance with sign-in configured actually runs in. */
  it('rejects unknown tenant selections for reads, writes, previews and auth-only commands', () => {
    const missing = '00000000-0000-4000-8000-000000000000';
    for (const command of [
      ['stats'],
      ['jobs', 'status'],
      ['members', 'search'],
      ['workspace', 'settings', 'show'],
      ['apikey', 'create', '--name', 'absent', '--dry-run'],
      ['admin', 'user', 'list'],
      ['mcp'],
    ]) {
      for (const selection of ['flag', 'env']) {
        const result = fail(selection === 'flag' ? [...command, '--workspace', missing] : command, {
          ...env,
          OCMGR_WORKSPACE: selection === 'env' ? missing : ws,
        });
        expect(result, command.join(' ')).toMatchObject({
          code: 3,
          stdout: '',
          error: { code: 'NOT_FOUND' },
        });
      }
    }
    expect(
      ok<{ workspaces: { id: string }[] }>(['workspace', 'list'], {
        ...env,
        OCMGR_WORKSPACE: missing,
      }).workspaces.some((row) => row.id === ws),
    ).toBe(true);
  });

  it('prints API key secrets once and includes terminal attribution and repeat-revoke status', () => {
    const created = cli(['apikey', 'create', '--name', 'operator-test', '--json'], env);
    expect(created.code).toBe(0);
    const key = JSON.parse(created.stdout);
    expect(created.stdout.split(key.token)).toHaveLength(2);
    expect(created.stderr).not.toContain(key.token);
    expect(key.tryIt).toContain('$OCMGR_API_KEY');
    const keys = ok<{ keys: { id: string; createdBy: unknown }[] }>(['apikey', 'list'], env).keys;
    expect(keys.find((row) => row.id === key.id)?.createdBy).toEqual({
      type: 'terminal',
      label: 'created at a terminal',
    });
    expect(ok(['apikey', 'revoke', key.id], env)).toMatchObject({
      revoked: true,
      alreadyRevoked: false,
    });
    expect(ok(['apikey', 'revoke', key.id], env)).toMatchObject({
      revoked: false,
      alreadyRevoked: true,
    });
  });

  const withSignIn = (base: Record<string, string>) => ({
    ...base,
    OCMGR_AUTH_SECRET: 'a'.repeat(48),
    OCMGR_PUBLIC_URL: 'https://ocmgr.test',
  });

  it('admin user create makes the first owner and prints a link', () => {
    const r = ok<{
      email: string;
      workspaceId: string;
      role: string;
      created: boolean;
      joined: boolean;
      signInUrl: string;
      emailed: boolean;
    }>(['admin', 'user', 'create', '--email', 'Owner@Example.com'], withSignIn(env));
    expect(r.email).toBe('owner@example.com');
    expect(r.workspaceId).toBe(ws);
    expect(r.role).toBe('owner');
    expect(r.created).toBe(true);
    expect(r.joined).toBe(true);
    // No SMTP configured, so the link is the output — an agent finishing an
    // install reads it with `jq -r .signInUrl`.
    expect(r.emailed).toBe(false);
    expect(r.signInUrl).toMatch(/^https:\/\/ocmgr\.test\/auth\/magic-link\/verify\?/);
  });

  it('validates bootstrap previews and prints a usable invitation link without SMTP', () => {
    expect(
      fail(['admin', 'user', 'create', '--email', 'not-an-email', '--dry-run'], withSignIn(env))
        .code,
    ).toBe(2);
    const invited = ok<{ invitationId: string; inviteUrl: string; emailed: boolean; role: string }>(
      ['admin', 'user', 'invite', '--email', 'invited@example.com'],
      withSignIn(env),
    );
    expect(invited).toMatchObject({ emailed: false, role: 'member' });
    expect(invited.inviteUrl).toBe(`https://ocmgr.test/invitations/${invited.invitationId}`);
    expect(ok(['admin', 'user', 'cancel-invite', invited.invitationId], env)).toMatchObject({
      canceled: true,
    });
  });

  it('refuses an unknown agent connection instead of reporting a successful no-op', () => {
    for (const flags of [[], ['--dry-run']]) {
      const result = fail(
        [
          'admin',
          'agent',
          'disconnect',
          '--client-id',
          'missing',
          '--user-id',
          'missing',
          ...flags,
        ],
        withSignIn(env),
      );
      expect(result).toMatchObject({ code: 3, error: { code: 'NOT_FOUND' } });
    }
  });

  it('running it again is not an error, and does not re-create anybody', () => {
    const r = ok<{ created: boolean; joined: boolean; signInUrl: string }>(
      ['admin', 'user', 'create', '--email', 'owner@example.com'],
      withSignIn(env),
    );
    expect(r.created).toBe(false);
    expect(r.joined).toBe(false);
    // A fresh link every time: this is also how somebody gets back in.
    expect(r.signInUrl).toMatch(/token=/);
  });

  it('says which variable is missing rather than failing at the link', () => {
    const noSecret = fail(['admin', 'user', 'create', '--email', 'x@example.com'], {
      ...env,
      OCMGR_PUBLIC_URL: 'https://ocmgr.test',
    });
    expect(noSecret.code).toBe(2);
    expect(noSecret.error.code).toBe('CONFIG');
    expect(noSecret.error.message).toMatch(/OCMGR_AUTH_SECRET/);

    const noUrl = fail(['admin', 'user', 'create', '--email', 'x@example.com'], {
      ...env,
      OCMGR_AUTH_SECRET: 'a'.repeat(48),
      OCMGR_PUBLIC_URL: undefined,
    });
    expect(noUrl.code).toBe(2);
    expect(noUrl.error.message).toMatch(/OCMGR_PUBLIC_URL/);
  });

  it('refuses a workspace that is not there, before writing an account', () => {
    const r = fail(
      ['admin', 'user', 'create', '--email', 'ghost@example.com'],
      withSignIn({ ...env, OCMGR_WORKSPACE: '00000000-0000-4000-8000-000000000000' }),
    );
    expect(r.code).toBe(3);
    expect(r.error.code).toBe('NOT_FOUND');
  });

  it('doctor reports sign-in: configured, unconfigured, and wrong', () => {
    const read = (e: Record<string, string | undefined>) => {
      const r = cli(['doctor', '--json'], e);
      return new Map(
        (
          JSON.parse(r.stdout) as {
            checks: { name: string; status: string; detail: string; hint?: string }[];
          }
        ).checks.map((c) => [c.name, c]),
      );
    };

    const configured = read(withSignIn(env));
    expect(configured.get('auth_secret')?.status).toBe('ok');
    expect(configured.get('auth_role')?.status).toBe('ok');
    // https, so the cookie can be Secure and this is the happy answer.
    expect(configured.get('cookie_security')?.status).toBe('ok');
    // No SMTP: skipped, not failed — a single-operator instance reads the log.
    expect(configured.get('smtp')?.status).toBe('skipped');
    expect(configured.get('smtp')?.detail).toMatch(/printed to the server log/);

    // An API-key-only instance is not a broken one.
    const bare = read(env);
    expect(bare.get('auth_secret')?.status).toBe('skipped');
    expect(bare.get('cookie_security')?.status).toBe('skipped');

    // A session cookie that a browser will silently drop, or send in clear.
    const insecure = read({
      ...env,
      OCMGR_AUTH_SECRET: 'a'.repeat(48),
      OCMGR_PUBLIC_URL: 'http://ocmgr.example.com',
    });
    expect(insecure.get('cookie_security')?.status).toBe('failed');
    expect(insecure.get('cookie_security')?.hint).toMatch(/TLS/);

    // …but loopback over http is what a browser wants there.
    const local = read({
      ...env,
      OCMGR_AUTH_SECRET: 'a'.repeat(48),
      OCMGR_PUBLIC_URL: 'http://localhost:3000',
    });
    expect(local.get('cookie_security')?.status).toBe('ok');
  });

  it('serve turns sign-in off, rather than refusing to start, on a URL it cannot use', () => {
    /*
     * An instance that has been serving over plain http behind somebody's own
     * proxy must not stop serving `/v1` after an upgrade. `createAuth` refuses
     * that URL (ADR 0009), so `serve` reports it and carries on without a
     * sign-in surface — which is a supported deployment — and `doctor` is left
     * to say what to change.
     */
    const r = cli(['serve', '--dry-run', '--json', '--no-web'], {
      ...env,
      OCMGR_AUTH_SECRET: 'a'.repeat(48),
      OCMGR_PUBLIC_URL: 'http://ocmgr.example.com',
    });
    expect(r.code).toBe(0);
    const dry = JSON.parse(r.stdout) as { dryRun: boolean; signIn: unknown };
    expect(dry.dryRun).toBe(true);
    expect(dry.signIn).toBeNull();
    // Not silent: the reason names the variable, on stderr with the other notes.
    expect(r.stderr).toMatch(/sign-in: off/);
    expect(r.stderr).toMatch(/OCMGR_PUBLIC_URL/);
  });

  it('serve keeps sign-in on for an https URL', () => {
    const r = cli(['serve', '--dry-run', '--json', '--no-web'], withSignIn(env));
    expect(r.code).toBe(0);
    expect(
      (JSON.parse(r.stdout) as { signIn: { magicLink: boolean } | null }).signIn,
    ).toMatchObject({ magicLink: true });
  });

  it('doctor refuses a signing key that ships with ocmgr', () => {
    const r = cli(['doctor', '--json'], {
      ...env,
      OCMGR_AUTH_SECRET: 'change-me',
      OCMGR_PUBLIC_URL: 'https://ocmgr.test',
    });
    const checks = new Map(
      (
        JSON.parse(r.stdout) as { checks: { name: string; status: string; hint?: string }[] }
      ).checks.map((c) => [c.name, c]),
    );
    // Short *and* published; either alone is a failure, and the message says
    // which, because "forgeable" and "too short" are different fixes.
    expect(checks.get('auth_secret')?.status).toBe('failed');
    expect(checks.get('auth_secret')?.hint).toMatch(/forge/);
    expect(r.code).not.toBe(0);
  });
});
