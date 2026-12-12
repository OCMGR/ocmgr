/**
 * Refused writes on an erased member leave one payload-free audit row,
 * and the audit write is never the failure the caller sees.
 */
import { schema } from '@ocmgr/db';
import { MemberErasedError, redactMember } from '@ocmgr/engine';
import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

const NOTE = 'The quartermaster hid seventeen lanterns beneath the chapel floor.';
const VALUE = 'cobalt-heron-49153';

describe.skipIf(databaseUrl() === null)('refusal audit across surfaces', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => h?.close());

  const erasedMember = async () => {
    const member = await h.t.db.tenant(h.workspaceId, async (tx) =>
      seedIdentity(tx, await seedConnection(tx)),
    );
    const erased = await redactMember(h.t.db, h.workspaceId, {
      memberId: member.memberId,
      reason: 'surface audit test',
    });
    return { memberId: member.memberId, erasedAt: erased.redactedAt };
  };
  const refusals = () =>
    h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.write_refused')),
    );
  const mcp = async (name: string, args: Record<string, unknown>) => {
    const response = await h.request(`/mcp/${h.workspaceId}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    return { status: response.status, text: await response.text() };
  };

  it('never stores a refused note or custom-field value anywhere in audit_events', async () => {
    const { memberId } = await erasedMember();
    const note = await h.request(
      '/v1/notes',
      post({ targetType: 'member', targetId: memberId, body: NOTE, requestId: 'lantern-1' }),
    );
    expect(note.status).toBe(409);
    const field = await h.request(
      `/v1/members/${memberId}/custom-fields`,
      post({ field: 'favourite_bird', value: VALUE, name: 'Favourite bird' }),
    );
    expect(field.status).toBe(409);
    const hosted = await mcp('set_custom_field', {
      member_id: memberId,
      field: 'favourite_bird',
      value: VALUE,
    });
    expect(hosted.text).toContain('CONFLICT');
    // Every row, every column, every workspace: the superuser pool bypasses RLS.
    const all = await h.t.superuser.query('select to_jsonb(a)::text as row from audit_events a');
    const dump = all.rows.map((r: { row: string }) => r.row).join('\n');
    expect(dump).toContain('member.write_refused');
    expect(dump).not.toContain(NOTE);
    expect(dump).not.toContain('seventeen lanterns');
    expect(dump).not.toContain(VALUE);
    expect(dump).not.toContain('lantern-1');
  });

  it('writes no refusal row for a dry run over REST or hosted MCP, and one for the real call', async () => {
    const { memberId, erasedAt } = await erasedMember();
    // No shipped dry-run tool reaches the erasure fence, so a tool that
    // does is stood in for: what is under test is the surfaces' bookkeeping.
    const handler = vi
      .spyOn(TOOL_DEFINITIONS.delete_note, 'handler')
      .mockRejectedValue(new MemberErasedError(memberId, erasedAt));
    try {
      const noteId = '00000000-0000-4000-8000-00000000d1a1';
      const before = await refusals();
      const rest = await h.request(`/v1/notes/${noteId}?dry_run=true`, { method: 'DELETE' });
      expect(rest.status).toBe(409);
      const hosted = await mcp('delete_note', { note_id: noteId, dry_run: true });
      expect(hosted.text).toContain('CONFLICT');
      // AGENTS.md: a dry run writes nothing, its refusal row included.
      expect(await refusals()).toEqual(before);
      expect((await h.request(`/v1/notes/${noteId}`, { method: 'DELETE' })).status).toBe(409);
      expect((await mcp('delete_note', { note_id: noteId })).text).toContain('CONFLICT');
      expect(await refusals()).toHaveLength(before.length + 2);
      expect(handler).toHaveBeenCalledTimes(4);
    } finally {
      handler.mockRestore();
    }
  });

  it('writes exactly one row for a refused call over the hosted MCP endpoint', async () => {
    const { memberId, erasedAt } = await erasedMember();
    const before = await refusals();
    const refused = await mcp('tag_member', { member_id: memberId, tag: 'returning' });
    expect(refused.status).toBe(200);
    expect(refused.text).toContain('CONFLICT');
    const added = (await refusals()).filter((r) => !before.some((b) => b.id === r.id));
    expect(added).toHaveLength(1);
    expect(added[0]?.actorId?.replaceAll('-', '')).toBe(h.token.split('_')[2]);
    expect(added[0]).toMatchObject({
      actorType: 'api',
      subjects: { memberId, erased_at: erasedAt, surface: 'mcp', path: 'tag_member' },
    });
  });

  it('still answers the refusal when the audit write itself fails', async () => {
    const { memberId } = await erasedMember();
    await h.t.superuser.query(`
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
      const before = await refusals();
      const rest = await h.request(`/v1/members/${memberId}/tags`, post({ tag: 'returning' }));
      expect(rest.status).toBe(409);
      expect(await rest.json()).toMatchObject({ error: { code: 'CONFLICT' } });
      const note = await h.request(
        '/v1/notes',
        post({ targetType: 'member', targetId: memberId, body: 'x', requestId: 'fails-1' }),
      );
      expect(note.status).toBe(409);
      const hosted = await mcp('tag_member', { member_id: memberId, tag: 'returning' });
      expect(hosted.status).toBe(200);
      expect(hosted.text).toContain('CONFLICT');
      expect(await refusals()).toEqual(before);
    } finally {
      await h.t.superuser.query(`
        drop trigger refuse_refusal_audit on audit_events;
        drop function refuse_refusal_audit();
      `);
    }
  });
});
