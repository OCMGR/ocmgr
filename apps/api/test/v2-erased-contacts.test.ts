/**
 * `/api/v2/contacts` leaves an erased member out (ADR 0016), as
 * it leaves out a holder tombstoned with one: the list and its count. A
 * contact read by id still answers, as `get_member` does.
 */
import { schema } from '@ocmgr/db';
import { redactMember } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('/api/v2/contacts after an erasure', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
    for (const id of ['ada', 'bea'])
      await h.request(
        '/community/v1/source/2001/activity',
        post({
          id: `act-${id}`,
          activityType: 'created_post',
          timestamp: new Date().toISOString(),
          url: `https://example.test/post/${id}`,
          user: { id, fullName: `${id} person`, email: `${id}@example.test` },
        }),
      );
  });
  afterAll(async () => {
    await h?.close();
  });

  it('lists and counts only the members nobody erased', async () => {
    const before = await h.json<{ data: { id: string }[] }>('/api/v2/contacts');
    expect(before.data).toHaveLength(2);
    const ada = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.externalId, 'ada'));
      return row?.memberId as string;
    });
    await redactMember(h.t.db, h.workspaceId, { memberId: ada, reason: 'erasure' });
    const after = await h.json<{ data: { id: string }[]; meta: { recordCount?: number } }>(
      '/api/v2/contacts?cols=recordCount',
    );
    expect(after.data).toHaveLength(1);
    expect(after.meta.recordCount).toBe(1);
    expect(after.data.map((c) => c.id).join()).not.toContain(ada);
    // By id, the erased record still answers.
    const one = await h.request(`/api/v2/contacts/c_${ada}`);
    expect(one.status).toBe(200);
  });

  it('leaves the erased member out of the activity list and its count', async () => {
    const page = await h.json<{
      data: { id: string; contactId?: string }[];
      meta: { recordCount?: number };
    }>('/api/v2/activities?cols=contactId,recordCount');
    const ada = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [row] = await tx
        .select({ memberId: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.externalId, 'ada'));
      return row?.memberId as string;
    });
    // Ada's retained activity row is valueless; listing it would name an
    // erased contact in a feed that every other surface leaves her out of.
    expect(page.data).toHaveLength(1);
    expect(page.meta.recordCount).toBe(1);
    expect(page.data.map((a) => a.contactId)).not.toContain(`c_${ada}`);
  });
});
