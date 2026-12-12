import { schema } from '@ocmgr/db';
import { redactMember } from '@ocmgr/engine';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('REST erasure tombstone', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => h?.close());
  it('answers 409 CONFLICT, naming the erased member and time; reads still work', async () => {
    const member = await h.t.db.tenant(h.workspaceId, async (tx) =>
      seedIdentity(tx, await seedConnection(tx)),
    );
    const erased = await redactMember(h.t.db, h.workspaceId, {
      memberId: member.memberId,
      reason: 'REST test',
    });
    const response = await h.request(
      `/v1/members/${member.memberId}/fragments`,
      post({ source: 'manual', field: 'name', value: 'No return' }),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: {
        code: 'CONFLICT',
        message: expect.stringContaining(
          `member ${member.memberId} was erased on ${erased.redactedAt}`,
        ),
      },
    });
    expect((await h.request(`/v1/members/${member.memberId}`)).status).toBe(200);
  });

  it('audits each refused member write once after rollback, with no submitted payload', async () => {
    const [erasedMember, live] = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connection = await seedConnection(tx);
      return [await seedIdentity(tx, connection), await seedIdentity(tx, connection)];
    });
    if (!erasedMember || !live) throw new Error('missing fixture');
    const memberId = erasedMember.memberId;
    const erased = await redactMember(h.t.db, h.workspaceId, { memberId, reason: 'audit test' });
    const snapshot = () =>
      h.t.db.tenant(h.workspaceId, async (tx) => {
        const rows: Record<string, unknown> = {};
        for (const table of [
          'members',
          'identities',
          'observations',
          'links',
          'notes',
          'tags',
          'member_tags',
          'custom_fields',
          'member_custom_values',
          'outbound_events',
        ]) {
          rows[table] = (
            await tx.execute(
              sql.raw(
                `select jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text) as rows from ${table} t`,
              ),
            )
          ).rows;
        }
        return rows;
      });
    const before = await snapshot();
    for (const [suffix, body, route] of [
      [
        'merge',
        { other_member_id: live.memberId, reason: 'secret-merge-reason' },
        'POST /v1/members/:id/merge',
      ],
      ['tags', { tag: 'secret-tag' }, 'POST /v1/members/:id/tags'],
      [
        'custom-fields',
        { field: 'secret-field', value: 'secret-value', name: 'Secret Name' },
        'POST /v1/members/:id/custom-fields',
      ],
      [
        'note',
        {
          targetType: 'member',
          targetId: memberId,
          body: 'secret-note',
          requestId: 'secret-request',
        },
        'POST /v1/notes',
      ],
    ] as const) {
      const auditsBefore = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.auditEvents),
      );
      const response = await h.request(
        suffix === 'note' ? '/v1/notes' : `/v1/members/${memberId}/${suffix}`,
        post(body),
      );
      expect(response.status, JSON.stringify(await response.json())).toBe(409);
      const auditsAfter = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.auditEvents),
      );
      const rows = auditsAfter.filter((row) => !auditsBefore.some((old) => old.id === row.id));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.actorId?.replaceAll('-', '')).toBe(h.token.split('_')[2]);
      expect(rows[0]).toMatchObject({
        action: 'member.write_refused',
        actorType: 'api',
        before: null,
        after: null,
        subjects: { memberId, erased_at: erased.redactedAt, surface: 'rest', path: route },
        reason: 'Erasure is permanent; writes to this member are refused.',
      });
      expect(JSON.stringify(rows)).not.toMatch(/secret-|Secret Name/);
      expect(await snapshot()).toEqual(before);
      const listed = await h.json<{ events: { id: string }[] }>(
        '/v1/audit?action=member.write_refused&actor_type=api&since=' +
          encodeURIComponent(erased.redactedAt),
      );
      expect(listed.events.some((row) => row.id === rows[0]?.id)).toBe(true);
    }
  });

  it('answers a Common Room push naming an erased source ID with 409, not a 500, and writes nothing', async () => {
    const SOURCE = '/community/v1/source/9401';
    const first = await h.request(
      `${SOURCE}/user`,
      post({ id: 'erased-user', fullName: 'Erased Person', email: 'erased@example.test' }),
    );
    expect(first.status).toBe(202);
    const { memberId } = (await first.json()) as { memberId: string };
    const erased = await redactMember(h.t.db, h.workspaceId, { memberId, reason: 'compat test' });
    const count = () =>
      h.t.db.tenant(h.workspaceId, async (tx) => ({
        observations: (
          await tx.select().from(schema.observations).where(eq(schema.observations.value, 'Back'))
        ).length,
        activities: (
          await tx
            .select()
            .from(schema.activityEvents)
            .where(eq(schema.activityEvents.externalId, 'post:erased-post'))
        ).length,
        inbound: (await tx.select().from(schema.inboundEvents)).length,
      }));
    const before = await count();
    for (const [path, body] of [
      ['user', { id: 'erased-user', fullName: 'Back', email: 'erased@example.test' }],
      [
        'activity',
        {
          id: 'erased-post',
          activityType: 'post',
          user: { id: 'erased-user', fullName: 'Back' },
          activityTitle: { type: 'text', value: 'Back again' },
        },
      ],
    ] as const) {
      const auditBefore = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.auditEvents),
      );
      const response = await h.request(`${SOURCE}/${path}`, post(body));
      expect(response.status, path).toBe(409);
      expect(await response.json()).toMatchObject({
        reason: 'error',
        message: expect.stringContaining(`member ${memberId} was erased on ${erased.redactedAt}`),
        // Common Room's reason vocabulary is closed, so the erasure is marked
        // beside it, in /v1's own field names.
        details: { erasedMemberId: memberId, erasedAt: erased.redactedAt },
      });
      const rows = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.auditEvents));
      const added = rows.filter((r) => !auditBefore.some((old) => old.id === r.id));
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({
        action: 'member.write_refused',
        before: null,
        after: null,
        subjects: {
          memberId,
          erased_at: erased.redactedAt,
          surface: 'compat',
          path: `POST /community/v1/source/:destinationSourceId/${path}`,
        },
      });
      expect(JSON.stringify(added)).not.toMatch(/Back|erased@example.test|erased-user|erased-post/);
    }
    // Another generic connection owns an independent id namespace.
    expect(await count()).toEqual(before);
    const second = await h.request(
      '/community/v1/source/9402/user',
      post({ id: 'erased-user', fullName: 'Back' }),
    );
    expect(second.status).toBe(202);
    expect(((await second.json()) as { memberId: string }).memberId).not.toBe(memberId);
    const connections = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.connections),
    );
    expect(connections.some((row) => row.name === 'commonroom-compat:9402')).toBe(true);
    // A genuinely new source ID is a new person, not the tombstone.
    const returning = await h.request(
      `${SOURCE}/user`,
      post({ id: 'returning-user', fullName: 'Back', email: 'erased@example.test' }),
    );
    expect(returning.status).toBe(202);
    expect(((await returning.json()) as { memberId: string }).memberId).not.toBe(memberId);
  });
});
