import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspaceWithOrganisation,
  type TestDatabase,
} from '../../db/test/harness.js';
import { measurePool } from '../../engine/test/measure-pool.js';
import * as config from '../src/config.js';
import { listConnectors } from '../src/connectors.js';
import * as mailerModule from '../src/mailer.js';
import { authNoteMentions, createNoteMentions } from '../src/note-mentions.js';
import { auditActorNames } from '../src/session.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const people = benchmark ? 1000 : 64;
const publicUrl = 'https://ocmgr.test';
type Statement = ReturnType<typeof measurePool>['statements'][number];
const bind = (q: Statement) =>
  sql.join(
    q.text
      .split(/(\$\d+)/)
      .map((p) =>
        /^\$\d+$/.test(p) ? sql`${sql.param(q.values[Number(p.slice(1)) - 1])}` : sql.raw(p),
      ),
    sql``,
  );
type Plan = {
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: Plan[];
};
const work = (p: Plan): number =>
  ((p['Actual Rows'] ?? 0) +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    (p['Actual Loops'] ?? 0) +
  (p.Plans ?? []).reduce((n, c) => n + work(c), 0);

describe.skipIf(databaseUrl() === null)('bounded auth reads', () => {
  let t: TestDatabase,
    auth: ReturnType<typeof config.createAuth>,
    pool: ReturnType<typeof config.createAuthPool>,
    measured: ReturnType<typeof measurePool>,
    ws: string,
    other: string;
  const reports: unknown[] = [];
  beforeAll(async () => {
    t = await freshDatabase();
    pool = config.createAuthPool(t.url);
    measured = measurePool(pool);
    auth = config.createAuth({
      pool: measured.pool,
      secret: `auth-plans-${randomUUID()}`,
      publicUrl,
      createWorkspace: async () => {
        throw new Error('unused');
      },
      log: () => undefined,
    });
    await auth.ready;
    ws = await seedWorkspaceWithOrganisation(t.system, 'Auth reads');
    other = await seedWorkspaceWithOrganisation(t.system, 'Other');
    await t.superuser.query(
      "insert into auth_user(id,name,email)select 'person-'||n,'Person '||n,'person-'||n||'@example.test' from generate_series(1,$1::int)n",
      [people],
    );
    await t.superuser.query(
      "insert into auth_member(id,user_id,organization_id,role)select 'member-'||n,'person-'||n,$1,case when n=2 then 'owner' else 'member' end from generate_series(1,$2::int)n",
      [ws, people],
    );
    await t.superuser.query(
      "insert into auth_oauth_client(id,client_id,name)select 'app-'||n,'app-'||n,'App '||n from generate_series(1,10)n",
    );
    await t.superuser.query(
      "insert into auth_oauth_consent(id,client_id,user_id,resources,scopes)select 'consent-'||u||'-'||c,'app-'||c,'person-'||u,jsonb_build_array($1::text),'[\"read\"]'::jsonb from generate_series(1,$2::int)u cross join generate_series(1,10)c",
      [`${publicUrl}/mcp/${ws}`, people],
    );
    await t.superuser.query(
      "insert into auth_oauth_refresh_token(id,token,client_id,user_id,resources,scopes,created_at,expires_at,revoked)select 'refresh-'||u||'-'||c||'-'||r,'token-'||u||'-'||c||'-'||r,'app-'||c,'person-'||u,jsonb_build_array($1::text),'[\"read\"]'::jsonb,timestamptz '2026-10-15 12:00Z'-r*interval '1 day',timestamptz '2026-11-15',case when r=0 then null else timestamptz '2026-10-15' end from generate_series(1,$2::int)u cross join generate_series(1,10)c cross join generate_series(0,9)r",
      [`${publicUrl}/mcp/${ws}`, people],
    );
    // Expired but unrevoked still counts; revoked newer does not.
    await t.superuser.query(
      "update auth_oauth_refresh_token set expires_at='2025-01-01' where id='refresh-1-1-0'",
    );
    await t.superuser.query(
      "delete from auth_oauth_refresh_token where user_id='person-1' and client_id='app-2'",
    );
    await t.superuser.query(
      "insert into auth_oauth_refresh_token(id,token,client_id,user_id,resources,scopes,created_at,expires_at)values('other-resource','other-token','app-1','person-1',jsonb_build_array($1::text),'[\"read\"]'::jsonb,'2027-01-01','2028-01-01')",
      [`${publicUrl}/mcp/${other}`],
    );
    await t.superuser.query(
      'analyze auth_user;analyze auth_member;analyze auth_oauth_client;analyze auth_oauth_consent;analyze auth_oauth_refresh_token',
    );
  });
  afterAll(async () => {
    writeFileSync(
      join(tmpdir(), `commonfolk-auth-read-plans-${benchmark ? 'benchmark' : 'default'}.json`),
      JSON.stringify(reports, null, 2),
    );
    vi.restoreAllMocks();
    await pool?.end();
    await t?.close();
  });
  async function explain(q: Statement) {
    const rows = (await auth.db.execute(sql`explain(analyze,buffers,format json)${bind(q)}`)).rows;
    const plan = rows[0]?.['QUERY PLAN'] as { Plan: Plan; 'Execution Time': number }[];
    const root = plan[0]?.Plan;
    if (!root) throw new Error('Missing auth plan');
    return {
      work: work(root),
      buffers: (root['Shared Hit Blocks'] ?? 0) + (root['Shared Read Blocks'] ?? 0),
      planMs: plan[0]?.['Execution Time'],
      plan,
    };
  }
  it('resolves audit names only within the requested workspace', async () => {
    expect(await auditActorNames(auth, ws, ['person-1'])).toEqual(
      new Map([['person-1', 'Person 1']]),
    );
    expect(await auditActorNames(auth, other, ['person-1'])).toEqual(new Map());
    expect(await auditActorNames(auth, ws, ['person-1', 'person-2'], 'not-a-member')).toEqual(
      new Map(),
    );
    await t.superuser.query("update auth_member set role='viewer' where user_id='person-1'");
    expect(await auditActorNames(auth, ws, ['person-1', 'person-2'], 'person-1')).toEqual(
      new Map([['person-1', 'Person 1']]),
    );
    await t.superuser.query("update auth_member set role='member' where user_id='person-1'");
  });

  it('limits member renewals, preserves owner scope, and skips an empty result', async () => {
    for (const role of ['member', 'owner'] as const) {
      measured.statements.length = 0;
      const start = performance.now();
      const rows = await listConnectors(auth, {
        publicUrl,
        workspaceId: ws,
        viewerId: 'person-1',
        role,
      });
      const ms = performance.now() - start,
        statements = [...measured.statements];
      expect(rows).toHaveLength(role === 'member' ? 10 : people * 10);
      expect(
        rows
          .filter((r) => r.userId === 'person-1')
          .map((r) => [r.clientId, r.lastRenewedAt?.toISOString() ?? null])
          .sort(),
      ).toEqual(
        Array.from({ length: 10 }, (_, i) => [
          `app-${i + 1}`,
          i === 1 ? null : '2026-10-15T12:00:00.000Z',
        ]).sort(),
      );
      expect(statements).toHaveLength(3);
      const enterprise = statements.find((q) => q.text.includes('auth_enterprise_grant'));
      expect(enterprise?.values).toContain(ws);
      if (role === 'member') expect(enterprise?.values).toContain('person-1');
      const renewal = statements.find((q) => q.text.includes('auth_oauth_refresh_token'));
      if (!renewal) throw new Error('Missing renewals');
      expect(renewal.rows).toBe(role === 'member' ? 9 : people * 10 - 1);
      if (role === 'member') expect(renewal.values).toContain('person-1');
      else expect(renewal.values).not.toContain('person-1');
      const plan = await explain(renewal);
      if (benchmark && role === 'member') {
        expect(plan.work).toBeLessThan(1000);
        expect(plan.buffers).toBeLessThan(100);
      }
      reports.push({
        operation: 'connectors',
        role,
        ms,
        returned: rows.length,
        renewalRows: renewal.rows,
        ...plan,
      });
    }
    measured.statements.length = 0;
    expect(
      await listConnectors(auth, {
        publicUrl,
        workspaceId: other,
        viewerId: 'person-1',
        role: 'member',
      }),
    ).toEqual([]);
    // Consent and enterprise grants are independent sources. Neither produced a grant to renew.
    expect(measured.statements).toHaveLength(2);
    expect(measured.statements.some((q) => q.text.includes('auth_oauth_refresh_token'))).toBe(
      false,
    );
  });
  it('rechecks one recipient per delivery through auth and terminal services', async () => {
    const sent: { email: string; url: string; noteId: string }[] = [];
    let fail = false;
    const originalMailer = mailerModule.createMailer;
    const mailerSpy = vi.spyOn(mailerModule, 'createMailer').mockImplementation((options) => ({
      ...originalMailer(options),
      sendNoteMention: async (input) => {
        if (fail) throw new Error('injected mail failure');
        sent.push(input);
      },
    }));
    const directSend = vi
      .spyOn(auth.mailer, 'sendNoteMention')
      .mockImplementation(async (input) => {
        if (fail) throw new Error('injected mail failure');
        sent.push(input);
      });
    const originalPool = config.createAuthPool;
    let terminalMeasured: ReturnType<typeof measurePool> | undefined;
    const poolSpy = vi.spyOn(config, 'createAuthPool').mockImplementation((url) => {
      terminalMeasured = measurePool(originalPool(url));
      return terminalMeasured.pool;
    });
    const terminal = createNoteMentions(t.url, ws, { publicUrl, log: () => undefined });
    try {
      if (!terminalMeasured) throw new Error('Missing terminal pool');
      for (const [name, service, m] of [
        ['auth', authNoteMentions(auth, ws), measured],
        ['terminal', terminal, terminalMeasured],
      ] as const) {
        expect(await service.validate(['person-1', 'person-2'])).toBe(true);
        expect(await service.validate(['missing'])).toBe(false);
        expect(await service.detect('Hello @person-1@example.test.')).toEqual(['person-1']);
        for (const count of [1, 10, 50]) {
          sent.length = 0;
          m.statements.length = 0;
          const start = performance.now();
          for (let i = 1; i <= count; i++)
            await service.notify({
              userId: `person-${i}`,
              noteId: 'note',
              targetType: 'member',
              targetId: 'person',
            });
          const ms = performance.now() - start,
            queries = m.statements.filter((q) => q.text.includes('auth_member'));
          expect(sent.map((r) => r.email)).toEqual(
            Array.from({ length: count }, (_, i) => `person-${i + 1}@example.test`),
          );
          expect(sent.every((r) => r.url === `${publicUrl}/members/person#note-note`)).toBe(true);
          expect(queries).toHaveLength(count);
          expect(queries.every((q) => q.rows === 1)).toBe(true);
          const first = queries[0];
          if (!first) throw new Error('Missing recipient query');
          const plan = await explain(first);
          if (benchmark) {
            expect(plan.work).toBeLessThan(20);
            expect(plan.buffers).toBeLessThan(20);
          }
          reports.push({ operation: 'mentions', name, count, ms, ...plan });
        }
        // Membership is live for every delivery, including a prior validated recipient.
        expect(await service.validate(['person-50'])).toBe(true);
        await t.superuser.query(
          "delete from auth_member where organization_id=$1 and user_id='person-50'",
          [ws],
        );
        sent.length = 0;
        await service.notify({
          userId: 'person-50',
          noteId: 'note',
          targetType: 'segment',
          targetId: 'segment',
        });
        expect(sent).toEqual([]);
        await t.superuser.query(
          "insert into auth_member(id,user_id,organization_id,role)values('member-50','person-50',$1,'member')",
          [ws],
        );
        fail = true;
        await expect(
          service.notify({
            userId: 'person-1',
            noteId: 'note',
            targetType: 'organisation',
            targetId: 'org',
          }),
        ).rejects.toThrow('injected mail failure');
        fail = false;
        sent.length = 0;
        await service.notify({
          userId: 'person-1',
          noteId: 'note',
          targetType: 'organisation',
          targetId: 'org',
        });
        expect(sent[0]?.url).toBe(`${publicUrl}/organisations/org#note-note`);
      }
    } finally {
      await terminal.close();
      poolSpy.mockRestore();
      directSend.mockRestore();
      mailerSpy.mockRestore();
    }
  });
});
