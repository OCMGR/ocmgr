/** Completed org-members collection for fixtures that model actual members. */
import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray } from 'drizzle-orm';
import { seedIngestRun } from '../../db/test/harness.js';

export async function observeGithubMembership(
  tx: TenantTx,
  connectionId: string,
  ids?: readonly string[],
) {
  const [connection] = await tx
    .select()
    .from(schema.connections)
    .where(eq(schema.connections.id, connectionId));
  const org = connection?.config.org;
  if (typeof org !== 'string') throw new Error('Membership fixture needs an org');
  await tx
    .insert(schema.pieceStore)
    .values({
      connectionId,
      key: 'github:membershipEvidenceOrg',
      value: org.toLowerCase(),
    })
    .onConflictDoUpdate({
      target: [
        schema.pieceStore.workspaceId,
        schema.pieceStore.connectionId,
        schema.pieceStore.key,
      ],
      set: { value: org.toLowerCase() },
    });
  const accounts = await tx
    .select({ id: schema.identities.id })
    .from(schema.identities)
    .where(
      and(
        eq(schema.identities.connectionId, connectionId),
        eq(schema.identities.sourceKind, 'github'),
        ids ? inArray(schema.identities.id, [...ids]) : undefined,
      ),
    );
  if (!accounts.length) return;
  const ingestRunId = await seedIngestRun(tx, connectionId);
  await tx.insert(schema.observations).values(
    accounts.map((account) => ({
      identityId: account.id,
      ingestRunId,
      field: 'github_org' as const,
      value: org,
      valueNorm: org.toLowerCase(),
      verified: true,
      observedAt: new Date(),
    })),
  );
}
