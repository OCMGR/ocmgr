import { schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { avatarUrlDigestSql } from './avatar-image.js';
import { notErasureTombstoneSql } from './erasedGuard.js';
import { logoEligibleOrganisationSql, organisationReadySql } from './organisation-community.js';
import { getWorkspaceSettings, type WorkspaceSettingsView } from './team-state.js';

export const EntityImageInput = z.object({ id: z.uuid() });
export const MemberAvatarInput = EntityImageInput.extend({ identity: z.uuid().optional() });
export type StoredImage = { image: Buffer; digest: string };

/** Check the latest observation as well as the row: superseded photos disappear immediately. */
export function currentAvatarSql(image: SQL = sql`ei`, identity: SQL = sql`i`): SQL {
  return sql`${image}.identity_id = ${identity}.id and ${image}.kind = 'photo' and ${image}.image is not null
    and ${notErasureTombstoneSql(sql`${identity}.member_id`)}
    and ${image}.source_digest = (
      select ${avatarUrlDigestSql(sql`o.value`)}
      from observations o where o.identity_id = ${identity}.id and o.field = 'avatar_url'
        and o.redacted_at is null and o.value is not null
      order by o.observed_at desc, o.created_at desc, o.id desc limit 1)`;
}

export function hasAvatarSql(member: SQL): SQL {
  return sql`exists(select 1 from identities i join entity_images ei on ${currentAvatarSql()}
    where i.member_id = ${member})`;
}
/** memberIsTeam, when supplied, refers to the eligibility query's lm.member_id. */
export function hasLogoSql(key: SQL, settings: WorkspaceSettingsView, memberIsTeam?: SQL): SQL {
  return sql`exists(select 1 from entity_images ei join organisations lo on lo.key = ei.organisation_key
    where ei.organisation_key = ${key} and ei.image is not null and ${organisationReadySql(sql`lo.id`)} and ${logoEligibleOrganisationSql(settings, sql`lo`, memberIsTeam)})`;
}

export async function memberAvatar(
  tx: TenantTx,
  id: string,
  identityId?: string,
): Promise<StoredImage | null> {
  const result = await tx.execute<StoredImage>(sql`
    select ei.image, ei.content_digest as digest from identities i
    join entity_images ei on ${currentAvatarSql()}
    join members m on m.id = i.member_id
    where m.id = ${id}::uuid and m.status = 'active'
      ${identityId ? sql`and i.id = ${identityId}::uuid` : sql``}
    order by i.last_seen desc nulls last, i.id limit 1`);
  return result.rows[0] ?? null;
}

export async function organisationLogo(tx: TenantTx, id: string): Promise<StoredImage | null> {
  const settings = await getWorkspaceSettings(tx);
  const result = await tx.execute<StoredImage>(sql`
    select ei.image, ei.content_digest as digest from ${schema.organisations} o
    join entity_images ei on ei.organisation_key = o.key and ei.image is not null
    where o.id = ${id}::uuid and ${organisationReadySql(sql`o.id`)} and ${logoEligibleOrganisationSql(settings)} limit 1`);
  return result.rows[0] ?? null;
}
