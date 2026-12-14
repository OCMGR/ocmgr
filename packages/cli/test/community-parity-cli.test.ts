/**
 * Community parity (ADR 0036): the CLI column, through the compiled binary.
 *
 * `apps/api/test/community-parity.test.ts` covers REST and MCP; this is the
 * third column of the parity matrix actually being run — each new input is a
 * flag, `--json` prints the same shapes, and a mistake is the exit code and
 * error body AGENTS.md's table promises.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

interface Members {
  members: { memberId: string; name?: string; handle?: string }[];
  total: number;
  sort: string;
}

/** Everybody in the committed export has a handle; half of them have "a" in it. */
const HANDLE_A = { field: 'contact.handle', op: 'contains', value: 'a' };

describe.skipIf(databaseUrl() === null)('ocmgr, community parity', () => {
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
    dbName = `cf_parity_${randomUUID().replaceAll('-', '')}`;
    await t.superuser.query(`create database ${dbName} owner ${MIGRATOR}`);
    const u = new URL(databaseUrl() as string);
    u.pathname = `/${dbName}`;
    u.username = MIGRATOR;
    u.password = MIGRATOR_PASSWORD;
    env = { DATABASE_URL: u.toString(), OCMGR_ACTOR: 'parity-operator' };
    ok(['migrate']);
    const ws = ok<{ id: string }>(['workspace', 'create', '--name', `Parity ${Date.now()}`]);
    env = { ...env, OCMGR_WORKSPACE: ws.id };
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

  it('activity tags, actor tags and segment filters are independent CLI inputs', () => {
    const page = ok<{ events: { id: string; memberId: string }[] }>(['activity', '--limit', '1']);
    const event = page.events[0];
    if (!event) throw new Error('fixture activity missing');
    const tagged = ok<{ eventId: string }>(['activity', 'tag', event.id, 'feedback/docs']);
    const read = ok<{ events: { id: string; tags: string[] }[] }>([
      'activity',
      '--tag',
      'feedback/docs',
    ]);
    expect(
      read.events.some((e) => e.id === tagged.eventId && e.tags.includes('feedback/docs')),
    ).toBe(true);
    // The terminal label is distinct from a signed-in user.
    const audit = ok<{ events: { actor: { type: string; id?: string | null } }[] }>([
      'audit',
      'list',
      '--action',
      'activity.tagged',
    ]);
    expect(audit.events.length).toBeGreaterThan(0);
    for (const row of audit.events)
      expect(row.actor).toEqual({ type: 'operator', id: 'parity-operator' });
    ok(['tags', 'add', event.memberId, 'champion']);
    const segment = ok<{ id: string }>(['segments', 'create', 'Activity programme']);
    ok(['segments', 'add', segment.id, event.memberId]);
    const narrowed = ok<{ events: { memberId: string }[] }>([
      'activity',
      '--segment',
      segment.id,
      '--actor-tag',
      'champion',
    ]);
    expect(narrowed.events.length).toBeGreaterThan(0);
    expect(narrowed.events.every((e) => e.memberId === event.memberId)).toBe(true);
    expect(fail(['activity', '--actor-tag', 'misspelled']).error.message).toContain(
      'filters.actor_tags',
    );
    ok(['activity', 'untag', event.id, 'feedback/docs']);
    expect(ok<{ events: unknown[] }>(['activity', '--tag', 'feedback/docs']).events).toEqual([]);
  });

  it('automatic status filters and snooze have complete CLI paths', () => {
    const person = ok<{ members: { memberId: string }[] }>(['members', 'search', '--limit', '1'])
      .members[0];
    if (!person) throw new Error('fixture person missing');
    const segment = ok<{ id: string }>(['segments', 'create', 'Status programme']);
    ok(['segments', 'add', segment.id, person.memberId]);
    ok([
      'segments',
      'update',
      segment.id,
      '--statuses',
      JSON.stringify([
        {
          key: 'active',
          label: 'Active',
          tone: 'healthy',
          filter: { field: 'contact.identity_count', op: 'gte', value: 1 },
        },
      ]),
    ]);
    expect(ok(['segments', 'member-status', segment.id, person.memberId])).toMatchObject({
      status: 'active',
      setByType: 'system',
    });
    const future = new Date(Date.now() + 86400000).toISOString();
    ok(['segments', 'set-status', segment.id, person.memberId, '--snooze-until', future]);
    expect(ok(['members', 'search', '--segment', segment.id])).toMatchObject({ total: 0 });
    expect(ok(['members', 'search', '--segment', segment.id, '--show-snoozed'])).toMatchObject({
      total: 1,
    });
    ok(['segments', 'set-status', segment.id, person.memberId, 'active', '--snooze-until', 'null']);
    expect(ok(['segments', 'member-status', segment.id, person.memberId])).toMatchObject({
      status: 'active',
      setByType: 'operator',
      snoozedUntil: null,
    });
  });

  describe('members search', () => {
    it('--filter selects exactly what segments preview counts', () => {
      const preview = ok<{ count: number }>([
        'segments',
        'preview',
        '--filter',
        JSON.stringify(HANDLE_A),
      ]);
      const listed = ok<Members>([
        'members',
        'search',
        '--filter',
        JSON.stringify(HANDLE_A),
        '--limit',
        '200',
      ]);
      expect(preview.count).toBeGreaterThan(0);
      expect(listed.total).toBe(preview.count);
    });

    it('--segment returns exactly the segment’s members, by name', () => {
      const created = ok<{ id: string }>([
        'segments',
        'create',
        'Has an a',
        '--filter',
        JSON.stringify(HANDLE_A),
      ]);
      const status = ok<{ memberCount: number }>(['segments', 'status', created.id]);
      const listed = ok<Members>(['members', 'search', '--segment', 'Has an a', '--limit', '200']);
      expect(listed.total).toBe(status.memberCount);
      const exported = ok<{ members: number }>([
        'export',
        '--format',
        'csv',
        '--out',
        join(tmpdir(), `parity-${randomUUID()}.csv`),
        '--segment',
        created.id,
      ]);
      expect(exported.members).toBe(status.memberCount);
    });

    it('an invalid --filter is USAGE, exit 2, with the path', () => {
      const bad = fail([
        'members',
        'search',
        '--filter',
        JSON.stringify({
          all: [HANDLE_A, { field: 'contact.handle', op: 'between', value: [1, 2] }],
        }),
      ]);
      expect(bad.code).toBe(2);
      expect(bad.error.code).toBe('USAGE');
      expect(bad.error.message).toContain('all[1]');
    });

    it('--sort first_seen is Newest', () => {
      const listed = ok<Members>(['members', 'search', '--sort', 'first_seen']);
      expect(listed.sort).toBe('first_seen');
    });
  });

  describe('export', () => {
    it('takes the same filters as members search', () => {
      const listed = ok<Members>([
        'members',
        'search',
        '--filter',
        JSON.stringify(HANDLE_A),
        '--limit',
        '200',
      ]);
      const exported = ok<{ members: number }>([
        'export',
        '--format',
        'json',
        '--out',
        join(tmpdir(), `parity-${randomUUID()}.json`),
        '--filter',
        JSON.stringify(HANDLE_A),
      ]);
      expect(exported.members).toBe(listed.total);
    });
  });

  describe('organisations (decision 7)', () => {
    let org: { id: string; key: string };

    beforeAll(() => {
      const two = ok<Members>(['members', 'search', '--limit', '2']).members;
      const [customer, staff] = two;
      for (const m of [customer, staff]) {
        ok([
          'members',
          'add-fragment',
          m?.memberId as string,
          '--source',
          'manual',
          '--field',
          'email',
          '--value',
          `${m?.handle ?? m?.memberId}@acme-parity.io`,
          '--verified',
        ]);
      }
      ok(['tags', 'add', staff?.memberId as string, 'team']);
      ok(['organisations', 'rebuild']);
      const listed = ok<{ organisations: { id: string; key: string }[] }>([
        'organisations',
        'list',
        '--team',
        '--query',
        'acme-parity',
      ]);
      org = listed.organisations[0] as { id: string; key: string };
    });

    it('list leaves staff out by default, and --team counts them', () => {
      const community = ok<{ organisations: { key: string; members: number }[] }>([
        'organisations',
        'list',
        '--min-members',
        '0',
        '--query',
        'acme-parity',
      ]);
      const everybody = ok<{ organisations: { key: string; members: number }[] }>([
        'organisations',
        'list',
        '--min-members',
        '0',
        '--query',
        'acme-parity',
        '--team',
      ]);
      expect(community.organisations.map((o) => o.members)).toEqual([1]);
      expect(everybody.organisations.map((o) => o.members)).toEqual([2]);
    });

    it('members search --team is everyone (REST team "all") and --only-team is staff (REST team true)', () => {
      const ids = (flags: string[]) =>
        ok<Members>(['members', 'search', '--organisation', org.key, ...flags])
          .members.map((m) => m.memberId)
          .sort();
      const community = ids([]);
      const staff = ids(['--only-team']);
      const everyone = ids(['--team']);
      expect(community).toHaveLength(1);
      expect(staff).toHaveLength(1);
      expect(staff).not.toEqual(community);
      expect(everyone).toEqual([...community, ...staff].sort());
    });

    it('exports an organisation filter tree without treating it as the selector envelope', () => {
      const filter = JSON.stringify({
        field: 'organisation.domain',
        op: 'is',
        value: 'acme-parity.io',
      });
      const listed = ok<{ total: number }>([
        'organisations',
        'list',
        '--min-members',
        '0',
        '--filter',
        filter,
      ]);
      const exported = ok<{ organisations: number }>([
        'organisations',
        'export',
        '--min-members',
        '0',
        '--format',
        'json',
        '--out',
        join(tmpdir(), `parity-org-${randomUUID()}.json`),
        '--filter',
        filter,
      ]);
      expect(listed.total).toBe(1);
      expect(exported.organisations).toBe(listed.total);
    });

    it('notes take an organisation as the subject', () => {
      ok([
        'notes',
        'add',
        'organisation',
        org.id,
        '--body',
        'A customer.',
        '--request-id',
        'cli-1',
      ]);
      const listed = ok<{ notes: { body: string; targetType: string }[] }>([
        'notes',
        'list',
        'organisation',
        org.id,
      ]);
      expect(listed.notes).toEqual([
        expect.objectContaining({ body: 'A customer.', targetType: 'organisation' }),
      ]);
    });

    it('activity narrows to an organisation', () => {
      const page = ok<{ events: unknown[] }>(['activity', '--organisation', org.key]);
      expect(Array.isArray(page.events)).toBe(true);
    });
  });

  describe('bulk and triage (decisions 4 and 5)', () => {
    it('tags bulk puts one tag on many, and --remove takes it off', () => {
      const some = ok<Members>(['members', 'search', '--team', '--limit', '3']).members.map(
        (m) => m.memberId,
      );
      const on = ok<{ changed: number; auditIds: string[] }>(['tags', 'bulk', 'speakers', ...some]);
      expect(on.changed).toBe(some.length);
      expect(on.auditIds).toHaveLength(some.length);
      const off = ok<{ changed: number; action: string }>([
        'tags',
        'bulk',
        'speakers',
        some[0] as string,
        '--remove',
      ]);
      expect(off).toMatchObject({ changed: 1, action: 'removed' });
    });

    it('activity takes --needs-reply, --title and --only-team', () => {
      const replies = ok<{ events: unknown[]; total?: number }>([
        'activity',
        '--needs-reply',
        '--totals',
      ]);
      expect(typeof replies.total).toBe('number');
      const titled = ok<{ events: unknown[] }>(['activity', '--title', 'nothing-has-this']);
      expect(titled.events).toEqual([]);
      const team = ok<{ events: unknown[] }>(['activity', '--only-team']);
      expect(Array.isArray(team.events)).toBe(true);
    });

    it('export --member exports exactly the selection', () => {
      const two = ok<Members>(['members', 'search', '--team', '--limit', '2']).members.map(
        (m) => m.memberId,
      );
      const exported = ok<{ members: number }>([
        'export',
        '--format',
        'json',
        '--out',
        join(tmpdir(), `parity-${randomUUID()}.json`),
        '--team',
        '--member',
        ...two,
      ]);
      expect(exported.members).toBe(2);
    });
  });
  describe('statuses, segment routing, custom fields and tags (decisions 6, 9, 10)', () => {
    const STATUSES = JSON.stringify([
      { key: 'contacted', label: 'Contacted', tone: 'accent' },
      { key: 'done', label: 'Done', tone: 'healthy' },
    ]);
    let segment: { id: string };
    let ids: string[];

    beforeAll(() => {
      segment = ok<{ id: string }>([
        'segments',
        'create',
        'Outreach',
        '--filter',
        JSON.stringify(HANDLE_A),
        '--statuses',
        STATUSES,
      ]);
      // Anybody, in or out of the filter: set-status adds an outsider explicitly.
      ids = ok<Members>(['members', 'search', '--team', '--limit', '3']).members.map(
        (m) => m.memberId,
      );
    });

    it('segments create --statuses keeps the vocabulary, and a bad one is USAGE', () => {
      const listed = ok<{ segments: { id: string; statuses: { key: string }[] }[] }>([
        'segments',
        'list',
      ]);
      const mine = listed.segments.find((x) => x.id === segment.id);
      expect(mine?.statuses.map((x) => x.key)).toEqual(['contacted', 'done']);
      const bad = fail([
        'segments',
        'update',
        segment.id,
        '--statuses',
        JSON.stringify([{ key: 'x', label: 'X', tone: 'sentiment' }]),
      ]);
      expect(bad.code).toBe(2);
      expect(bad.error.message).toContain('tone');
    });

    it('segments set-status --also sets several; outside the vocabulary is USAGE', () => {
      const [first, ...rest] = ids;
      const set = ok<{ changed: number; memberIds: string[] }>([
        'segments',
        'set-status',
        segment.id,
        first as string,
        'contacted',
        '--also',
        ...rest,
      ]);
      expect(set.memberIds).toHaveLength(ids.length);
      // The selection includes staff, so its status lookup must too.
      const narrowed = ok<Members>([
        'members',
        'search',
        '--team',
        '--segment',
        segment.id,
        '--segment-status',
        'contacted',
      ]);
      expect(narrowed.total).toBe(ids.length);
      const outside = fail(['segments', 'set-status', segment.id, first as string, 'lost']);
      expect(outside.code).toBe(2);
      expect(outside.error.message).toContain('contacted');
    });

    it('routing rule create --segment makes a segment rule with no source', () => {
      const slack = ok<{ id: string }>([
        'connection',
        'create',
        '--kind',
        'slack',
        '--config',
        JSON.stringify({ history: false }),
      ]);
      const rule = ok<{ source?: string; eventTypes: string[]; segment?: { id: string } }>([
        'routing',
        'rule',
        'create',
        'Outreach arrivals',
        '--segment',
        segment.id,
        '--connection',
        slack.id,
        '--channel',
        'C0OUTREACH',
        '--disabled',
      ]);
      expect(rule.source).toBeUndefined();
      expect(rule.eventTypes).toEqual(['segment.entered', 'segment.left']);
      expect(rule.segment?.id).toBe(segment.id);
      const both = fail([
        'routing',
        'rule',
        'create',
        'Both',
        '--segment',
        segment.id,
        '--source',
        'github',
        '--connection',
        slack.id,
        '--channel',
        'C0OUTREACH',
        '--disabled',
      ]);
      expect(both.code).toBe(2);
    });

    it('members search --include custom carries custom fields', () => {
      ok(['custom-fields', 'set', ids[0] as string, 'plan', 'Enterprise']);
      const listed = ok<{ members: { memberId: string; customFields?: Record<string, string> }[] }>(
        [
          'members',
          'search',
          '--team',
          '--segment',
          segment.id,
          '--include',
          'custom',
          '--limit',
          '200',
        ],
      );
      const row = listed.members.find((m) => m.memberId === ids[0]);
      expect(row?.customFields).toMatchObject({ plan: 'Enterprise' });
    });

    it('sets organisation custom fields, shares definitions and clears through --json', () => {
      ok([
        'members',
        'add-fragment',
        ids[0] as string,
        '--source',
        'manual',
        '--field',
        'email',
        '--value',
        'person@custom-example.io',
      ]);
      ok(['organisations', 'rebuild']);
      const organisation = 'domain:custom-example.io';
      expect(
        ok(['custom-fields', 'set-organisation', organisation, 'account_plan', 'Enterprise']),
      ).toMatchObject({ key: 'account_plan', value: 'Enterprise' });
      expect(ok(['custom-fields', 'list', '--subject', 'organisation'])).toMatchObject({
        fields: expect.arrayContaining([
          expect.objectContaining({ key: 'account_plan', subject: 'organisation' }),
        ]),
      });
      expect(ok(['custom-fields', 'set-organisation', organisation, 'account_plan'])).toMatchObject(
        { value: null },
      );
    });

    it('tags update renames and describes, and refuses team', () => {
      ok(['tags', 'create', 'mentr']);
      const renamed = ok<{ name: string; description?: string }>([
        'tags',
        'update',
        'mentr',
        '--name',
        'mentor',
        '--description',
        'Mentors newcomers',
      ]);
      expect(renamed).toMatchObject({ name: 'mentor', description: 'Mentors newcomers' });
      const team = fail(['tags', 'update', 'team', '--name', 'staff']);
      expect(team.code).toBe(6);
      expect(team.error.code).toBe('CONFLICT');
    });
  });
  it('narrows members search to one connection and names it on each account (F-members-14)', () => {
    // A source somebody connected: an internal one (Manual, an API client)
    // carries corrections, and its rows are never named.
    const connection = ok<{
      connections: { id: string; name: string; identityCount: number; internal?: boolean }[];
    }>(['connection', 'list']).connections.find((c) => c.identityCount > 0 && c.internal !== true);
    expect(connection).toBeDefined();
    const found = ok<{ total: number; members: { accounts?: { connectionName?: string }[] }[] }>([
      'members',
      'search',
      '--connection',
      connection?.id as string,
      '--include',
      'accounts',
    ]);
    expect(found.total).toBeGreaterThan(0);
    expect(found.members[0]?.accounts?.map((a) => a.connectionName)).toContain(connection?.name);
    expect(fail(['members', 'search', '--team', '--connection', 'not-an-id']).code).toBe(2);
  });
  describe('members merge (decision 8)', () => {
    it('writes a pinned manual link; --reason is optional; undo needs --force and a reason', () => {
      const some = ok<Members>(['members', 'search', '--team', '--limit', '6']).members.map(
        (m) => m.memberId,
      );
      const [a, b] = some.slice(-2) as [string, string];
      const merged = ok<{ linkId: string; method: string; pinned: boolean; memberId: string }>([
        'members',
        'merge',
        a,
        b,
      ]);
      expect(merged).toMatchObject({ method: 'manual', pinned: true });
      const refused = fail(['merge', 'undo', merged.linkId]);
      expect(refused.code).toBe(2);
      const undone = ok<{ members: string[]; negativeGroupId?: string }>([
        'merge',
        'undo',
        merged.linkId,
        '--force',
        '--reason',
        'two people',
      ]);
      expect(undone.negativeGroupId).toBeDefined();
      const [x, y] = undone.members as [string, string];
      // --dry-run reports the refusal as data and exits 0.
      const preview = ok<{
        dryRun: boolean;
        preview: { wouldMerge: boolean; refusal?: { reason: string }; notSame: unknown[] };
      }>(['members', 'merge', x, y, '--dry-run']);
      expect(preview).toMatchObject({
        dryRun: true,
        preview: { wouldMerge: false, refusal: { reason: 'not_same' } },
      });
      expect(preview.preview.notSame).toHaveLength(1);
      const blocked = fail(['members', 'merge', x, y, '--reason', 'again']);
      expect(blocked.code).toBe(6);
      expect(blocked.error.code).toBe('CONFLICT');
      const over = ok<{ assertionsRevoked: number }>([
        'members',
        'merge',
        x,
        y,
        '--reason',
        'the undo was wrong',
        '--override-assertion',
      ]);
      expect(over.assertionsRevoked).toBeGreaterThan(0);
    });
  });
  it('exports activity and lists busy threads through the real commands', () => {
    const feed = ok<{ events: unknown[] }>(['activity', '--source', 'slack', '--limit', '200']);
    // Without --out the export itself is stdout, as `ocmgr export` does for
    // members: written a committed page at a time, never collected whole.
    const exported = ok<{ workspaceId: string; events: { id: string }[] }>([
      'activity',
      'export',
      '--source',
      'slack',
      '--format',
      'json',
    ]);
    expect(exported.events.map((e) => e.id)).toEqual(
      (feed.events as { id: string }[]).map((e) => e.id),
    );
    const csv = cli(['activity', 'export', '--source', 'slack']);
    expect(csv.code).toBe(0);
    expect(csv.stdout.split('\n')[0]).toMatch(/^id,memberId,/);
    expect(csv.stdout.trim().split('\n')).toHaveLength(feed.events.length + 1);
    // With --out, the summary; the file is private and holds the same rows.
    const file = join(tmpdir(), `activity-${randomUUID()}.csv`);
    const summary = ok<{ events: number; file: string; bytes: number }>([
      'activity',
      'export',
      '--source',
      'slack',
      '--out',
      file,
    ]);
    expect(summary).toMatchObject({ events: feed.events.length, file });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).toBe(csv.stdout);
    expect(summary.bytes).toBe(Buffer.byteLength(csv.stdout));
    rmSync(file);
    const threads = ok<{ threads: unknown[] }>([
      'activity',
      'threads',
      '--source',
      'slack',
      '--limit',
      '2',
    ]);
    expect(Array.isArray(threads.threads)).toBe(true);
  });

  it('pins a segment and filters members with notes through flags', () => {
    const segment = ok<{ id: string }>(['segments', 'create', 'Pinned by CLI']);
    expect(ok<{ pinned: boolean }>(['segments', 'update', segment.id, '--pin']).pinned).toBe(true);
    expect(
      ok<{ segments: { id: string }[] }>(['segments', 'list', '--pinned']).segments.map(
        (s) => s.id,
      ),
    ).toContain(segment.id);
    expect(ok<{ pinned: boolean }>(['segments', 'update', segment.id, '--unpin']).pinned).toBe(
      false,
    );
    const members = ok<Members>(['members', 'search', '--team', '--limit', '1']);
    const id = members.members[0]?.memberId as string;
    ok(['notes', 'add', 'member', id, '--body', 'CLI note', '--request-id', 'cli-note']);
    expect(
      ok<Members>(['members', 'search', '--team', '--has-notes']).members.map((m) => m.memberId),
    ).toContain(id);
    expect(
      ok<Members>(['members', 'search', '--team', '--no-has-notes']).members.map((m) => m.memberId),
    ).not.toContain(id);
  });

  it('notes add --dry-run refuses a mention the real call refuses', () => {
    const id = ok<Members>(['members', 'search', '--team', '--limit', '1']).members[0]
      ?.memberId as string;
    const args = ['notes', 'add', 'member', id, '--body', 'Dry', '--request-id', 'cli-dry-note'];
    const refused = fail([...args, '--mention', 'not-a-teammate', '--dry-run']);
    expect(refused.code).toBe(2);
    expect(refused.error.code).toBe('USAGE');
    expect(refused.error.message).toMatch(/current members of this workspace/);
    // …and without one, the dry run still answers and writes nothing.
    const dry = ok<{ body: string }>([...args, '--dry-run']);
    expect(dry.body).toBe('Dry');
    expect(ok<{ notes: unknown[] }>(['notes', 'list', 'member', id]).notes).not.toContainEqual(
      expect.objectContaining({ body: 'Dry' }),
    );
  });

  it('classifies Slack bots with a dry run, and clears one member', () => {
    const dry = ok<Record<string, unknown>>(['members', 'classify-non-persons', '--dry-run']);
    // Read from the export's users.json by the ingest above.
    expect(dry).toMatchObject({
      dryRun: true,
      classifiedAccounts: 0,
      excludedMembers: 0,
    });
    expect(dry.evidencedAccounts).toBeGreaterThan(0);
    expect(ok(['members', 'classify-non-persons'])).toMatchObject({ dryRun: false });
    const member = ok<Members>(['members', 'search', '--team', '--limit', '1']).members[0];
    if (!member) throw new Error('fixture member missing');
    expect(ok(['members', 'clear-non-person', member.memberId, '--reason', 'Checked'])).toEqual({
      memberId: member.memberId,
      clearedAccounts: 0,
    });
  });
});
