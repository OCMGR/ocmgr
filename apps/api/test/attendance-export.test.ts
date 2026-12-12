import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import { recordAttendance } from '@ocmgr/engine';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
} from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('observed attendance export surfaces', () => {
  let h: ApiHarness, member: string, connection: string, foreignMember: string;
  const dir = mkdtempSync(join(tmpdir(), 'attendance-export-'));
  beforeAll(async () => {
    h = await apiHarness({ inlineExportBytes: 1_000_000, exportDir: dir });
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      connection = await seedConnection(tx, 'circle');
      const identity = await seedIdentity(tx, connection, { externalId: '42:user:77' });
      member = identity.memberId;
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId: member, attrs: { name: '=1+1', email: 'private@example.test' } });
      await recordAttendance(
        tx,
        connection,
        await seedIngestRun(tx, connection),
        Array.from({ length: 205 }, (_, n) => ({
          externalId: '42:user:77',
          eventId: String(n),
          spaceId: '20',
          observedAt: '2026-09-01T12:00:00Z',
          occurredAt: null,
          basis: 'circle_attended_live_event_workflow',
        })),
      );
    });
    const foreign = await seedWorkspace(h.t.system);
    foreignMember = await h.t.db.tenant(
      foreign,
      async (tx) => (await seedIdentity(tx, await seedConnection(tx))).memberId,
    );
  });
  afterAll(async () => {
    await h?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps paged reads available but requires admin for exporting names over REST and MCP', async () => {
    const listed = await h.json<{ records: unknown[]; nextCursor: string }>(
      `/v1/event-attendance?member_id=${member}&limit=2`,
      { token: h.readToken },
    );
    expect(listed.records).toHaveLength(2);
    expect(listed.nextCursor).toBeTypeOf('string');
    expect((await h.request(`/v1/export/event-attendance?member_id=${member}`)).status).toBe(403);
    const tool = TOOLS_BY_NAME.get('export_event_attendance');
    if (!tool) throw new Error('missing tool');
    await expect(
      tool.handler(directContext({ db: h.t.db, workspaceId: h.workspaceId, writeEnabled: true }), {
        member_id: member,
      }),
    ).rejects.toThrow(/admin/);
  });

  it('returns the complete JSON walk without provider member IDs, email or fabricated occurrence times', async () => {
    const result = await h.json<{ records: number; content: string; truncated: boolean }>(
      `/v1/export/event-attendance?member_id=${member}&format=json`,
      { token: h.adminToken },
    );
    expect(result.records).toBe(205);
    expect(result.truncated).toBe(false);
    const rows = JSON.parse(result.content).records;
    expect(rows).toHaveLength(205);
    expect(new Set(rows.map((r: { id: string }) => r.id)).size).toBe(205);
    for (const row of rows)
      expect(row).toMatchObject({
        memberId: member,
        connectionId: connection,
        observedAt: '2026-09-01T12:00:00.000Z',
        occurredAt: null,
      });
    expect(result.content).not.toContain('private@example.test');
    expect(result.content).not.toContain('42:user:77');
  });

  it('matches narrowed roster reads, neutralizes CSV formulas and returns empty exports honestly', async () => {
    const params = new URLSearchParams({ member_id: member, connection, event_id: '30' });
    const listed = await h.json<{ records: { id: string }[] }>(`/v1/event-attendance?${params}`);
    const result = await h.json<{ content: string }>(
      `/v1/export/event-attendance?${params}&format=json`,
      { token: h.adminToken },
    );
    expect(JSON.parse(result.content).records.map((r: { id: string }) => r.id)).toEqual(
      listed.records.map((r) => r.id),
    );
    expect(listed.records).toHaveLength(1);
    for (const [query, headers] of [
      ['&download=1', {}],
      ['', { accept: 'text/csv' }],
    ] as const) {
      const response = await h.request(`/v1/export/event-attendance?${params}${query}`, {
        token: h.adminToken,
        headers,
      });
      expect(response.headers.get('content-type')).toContain('text/csv');
      expect(response.headers.get('content-disposition')).toContain('attendance.csv');
      expect(await response.text()).toContain('"\'=1+1"');
    }
    params.set('event_id', 'absent');
    const empty = await h.json<{ records: number; content: string }>(
      `/v1/export/event-attendance?${params}&format=json`,
      { token: h.adminToken },
    );
    expect(empty.records).toBe(0);
    expect(JSON.parse(empty.content).records).toEqual([]);
  });

  it('rejects unscoped, ambiguous event and cross-tenant member filters', async () => {
    for (const query of [
      '',
      `connection=${connection}`,
      'event_id=30',
      `member_id=${member}&event_id=30`,
    ]) {
      expect(
        (await h.request(`/v1/export/event-attendance?${query}`, { token: h.adminToken })).status,
      ).toBe(400);
    }
    expect(
      (
        await h.request(`/v1/export/event-attendance?member_id=${foreignMember}`, {
          token: h.adminToken,
        })
      ).status,
    ).toBe(404);
  });

  it('spills the complete MCP export to a private file without truncating records', async () => {
    const tool = TOOLS_BY_NAME.get('export_event_attendance');
    if (!tool) throw new Error('missing tool');
    const result = (await tool.handler(
      directContext({
        db: h.t.db,
        workspaceId: h.workspaceId,
        writeEnabled: true,
        adminEnabled: true,
        inlineExportBytes: 1,
        exportDir: dir,
      }),
      { member_id: member, format: 'json' },
    )) as { path: string; truncated: boolean; records: number };
    expect(result).toMatchObject({ records: 205, truncated: true });
    expect(result.path).toMatch(/ocmgr-attendance-[0-9a-f-]{36}\.json$/);
    expect(statSync(result.path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(result.path, 'utf8')).records).toHaveLength(205);
  });
});
