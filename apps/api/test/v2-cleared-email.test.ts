/**
 * `/api/v2/contacts` reads an address as current evidence (ADR 0045): one its
 * CRM source explicitly cleared is not the contact's address,
 * on a connection that opted in, and is exactly what it was on one that did not.
 */
import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('/api/v2/contacts after an explicit CRM clear', () => {
  let h: ApiHarness;
  let identity: { id: string; connectionId: string };
  beforeAll(async () => {
    h = await apiHarness();
    await h.request(
      '/community/v1/source/2001/activity',
      post({
        id: 'act-ada',
        activityType: 'created_post',
        timestamp: '2026-09-01T12:00:00.000Z',
        url: 'https://example.test/post/ada',
        user: { id: 'ada', fullName: 'Ada', email: 'ada@example.test' },
      }),
    );
    identity = await h.t.db.tenant(h.workspaceId, async (tx) => {
      await tx
        .insert(schema.workspaceSettings)
        .values({ privacy: { v2UnverifiedEmails: true } })
        .onConflictDoUpdate({
          target: schema.workspaceSettings.workspaceId,
          set: { privacy: { v2UnverifiedEmails: true } },
        });
      const [row] = await tx
        .select({ id: schema.identities.id, connectionId: schema.identities.connectionId })
        .from(schema.identities)
        .where(eq(schema.identities.externalId, 'ada'));
      if (row === undefined) throw new Error('no identity');
      await tx.insert(schema.crmFieldStates).values({
        connectionId: row.connectionId,
        identityId: row.id,
        field: 'email',
        state: 'CLEARED',
        clearedAt: new Date('2099-01-01T00:00:00.000Z'),
        fetchedAt: new Date('2099-01-01T00:00:00.000Z'),
      });
      return row;
    });
  });
  afterAll(async () => {
    await h?.close();
  });
  const email = async () =>
    (
      await h.json<{ data: { primaryEmail: string | null }[] }>(
        '/api/v2/contacts?cols=primaryEmail',
      )
    ).data[0]?.primaryEmail;

  it('follows the connection’s setting', async () => {
    expect(await email()).toBe('ada@example.test');
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.execute(sql`update connections set config = config || '{"crmClears":"retract"}'::jsonb
        where id = ${identity.connectionId}::uuid`),
    );
    expect(await email()).toBeNull();
  });
});
