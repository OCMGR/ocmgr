import type { Actor } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { OrganisationNotFoundError, RequestRefusedError } from './errors.js';
import { organisationReadySql } from './organisation-erasure.js';
import {
  OrganisationExclusionView,
  organisationExclusion,
} from './organisation-exclusion-state.js';
import { organisationKeyOf } from './organisation-key.js';
import { OrganisationChangeEffects, previewOrganisationChange } from './organisation-preview.js';
import { recordOrganisationEvents } from './organisation-privacy.js';
import { organisationCommunitySample } from './organisation-send.js';
import { evaluateOrganisationSetsFor } from './organisation-sets.js';
import { organisationEvidenceMembers, rebuildOrganisations } from './organisations.js';
import { getWorkspaceSettings } from './team-state.js';

export { OrganisationExclusionView } from './organisation-exclusion-state.js';
export const RestoreOrganisationInput = z.strictObject({
  id: z
    .string()
    .min(1)
    .describe(
      'The exact organisation key (domain:acme.io or github:acme) or id. Aliases are not followed.',
    ),
});
export const ExcludeOrganisationInput = RestoreOrganisationInput.extend({
  reason: z.string().max(500).optional(),
  dry_run: z
    .boolean()
    .optional()
    .describe('Preview the real change and roll it back, including its downstream effects.'),
});
export const ExcludeOrganisationOutput = OrganisationExclusionView.extend({
  dryRun: z.boolean().optional(),
  effects: OrganisationChangeEffects.optional(),
  organisationId: z.uuid(),
  key: z.string(),
  dissolved: z.boolean(),
});
export const RestoreOrganisationOutput = z.object({
  organisationId: z.uuid(),
  key: z.string(),
  restored: z.boolean(),
});
export const ListOrganisationExclusionsInput = z.strictObject({
  limit: z.int().min(1).max(200).optional(),
  cursor: z.string().min(1).optional().describe('The last key from the preceding page.'),
});
export const ListOrganisationExclusionsOutput = z.object({
  exclusions: z.array(OrganisationExclusionView.extend({ key: z.string(), name: z.string() })),
  nextCursor: z.string().optional(),
});

/** Resolve the named row, never its alias target: exclusions apply to one key only. */
async function exactOrganisation(tx: TenantTx, reference: string) {
  const t = schema.organisations;
  const key = organisationKeyOf(reference);
  const [row] = await tx
    .select({
      id: t.id,
      key: t.key,
      kind: t.kind,
      name: t.name,
      domain: t.domain,
      githubLogin: t.githubLogin,
      memberCount: t.memberCount,
      employees: t.employees,
    })
    .from(t)
    .where(sql`(key = ${key} or id::text = ${key}) and ${organisationReadySql(sql`id`)}`)
    .limit(1);
  if (!row) throw new OrganisationNotFoundError(reference);
  return row;
}

export async function excludeOrganisation(
  tx: TenantTx,
  input: z.infer<typeof ExcludeOrganisationInput>,
  actor?: Actor,
): Promise<z.infer<typeof ExcludeOrganisationOutput>> {
  input = ExcludeOrganisationInput.parse(input);
  if (input.dry_run)
    return previewOrganisationChange(tx, input.id, (nested, topics) =>
      applyExclusion(nested, input, actor, topics),
    );
  return applyExclusion(tx, input, actor);
}

async function applyExclusion(
  tx: TenantTx,
  input: z.infer<typeof ExcludeOrganisationInput>,
  actor?: Actor,
  eventTopics?: Set<string>,
) {
  await lockWorkspace(tx, 'exclusive', 'organisation.exclusions.add');
  const org = await exactOrganisation(tx, input.id);
  if (await organisationExclusion(tx, org.key))
    throw new RequestRefusedError('CONFLICT', 'This organisation is already excluded.');
  // An alias has no memberships of its own. Recount its canonical company's
  // members too, so removing this key's evidence takes effect immediately.
  const affected = (
    await tx.execute<{ member_id: string }>(sql`
    select distinct om.member_id from organisation_members om join organisations o on o.id = om.organisation_id
    where o.id = ${org.id} or o.key in (select canonical_key from organisation_aliases where alias_key = ${org.key} and removed_at is null)
  `)
  ).rows.map((r) => r.member_id);
  const eventSettings = await getWorkspaceSettings(tx);
  const beforeRemoval = eventSettings.eventsIncludePersonalData
    ? await organisationCommunitySample(tx, [org.id], eventSettings)
    : undefined;
  const excludedAt = new Date();
  const excludedBy = { type: actor?.type ?? 'user', id: actor?.id ?? null };
  await tx.insert(schema.organisationExclusions).values({
    key: org.key,
    reason: input.reason ?? null,
    excludedAt,
    excludedByType: excludedBy.type,
    excludedById: excludedBy.id,
  });
  await rebuildOrganisations(tx, affected, { eventTopics });
  // Also cover an already memberless row. Keep its id, annotations and history.
  await tx
    .update(schema.organisations)
    .set({
      memberCount: 0,
      newMembers12w: 0,
      prevMembers12w: 0,
      activity90d: 0,
      sourceCounts: {},
      firstSeen: null,
      lastSeen: null,
    })
    .where(eq(schema.organisations.id, org.id));
  await recordOrganisationEvents(
    tx,
    [
      {
        topic: 'organisation.dissolved',
        data: {
          organisation_id: org.id,
          key: org.key,
          kind: org.kind,
          name: org.name,
          domain: org.domain,
          github_login: org.githubLogin,
          reason: 'excluded',
        },
      },
    ],
    eventSettings,
    beforeRemoval,
  );
  eventTopics?.add('organisation.dissolved');
  await evaluateOrganisationSetsFor(tx, [org.id]);
  await tx.insert(schema.auditEvents).values({
    actorType: excludedBy.type,
    actorId: excludedBy.id,
    action: 'organisation.excluded',
    subjects: { organisationId: org.id },
    after: { key: org.key, reason: input.reason ?? null },
  });
  return {
    organisationId: org.id,
    key: org.key,
    excludedAt: excludedAt.toISOString(),
    excludedBy,
    reason: input.reason ?? null,
    dissolved: true,
  };
}

export async function restoreOrganisation(
  tx: TenantTx,
  input: z.infer<typeof RestoreOrganisationInput>,
  actor?: Actor,
) {
  input = RestoreOrganisationInput.parse(input);
  await lockWorkspace(tx, 'exclusive', 'organisation.exclusions.remove');
  const org = await exactOrganisation(tx, input.id);
  const t = schema.organisationExclusions;
  const ended = await tx
    .update(t)
    .set({ endedAt: new Date(), endedByType: actor?.type ?? 'user', endedById: actor?.id ?? null })
    .where(and(eq(t.key, org.key), isNull(t.endedAt)))
    .returning({ id: t.id });
  const restored = ended.length > 0;
  if (restored) {
    await tx.insert(schema.auditEvents).values({
      actorType: actor?.type ?? 'user',
      actorId: actor?.id ?? null,
      action: 'organisation.restored',
      subjects: { organisationId: org.id },
      after: { key: org.key },
    });
    await rebuildOrganisations(tx, await organisationEvidenceMembers(tx, org.key));
    const current = await exactOrganisation(tx, org.id);
    // Ending an exclusion restores eligibility even when a tagged/noted row
    // stays at zero forever. A later rebuild's attribute diff cannot see that
    // transition. Publish it now, once, in the decision's transaction.
    // A live alias still speaks through its canonical company only.
    const [alias] = await tx
      .select({ id: schema.organisationAliases.id })
      .from(schema.organisationAliases)
      .where(
        and(
          eq(schema.organisationAliases.aliasKey, org.key),
          isNull(schema.organisationAliases.removedAt),
        ),
      )
      .limit(1);
    if (!alias)
      await recordOrganisationEvents(tx, [
        {
          topic: 'organisation.updated',
          data: {
            organisation_id: org.id,
            key: org.key,
            kind: org.kind,
            name: org.name,
            domain: org.domain,
            github_login: org.githubLogin,
            changed: ['exclusion'],
            members: current.memberCount,
            employees: org.employees,
          },
        },
      ]);
    await evaluateOrganisationSetsFor(tx, [org.id]);
  }
  // Counts and downstream memberships are restored in this transaction.
  return { organisationId: org.id, key: org.key, restored };
}

export async function listOrganisationExclusions(
  tx: TenantTx,
  input: z.infer<typeof ListOrganisationExclusionsInput> = {},
) {
  input = ListOrganisationExclusionsInput.parse(input);
  const limit = input.limit ?? 50;
  const rows = (
    await tx.execute<{
      key: string;
      name: string;
      excluded_at: Date | string;
      excluded_by_type: string;
      excluded_by_id: string | null;
      reason: string | null;
    }>(sql`
    select ex.key, o.name, ex.excluded_at, ex.excluded_by_type, ex.excluded_by_id, ex.reason
    from organisation_exclusions ex join organisations o on o.key = ex.key
    where ex.ended_at is null ${input.cursor ? sql`and ex.key > ${input.cursor}` : sql``}
    order by ex.key limit ${limit + 1}
  `)
  ).rows;
  return {
    exclusions: rows.slice(0, limit).map((r) => ({
      key: r.key,
      name: r.name,
      excludedAt: new Date(r.excluded_at).toISOString(),
      excludedBy: { type: r.excluded_by_type, id: r.excluded_by_id },
      reason: r.reason,
    })),
    ...(rows.length > limit ? { nextCursor: rows[limit - 1]?.key } : {}),
  };
}
