import { schema, type TenantDb } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest } from '../src/ingest.js';
import { rebuildKeys } from '../src/keys.js';
import { type MatchReport, matchIdentities } from '../src/match.js';
import { mergeMembers } from '../src/merge-members.js';
import { redactMember } from '../src/redact.js';

describe.skipIf(databaseUrl() === null)('matching during erased twin cleanup', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  it.each(['all', 'twin', 'claimant'] as const)(
    'refuses erased twin evidence in a %s match while preserving live matching',
    async (scope) => {
      const ws = await seedWorkspace(t.system);
      const f = await t.db.tenant(ws, async (tx) => {
        const originalSource = await seedConnection(tx, 'github');
        const twinSource = await seedConnection(tx, 'github');
        const claimantSource = await seedConnection(tx, 'slack');
        const original = await seedIdentity(tx, originalSource, { externalId: 'erased-login' });
        const twin = await seedIdentity(tx, twinSource, { externalId: 'erased-login' });
        const live = await seedIdentity(tx, twinSource, { externalId: 'different-live-account' });
        await mergeMembers(tx, {
          memberId: twin.memberId,
          otherMemberId: live.memberId,
          reason: 'twin holder has a separate live account',
        });
        const twinRun = await seedIngestRun(tx, twinSource);
        await ingest(tx, {
          connectionId: twinSource,
          ingestRunId: twinRun,
          activities: [],
          fragments: [
            {
              source: 'github',
              connectionId: twinSource,
              ingestRunId: twinRun,
              externalId: 'erased-login',
              field: 'profile_url',
              value: 'https://github.com/erased-login',
              verified: false,
              observedAt: new Date().toISOString(),
            },
          ],
        });
        const claimantRun = await seedIngestRun(tx, claimantSource);
        await ingest(tx, {
          connectionId: claimantSource,
          ingestRunId: claimantRun,
          activities: [],
          fragments: [
            {
              source: 'slack',
              connectionId: claimantSource,
              ingestRunId: claimantRun,
              externalId: 'UCLAIMANT',
              field: 'xref',
              value: 'github:erased-login',
              // Ownership is established so this test exercises erasure fencing.
              verified: true,
              observedAt: new Date().toISOString(),
            },
          ],
        });
        const [claimant] = await tx
          .select()
          .from(schema.identities)
          .where(eq(schema.identities.connectionId, claimantSource));
        if (!claimant) throw new Error('missing claimant');
        await rebuildKeys(tx, 'all');
        return { original, twin, live, claimant, twinSource, claimantSource };
      });
      let report: MatchReport | undefined;
      const interleaved: TenantDb = {
        ...t.db,
        redactor: async (workspaceId, run) => {
          const result = await t.db.redactor(workspaceId, run);
          // The real destructive phase has committed; its real derived keys
          // have not yet been cleaned by the following app-role transaction.
          report = await t.db.tenant(ws, (tx) =>
            matchIdentities(
              tx,
              scope === 'all' ? 'all' : [scope === 'twin' ? f.twin.id : f.claimant.id],
            ),
          );
          return result;
        },
      };
      await redactMember(interleaved, ws, {
        memberId: f.original.memberId,
        reason: 'erase account before matching',
      });
      const [holder, claimant] = await t.db.tenant(ws, async (tx) => [
        await memberOf(tx, f.live.id),
        await memberOf(tx, f.claimant.id),
      ]);
      expect({
        links: report?.links.total,
        reviews: report?.review.created,
        sameMember: holder === claimant,
      }).toEqual({ links: 0, reviews: 0, sameMember: false });
      // Erasing the twin must not fence the holder's unrelated live account out
      // of matching. Fresh native evidence may still attach to that account.
      await t.db.tenant(ws, async (tx) => {
        for (const [connectionId, source, externalId, field, value] of [
          [
            f.twinSource,
            'github',
            'different-live-account',
            'profile_url',
            'https://github.com/different-live-account',
          ],
          [f.claimantSource, 'slack', 'ULIVE', 'xref', 'github:different-live-account'],
        ] as const) {
          const ingestRunId = await seedIngestRun(tx, connectionId);
          await ingest(tx, {
            connectionId,
            ingestRunId,
            activities: [],
            fragments: [
              {
                source,
                connectionId,
                ingestRunId,
                externalId,
                field,
                value,
                verified: field === 'xref',
                observedAt: new Date().toISOString(),
              },
            ],
          });
        }
        await rebuildKeys(tx, 'all');
        const positive = await matchIdentities(tx, 'all');
        expect(positive.links.total).toBe(1);
        const [newClaimant] = await tx
          .select()
          .from(schema.identities)
          .where(eq(schema.identities.externalId, 'ULIVE'));
        if (!newClaimant) throw new Error('missing live claimant');
        expect(await memberOf(tx, newClaimant.id)).toBe(await memberOf(tx, f.live.id));
        expect(await memberOf(tx, f.twin.id)).toBe(await memberOf(tx, f.live.id));
        expect(await memberOf(tx, f.claimant.id)).not.toBe(await memberOf(tx, f.live.id));
      });
    },
  );
});
