import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import { redactMember } from '@ocmgr/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  MIGRATOR,
  MIGRATOR_PASSWORD,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

const BIN = join(import.meta.dirname, '..', 'dist', 'bin.js');
describe.skipIf(databaseUrl() === null)('CLI erasure tombstone', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());
  it('exits 6 with CONFLICT and the erasure time from the real binary', async () => {
    const ws = await seedWorkspace(t.system);
    const member = await t.db.tenant(ws, async (tx) => seedIdentity(tx, await seedConnection(tx)));
    const erased = await redactMember(t.db, ws, { memberId: member.memberId, reason: 'CLI test' });
    const url = new URL(databaseUrl() as string);
    url.pathname = `/${t.name}`;
    url.username = MIGRATOR;
    url.password = MIGRATOR_PASSWORD;
    const result = spawnSync(
      process.execPath,
      [
        BIN,
        'members',
        'add-fragment',
        member.memberId,
        '--source',
        'manual',
        '--field',
        'name',
        '--value',
        'No return',
        '--json',
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, DATABASE_URL: url.toString(), OCMGR_WORKSPACE: ws },
      },
    );
    expect(result.status, result.stderr).toBe(6);
    expect(JSON.parse(result.stderr)).toMatchObject({
      error: {
        code: 'CONFLICT',
        message: expect.stringContaining(
          `member ${member.memberId} was erased on ${erased.redactedAt}`,
        ),
      },
    });
    expect(result.stdout).toBe('');
    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.auditEvents));
    const refused = rows.filter((r) => r.action === 'member.write_refused');
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({
      actorType: 'operator',
      // Terminal writes carry an operator label.
      actorId: expect.any(String),
      before: null,
      after: null,
      subjects: {
        memberId: member.memberId,
        erased_at: erased.redactedAt,
        surface: 'cli',
        path: 'ocmgr members add-fragment',
      },
    });
    expect(JSON.stringify(refused)).not.toContain('No return');
    const audit = spawnSync(
      process.execPath,
      [
        BIN,
        'audit',
        'list',
        '--action',
        'member.write_refused',
        '--actor-type',
        'operator',
        '--json',
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, DATABASE_URL: url.toString(), OCMGR_WORKSPACE: ws },
      },
    );
    expect(audit.status, audit.stderr).toBe(0);
    expect(JSON.parse(audit.stdout)).toMatchObject({ total: 1, events: [{ id: refused[0]?.id }] });
  });

  it('refuses a --dry-run write with exit 6 and records no refusal row', async () => {
    const ws = await seedWorkspace(t.system);
    const member = await t.db.tenant(ws, async (tx) => seedIdentity(tx, await seedConnection(tx)));
    await redactMember(t.db, ws, { memberId: member.memberId, reason: 'CLI dry run' });
    const url = new URL(databaseUrl() as string);
    url.pathname = `/${t.name}`;
    url.username = MIGRATOR;
    url.password = MIGRATOR_PASSWORD;
    const result = spawnSync(
      process.execPath,
      [BIN, 'tags', 'add', member.memberId, 'returning', '--dry-run', '--json'],
      {
        encoding: 'utf8',
        env: { ...process.env, DATABASE_URL: url.toString(), OCMGR_WORKSPACE: ws },
      },
    );
    expect(result.status, result.stderr).toBe(6);
    expect(JSON.parse(result.stderr)).toMatchObject({ error: { code: 'CONFLICT' } });
    // AGENTS.md: a dry run writes nothing — its refusal row included.
    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.auditEvents));
    expect(rows.filter((r) => r.action === 'member.write_refused')).toEqual([]);
  });

  it('still exits 6 with CONFLICT when the refusal audit write fails', async () => {
    const ws = await seedWorkspace(t.system);
    const member = await t.db.tenant(ws, async (tx) => seedIdentity(tx, await seedConnection(tx)));
    await redactMember(t.db, ws, { memberId: member.memberId, reason: 'CLI audit failure' });
    const url = new URL(databaseUrl() as string);
    url.pathname = `/${t.name}`;
    url.username = MIGRATOR;
    url.password = MIGRATOR_PASSWORD;
    await t.superuser.query(`
      create function refuse_refusal_audit() returns trigger language plpgsql as $$
      begin
        if new.action = 'member.write_refused' then
          raise exception 'audit store unavailable';
        end if;
        return new;
      end $$;
      create trigger refuse_refusal_audit before insert on audit_events
        for each row execute function refuse_refusal_audit();
    `);
    try {
      const result = spawnSync(
        process.execPath,
        [BIN, 'tags', 'add', member.memberId, 'returning', '--json'],
        {
          encoding: 'utf8',
          env: { ...process.env, DATABASE_URL: url.toString(), OCMGR_WORKSPACE: ws },
        },
      );
      expect(result.status, result.stderr).toBe(6);
      const lines = result.stderr.trim().split('\n');
      expect(JSON.parse(lines[lines.length - 1] as string)).toMatchObject({
        error: { code: 'CONFLICT' },
      });
      expect(result.stderr).toContain('could not be recorded in the audit log');
      expect(result.stdout).toBe('');
    } finally {
      await t.superuser.query(`
        drop trigger refuse_refusal_audit on audit_events;
        drop function refuse_refusal_audit();
      `);
    }
  });
});
