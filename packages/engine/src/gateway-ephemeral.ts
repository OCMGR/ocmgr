import { randomBytes, randomUUID } from 'node:crypto';
import { emailKey, replaceEmailsIn, replacePhonesIn } from '@ocmgr/core';
import {
  type AttributedLabels,
  type ErasureScope,
  schema,
  scopeWhere,
  type TenantTx,
  type Tx,
} from '@ocmgr/db';
import { createVault } from '@ocmgr/vault';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { RequestRefusedError } from './errors.js';

const refs = schema.ephemeralRefs;
export type EphemeralKind = 'email' | 'phone';
export const ephemeralReference = (token: string) => `{{datum:x_${token}}}`;
// Preserve exact outbound spelling. Erasure separately compares canonical forms.
export const ephemeralDigestPurpose = (server: string, kind: string) =>
  `gateway-ephemeral:${server}:${kind}`;
export async function ephemeralRow(tx: TenantTx, server: string, token: string) {
  const [row] = await tx
    .select()
    .from(refs)
    .where(
      and(
        eq(refs.serverId, server),
        eq(refs.token, token),
        gt(refs.expiresAt, sql`clock_timestamp()`),
      ),
    );
  if (!row)
    throw new RequestRefusedError(
      'CONFLICT',
      'Ephemeral reference is unknown, expired or belongs to another server.',
    );
  return row;
}
export async function ephemeralValue(tx: TenantTx, row: typeof refs.$inferSelect) {
  // Vault fence shared (or held exclusive): only excludes erasure and rotation (ADR 0053).
  const vault = await createVault().forWorkspace(tx);
  return vault.decrypt('ephemeral_refs', 'value_enc', row.id, row.valueEnc).toString('utf8');
}
/** The caller holds the gateway row lock while replacing its destination or grant. */
export async function expireGatewayReferences(tx: TenantTx, serverId: string) {
  await tx
    .update(refs)
    .set({ expiresAt: sql`clock_timestamp()` })
    .where(and(eq(refs.serverId, serverId), gt(refs.expiresAt, sql`clock_timestamp()`)));
}
export async function storeEphemeralReferences(
  tx: TenantTx,
  server: Pick<typeof schema.gatewayServers.$inferSelect, 'id' | 'tokenVersion'>,
  values: readonly { kind: EphemeralKind; value: string }[],
) {
  if (values.length > 1000)
    throw new RequestRefusedError('CONFLICT', 'Upstream response exceeds 1000 ephemeral values.');
  // Vault fence shared: only excludes erasure and rotation; gateway row serializes deduplication (ADR 0053).
  const vault = await createVault().forWorkspace(tx);
  const result = new Map<string, string>();
  // A delayed response may outlive a retarget. Hold the row through insertion
  // so either this transaction mints first and the edit expires it, or we mask.
  const servers = schema.gatewayServers;
  const [current] = await tx
    .select({ id: servers.id })
    .from(servers)
    .where(
      and(
        eq(servers.id, server.id),
        eq(servers.tokenVersion, server.tokenVersion),
        isNull(servers.deletedAt),
      ),
    )
    .for('no key update');
  if (!current) return result;
  for (const { kind, value } of values) {
    const hash = vault.digest(ephemeralDigestPurpose(server.id, kind), value);
    const [existing] = await tx
      .select({ token: refs.token })
      .from(refs)
      .where(
        and(
          eq(refs.serverId, server.id),
          eq(refs.kind, kind),
          eq(refs.valueHash, hash),
          gt(refs.expiresAt, sql`clock_timestamp()`),
        ),
      )
      .limit(1);
    let token = existing?.token;
    if (!token) {
      token = randomBytes(24).toString('base64url');
      const id = randomUUID();
      await tx.insert(refs).values({
        id,
        token,
        serverId: server.id,
        kind,
        valueHash: hash,
        valueEnc: vault.encrypt('ephemeral_refs', 'value_enc', id, Buffer.from(value)),
      });
    }
    result.set(`${kind}:${value}`, ephemeralReference(token));
  }
  return result;
}
/** Runs before observations are redacted, in the restricted erasure transaction. */
export async function eraseEphemeralReferences(
  tx: TenantTx,
  identityIds: string[],
  scope: ErasureScope,
  labels: Pick<AttributedLabels, 'customValues' | 'duplicates'>,
  provenanceObservations: string[],
) {
  const rows = await tx.select().from(refs);
  if (!rows.length) return;
  // Use the same attribution as the member redactor for historical overrides
  // and carried custom fields. An active source twin's other contacts are its own.
  const accounts = sql`${sql.param(identityIds)}::uuid[]`;
  const customKeys = labels.customValues.map(({ memberId, fieldId }) => ({
    member_id: memberId,
    field_id: fieldId,
  }));
  const values = (
    await tx.execute<{ value: string }>(sql`
    select value from observations where identity_id = any(${accounts}) and value is not null
    union all select value from observations where id = any(${sql.param(provenanceObservations)}::uuid[]) and value is not null
    union all select external_id from identities where id = any(${accounts})
    union all select v.value from member_custom_values v join jsonb_to_recordset(${JSON.stringify(customKeys)}::jsonb)
      as erased(member_id uuid, field_id uuid) using (member_id, field_id)
    -- A value that waits behind another person's.
    union all select label ->> 'value' from label_duplicates
      where id = any(${sql.param(labels.duplicates)}::uuid[]) and field_id is not null
    union all select o.value from profile_overrides o where o.member_id = any(${sql.param(scope.memberIds)}::uuid[])
      and ${scopeWhere(scope, sql`o.member_id`, sql`o.created_at`)}
    union all select p.attrs::text from member_profiles p where p.member_id = any(${sql.param(scope.erased)}::uuid[])
      or (p.member_id = any(${sql.param(scope.memberIds)}::uuid[])
        and exists (select 1 from members m where m.id = p.member_id and m.status = 'tombstone')
        and ${scopeWhere(scope, sql`p.member_id`, sql`p.updated_at`)})
  `)
  ).rows;
  const normalize = (kind: EphemeralKind, value: string) =>
    kind === 'email' ? (emailKey(value) ?? value.trim().toLowerCase()) : value.replace(/\D/g, '');
  const addresses = new Set<string>();
  const collect = (value: unknown, depth = 0): void => {
    if (depth > 100 || value === null) return;
    if (typeof value === 'string') {
      replaceEmailsIn(value, (email) => {
        addresses.add(`email:${normalize('email', email)}`);
        return email;
      });
      replacePhonesIn(value, (phone) => {
        addresses.add(`phone:${normalize('phone', phone)}`);
        return phone;
      });
      if (/^[{[]/.test(value)) {
        try {
          collect(JSON.parse(value), depth + 1);
        } catch {
          /* Ordinary free text. */
        }
      }
    } else if (typeof value === 'object')
      for (const item of Object.values(value)) collect(item, depth + 1);
  };
  for (const { value } of values) collect(value);
  const [key] = await tx
    .select({
      masterKeyId: schema.workspaceKeys.masterKeyId,
      wrappedDek: schema.workspaceKeys.wrappedDek,
    })
    .from(schema.workspaceKeys);
  if (!key) throw new Error('Workspace key missing for ephemeral erasure');
  const vault = createVault().fromKeyRow(tx.workspaceId, key);
  const matched: string[] = [];
  for (const row of rows) {
    const value = vault
      .decrypt('ephemeral_refs', 'value_enc', row.id, row.valueEnc)
      .toString('utf8');
    if (addresses.has(`${row.kind}:${normalize(row.kind, value)}`)) matched.push(row.id);
  }
  if (matched.length) {
    // Even memberless journal entries may have consumed a matching token.
    await tx.execute(sql`update act_journal set result=null`);
    await tx.delete(refs).where(sql`${refs.id} = any(${sql.param(matched)}::uuid[])`);
  }
}
export const EPHEMERAL_SWEEP_BATCH_SIZE = 1000;
export async function sweepEphemeralReferences(tx: Tx): Promise<number> {
  const result = await tx.execute(sql`delete from ephemeral_refs where id in
    (select id from ephemeral_refs where expires_at < now() order by expires_at, id limit ${EPHEMERAL_SWEEP_BATCH_SIZE}) returning id`);
  return result.rows.length;
}
