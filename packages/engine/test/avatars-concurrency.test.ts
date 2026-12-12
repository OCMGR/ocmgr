import { lockWorkspace, schema } from '@ocmgr/db';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { hashAvatars, pendingAvatarCount } from '../src/avatars.js';
import { redactMember } from '../src/redact.js';
import { photoPng, publicLookup } from './avatar-fixtures.js';

describe.skipIf(databaseUrl() === null)('avatar writes after network waits', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each(['erased', 'replaced', 'shared'] as const)(
    'does not revive a candidate whose input was %s while fetching',
    async (scenario) => {
      const ws = await seedWorkspace(t.system);
      const original = 'https://cdn.test/original.png';
      const seeded = await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx, 'slack');
        const runId = await seedIngestRun(tx, connectionId);
        const records: { memberId: string; identityId: string }[] = [];
        for (let index = 0; index < (scenario === 'shared' ? 2 : 1); index++) {
          const [member] = await tx.insert(schema.members).values({}).returning();
          if (!member) throw new Error('Missing member');
          const [identity] = await tx
            .insert(schema.identities)
            .values({
              connectionId,
              sourceKind: 'slack',
              externalId: `U${index}`,
              memberId: member.id,
            })
            .returning();
          if (!identity) throw new Error('Missing identity');
          await tx.insert(schema.observations).values({
            identityId: identity.id,
            field: 'avatar_url',
            value: original,
            valueNorm: original,
            observedAt: new Date('2026-01-01T00:00:00Z'),
            ingestRunId: runId,
          });
          records.push({ memberId: member.id, identityId: identity.id });
        }
        return { records, runId };
      });
      const first = seeded.records[0];
      if (!first) throw new Error('Missing candidate');
      const png = await photoPng();
      let entered = () => {};
      let release = () => {};
      const requested = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const active = hashAvatars(t.db, ws, {
        lookup: publicLookup,
        hostDelayMs: 0,
        fetch: async () => {
          entered();
          await held;
          return new Response(new Uint8Array(png), { status: 200 });
        },
      });
      try {
        await Promise.race([
          requested,
          active.then(() => {
            throw new Error('Fetch not reached');
          }),
        ]);
        if (scenario === 'replaced') {
          await t.db.tenant(ws, async (tx) => {
            await lockWorkspace(tx);
            await tx.insert(schema.observations).values({
              identityId: first.identityId,
              field: 'avatar_url',
              value: 'https://cdn.test/new.png',
              valueNorm: 'https://cdn.test/new.png',
              observedAt: new Date('2026-02-01T00:00:00Z'),
              ingestRunId: seeded.runId,
            });
          });
        } else {
          await redactMember(t.db, ws, { memberId: first.memberId, reason: 'Erase held avatar' });
        }
      } finally {
        release();
      }
      const result = await active;
      expect(result).toMatchObject({
        hashed: scenario === 'shared' ? 1 : 0,
        observations: scenario === 'shared' ? 2 : 0,
        keyed: scenario === 'shared' ? 1 : 0,
      });
      await t.db.tenant(ws, async (tx) => {
        expect(
          await tx
            .select()
            .from(schema.observations)
            .where(
              and(
                eq(schema.observations.identityId, first.identityId),
                inArray(schema.observations.field, ['avatar_hash', 'avatar_kind']),
                isNull(schema.observations.redactedAt),
              ),
            ),
        ).toEqual([]);
        expect(
          await tx
            .select()
            .from(schema.identityKeys)
            .where(eq(schema.identityKeys.identityId, first.identityId)),
        ).toEqual([]);
        expect(
          await tx
            .select()
            .from(schema.entityImages)
            .where(eq(schema.entityImages.identityId, first.identityId)),
        ).toEqual([]);
        expect(await pendingAvatarCount(tx)).toBe(scenario === 'replaced' ? 1 : 0);
        expect(await tx.select().from(schema.avatarHashes)).toHaveLength(
          scenario === 'shared' ? 1 : 0,
        );
      });
    },
  );
});
