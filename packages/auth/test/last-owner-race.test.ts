/**
 * A workspace never ends up without an owner, whatever its owners do at once.
 *
 * Better Auth counts the owners before it opens the transaction that removes or
 * demotes one, so two requests can each see the other's owner. The recount
 * under the organisation's row lock in `scim.ts` is what refuses the second.
 * Each case holds that lock until both requests are waiting for it, so both
 * have already passed the first count.
 */
import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type AuthHarness, authHarness, databaseUrl, jar } from './harness.js';
import { emailSignIn } from './two-factor-helpers.js';

describe.skipIf(!databaseUrl())('two owners changing at once', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  async function owner(workspaceId: string, email: string) {
    const signedIn = await emailSignIn(h, email);
    const cookies = jar([], signedIn.cookies);
    await h.joinWorkspace(email, workspaceId, 'owner');
    const active = await h.call('/auth/organization/set-active', {
      cookies,
      body: { organizationId: workspaceId },
    });
    expect(active.status).toBe(200);
    const [member] = await h.auth.db
      .select({ id: schema.authMember.id })
      .from(schema.authMember)
      .innerJoin(schema.authUser, eq(schema.authUser.id, schema.authMember.userId))
      .where(
        and(eq(schema.authMember.organizationId, workspaceId), eq(schema.authUser.email, email)),
      );
    expect.assert(member);
    return { cookies, memberId: member.id };
  }
  type Owner = Awaited<ReturnType<typeof owner>>;

  const leave = (workspaceId: string, self: Owner) =>
    h.call('/auth/organization/leave', {
      cookies: self.cookies,
      body: { organizationId: workspaceId },
    });
  const remove = (workspaceId: string, self: Owner, other: Owner) =>
    h.call('/auth/organization/remove-member', {
      cookies: self.cookies,
      body: { organizationId: workspaceId, memberIdOrEmail: other.memberId },
    });
  const demote = (workspaceId: string, self: Owner, other: Owner) =>
    h.call('/auth/organization/update-member-role', {
      cookies: self.cookies,
      body: { organizationId: workspaceId, memberId: other.memberId, role: 'member' },
    });

  it.each([
    // The last owner cannot go: 409.
    ['both leave', leave, leave, 409],
    // The second person no longer owns the workspace when their turn comes: 403.
    ['each removes the other', remove, remove, 403],
    ['each demotes the other', demote, demote, 403],
    ['one removes the other, who demotes them', remove, demote, 403],
  ] as const)('%s', async (_name, first, second, refused) => {
    const suffix = randomUUID();
    const workspaceId = await h.workspace(`Two owners ${suffix}`);
    const a = await owner(workspaceId, `a-${suffix}@example.com`);
    const b = await owner(workspaceId, `b-${suffix}@example.com`);

    // A client of its own: a transaction on the auth handle would be inherited
    // by the requests started inside it.
    const holder = await h.t.pool.connect();
    let both: ReturnType<typeof leave>[] = [];
    try {
      await holder.query('begin');
      await holder.query('select id from auth_organization where id = $1 for update', [
        workspaceId,
      ]);
      both = [first(workspaceId, a, b), second(workspaceId, b, a)];
      await vi.waitFor(
        async () => {
          const { rows } = await h.t.pool.query<{ n: number }>(`
            select count(*)::int as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
              and query like '%auth_organization%for update%'`);
          expect(rows[0]?.n).toBe(2);
        },
        { timeout: 10_000, interval: 25 },
      );
    } finally {
      await holder.query('rollback');
      holder.release();
      await Promise.allSettled(both);
    }

    const statuses = (await Promise.all(both)).map((response) => response.status).sort();
    const owners = await h.auth.db
      .select({ id: schema.authMember.id })
      .from(schema.authMember)
      .where(
        and(eq(schema.authMember.organizationId, workspaceId), eq(schema.authMember.role, 'owner')),
      );
    expect(owners).toHaveLength(1);
    expect(statuses).toEqual([200, refused]);
  });
});
