import type { IdentityFragment } from '@ocmgr/core';
import type { TenantDb, TenantTx } from '@ocmgr/db';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest } from '../src/ingest.js';
import { rebuildKeys, refreshKeyCounts } from '../src/keys.js';
import { matchIdentities } from '../src/match.js';
import { redactMember } from '../src/redact.js';

describe.skipIf(databaseUrl() === null)('matching preserves erasure protection', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  it.each(['between phases', 'after fresh observations'] as const)(
    'skips erased candidates %s while still matching live accounts',
    async (timing) => {
      const ws = await seedWorkspace(t.system);
      const seeded = await t.db.tenant(ws, async (tx) => {
        const github = await seedConnection(tx, 'github');
        const discourse = await seedConnection(tx, 'discourse');
        const append = async (
          tx: TenantTx,
          source: 'github' | 'discourse',
          connectionId: string,
          accounts: string[],
          observedAt = '2026-09-24T00:00:00Z',
        ) => {
          const ingestRunId = await seedIngestRun(tx, connectionId);
          const fragments: IdentityFragment[] = accounts.map((name) => ({
            source,
            connectionId,
            externalId: source === 'github' ? name : `forum-${name}`,
            field: source === 'github' ? 'profile_url' : 'xref',
            value: source === 'github' ? `https://github.com/${name}` : `github:${name}`,
            // Established ownership keeps both controls focused on erasure.
            verified: source === 'discourse',
            observedAt,
            ingestRunId,
          }));
          const result = await ingest(tx, { connectionId, ingestRunId, fragments, activities: [] });
          await rebuildKeys(tx, result.touchedIdentityIds);
          return result;
        };
        const forum = await append(tx, 'discourse', discourse, ['erased', 'live']);
        const gh = await append(tx, 'github', github, ['erased', 'live']);
        const erasedId = gh.createdIdentityIds[0] as string;
        return {
          append,
          github,
          erasedId,
          erasedMember: await memberOf(tx, erasedId),
          forumErased: forum.createdIdentityIds[0] as string,
          forumLive: forum.createdIdentityIds[1] as string,
          githubLive: gh.createdIdentityIds[1] as string,
        };
      });
      const check = () =>
        t.db.tenant(ws, async (tx) => {
          await refreshKeyCounts(tx);
          // The scoped worker and full terminal run must enforce the same fence.
          const scoped = await matchIdentities(tx, [seeded.erasedId]);
          expect(scoped.links.total).toBe(0);
          const neighbour = await matchIdentities(tx, [seeded.forumErased]);
          expect(neighbour.links.total).toBe(0);
          const all = await matchIdentities(tx, 'all');
          expect(all.links.total).toBe(1);
          expect(await memberOf(tx, seeded.erasedId)).toBe(seeded.erasedMember);
          expect(await memberOf(tx, seeded.forumErased)).not.toBe(seeded.erasedMember);
          expect(await memberOf(tx, seeded.forumLive)).toBe(await memberOf(tx, seeded.githubLive));
          expect(
            await tx.select().from(schema.reviewItems).where(eq(schema.reviewItems.status, 'open')),
          ).toEqual([]);
        });
      const concurrent: TenantDb = {
        ...t.db,
        redactor: async (workspaceId, run) => {
          const result = await t.db.redactor(workspaceId, run);
          // Values are gone but old blocking keys survive until phase two.
          if (timing === 'between phases') await check();
          return result;
        },
      };
      await redactMember(concurrent, ws, { memberId: seeded.erasedMember, reason: 'erase' });
      if (timing === 'after fresh observations') {
        await t.db.tenant(ws, (tx) =>
          seeded.append(tx, 'github', seeded.github, ['erased'], '2026-09-26T00:00:00Z'),
        );
        await check();
      }
    },
  );
});
