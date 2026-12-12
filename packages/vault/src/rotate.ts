import { createHmac, randomBytes } from 'node:crypto';
import { schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { SECRET_COLUMNS } from './columns.js';
import { formatAad, open, seal, unwrapDek, wrapDek } from './crypto.js';
import { type MasterKeys, VaultError } from './keys.js';
import {
  configuredKeys,
  keyAad,
  lockWorkspace,
  replaceTransactionDek,
  workspaceHasCiphertext,
} from './vault.js';

/** Only IDs are granted to the sweeper; keys and canaries remain tenant-scoped. */
export async function vaultWorkspaces(db: TenantDb): Promise<string[]> {
  return db.sweeper(async (tx) =>
    (await tx.select({ id: schema.workspaces.id }).from(schema.workspaces)).map((r) => r.id),
  );
}
/** Rewraps the same DEK, so existing ciphertext remains readable without re-encryption. */
export async function rotateMaster(db: TenantDb, masterKeys?: string | MasterKeys, dryRun = false) {
  const keys = configuredKeys(masterKeys);
  let workspaces = 0;
  for (const id of await vaultWorkspaces(db)) {
    await db.tenant(id, async (tx) => {
      // Vault fence exclusive: replaces or rewraps workspace keys (ADR 0053).
      await lockWorkspace(tx, 'exclusive', 'rotate');
      const [row] = await tx
        .select()
        .from(schema.workspaceKeys)
        .where(eq(schema.workspaceKeys.workspaceId, id));
      if (!row) {
        if (await workspaceHasCiphertext(tx))
          throw new VaultError('Workspace key is missing for stored credentials');
        return;
      }
      const dek = unwrapDek(keys, row.masterKeyId, row.wrappedDek, keyAad(id));
      if (!dryRun && row.masterKeyId !== keys.active.id) {
        await tx
          .update(schema.workspaceKeys)
          .set({
            masterKeyId: keys.active.id,
            wrappedDek: wrapDek(keys.active, dek, keyAad(id)).wrapped,
            rotatedAt: new Date(),
          })
          .where(eq(schema.workspaceKeys.workspaceId, id));
      }
      workspaces++;
    });
  }
  return { active: keys.active.id, workspaces, dryRun };
}
export class VaultWorkspaceNotFoundError extends Error {
  readonly code = 'NOT_FOUND';
  constructor(workspaceId: string) {
    super(`Workspace ${workspaceId} not found`);
    this.name = 'VaultWorkspaceNotFoundError';
  }
}

/**
 * Every connection row, one at a time, each statement with its own timeout.
 *
 * An OAuth refresh does not take the vault lock: it saves under the row, with the
 * key it reads while holding that row. Taking every row before reading any
 * ciphertext lets a save in progress commit first and be read here. Reading
 * before that commit would let rotation overwrite the new token with the spent
 * one. A later save waits for this commit and reads the new key. A refresh still
 * waiting on its provider holds no row, so a rotation never waits for HTTP.
 */
async function lockConnectionRows(tx: TenantTx): Promise<void> {
  const rows = await tx
    .select({ id: schema.connections.id })
    .from(schema.connections)
    .orderBy(schema.connections.id);
  for (const { id } of rows)
    await tx
      .select({ id: schema.connections.id })
      .from(schema.connections)
      .where(eq(schema.connections.id, id))
      .for('no key update');
  // Gateway config/deletion uses row locks, not the vault fence. Lock before
  // reading ciphertext so rotation cannot restore credentials cleared by a delete.
  const gateways = await tx
    .select({ id: schema.gatewayServers.id })
    .from(schema.gatewayServers)
    .orderBy(schema.gatewayServers.id);
  for (const { id } of gateways)
    await tx
      .select({ id: schema.gatewayServers.id })
      .from(schema.gatewayServers)
      .where(eq(schema.gatewayServers.id, id))
      .for('no key update');
}

/** Whole tenant, one transaction. No value may be written with an old DEK after this lock. */
export async function rotateWorkspace(
  tx: TenantTx,
  masterKeys?: string | MasterKeys,
  dryRun = false,
) {
  const keys = configuredKeys(masterKeys);
  // Vault fence exclusive: replaces or rewraps workspace keys (ADR 0053).
  await lockWorkspace(tx, 'exclusive', 'rotate');
  await lockConnectionRows(tx);
  const [row] = await tx
    .select()
    .from(schema.workspaceKeys)
    .where(eq(schema.workspaceKeys.workspaceId, tx.workspaceId));
  if (!row) {
    const [workspace] = await tx
      .select({ id: schema.workspaces.id })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, tx.workspaceId));
    if (!workspace) throw new VaultWorkspaceNotFoundError(tx.workspaceId);
    if (await workspaceHasCiphertext(tx))
      throw new VaultError('Workspace key is missing for stored credentials');
    return {
      workspaceId: tx.workspaceId,
      active: keys.active.id,
      values: 0,
      ...(dryRun ? { dryRun: true, current: null } : {}),
    };
  }
  const old = unwrapDek(keys, row.masterKeyId, row.wrappedDek, keyAad(tx.workspaceId));
  const next = randomBytes(32);
  let values = 0;
  for (const { table, column, rowId } of SECRET_COLUMNS) {
    const rows = await tx.execute<{ id: string; ciphertext: Buffer }>(
      sql`select ${sql.identifier(rowId)} as id, ${sql.identifier(column)} as ciphertext from ${sql.identifier(table)} where ${sql.identifier(column)} is not null`,
    );
    for (const value of rows.rows) {
      const aad = formatAad(tx.workspaceId, table, column, value.id);
      // One unreadable value stops the whole tenant: skipping it would leave
      // ciphertext under a discarded DEK. Name the row so the operator can
      // locate the unreadable value.
      let plaintext: Buffer;
      try {
        plaintext = open(old, value.ciphertext, aad);
      } catch {
        throw new VaultError(`Cannot read ${table}.${column} for row ${value.id}`);
      }
      if (dryRun) {
        values++;
        continue;
      }
      const ciphertext = seal(next, plaintext, aad);
      const updated = await tx.execute<{ server_id: string; kind: string }>(
        sql`update ${sql.identifier(table)} set ${sql.identifier(column)} = ${ciphertext} where ${sql.identifier(rowId)} = ${value.id}
          ${table === 'ephemeral_refs' ? sql`returning server_id, kind` : sql``}`,
      );
      // Retention can delete an expired row after the inventory read. Only
      // ciphertext that survived the update needs the new digest or counts.
      if (updated.rowCount === 0) continue;
      if (table === 'ephemeral_refs') {
        const [ref] = updated.rows;
        if (!ref) throw new VaultError('Missing ephemeral metadata for rotated ciphertext');
        const purpose = `gateway-ephemeral:${ref.server_id}:${ref.kind}`;
        const hash = createHmac(
          'sha256',
          createHmac('sha256', next).update(`ocmgr:${purpose}:v1`).digest(),
        )
          .update(plaintext)
          .digest('hex');
        await tx.execute(
          sql`update ephemeral_refs set value_hash=${hash} where id=${value.id}::uuid`,
        );
      }
      values++;
    }
  }
  if (dryRun)
    return {
      workspaceId: tx.workspaceId,
      active: keys.active.id,
      current: row.masterKeyId,
      values,
      dryRun: true,
    };
  await tx
    .update(schema.workspaceKeys)
    .set({
      masterKeyId: keys.active.id,
      wrappedDek: wrapDek(keys.active, next, keyAad(tx.workspaceId)).wrapped,
      rotatedAt: new Date(),
    })
    .where(eq(schema.workspaceKeys.workspaceId, tx.workspaceId));
  replaceTransactionDek(tx, next);
  return { workspaceId: tx.workspaceId, active: keys.active.id, values };
}
