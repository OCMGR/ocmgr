import type { Actor } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { OrganisationAliasError, OrganisationNotFoundError } from './errors.js';
import { actorColumns } from './label-helpers.js';
import { organisationReadySql } from './organisation-erasure.js';
import { organisationKeyOf } from './organisation-key.js';
import { previewOrganisationChange } from './organisation-preview.js';
import { recordOrganisationEvents } from './organisation-privacy.js';
import { rebuildOrganisations } from './organisations.js';

export async function listOrganisationAliases(tx: TenantTx) {
  const rows = await tx
    .select()
    .from(schema.organisationAliases)
    .where(isNull(schema.organisationAliases.removedAt));
  return {
    aliases: rows
      .map((r) => ({
        canonical: r.canonicalKey,
        alias: r.aliasKey,
        createdAt: r.createdAt.toISOString(),
      }))
      .sort((a, b) => a.alias.localeCompare(b.alias)),
  };
}

type AliasInput = { canonical: string; alias: string; actor?: Actor };

export function previewOrganisationAlias(tx: TenantTx, input: AliasInput) {
  return previewOrganisationChange(tx, input.alias, (nested, topics) =>
    applyAlias(nested, input, topics),
  );
}

export function aliasOrganisation(tx: TenantTx, input: AliasInput & { remove?: boolean }) {
  return applyAlias(tx, input);
}

async function applyAlias(
  tx: TenantTx,
  input: AliasInput & { remove?: boolean },
  eventTopics?: Set<string>,
) {
  await lockWorkspace(tx, 'exclusive', 'organisation.alias');
  const canonical = organisationKeyOf(input.canonical);
  const alias = organisationKeyOf(input.alias);
  for (const [path, key] of [
    ['canonical', canonical],
    ['alias', alias],
  ]) {
    if (!key || !/^(domain|github):[^\s:]+$/.test(key))
      throw new OrganisationAliasError(`${path}: expected domain:<domain> or github:<login>`);
  }
  if (canonical === alias)
    throw new OrganisationAliasError('alias: cannot alias an organisation to itself');
  const t = schema.organisationAliases;
  const live = (await listOrganisationAliases(tx)).aliases;
  const old = live.find((r) => r.alias === alias);
  let changed = false;
  if (input.remove) {
    if (old?.canonical === canonical) {
      await tx
        .update(t)
        .set({ removedAt: new Date() })
        .where(and(eq(t.aliasKey, alias), eq(t.canonicalKey, canonical), isNull(t.removedAt)));
      changed = true;
    }
  } else {
    if (live.some((r) => r.alias === canonical))
      throw new OrganisationAliasError(
        'canonical: this key is already an alias; chains are refused',
      );
    if (live.some((r) => r.canonical === alias))
      throw new OrganisationAliasError('alias: this key is already canonical; chains are refused');
    if (old && old.canonical !== canonical)
      throw new OrganisationAliasError('alias: already linked to another canonical key');
    if (!old) {
      for (const key of [canonical, alias]) {
        if (
          !(
            await tx
              .select({ id: schema.organisations.id })
              .from(schema.organisations)
              .where(
                and(
                  eq(schema.organisations.key, key),
                  organisationReadySql(sql`${schema.organisations.id}`),
                ),
              )
          ).length
        )
          throw new OrganisationNotFoundError(key);
      }
      await tx
        .insert(t)
        .values({ canonicalKey: canonical, aliasKey: alias, ...actorColumns(input.actor) });
      changed = true;
    }
  }
  if (changed) {
    // Retain the alias's row and id for reversal; hide it from reads and sink upserts.
    if (!input.remove) {
      const row = (
        await tx.execute<{
          id: string;
          key: string;
          kind: string;
          name: string;
          domain: string | null;
          github_login: string | null;
        }>(sql`select id,key,kind,name,domain,github_login from organisations where key = ${alias}`)
      ).rows[0];
      if (row) {
        await recordOrganisationEvents(tx, [
          {
            topic: 'organisation.dissolved',
            data: {
              organisation_id: row.id,
              key: row.key,
              kind: row.kind,
              name: row.name,
              domain: row.domain,
              github_login: row.github_login,
              reason: 'aliased',
            },
          },
        ]);
        eventTopics?.add('organisation.dissolved');
      }
    }
    // Fold the decision into the rebuild's update, including a newly visible
    // alternate with zero members. Removed or still excluded rows stay silent.
    await rebuildOrganisations(tx, 'all', {
      aliasChangedKeys: input.remove ? [canonical, alias] : [canonical],
      eventTopics,
    });
    const [row] = await tx
      .select({ id: schema.organisations.id })
      .from(schema.organisations)
      .where(eq(schema.organisations.key, canonical));
    await tx.insert(schema.auditEvents).values({
      actorType: input.actor?.type ?? 'user',
      actorId: input.actor?.id ?? null,
      action: input.remove ? 'organisation.unaliased' : 'organisation.aliased',
      subjects: { organisationId: row?.id },
      after: { canonical, alias },
    });
  }
  return { canonical, alias, changed };
}
export async function unaliasOrganisation(tx: TenantTx, input: AliasInput) {
  return aliasOrganisation(tx, { ...input, remove: true });
}
