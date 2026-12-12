import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { MemberErasedError } from '../src/errors.js';
import { addIdentityFragment } from '../src/fragments.js';
import { redactMember } from '../src/redact.js';

describe.skipIf(databaseUrl() === null)(
  'fragment attachments preserve erased member graphs',
  () => {
    let t: TestDatabase;
    beforeAll(async () => {
      t = await freshDatabase();
    });
    afterAll(async () => t?.close());

    async function fixture(source: string) {
      const ws = await seedWorkspace(t.system);
      const original = await t.db.tenant(ws, async (tx) =>
        seedIdentity(tx, await seedConnection(tx), {
          memberCreatedAt: new Date('2020-01-01T00:00:00Z'),
        }),
      );
      const first = await t.db.tenant(ws, (tx) =>
        addIdentityFragment(tx, {
          memberId: original.memberId,
          source,
          field: 'title',
          value: 'Erased title',
        }),
      );
      expect(first.memberId).toBe(original.memberId);
      await redactMember(t.db, ws, { memberId: original.memberId, reason: 'Erase this member' });
      return { ws, memberId: original.memberId, first };
    }

    const structure = (ws: string) =>
      t.db.tenant(
        ws,
        async (tx) =>
          (
            await tx.execute(sql`
        select (select count(*)::int from connections) as connections,
               (select count(*)::int from members) as members,
               (select count(*)::int from identities) as identities,
               (select count(*)::int from links) as links,
               (select count(*)::int from ingest_runs) as runs
      `)
          ).rows[0],
      );

    it('blanks the values a correction recorded in the audit log', async () => {
      const f = await fixture('manual');
      const corrections = await t.db.tenant(f.ws, (tx) =>
        tx
          .select({ before: schema.auditEvents.before, after: schema.auditEvents.after })
          .from(schema.auditEvents)
          .where(sql`${schema.auditEvents.action} = 'profile.corrected'`),
      );
      expect(corrections).toHaveLength(1);
      expect(corrections[0]).toEqual({ before: null, after: null });
    });

    it.each(['manual', 'api:clay', 'enrichment:pdl'])(
      'refuses a new %s identity attachment to an erased member',
      async (source) => {
        const f = await fixture('api:existing');
        const before = await structure(f.ws);
        await expect(
          t.db.tenant(f.ws, (tx) =>
            addIdentityFragment(tx, {
              memberId: f.memberId.toUpperCase(),
              source,
              field: 'title',
              value: 'A fresh source must not be linked into this erased graph',
            }),
          ),
        ).rejects.toBeInstanceOf(MemberErasedError);
        expect(await structure(f.ws)).toEqual(before);
        const observations = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.observations));
        expect(observations).toHaveLength(1);
        expect(observations[0]).toMatchObject({ value: null, redactedAt: expect.any(Date) });
      },
    );

    it.each(['manual', 'api:clay', 'enrichment:pdl'])(
      'refuses fresh %s facts even when the source identity already exists',
      async (source) => {
        const f = await fixture(source);
        const before = await structure(f.ws);
        await expect(
          t.db.tenant(f.ws, (tx) =>
            addIdentityFragment(tx, {
              memberId: f.memberId,
              source,
              field: 'title',
              value: 'Freshly supplied title',
            }),
          ),
        ).rejects.toBeInstanceOf(MemberErasedError);
        expect(await structure(f.ws)).toEqual(before);
        const observations = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.observations));
        expect(observations).toHaveLength(1);
        expect(observations[0]).toMatchObject({ value: null, redactedAt: expect.any(Date) });
      },
    );
  },
);
