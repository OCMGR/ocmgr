/**
 * `ocmgr segments fields | preview | update | history | refresh`, through the
 * compiled binary (ADR 0025).
 *
 * The engine's own suites cover the compiler and the membership diff, and
 * `apps/api/test/segments.test.ts` covers the same five capabilities over HTTP.
 * This is the third column of the parity matrix actually being *run*: the
 * commands exist, take the flags the documentation says they take, print JSON on
 * stdout, and render a bad filter as the exit code and the error shape the table
 * in AGENTS.md promises.
 *
 * A subprocess rather than a function call, because the things that break here
 * are the things a function call cannot see: a flag commander never registered,
 * a `--json` payload written to stderr, an error class that reaches the top
 * level as `INTERNAL` instead of `USAGE`.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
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

/** Everybody who is not the workspace's own staff — true of the whole fixture. */
const COMMUNITY = { field: 'contact.is_team', op: 'is', value: false };

describe.skipIf(databaseUrl() === null)('ocmgr segments', () => {
  let t: TestDatabase;
  let dbName: string;
  let env: Record<string, string>;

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
    return { code: r.code, stdout: r.stdout, error: parsed.error };
  };

  beforeAll(async () => {
    expect(existsSync(BIN)).toBe(true);
    t = await freshDatabase();
    dbName = `cf_seg_${randomUUID().replaceAll('-', '')}`;
    await t.superuser.query(`create database ${dbName} owner ${MIGRATOR}`);
    const u = new URL(databaseUrl() as string);
    u.pathname = `/${dbName}`;
    u.username = MIGRATOR;
    u.password = MIGRATOR_PASSWORD;
    env = { DATABASE_URL: u.toString() };
    ok(['migrate']);
    const ws = ok<{ id: string }>(['workspace', 'create', '--name', `Segments ${Date.now()}`]);
    env = { ...env, OCMGR_WORKSPACE: ws.id };
    // A community to filter over: the committed Slack export, through the
    // ordinary pipeline. Nothing here depends on which people it holds.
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
  });

  afterAll(async () => {
    if (t !== undefined) {
      await t.superuser
        .query(`drop database if exists ${dbName} with (force)`)
        .catch(() => undefined);
      await t.close();
    }
  });

  it('returns creator attribution consistently in create, list and status JSON', () => {
    const created = ok<{ id: string; owner: unknown }>(['segments', 'create', 'CLI owner']);
    expect(created.owner).toEqual({
      kind: 'operator',
      id: expect.any(String),
      name: expect.stringMatching(/ \(terminal\)$/),
    });
    const listed = ok<{ segments: { owner: unknown }[] }>([
      'segments',
      'list',
      '--query',
      'CLI owner',
    ]);
    expect(listed.segments[0]?.owner).toEqual(created.owner);
    expect(ok<{ owner: unknown }>(['segments', 'status', created.id]).owner).toEqual(created.owner);
  });

  it('returns current tag labels alongside stable saved references', () => {
    const tag = ok<{ id: string }>(['tags', 'create', 'Before rename']);
    const segment = ok<{ id: string }>([
      'segments',
      'create',
      'CLI references',
      '--filter-tag',
      'Before rename',
    ]);
    ok(['tags', 'update', tag.id, '--name', 'After rename']);
    const shown = ok<{
      definition: { tags: string[] };
      referenceLabels: Record<string, string>;
    }>(['segments', 'status', segment.id]);
    expect(shown.definition.tags).toEqual([tag.id]);
    expect(shown.referenceLabels).toEqual({ [tag.id]: 'After rename' });
    const updated = ok<{ definition: { filter: unknown } }>([
      'segments',
      'update',
      segment.id,
      '--filter',
      JSON.stringify({ field: 'contact.tags', op: 'any_of', value: shown.definition.tags }),
    ]);
    expect(updated.definition.filter).toEqual({
      field: 'contact.tags',
      op: 'any_of',
      value: [tag.id],
    });
    expect(
      fail(['segments', 'create', 'Unknown reference', '--filter-tag', 'not a tag']).code,
    ).toBe(2);
  });

  it('prints B6 reads and accepts --segment on all Used by lists', () => {
    const segment = ok<{ id: string }>(['segments', 'create', 'B6 audience']);
    const status = ok(['segments', 'status', segment.id]);
    expect(status).toMatchObject({
      sentence: 'Added by hand',
      teamExcluded: 0,
      usedBy: { routingRules: 0, sinks: [], reports: 0 },
      sizeHistory: [{ weekStart: expect.any(String), memberCount: 0 }],
    });
    for (const command of [
      ['routing', 'rule', 'list'],
      ['sink', 'list'],
      ['reports', 'list'],
    ]) {
      expect(cli([...command, '--segment', segment.id, '--json']).code).toBe(0);
      expect(fail([...command, '--segment', 'missing-b6-audience']).code).toBe(3);
    }
    const preview = ok(['segments', 'preview', '--filter', JSON.stringify(COMMUNITY), '--no-team']);
    expect(preview).toMatchObject({ teamExcluded: 0, sentence: expect.any(String) });
  });

  it('fields prints the vocabulary, and narrows to one group', () => {
    const all = ok<{ fields: { id: string; group: string; operators: string[] }[] }>([
      'segments',
      'fields',
    ]);
    expect(all.fields.length).toBeGreaterThan(20);
    expect(all.fields.map((f) => f.id)).toContain('contact.tags');
    expect(all.fields.find((f) => f.id === 'activity.count')?.operators).toContain('gte');

    const activity = ok<{ fields: { group: string }[] }>([
      'segments',
      'fields',
      '--group',
      'activity',
    ]);
    expect(new Set(activity.fields.map((f) => f.group))).toEqual(new Set(['activity']));
  });

  it('preview counts without saving anything', () => {
    const before = ok<{ segments: unknown[] }>(['segments', 'list']);
    const preview = ok<{ count: number; sample: { memberId: string }[] }>([
      'segments',
      'preview',
      '--filter',
      JSON.stringify(COMMUNITY),
    ]);
    expect(preview.count).toBeGreaterThan(0);
    expect(
      ok<{ count: number }>([
        'segments',
        'preview',
        '--filter',
        JSON.stringify(COMMUNITY),
        '--team',
      ]).count,
    ).toBe(preview.count);
    expect(preview.sample.length).toBe(Math.min(preview.count, 10));
    expect(ok<{ segments: unknown[] }>(['segments', 'list']).segments).toHaveLength(
      before.segments.length,
    );
  });

  it('a filter that is not one is USAGE, exit 2, with the path in the message', () => {
    const bad = fail([
      'segments',
      'preview',
      '--filter',
      JSON.stringify({ all: [COMMUNITY, { field: 'contact.compnay', op: 'contians' }] }),
    ]);
    expect(bad.code).toBe(2);
    expect(bad.error.code).toBe('USAGE');
    expect(bad.error.message).toContain('all[1]');

    // And a flag that is not JSON at all fails the same way, before the engine.
    const notJson = fail(['segments', 'preview', '--filter', '{nope']);
    expect(notJson.code).toBe(2);
    expect(notJson.error.code).toBe('USAGE');
  });

  it('create, status, update and history are one story', () => {
    const preview = ok<{ count: number }>([
      'segments',
      'preview',
      '--filter',
      JSON.stringify(COMMUNITY),
    ]);

    const created = ok<{ id: string; name: string }>([
      'segments',
      'create',
      'Community',
      '--filter',
      JSON.stringify(COMMUNITY),
    ]);
    expect(created.name).toBe('Community');

    // The count a person saw while typing is the count the segment reports.
    const status = ok<{
      memberCount: number;
      filterCount: number;
      evaluatedAt?: string;
      enteredLast7d: number;
      leftLast7d: number;
    }>(['segments', 'status', 'Community']);
    expect(status.memberCount).toBe(preview.count);
    expect(status.filterCount).toBe(preview.count);
    expect(status.evaluatedAt).toBeDefined();
    expect(status.enteredLast7d).toBe(preview.count);
    expect(status.leftLast7d).toBe(0);

    /*
     * The list must report membership counts alongside each name, avoiding a
     * status call per row. `filterCount` remains on `status`.
     */
    const listed = ok<{
      segments: {
        id: string;
        name: string;
        memberCount: number;
        evaluatedAt?: string;
        enteredLast7d: number;
        leftLast7d: number;
      }[];
    }>(['segments', 'list']);
    const row = listed.segments.find((sg) => sg.name === 'Community');
    expect(row).toBeDefined();
    expect(row?.memberCount).toBe(status.memberCount);
    expect(row?.enteredLast7d).toBe(status.enteredLast7d);
    expect(row?.leftLast7d).toBe(status.leftLast7d);
    expect(row?.evaluatedAt).toBe(status.evaluatedAt);

    // Everybody arriving is a transition, newest first, with the people named.
    type History = {
      totals: { entered: number; left: number };
      transitions: { memberId: string; name?: string; direction: string; at: string }[];
      nextCursor?: string;
    };
    const history = ok<History>(['segments', 'history', 'Community']);
    expect(history.transitions).toHaveLength(preview.count);
    expect(new Set(history.transitions.map((tr) => tr.direction))).toEqual(new Set(['entered']));
    expect(history.transitions.some((tr) => tr.name !== undefined)).toBe(true);
    const filtered = ok<History>([
      'segments',
      'history',
      'Community',
      '--direction',
      'left',
      '--include',
      'title,organisation',
      '--limit',
      '1',
    ]);
    expect(filtered.transitions).toEqual([]);
    expect(filtered.totals).toEqual({ entered: preview.count, left: 0 });
    expect(fail(['segments', 'history', 'Community', '--direction', 'invalid']).error.code).toBe(
      'USAGE',
    );
    expect(fail(['segments', 'history', 'Community', '--include', 'emails']).error.code).toBe(
      'USAGE',
    );

    const times = history.transitions.map((tr) => Date.parse(tr.at));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    // …and it pages, with the cursor carrying on where the page stopped.
    const page = ok<History>(['segments', 'history', 'Community', '--limit', '1']);
    expect(page.transitions).toHaveLength(1);
    expect(page.nextCursor).toBeDefined();
    const next = ok<History>([
      'segments',
      'history',
      'Community',
      '--limit',
      '1',
      '--cursor',
      page.nextCursor as string,
    ]);
    expect(next.transitions[0]?.memberId).not.toBe(page.transitions[0]?.memberId);

    const lastEntry = history.transitions[0];
    if (!lastEntry) throw new Error('Expected a segment entry');
    const justAfter = lastEntry.at.replace(/Z$/, '001Z');
    expect(
      ok<History>(['segments', 'history', 'Community', '--since', justAfter]).transitions,
    ).toEqual([]);

    // JavaScript accepts `--since 2026` as an instant, but Postgres does not
    // accept the raw text. Send the parsed instant that passed validation.
    const sinceYear = ok<History>(['segments', 'history', 'Community', '--since', '2026']);
    expect(sinceYear.transitions).toHaveLength(preview.count);
    const sinceFuture = ok<History>(['segments', 'history', 'Community', '--since', '2999']);
    expect(sinceFuture.transitions).toHaveLength(0);
    expect(
      ok<History>(['segments', 'history', 'Community', '--since', '9999-12-31T23:59:59.9999991Z'])
        .transitions,
    ).toEqual([]);

    // A rewritten filter moves people, and the departures are on the feed.
    ok([
      'segments',
      'update',
      'Community',
      '--name',
      'Community (narrow)',
      '--filter',
      JSON.stringify({
        all: [COMMUNITY, { field: 'contact.handle', op: 'starts_with', value: 'zzzz' }],
      }),
    ]);
    const narrowed = ok<{ name: string; memberCount: number; leftLast7d: number }>([
      'segments',
      'status',
      'Community (narrow)',
    ]);
    expect(narrowed.name).toBe('Community (narrow)');
    expect(narrowed.memberCount).toBe(0);
    expect(narrowed.leftLast7d).toBe(preview.count);
    const left = ok<{ transitions: { direction: string }[] }>([
      'segments',
      'history',
      'Community (narrow)',
      '--limit',
      '1',
    ]);
    expect(left.transitions[0]?.direction).toBe('left');
  });

  it('refresh walks the community and moves nobody the second time', () => {
    ok(['segments', 'create', 'Refreshable', '--filter', JSON.stringify(COMMUNITY)]);
    const first = ok<{ status: string; memberCount: number; entered: number; left: number }>([
      'segments',
      'refresh',
      'Refreshable',
    ]);
    expect(first.status).toBe('walked');
    expect(first.memberCount).toBeGreaterThan(0);
    // Already walked when it was saved, so this one is a no-op — which is the
    // property the whole diff is built on rather than an accident of ordering.
    expect([first.entered, first.left]).toEqual([0, 0]);
  });

  it('completes all pages above the inline bound without a worker', async () => {
    const pool = new pg.Pool({ connectionString: env.DATABASE_URL });
    const workspace = ok<{ id: string }>(['workspace', 'create', '--name', 'Large refresh']);
    try {
      await createDb(pool).tenant(workspace.id, (tx) =>
        tx.execute(sql`
        insert into members(id) select gen_random_uuid() from generate_series(1, 2100)
      `),
      );
      const args = ['--workspace', workspace.id];
      ok(['segments', 'create', 'Large', '--filter', JSON.stringify(COMMUNITY), ...args]);
      const pending = ok<{ refresh: { inProgress: boolean }; evaluatedAt?: string }>([
        'segments',
        'status',
        'Large',
        ...args,
      ]);
      expect(pending.refresh.inProgress).toBe(true);
      expect(pending.evaluatedAt).toBeUndefined();
      const preview = ok<{ count: number }>([
        'segments',
        'preview',
        '--filter',
        JSON.stringify(COMMUNITY),
        ...args,
      ]);
      const refreshed = ok<{ status: string; memberCount: number; evaluatedAt: string }>([
        'segments',
        'refresh',
        'Large',
        ...args,
      ]);
      expect(refreshed).toMatchObject({ status: 'walked', memberCount: preview.count });
      const status = ok<{ evaluatedAt: string; refresh: unknown }>([
        'segments',
        'status',
        'Large',
        ...args,
      ]);
      expect(status.evaluatedAt).toBe(refreshed.evaluatedAt);
      expect(status.refresh).toEqual({ inProgress: false, queuedAt: null, pagesDone: 2 });
    } finally {
      await pool.end();
    }
  });

  it('--clear-filter keeps the explicit add, and contradicts --filter', () => {
    const source = ok<{ transitions: { memberId: string }[] }>([
      'segments',
      'history',
      'Refreshable',
      '--limit',
      '1',
    ]);
    const someone = source.transitions[0]?.memberId as string;
    expect(someone).toBeDefined();

    ok(['segments', 'create', 'Clearable', '--filter', JSON.stringify(COMMUNITY)]);
    ok(['segments', 'add', 'Clearable', someone]);
    const before = ok<{ memberCount: number; explicitCount: number }>([
      'segments',
      'status',
      'Clearable',
    ]);
    expect(before.explicitCount).toBe(1);

    ok(['segments', 'update', 'Clearable', '--clear-filter']);
    const cleared = ok<{ memberCount: number; explicitCount: number }>([
      'segments',
      'status',
      'Clearable',
    ]);
    /*
     * The explicit add survives, which is the rule "write does not overrule a
     * person": somebody put this member here by hand, and rewriting the filter
     * is not a decision about them.
     */
    expect(cleared.explicitCount).toBe(1);
    /*
     * A definition with no filter selects nobody by filter, so its former
     * filter members leave. Explicitly added members remain: removing a filter
     * is not a decision about people somebody added by hand.
     */
    expect(cleared.memberCount).toBe(1);
    expect(before.memberCount).toBeGreaterThan(1);

    const both = fail([
      'segments',
      'update',
      'Clearable',
      '--clear-filter',
      '--filter',
      JSON.stringify(COMMUNITY),
    ]);
    expect(both.code).toBe(2);
    expect(both.error.code).toBe('USAGE');
  });

  it('--dry-run does the real work and writes none of it', () => {
    const dry = ok<{ dryRun: boolean; name: string }>([
      'segments',
      'create',
      'Never saved',
      '--filter',
      JSON.stringify(COMMUNITY),
      '--dry-run',
    ]);
    expect(dry.dryRun).toBe(true);
    expect(dry.name).toBe('Never saved');
    const missing = fail(['segments', 'status', 'Never saved']);
    expect(missing.code).toBe(3);
    expect(missing.error.code).toBe('NOT_FOUND');
  });

  it('the commands are documented in test/fixtures/site/segments.md as they are spelt here', () => {
    // The page is agent-first and its commands are meant to be run as written.
    const doc = readFileSync(join(ROOT, 'test/fixtures/site/segments.md'), 'utf8');
    for (const command of [
      'ocmgr segments fields',
      'ocmgr segments preview',
      'ocmgr segments create',
      'ocmgr segments status',
      'ocmgr segments history',
      'ocmgr segments update',
      'ocmgr segments refresh',
    ]) {
      expect(doc, `test/fixtures/site/segments.md does not show \`${command}\``).toContain(command);
    }
  });
  it('appends statuses without losing automatic filters and reports duplicate-name reuse', () => {
    const automatic = { field: 'contact.name', op: 'contains', value: 'Ada' };
    const created = ok<{ id: string }>([
      'segments',
      'create',
      'Append statuses',
      '--statuses',
      JSON.stringify([{ key: 'new', label: 'New', tone: 'accent', filter: automatic }]),
    ]);
    ok(['segments', 'status-add', created.id, 'done', 'Done', '--tone', 'healthy']);
    const status = ok<{ statuses: { key: string; filter?: unknown }[] }>([
      'segments',
      'status',
      created.id,
    ]);
    expect(status.statuses.map((entry) => entry.key)).toEqual(['new', 'done']);
    expect(status.statuses[0]?.filter).toEqual(automatic);
    const repeated = cli([
      'segments',
      'create',
      'Append statuses',
      '--filter',
      JSON.stringify(COMMUNITY),
      '--json',
    ]);
    expect(repeated.code).toBe(0);
    expect(repeated.stderr).toContain('not applied');
    expect(JSON.parse(repeated.stdout).created).toBe(false);
  });
});
