import { inSet, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';
import type { IngestInput } from './ingest.js';
import { lockIdentityMembers } from './ingest-member-locks.js';
import { presenceIdentityIds } from './presence.js';
import { withoutNul } from './without-nul.js';

/** Acquire existing delivery members before connection/checkpoint/source rows. */
async function ingestIdentityIds(
  tx: TenantTx,
  connectionId: string,
  page: Pick<IngestInput, 'fragments' | 'activities'> & {
    [K in
      | 'labels'
      | 'presence'
      | 'crmAssertions'
      | 'gamification'
      | 'quizResults'
      | 'attendance'
      | 'threads'
      | 'nonPersonAccounts'
      | 'identityExternalIds']?: IngestInput[K] | undefined;
  },
) {
  const externalIds = [
    ...new Set([
      ...page.fragments.map((row) => row.externalId),
      ...page.activities.map((row) => row.identityExternalId),
      ...(page.labels ?? []).map((row) => row.externalId),
      ...(page.gamification ?? []).map((row) => row.externalId),
      ...(page.quizResults ?? []).map((row) => row.externalId),
      ...(page.attendance ?? []).map((row) => row.externalId),
      ...(page.crmAssertions ?? [])
        .filter((row) => row.objectType === 'contact')
        .map((row) => `id:${row.externalId}`),
      ...(page.threads ?? []).flatMap((row) => (row.rootExternalId ? [row.rootExternalId] : [])),
      ...(page.nonPersonAccounts?.bots ?? []),
      ...(page.nonPersonAccounts?.people ?? []),
      ...(page.identityExternalIds ?? []),
    ]),
  ];
  // GitHub commit deliveries may name a provisional author while the
  // stored activity still belongs to a numeric account. Lock that owner too.
  const commits = page.activities.filter((row) => row.source === 'github' && row.type === 'commit');
  const legacy = commits.length
    ? await tx
        .select({ id: schema.identities.id })
        .from(schema.activityEvents)
        .innerJoin(schema.identities, eq(schema.identities.id, schema.activityEvents.identityId))
        .where(
          and(
            eq(schema.activityEvents.connectionId, connectionId),
            sql`${schema.activityEvents.externalId} = any(${sql.param(commits.map((row) => withoutNul(row.externalId)))}::text[])`,
          ),
        )
    : [];
  for (const row of commits) {
    const numeric = /^noreply:(\d+)\+/.exec(withoutNul(row.identityExternalId))?.[1];
    if (numeric) externalIds.push(numeric);
  }
  const rows = externalIds.length
    ? await tx
        .select({ id: schema.identities.id })
        .from(schema.identities)
        .where(
          and(
            eq(schema.identities.connectionId, connectionId),
            inSet(schema.identities.externalId, [...new Set(externalIds.map(withoutNul))], 'text'),
          ),
        )
    : [];
  return [
    ...legacy.map((row) => row.id),
    ...rows.map((row) => row.id),
    ...(await presenceIdentityIds(
      tx,
      connectionId,
      (page.presence ?? []).map((row) => ({ externalId: withoutNul(row.externalId) })),
    )),
  ];
}

/** Resolve the entire existing member set before any other row lock. New
 * singleton members are private to their creating transaction until commit. */
export async function lockIngestMembers(
  tx: TenantTx,
  connectionId: string,
  page: Parameters<typeof ingestIdentityIds>[2],
  options: { noWait?: boolean; timeoutMs?: number; lockedMembers?: ReadonlySet<string> } = {},
) {
  return lockIdentityMembers(
    tx,
    await ingestIdentityIds(tx, connectionId, page),
    undefined,
    options,
  );
}
