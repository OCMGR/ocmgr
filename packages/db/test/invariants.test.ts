/**
 * Database-enforced invariants: append-only observations (ADR 0016), pinned
 * links, negative assertions, and what `db.tenant()` sets up.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { splitIdentity, unlink } from '../src/cluster.js';
import * as schema from '../src/schema/index.js';
import {
  databaseUrl,
  expectDbError,
  freshDatabase,
  linkPair,
  memberOf,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  systemActor,
  type TestDatabase,
  userActor,
} from './harness.js';

describe.skipIf(databaseUrl() === null)('database invariants', () => {
  let t: TestDatabase;
  let ws: string;
  let connectionId: string;
  let runId: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      connectionId = await seedConnection(tx);
      runId = await seedIngestRun(tx, connectionId);
    });
  });
  afterAll(async () => {
    await t?.close();
  });

  describe('db.tenant()', () => {
    it('runs as ocmgr_app with the GUC and a 30s statement timeout', async () => {
      const r = await t.db.tenant(ws, (tx) =>
        tx.execute<{ u: string; ws: string; timeout: string }>(
          sql`select current_user as u, current_setting('app.workspace_id') as ws, current_setting('statement_timeout') as timeout`,
        ),
      );
      expect(r.rows[0]).toEqual({ u: 'ocmgr_app', ws, timeout: '30s' });
    });

    it('rejects a non-uuid workspace id before touching the pool', async () => {
      await expectDbError(
        t.db.tenant('not-a-uuid', async () => 1),
        /uuid/,
      );
    });
  });

  describe('observations are append-only', () => {
    let observationId: string;
    beforeAll(async () => {
      observationId = await t.db.tenant(ws, async (tx) => {
        const i = await seedIdentity(tx, connectionId);
        const [row] = await tx
          .insert(schema.observations)
          .values({
            identityId: i.id,
            field: 'email',
            value: 'A@Example.com',
            valueNorm: 'a@example.com',
            observedAt: new Date(),
            ingestRunId: runId,
          })
          .returning({ id: schema.observations.id });
        if (row === undefined) throw new Error('no observation');
        return row.id;
      });
    });

    it('the app role cannot UPDATE', async () => {
      await expectDbError(
        t.db.tenant(ws, (tx) =>
          tx.update(schema.observations).set({ value: 'x' }).where(sql`id = ${observationId}`),
        ),
        /permission denied|append-only/,
      );
    });

    it('the app role cannot DELETE', async () => {
      await expectDbError(
        t.db.tenant(ws, (tx) => tx.delete(schema.observations).where(sql`id = ${observationId}`)),
        /permission denied|append-only/,
      );
    });

    it('the trigger rejects the owner too, but lets the redactor through', async () => {
      const client = await t.pool.connect();
      try {
        await client.query('begin');
        await client.query("select set_config('app.workspace_id', $1, true)", [ws]);
        await expect(
          client.query('update observations set value = null where id = $1', [observationId]),
        ).rejects.toThrow(/append-only/);
        await client.query('rollback');
        await client.query('begin');
        await client.query('set local role ocmgr_redactor');
        await client.query("select set_config('app.workspace_id', $1, true)", [ws]);
        const r = await client.query(
          'update observations set value = null, value_norm = null, redacted_at = now() where id = $1 returning value',
          [observationId],
        );
        expect(r.rowCount).toBe(1);
        await expect(
          client.query('delete from observations where id = $1', [observationId]),
        ).rejects.toThrow(/permission denied/);
      } finally {
        await client.query('rollback').catch(() => undefined);
        client.release();
      }
    });
  });

  describe('member chains', () => {
    it('a tombstone must name a target, and it may not be itself', async () => {
      const memberId = await t.db.tenant(ws, async (tx) => {
        const [m] = await tx.insert(schema.members).values({}).returning({
          id: schema.members.id,
        });
        if (m === undefined) throw new Error('no member');
        return m.id;
      });
      await expectDbError(
        t.db.tenant(ws, (tx) =>
          tx.update(schema.members).set({ status: 'tombstone' }).where(sql`id = ${memberId}`),
        ),
        /members_tombstone_has_target/,
      );
      await expectDbError(
        t.db.tenant(ws, (tx) =>
          tx
            .update(schema.members)
            .set({ status: 'tombstone', mergedInto: memberId })
            .where(sql`id = ${memberId}`),
        ),
        /members_merged_into_not_self/,
      );
    });
  });

  describe('pinned links', () => {
    it('refuse removal by system or import actors, allow a user', async () => {
      const { linkId } = await t.db.tenant(ws, async (tx) => {
        const a = await seedIdentity(tx, connectionId);
        const b = await seedIdentity(tx, connectionId);
        return linkPair(tx, a.id, b.id, { pinned: true, createdBy: userActor });
      });
      await expectDbError(
        t.db.tenant(ws, (tx) => unlink(tx, linkId, { by: systemActor })),
        /pinned/,
      );
      await expectDbError(
        t.db.tenant(ws, (tx) => unlink(tx, linkId, { by: { type: 'import' } })),
        /pinned/,
      );
      const r = await t.db.tenant(ws, (tx) =>
        unlink(tx, linkId, { by: userActor, reason: 'wrong' }),
      );
      expect(r.events.map((e) => e.type)).toEqual(['member.split']);
      // A removed link stays removed; undo inserts a new one instead.
      await expectDbError(
        t.db.tenant(ws, (tx) =>
          tx
            .update(schema.links)
            .set({ removedAt: null, removedByType: null })
            .where(sql`id = ${linkId}`),
        ),
        /has been removed/,
      );
      // Links are never deleted, even by the owner.
      const client = await t.pool.connect();
      try {
        await client.query('begin');
        await client.query("select set_config('app.workspace_id', $1, true)", [ws]);
        await expect(client.query('delete from links where id = $1', [linkId])).rejects.toThrow(
          /is history/,
        );
      } finally {
        await client.query('rollback').catch(() => undefined);
        client.release();
      }
    });
  });

  describe('history is immutable in place', () => {
    /** Run `sql` as the table owner, with a tenant set but no SET ROLE. */
    async function asOwner(text: string, values: unknown[] = []): Promise<void> {
      const client = await t.pool.connect();
      try {
        await client.query('begin');
        await client.query("select set_config('app.workspace_id', $1, true)", [ws]);
        await client.query(text, values);
      } finally {
        await client.query('rollback').catch(() => undefined);
        client.release();
      }
    }

    it('a link cannot be walked onto another pair after insert', async () => {
      const { linkId, c } = await t.db.tenant(ws, async (tx) => {
        const a = await seedIdentity(tx, connectionId);
        const b = await seedIdentity(tx, connectionId);
        const c = await seedIdentity(tx, connectionId);
        const { linkId } = await linkPair(tx, a.id, b.id, { createdBy: userActor });
        return { linkId, c: c.id };
      });
      // `links_reject_negated` is a BEFORE INSERT trigger; an UPDATE of the
      // endpoints would never be checked against the assertions.
      await expectDbError(
        t.db.tenant(ws, (tx) =>
          tx.update(schema.links).set({ aIdentityId: c }).where(sql`id = ${linkId}`),
        ),
        /permission denied|immutable/,
      );
      await expectDbError(
        asOwner('update links set method = $1 where id = $2', ['x', linkId]),
        /immutable/,
      );
    });

    it('a negative assertion can only be revoked, never restated', async () => {
      const groupId = crypto.randomUUID();
      await t.db.tenant(ws, async (tx) => {
        const a = await seedIdentity(tx, connectionId);
        const b = await seedIdentity(tx, connectionId);
        const [x, y] = a.id < b.id ? [a.id, b.id] : [b.id, a.id];
        await tx
          .insert(schema.negativeAssertions)
          .values({ aIdentityId: x, bIdentityId: y, authorType: 'user', groupId });
      });
      await expectDbError(
        t.db.tenant(ws, (tx) =>
          tx
            .update(schema.negativeAssertions)
            .set({ groupId: crypto.randomUUID() })
            .where(sql`group_id = ${groupId}`),
        ),
        /permission denied|immutable/,
      );
      await expectDbError(
        asOwner('update negative_assertions set author_type = $1 where group_id = $2', [
          'system',
          groupId,
        ]),
        /immutable/,
      );
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.negativeAssertions)
          .set({ revokedAt: new Date() })
          .where(sql`group_id = ${groupId}`),
      );
    });

    it('audit events cannot be rewritten or deleted', async () => {
      const [auditId] = await t.db.tenant(ws, async (tx) => {
        const rows = await tx
          .insert(schema.auditEvents)
          .values({ actorType: 'user', actorId: 'u1', action: 'link.added' })
          .returning({ id: schema.auditEvents.id });
        return rows.map((r) => r.id);
      });
      await expectDbError(
        t.db.tenant(ws, (tx) =>
          tx.update(schema.auditEvents).set({ action: 'nope' }).where(sql`id = ${auditId}`),
        ),
        /permission denied|append-only/,
      );
      await expectDbError(
        asOwner('update audit_events set action = $1 where id = $2', ['nope', auditId]),
        /append-only/,
      );
      await expectDbError(
        asOwner('delete from audit_events where id = $1', [auditId]),
        /is history/,
      );
    });

    it('TRUNCATE on a history table is refused even for the owner', async () => {
      // Only tables nothing else references: TRUNCATE on a referenced table is
      // rejected by the FK check, which would make the trigger untested.
      for (const table of [
        'observations',
        'links',
        'audit_events',
        'match_decisions',
        'negative_assertions',
      ]) {
        await expectDbError(asOwner(`truncate table "${table}"`), /is history/);
      }
    });

    it('TRUNCATE on activity_events is refused, now by the key that points at it', async () => {
      // `deliveries` references `activity_events` (migration 0027), so Postgres
      // rejects TRUNCATE on the foreign key before the trigger runs. The
      // UPDATE and DELETE cases in this block exercise the trigger itself.
      await expectDbError(
        asOwner('truncate table "activity_events"'),
        /referenced in a foreign key constraint/,
      );
    });
  });

  describe('negative assertions', () => {
    it('block a direct link, block at member level, and lift on revoke', async () => {
      const { a, b, c, groupId } = await t.db.tenant(ws, async (tx) => {
        const a = await seedIdentity(tx, connectionId);
        const b = await seedIdentity(tx, connectionId);
        const c = await seedIdentity(tx, connectionId);
        const groupId = crypto.randomUUID();
        const [x, y] = a.id < b.id ? [a.id, b.id] : [b.id, a.id];
        await tx.insert(schema.negativeAssertions).values({
          aIdentityId: x,
          bIdentityId: y,
          authorType: 'user',
          groupId,
        });
        return { a: a.id, b: b.id, c: c.id, groupId };
      });
      await expectDbError(
        t.db.tenant(ws, (tx) => linkPair(tx, a, b)),
        /negative assertion/,
      );
      // b and c become one member; a link a-c now crosses the asserted pair at member level.
      await t.db.tenant(ws, (tx) => linkPair(tx, b, c));
      await expectDbError(
        t.db.tenant(ws, (tx) => linkPair(tx, a, c)),
        /negative assertion/,
      );
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.negativeAssertions)
          .set({ revokedAt: new Date() })
          .where(sql`group_id = ${groupId}`),
      );
      const r = await t.db.tenant(ws, (tx) => linkPair(tx, a, c));
      expect(r.events.map((e) => e.type)).toEqual(['member.merged']);
      const m = await t.db.tenant(ws, async (tx) => [
        await memberOf(tx, a),
        await memberOf(tx, b),
        await memberOf(tx, c),
      ]);
      expect(new Set(m).size).toBe(1);
    });

    it.each([
      ['few accounts on one side', 1, 210],
      ['many accounts on both', 210, 210],
    ])('blocks a link between members with %s', async (_name, left, right) => {
      const ws = await seedWorkspace(t.system);
      const { a, b, stranger } = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const member = async (accounts: number) => {
          const first = await seedIdentity(tx, connection);
          await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
            select ${connection}::uuid,'github',gen_random_uuid()::text,${first.memberId}::uuid
            from generate_series(2,${accounts})`);
          const rows = await tx.execute<{ id: string }>(
            sql`select id from identities where member_id=${first.memberId}::uuid order by id`,
          );
          return rows.rows.map((row) => row.id);
        };
        const a = await member(left);
        const b = await member(right);
        const stranger = await seedIdentity(tx, connection);
        // Said about two other accounts of the same two members.
        const [x, y] = [a.at(-1) as string, b.at(-1) as string].sort() as [string, string];
        await tx
          .insert(schema.negativeAssertions)
          .values([
            { aIdentityId: x, bIdentityId: y, authorType: 'user', groupId: crypto.randomUUID() },
          ]);
        return { a: a[0] as string, b: b[0] as string, stranger: stranger.id };
      });
      const add = (x: string, y: string) =>
        t.db.tenant(ws, (tx) =>
          tx.execute(sql`insert into links(a_identity_id,b_identity_id,confidence,method,created_by_type)
            values(least(${x}::uuid,${y}::uuid),greatest(${x}::uuid,${y}::uuid),1,'manual','user')`),
        );
      await expectDbError(add(a, b), /negative assertion/);
      await add(a, stranger);
    });

    it('splitIdentity with negatives keeps the identity out until revoked', async () => {
      const { a, b, c } = await t.db.tenant(ws, async (tx) => {
        const a = await seedIdentity(tx, connectionId, { activity: 3 });
        const b = await seedIdentity(tx, connectionId);
        const c = await seedIdentity(tx, connectionId);
        await linkPair(tx, a.id, b.id);
        await linkPair(tx, b.id, c.id);
        return { a: a.id, b: b.id, c: c.id };
      });
      const r = await t.db.tenant(ws, (tx) =>
        splitIdentity(tx, c, { by: userActor, withNegatives: true, reason: 'different person' }),
      );
      expect(r.negativeGroupId).toBeDefined();
      expect(r.audit.map((x) => x.action)).toEqual(['identity.split']);
      const negatives = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.negativeAssertions).where(sql`group_id = ${r.negativeGroupId}`),
      );
      expect(negatives).toHaveLength(2);
      const members = await t.db.tenant(ws, async (tx) => [
        await memberOf(tx, a),
        await memberOf(tx, b),
        await memberOf(tx, c),
      ]);
      expect(members[0]).toBe(members[1]);
      expect(members[2]).not.toBe(members[0]);
      await expectDbError(
        t.db.tenant(ws, (tx) => linkPair(tx, a, c)),
        /negative assertion/,
      );
      await expectDbError(
        t.db.tenant(ws, (tx) => linkPair(tx, b, c)),
        /negative assertion/,
      );
    });

    it('splitIdentity with negatives on an account with no siblings names no group', async () => {
      const lone = await t.db.tenant(ws, async (tx) => (await seedIdentity(tx, connectionId)).id);
      const r = await t.db.tenant(ws, (tx) =>
        splitIdentity(tx, lone, { by: userActor, withNegatives: true, reason: 'never again' }),
      );
      expect(r.negativeGroupId).toBeUndefined();
      expect(r.audit).toHaveLength(1);
      expect(r.audit[0]).not.toHaveProperty('negativeGroupId');
      const written = await t.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.negativeAssertions)
          .where(sql`a_identity_id = ${lone} or b_identity_id = ${lone}`),
      );
      expect(written).toHaveLength(0);
    });
  });
});
