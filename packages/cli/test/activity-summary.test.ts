import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import { ActivitySummaryOutput } from '@ocmgr/engine';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

const bin = join(import.meta.dirname, '../dist/bin.js');
it('advertises each Activity child’s complete inherited filter contract', () => {
  const help = (...args: string[]) => {
    const result = spawnSync(process.execPath, [bin, 'activity', ...args, '--help'], {
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  };
  const flags = (text: string) => [...text.matchAll(/^ {2}(--[\w-]+)/gm)].map((match) => match[1]);
  const shared = [
    '--segment',
    '--actor-tag',
    '--tag',
    '--exclude-activity-tag',
    '--is-contribution',
    '--no-is-contribution',
    '--first-contribution',
    '--no-first-contribution',
    '--until',
    '--member',
    '--source',
    '--type',
    '--since',
    '--no-team',
    '--only-team',
    '--initiated',
    '--no-initiated',
    '--organisation',
    '--tone',
    '--needs-reply',
    '--title',
  ];
  const expected: Record<string, string[]> = {
    tag: [],
    untag: [],
    export: shared,
    threads: [...shared, '--limit', '--cursor'],
    summary: ['--member', '--days', '--until', '--is-contribution', '--no-is-contribution'],
  };
  const activity = help();
  const commands = activity.split('Commands:')[1] ?? '';
  expect([...commands.matchAll(/^ {2}([a-z-]+)/gm)].map((match) => match[1]).sort()).toEqual(
    Object.keys(expected).sort(),
  );
  const parentOptions = flags(activity.split('Global Options:')[0] ?? '');
  for (const [action, inherited] of Object.entries(expected)) {
    const text = help(action);
    const visible = flags(text);
    expect(visible.filter((name) => parentOptions.includes(name)).sort(), action).toEqual(
      [...inherited].sort(),
    );
    for (const name of ['--workspace', '--json', '--actor', '--dry-run'])
      expect(visible, action).toContain(name);
    if (action === 'tag' || action === 'untag') expect(visible).toContain('--also');
    if (action === 'export') expect(visible).toContain('--format');
    if (action === 'summary') {
      expect(text).toContain('1–366; default 90');
      expect(text).toContain('Inclusive window end');
    }
  }
});

describe.skipIf(databaseUrl() === null)('activity summary CLI', () => {
  let t: TestDatabase;
  let workspace: string;
  let member: string;
  beforeAll(async () => {
    t = await freshDatabase();
    workspace = await seedWorkspace(t.system);
    member = await t.db.tenant(workspace, async (tx) => {
      const connection = await seedConnection(tx);
      const identity = await seedIdentity(tx, connection);
      await tx.insert(schema.activityEvents).values({
        connectionId: connection,
        identityId: identity.id,
        externalId: 'old-week',
        type: 'issue',
        occurredAt: new Date('2026-07-04T12:00:00Z'),
      });
      return identity.memberId;
    });
  });
  afterAll(async () => {
    await t?.close();
  });
  it('returns both member counts and filters activity, summaries and exports', () => {
    const read = (...args: string[]) => {
      const result = spawnSync(process.execPath, [bin, ...args, '--json'], {
        encoding: 'utf8',
        env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: workspace },
      });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    expect(read('members', 'show', member)).toMatchObject({
      activityCount: 1,
      contributionCount: 1,
    });
    expect(read('activity', '--is-contribution', '--totals').total).toBe(1);
    expect(read('activity', 'export', '--format', 'json', '--no-is-contribution').events).toEqual(
      [],
    );
    expect(
      read(
        'activity',
        'summary',
        '--member',
        member,
        '--until',
        '2026-10-01T12:00:00Z',
        '--no-is-contribution',
      ).sources,
    ).toEqual([]);
  });
  it.each(['week', 'day'])('routes the lazy subcommand and returns %s buckets', (unit) => {
    const result = spawnSync(
      process.execPath,
      [
        bin,
        'activity',
        'summary',
        ...(unit === 'day' ? ['--granularity', 'day'] : []),
        '--member',
        member,
        '--days',
        '90',
        '--until',
        '2026-10-01T12:00:00Z',
        '--json',
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: workspace },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const output = ActivitySummaryOutput.parse(JSON.parse(result.stdout));
    expect(output.sources).toEqual([
      {
        source: 'github',
        total: 1,
        buckets: [1, ...Array<number>(unit === 'day' ? 89 : 12).fill(0)],
      },
    ]);
  });
});

// Activity flags use the same tool schema as REST/MCP, including JSON output.
describe.skipIf(databaseUrl() === null)('B2 activity CLI', () => {
  let t: TestDatabase;
  let workspace: string;
  beforeAll(async () => {
    t = await freshDatabase();
    workspace = await seedWorkspace(t.system);
    await t.db.tenant(workspace, async (tx) => {
      const connection = await seedConnection(tx);
      const identity = await seedIdentity(tx, connection, { activity: 0 });
      await tx.insert(schema.activityEvents).values(
        [1, 2].map((day) => ({
          identityId: identity.id,
          connectionId: connection,
          externalId: `b2-${day}`,
          type: 'issue',
          threadRef: `b2-thread-${day}`,
          ref: `https://example.test/issues/${day}`,
          occurredAt: new Date(`2026-10-0${day}T12:00:00Z`),
        })),
      );
    });
  });
  afterAll(async () => {
    await t?.close();
  });
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [bin, 'activity', ...args, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: workspace },
    });
  it('rejects feed filters before changing tags, and retains explicit bulk and dry-run writes', async () => {
    const [first, second] = await t.db.tenant(workspace, (tx) =>
      tx.select({ id: schema.activityEvents.id }).from(schema.activityEvents),
    );
    if (!first || !second) throw new Error('Missing fixture events');
    const tag = 'follow-up';
    const tagged = () => {
      const result = run('--tag', tag);
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout)
        .events.map((e: { id: string }) => e.id)
        .sort();
    };
    const ids = [first.id, second.id].sort();
    // Create the vocabulary and both assignments through the same binary.
    const mutate = (action: string, ...extra: string[]) =>
      run(action, first.id, tag, '--also', second.id, ...extra);
    const add = mutate('tag');
    expect(add.status, add.stderr).toBe(0);
    expect(tagged()).toEqual(ids);
    for (const action of ['untag', 'tag']) {
      for (const args of [
        ['--source', 'discord', action, first.id, tag, '--also', second.id],
        [action, first.id, tag, '--also', second.id, '--only-team'],
      ]) {
        const rejected = run(...args);
        expect(rejected.status, rejected.stderr).toBe(2);
        expect(JSON.parse(rejected.stderr).error.code).toBe('USAGE');
        expect(tagged()).toEqual(action === 'untag' ? ids : []);
      }
      const preview = mutate(action, '--dry-run');
      expect(preview.status, preview.stderr).toBe(0);
      expect(tagged()).toEqual(action === 'untag' ? ids : []);
      const applied = mutate(action);
      expect(applied.status, applied.stderr).toBe(0);
      expect(tagged()).toEqual(action === 'untag' ? [] : ids);
    }
  });
  it('exports exactly the events between sub-millisecond bounds', async () => {
    const other = await seedWorkspace(t.system);
    await t.db.tenant(other, async (tx) => {
      const connectionId = await seedConnection(tx);
      const identity = await seedIdentity(tx, connectionId, { activity: 0 });
      for (const micros of [300, 400, 500])
        await tx.insert(schema.activityEvents).values({
          connectionId,
          identityId: identity.id,
          externalId: `precision-${micros}`,
          type: 'issue',
          threadRef: `thread-${micros}`,
          occurredAt: sql`'2026-10-01T12:00:00.123Z'::timestamptz + ${micros} * interval '1 microsecond'`,
        });
    });
    const result = run(
      'export',
      '--format',
      'json',
      '--workspace',
      other,
      '--since',
      '2026-10-01T13:00:00.123400+01:00',
      '--until',
      '2026-10-01T12:00:00.123500Z',
    );
    expect(result.status, result.stderr).toBe(0);
    expect(
      JSON.parse(result.stdout).events.map((event: { threadRef: string }) => event.threadRef),
    ).toEqual(['thread-400']);
  });
  it('includes a passive-only thread with --no-initiated before or after threads', async () => {
    const other = await seedWorkspace(t.system);
    await t.db.tenant(other, async (tx) => {
      const connectionId = await seedConnection(tx);
      const identity = await seedIdentity(tx, connectionId);
      await tx.insert(schema.activityEvents).values({
        connectionId,
        identityId: identity.id,
        externalId: 'reaction',
        threadRef: 'reaction-only',
        type: 'reaction',
        occurredAt: new Date(),
      });
    });
    for (const [args, count] of [
      [['threads'], 0],
      [['--no-initiated', 'threads'], 1],
      [['threads', '--no-initiated'], 1],
    ] as const) {
      const result = run(...args, '--workspace', other);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).threads).toHaveLength(count);
    }
  });
  it.each(['feed', 'threads', 'export'])(
    '%s preserves absent, true and false first-contribution selection',
    (command) => {
      const args =
        command === 'feed'
          ? []
          : command === 'export'
            ? ['export', '--format', 'json']
            : ['threads'];
      for (const [flags, expectedDays] of [
        [[], [1, 2]],
        [['--first-contribution'], [1]],
        [['--no-first-contribution'], [2]],
      ] as const) {
        const result = run(...args, ...flags);
        expect(result.status, result.stderr).toBe(0);
        const data = JSON.parse(result.stdout);
        const rows = command === 'threads' ? data.threads : data.events;
        expect(rows).toHaveLength(expectedDays.length);
        if (command === 'threads') {
          expect(rows.map((row: { threadRef: string }) => row.threadRef).sort()).toEqual(
            expectedDays.map((day) => `b2-thread-${day}`),
          );
        } else {
          expect(
            rows.map((row: { occurredAt: string }) => new Date(row.occurredAt).getUTCDate()).sort(),
          ).toEqual(expectedDays);
        }
      }
    },
  );
  it('returns first contributions, totals and daily with exclusive until and validates controls', () => {
    const result = run(
      '--first-contribution',
      '--exclude-activity-tag',
      'handled',
      '--until',
      '2026-10-02',
      '--sort',
      'oldest',
      '--include',
      'status',
      'daily',
      '--totals',
      '--tz',
      'Europe/London',
      '--days',
      '3',
    );
    expect(result.status, result.stderr).toBe(0);
    const data = JSON.parse(result.stdout);
    expect(data.total).toBe(1);
    expect(data.events[0].firstContribution).toBe(true);
    expect(data.daily).toHaveLength(3);
    expect(run('--since', '2026-10-02', '--until', '2026-10-01').status).toBe(2);
    expect(run('--tz', 'Invalid/Zone').status).toBe(2);
    expect(run('--days', '91').status).toBe(2);
    const exported = run(
      'export',
      '--format',
      'json',
      '--first-contribution',
      '--until',
      '2026-10-02',
      '--exclude-activity-tag',
      'handled',
    );
    expect(exported.status, exported.stderr).toBe(0);
    expect(exported.stdout).toContain('firstContribution');
    expect(
      run('threads', '--until', '2026-10-02', '--exclude-activity-tag', 'handled').status,
    ).toBe(0);
  });
});
