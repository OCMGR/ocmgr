import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { auditEmailReveal } from '@ocmgr/engine';
import { directContext, GetMemberOutput, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('automatic email reveal receipts', () => {
  let h: ApiHarness;
  let a: { memberId: string; identityId: string };
  let b: { memberId: string; identityId: string };
  const email = 'ada.lovelace@example.com';
  const auditPath = '/v1/audit?action=member.emails_revealed';
  const receipts = () =>
    h.json<{
      events: {
        actor: { type: string; id?: string };
        subjects: { memberIds: string[] };
        surface: string;
        createdAt: string;
      }[];
      total: number;
    }>(auditPath);
  const context = (actorId: string) =>
    directContext({
      db: h.t.db,
      workspaceId: h.workspaceId,
      writeEnabled: true,
      actor: { type: 'api', id: actorId },
    });
  beforeAll(async () => {
    h = await apiHarness({ auth: true });
    a = await h.json(
      '/community/v1/source/21/user',
      post({ id: `primary_email:${email}`, fullName: 'Ada', email }),
    );
    b = await h.json(
      '/community/v1/source/21/user',
      post({ id: 'ada-b', fullName: 'Ada B', email: 'ada.b@example.com' }),
    );
    const [aIdentityId, bIdentityId] = [a.identityId, b.identityId].sort() as [string, string];
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.insert(schema.reviewItems).values({
        aIdentityId,
        bIdentityId,
        score: 0.88,
        logit: 2,
        breakdown: {},
      }),
    );
  });
  afterAll(async () => {
    await h?.close();
  });

  it('adds emailsMasked without changing the legacy field, and never audits masked reads', async () => {
    const before = await receipts();
    const masked = GetMemberOutput.parse(
      await h.json(`/v1/members/${a.memberId}?fields=emails_masked`, { token: h.readToken }),
    );
    expect(masked.emailsMasked).toEqual(['a***@example.com']);
    expect(masked.emails).toBeUndefined();
    expect(JSON.stringify(masked)).not.toContain(email);
    const legacy = await h.json(`/v1/members/${a.memberId}?fields=masked_emails`);
    expect(legacy).toMatchObject({ emails: ['a***@example.com'] });
    await h.json('/v1/review');
    expect((await receipts()).total).toBe(before.total);
  });

  it('records REST actors and one batch row for only the newly uncovered members', async () => {
    const result = GetMemberOutput.parse(
      await h.json(`/v1/members/${a.memberId}?fields=emails,emails_masked`),
    );
    expect(result.emails).toEqual([email]);
    expect(result.emailsMasked).toEqual(['a***@example.com']);
    const first = await receipts();
    expect(first.events[0]).toMatchObject({
      subjects: { memberIds: [a.memberId] },
      surface: 'rest',
      actor: { type: 'api', id: expect.any(String) },
      createdAt: expect.any(String),
    });
    await h.json('/v1/review?unmask=emails');
    const batch = await receipts();
    expect(batch.total).toBe(first.total + 1);
    expect(batch.events[0]?.subjects.memberIds).toEqual([b.memberId]);
    await h.json('/v1/review?unmask=emails');
    await h.json(`/v1/members/${a.memberId}?fields=emails`);
    expect((await receipts()).total).toBe(batch.total);
    const stored = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.emails_revealed')),
    );
    expect(JSON.stringify(stored)).not.toContain(email);
    expect(JSON.stringify(stored)).not.toContain('ada.b@example.com');
  });

  it('audits an MCP queue batch once, and coalesces concurrent member reads', async () => {
    const ctx = context(randomUUID());
    await TOOL_DEFINITIONS.get_review_queue.handler(ctx, { unmask: 'emails' });
    let events = (await receipts()).events.filter((event) => event.actor.id === ctx.actor.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      surface: 'mcp',
      subjects: { memberIds: [a.memberId, b.memberId].sort() },
    });
    await Promise.all(
      Array.from({ length: 4 }, () =>
        TOOL_DEFINITIONS.get_member.handler(ctx, { id: a.memberId, fields: ['emails'] }),
      ),
    );
    events = (await receipts()).events.filter((event) => event.actor.id === ctx.actor.id);
    expect(events).toHaveLength(1);
    // Race on a fresh actor as well: there must be no initial duplicate receipt.
    const fresh = context(randomUUID());
    await Promise.all(
      Array.from({ length: 4 }, () =>
        TOOL_DEFINITIONS.get_member.handler(fresh, { id: a.memberId, fields: ['emails'] }),
      ),
    );
    expect(
      (await receipts()).events.filter((event) => event.actor.id === fresh.actor.id),
    ).toHaveLength(1);
  });

  it('keeps actors and surfaces separate and renews coverage after 15 minutes', async () => {
    const ctx = context(randomUUID());
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.insert(schema.auditEvents).values({
        action: 'member.emails_revealed',
        actorType: ctx.actor.type,
        actorId: ctx.actor.id,
        subjects: { memberIds: [a.memberId] },
        after: { surface: 'mcp' },
        createdAt: new Date(Date.now() - 16 * 60_000),
      }),
    );
    await TOOL_DEFINITIONS.get_member.handler(ctx, { id: a.memberId, fields: ['emails'] });
    await TOOL_DEFINITIONS.get_member.handler(
      { ...ctx, surface: 'rest' },
      { id: a.memberId, fields: ['emails'] },
    );
    expect(
      (await receipts()).events.filter((event) => event.actor.id === ctx.actor.id),
    ).toHaveLength(3);
  });

  it('attributes a browser reveal to the signed-in person and the web surface', async () => {
    if (!h.signIn) throw new Error('Missing test auth');
    const cookies = await h.signIn('reviewer@example.com', { workspaceId: h.workspaceId });
    await h.json(`/v1/members/${a.memberId}?fields=emails`, { token: null, cookies });
    expect((await receipts()).events[0]).toMatchObject({
      surface: 'web',
      actor: { type: 'user', id: expect.any(String) },
      subjects: { memberIds: [a.memberId] },
    });
  });

  it('adds no receipt for denied, missing, empty or cross-tenant reads', async () => {
    const before = (await receipts()).total;
    expect(
      (await h.request(`/v1/members/${a.memberId}?fields=emails`, { token: h.readToken })).status,
    ).toBe(403);
    expect((await h.request('/v1/review?unmask=emails', { token: h.readToken })).status).toBe(403);
    expect((await h.request(`/v1/members/${randomUUID()}?fields=emails`)).status).toBe(404);
    await h.json('/v1/review?unmask=emails&status=rejected');
    const other = await h.workspace?.('Other workspace');
    if (!other) throw new Error('Missing test workspace');
    const ctx = directContext({ db: h.t.db, workspaceId: other, writeEnabled: true });
    await expect(
      TOOL_DEFINITIONS.get_member.handler(ctx, { id: a.memberId, fields: ['emails'] }),
    ).rejects.toThrow();
    expect((await TOOL_DEFINITIONS.list_audit.handler(ctx, {})).events).toEqual([]);
    expect((await receipts()).total).toBe(before);
  });

  it('rolls back the reveal receipt with its read transaction', async () => {
    const ctx = context(randomUUID());
    const before = (await receipts()).total;
    await expect(
      h.t.db.tenant(h.workspaceId, async (tx) => {
        await auditEmailReveal(tx, [a.memberId], ctx.actor, 'mcp');
        throw new Error('transaction refused');
      }),
    ).rejects.toThrow('transaction refused');
    expect((await receipts()).total).toBe(before);
  });

  it('refuses addresses if the audit insert fails, while masked reads still work', async () => {
    await h.t.superuser.query(`
      create function reject_reveal_audit() returns trigger language plpgsql as $$
      begin
        if NEW.action = 'member.emails_revealed' then raise exception 'audit unavailable'; end if;
        return NEW;
      end $$;
      create trigger reject_reveal_audit before insert on audit_events
        for each row execute function reject_reveal_audit();
    `);
    try {
      await expect(
        TOOL_DEFINITIONS.get_member.handler(context(randomUUID()), {
          id: a.memberId,
          fields: ['emails'],
        }),
      ).rejects.toThrow();
      await expect(
        TOOL_DEFINITIONS.get_review_queue.handler(context(randomUUID()), { unmask: 'emails' }),
      ).rejects.toThrow();
      expect((await h.request(`/v1/members/${a.memberId}?fields=emails_masked`)).status).toBe(200);
    } finally {
      await h.t.superuser.query(
        'drop trigger reject_reveal_audit on audit_events; drop function reject_reveal_audit()',
      );
    }
  });

  it('audits the survivor when a former member id is used', async () => {
    const merged = await h.json<{ memberId: string }>(
      `/v1/members/${a.memberId}/merge`,
      post({ other_member_id: b.memberId, reason: 'Same person' }),
    );
    const oldId = merged.memberId === a.memberId ? b.memberId : a.memberId;
    const ctx = context(randomUUID());
    const member = await TOOL_DEFINITIONS.get_member.handler(ctx, {
      id: oldId,
      fields: ['emails'],
    });
    expect(member.requestedMemberId).toBe(oldId);
    expect(
      (await receipts()).events.find((event) => event.actor.id === ctx.actor.id)?.subjects,
    ).toEqual({ memberIds: [merged.memberId] });
    // The same ID in capitals is the same member, not a merged one.
    const shouted = await TOOL_DEFINITIONS.get_member.handler(ctx, {
      id: merged.memberId.toUpperCase(),
    });
    expect(shouted.memberId).toBe(merged.memberId);
    expect(shouted).not.toHaveProperty('requestedMemberId');
  });
});
