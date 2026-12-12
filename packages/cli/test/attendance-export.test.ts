import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { recordAttendance } from '../../engine/src/attendance.js';

const BIN = join(import.meta.dirname, '../dist/bin.js');
describe.skipIf(databaseUrl() === null)('attendance CLI export', () => {
  let t: TestDatabase, ws: string, member: string;
  const dir = mkdtempSync(join(tmpdir(), 'attendance-cli-'));
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'circle');
      member = (await seedIdentity(tx, connection, { externalId: '42:user:77' })).memberId;
      await recordAttendance(
        tx,
        connection,
        await seedIngestRun(tx, connection),
        Array.from({ length: 201 }, (_, n) => ({
          externalId: '42:user:77',
          eventId: String(n),
          spaceId: '20',
          observedAt: '2026-09-01T12:00:00Z',
          occurredAt: null,
          basis: 'circle_attended_live_event_workflow',
        })),
      );
    });
  });
  afterAll(async () => {
    await t?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [BIN, '--workspace', ws, '--json', 'attendance', ...args], {
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: t.url },
    });

  it('pages by member and writes every observation to a private file with a JSON receipt', () => {
    const listed = cli('list', '--member', member, '--limit', '2');
    expect(listed.status, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout).records).toHaveLength(2);
    expect(JSON.parse(listed.stdout).nextCursor).toBeTypeOf('string');
    const file = join(dir, 'attendance.json');
    const exported = cli('export', '--member', member, '--format', 'json', '--out', file);
    expect(exported.status, exported.stderr).toBe(0);
    expect(JSON.parse(exported.stdout)).toMatchObject({
      format: 'json',
      records: 201,
      file,
      dryRun: false,
    });
    const rows = JSON.parse(readFileSync(file, 'utf8')).records;
    expect(rows).toHaveLength(201);
    expect(rows.every((row: { occurredAt: null }) => row.occurredAt === null)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(cli('export', '--member', member, '--out', file).status).not.toBe(0);
  });

  it('streams full JSON to stdout, validates scope and leaves no file in dry-run mode', () => {
    const streamed = cli('export', '--member', member, '--format', 'json');
    expect(streamed.status, streamed.stderr).toBe(0);
    expect(JSON.parse(streamed.stdout).records).toHaveLength(201);
    expect(cli('export', '--member', member, '--event', '30').status).not.toBe(0);
    const file = join(dir, 'dry-run.csv');
    const dry = cli('export', '--member', member, '--out', file, '--dry-run');
    expect(dry.status, dry.stderr).toBe(0);
    expect(JSON.parse(dry.stdout)).toMatchObject({ records: 201, file, dryRun: true });
    expect(existsSync(file)).toBe(false);
  });
});
