import { randomUUID } from 'node:crypto';
import { link, schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { erasedTwinIdentities } from '../src/erasedGuard.js';
import { addIdentityFragment } from '../src/fragments.js';
import { getMember } from '../src/query.js';
import { redactMember } from '../src/redact.js';
import { unmergeLink } from '../src/unmerge.js';

describe.skipIf(databaseUrl() === null)('fragment anchors after twin erasure', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  it.each(['manual', 'api:clay', 'enrichment:pdl'])(
    'keeps new %s facts with the live account when its erased twin is separated',
    async (source) => {
      const ws = await seedWorkspace(t.system);
      const f = await t.db.tenant(ws, async (tx) => {
        const first = await seedConnection(tx, 'github');
        const second = await seedConnection(tx, 'github');
        const original = await seedIdentity(tx, first, { externalId: '100' });
        // Both inserts share created_at; stable UUID order makes the erased
        // account the oldest candidate, which the helper must skip.
        const twin = await seedIdentity(tx, second, {
          id: `00000000${randomUUID().slice(8)}`,
          externalId: '100',
          memberCreatedAt: new Date('2020-01-01T00:00:00Z'),
        });
        const live = await seedIdentity(tx, second, {
          id: `ffffffff${randomUUID().slice(8)}`,
          externalId: '200',
          memberCreatedAt: new Date('2021-01-01T00:00:00Z'),
        });
        const joined = await link(tx, twin.id, live.id, linkMeta());
        return { original, twin, live, joined };
      });
      await redactMember(t.db, ws, {
        memberId: f.original.memberId,
        reason: 'Erase the original account and its copies',
      });
      const attached = await t.db.tenant(ws, async (tx) => {
        expect(await erasedTwinIdentities(tx, [f.twin.id])).toEqual(new Set([f.twin.id]));
        const holder = await memberOf(tx, f.live.id);
        expect(holder).toBe(await memberOf(tx, f.twin.id));
        return addIdentityFragment(tx, {
          memberId: holder,
          source,
          field: 'title',
          value: 'Private fact about the live account',
          actor: userActor,
        });
      });
      await t.db.tenant(ws, async (tx) => {
        await unmergeLink(tx, f.joined.linkId, {
          by: userActor,
          reason: 'Separate the live account from its erased twin',
        });
        const liveMember = await memberOf(tx, f.live.id);
        const erasedMember = await memberOf(tx, f.twin.id);
        expect(liveMember).not.toBe(erasedMember);
        expect(await memberOf(tx, attached.identityId)).toBe(liveMember);
        expect((await getMember(tx, liveMember, { fields: ['profile'] })).profile?.title).toBe(
          'Private fact about the live account',
        );
        expect(
          (await getMember(tx, erasedMember, { fields: ['profile'] })).profile?.title,
        ).toBeUndefined();
        if (!attached.linkId) throw new Error('Missing fragment attachment link');
        const [pin] = await tx
          .select()
          .from(schema.links)
          .where(eq(schema.links.id, attached.linkId));
        expect(pin?.pinned).toBe(true);
        expect([pin?.aIdentityId, pin?.bIdentityId]).toContain(f.live.id);
        expect([pin?.aIdentityId, pin?.bIdentityId]).not.toContain(f.twin.id);
      });
    },
  );
});
