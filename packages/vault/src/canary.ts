import { randomBytes } from 'node:crypto';
import { schema, type TenantDb } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { formatAad, open, seal, unwrapDek } from './crypto.js';
import { type MasterKeys, parseMasterKeys } from './keys.js';
import { vaultWorkspaces } from './rotate.js';
import { CANARY, inspectWorkspaceKey, keyAad, lockWorkspace } from './vault.js';
export interface KeyStatus {
  keyId: string;
  active: boolean;
  configured: boolean;
  ok: boolean;
  workspaces: number;
  failed: number;
}
export async function checkCanaries(
  db: TenantDb,
  masterKeys?: string | MasterKeys,
): Promise<KeyStatus[]> {
  const raw = masterKeys ?? process.env.OCMGR_MASTER_KEYS;
  const keys = typeof raw === 'object' ? raw : raw ? parseMasterKeys(raw) : undefined;
  const result = new Map<string, KeyStatus>();
  for (const [id, key] of keys?.all ?? []) {
    const aad = formatAad('probe', 'master', 'key', id);
    const value = randomBytes(32);
    const ok = open(key, seal(key, value, aad, id), aad, id).equals(value);
    result.set(id, {
      keyId: id,
      active: keys?.active.id === id,
      configured: true,
      ok,
      workspaces: 0,
      failed: 0,
    });
  }
  for (const id of await vaultWorkspaces(db)) {
    await db.tenant(id, async (tx) => {
      // Vault fence shared: only excludes erasure and rotation (ADR 0053).
      await lockWorkspace(tx, 'shared');
      const state = await inspectWorkspaceKey(tx);
      const row = state.row;
      if (!row) {
        if (state.missing) {
          const missing = result.get('(missing workspace key)') ?? {
            keyId: '(missing workspace key)',
            active: false,
            configured: false,
            ok: false,
            workspaces: 0,
            failed: 0,
          };
          missing.workspaces++;
          missing.failed++;
          result.set(missing.keyId, missing);
        }
        return;
      }
      const status = result.get(row.masterKeyId) ?? {
        keyId: row.masterKeyId,
        active: false,
        configured: false,
        ok: false,
        workspaces: 0,
        failed: 0,
      };
      status.workspaces++;
      try {
        if (!keys) throw new Error('missing keys');
        const dek = unwrapDek(keys, row.masterKeyId, row.wrappedDek, keyAad(id));
        const [canary] = await tx
          .select()
          .from(schema.vaultCanary)
          .where(eq(schema.vaultCanary.workspaceId, id));
        if (
          !canary ||
          !open(dek, canary.ciphertext, formatAad(id, 'vault_canary', 'ciphertext', id)).equals(
            CANARY,
          )
        )
          throw new Error('canary mismatch');
      } catch {
        status.ok = false;
        status.failed++;
      }
      result.set(row.masterKeyId, status);
    });
  }
  return [...result.values()];
}
