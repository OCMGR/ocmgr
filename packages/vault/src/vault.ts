import { createHmac, randomBytes } from 'node:crypto';
import {
  type FenceSite,
  FenceUpgradeError,
  fenceAcquired,
  fenceFailed,
  schema,
  type TenantTx,
} from '@ocmgr/db';

export { FenceUpgradeError } from '@ocmgr/db';

import { eq, sql } from 'drizzle-orm';
import { SECRET_COLUMNS } from './columns.js';
import { formatAad, open, seal, unwrapDek, wrapDek } from './crypto.js';
import { type MasterKeys, parseMasterKeys, VaultError } from './keys.js';

// Live handles in this transaction must follow a rotation performed in it.
const transactionDeks = new WeakMap<TenantTx, Set<Buffer>>();
export function replaceTransactionDek(tx: TenantTx, next: Buffer): void {
  for (const dek of transactionDeks.get(tx) ?? []) next.copy(dek);
}
export type VaultFenceMode = 'shared' | 'exclusive';
const pendingFences = new WeakMap<TenantTx, { mode: VaultFenceMode; acquired: Promise<void> }>();
export async function heldVaultFence(tx: TenantTx): Promise<VaultFenceMode | undefined> {
  const { rows } = await tx.execute<{ held: string | null }>(
    sql`select pg_catalog.current_setting('ocmgr.vault_fence', true) as held`,
  );
  const workspace = tx.workspaceId.toLowerCase();
  if (rows[0]?.held === `exclusive:${workspace}`) return 'exclusive';
  if (rows[0]?.held === `shared:${workspace}`) return 'shared';
  return undefined;
}
export const CANARY = Buffer.from('ocmgr vault canary v1');
export const keyAad = (workspaceId: string) =>
  formatAad(workspaceId, 'workspace_keys', 'wrapped_dek', workspaceId);
/**
 * Workspace-wide erasure/rotation fence (ADR 0053). Exclusive by default;
 * audited ordinary writers use shared. The transaction-local mode follows PostgreSQL
 * savepoints and accepts shared under exclusive. Shared to exclusive throws
 * FenceUpgradeError: concurrent PostgreSQL upgrades can deadlock. Modes are
 * recorded only after acquisition succeeds. Order: vault fence → graph fence →
 * row locks. Never hold this fence across network calls. Snapshot credential
 * reads take no fence: see {@link WorkspaceKeyRow} and ADR 0015's amendment
 * for the row-fenced refresh writer.
 *
 * The two-integer namespace, under a classid of this lock's own, for the reason
 * migration 0005 gives beside `lock_workspace()`: `pg_advisory_xact_lock(bigint)`
 * is one flat space shared with pg-boss's maintenance locks, `ocmgr migrate`'s
 * lock and `ocmgr backup`'s, so a workspace whose hash landed on one of those
 * constants would serialise against it for reasons nothing could explain. This
 * is deliberately *not* `lock_workspace()` itself — that one covers cluster
 * mutations and is held to commit by every match job, and reading a credential
 * must not queue behind matching — so it takes a second classid rather than
 * sharing 0005's objid space, where a 32-bit `hashtext` collision would couple
 * the two locks at a few tens of thousands of workspaces.
 *
 * The id goes through `uuid` so the lock is on the workspace rather than on the
 * spelling of it: `hashtext` over the raw string would give two callers naming
 * one workspace in different cases two different locks, and no serialisation at
 * all. Same reason `formatAad` folds case.
 */
export async function lockWorkspace(
  tx: TenantTx,
  mode: VaultFenceMode = 'exclusive',
  site: FenceSite = 'other',
): Promise<void> {
  const pending = pendingFences.get(tx);
  if (pending) {
    await pending.acquired;
    if (pending.mode === 'exclusive' || pending.mode === mode) return;
    return lockWorkspace(tx, mode, site);
  }
  // A nested Drizzle transaction has its own JS handle. SET LOCAL follows
  // the physical lock through both RELEASE and ROLLBACK TO SAVEPOINT.
  const workspace = tx.workspaceId.toLowerCase();
  const shared = `shared:${workspace}`;
  const exclusive = `exclusive:${workspace}`;
  const requested = mode === 'shared' ? shared : exclusive;
  const key = sql`pg_catalog.hashtext((${workspace}::uuid)::text)`;
  const started = performance.now();
  const acquiring = tx
    .execute(sql`
    with previous as (
      select pg_catalog.current_setting('ocmgr.vault_fence', true) as held
    ), wanted as (
      select case when held = ${exclusive} then ${exclusive} else ${requested}::text end as tag
      from previous
      where ${mode === 'shared'} or held is distinct from ${shared}
    ), acquired as materialized (
      select tag, case when tag = ${exclusive}
        then pg_catalog.pg_advisory_xact_lock(20260910, ${key})
        else pg_catalog.pg_advisory_xact_lock_shared(20260910, ${key}) end
      from wanted
    )
    select pg_catalog.set_config('ocmgr.vault_fence', tag, true) as held from acquired
  `)
    .then(({ rows }) => {
      if (!rows.length) throw new FenceUpgradeError(tx.workspaceId);
      fenceAcquired('vault', rows[0]?.held === shared ? 'shared' : 'exclusive', site, started);
    })
    .catch((error: unknown) => {
      if (!(error instanceof FenceUpgradeError)) fenceFailed('vault', mode, site, started);
      throw error;
    });
  pendingFences.set(tx, { mode, acquired: acquiring });
  try {
    await acquiring;
  } finally {
    if (pendingFences.get(tx)?.acquired === acquiring) pendingFences.delete(tx);
  }
}
/** Reuse either held mode; ordinary vault access needs only erasure/rotation exclusion. */
export async function requireVaultFence(tx: TenantTx): Promise<void> {
  await lockWorkspace(tx, 'shared');
}
/** Eager initialization must precede any ordinary vault access in this transaction. */
export async function ensureWorkspaceKey(
  tx: TenantTx,
  masterKeys?: string | MasterKeys,
): Promise<void> {
  // Vault fence exclusive: creates a workspace key and canary (ADR 0053).
  await lockWorkspace(tx, 'exclusive', 'vault.key');
  await createVault(masterKeys === undefined ? {} : { masterKeys }).forWorkspace(tx);
}
/** Check every secret column so lost key rows cannot be mistaken for a fresh workspace. */
export async function workspaceHasCiphertext(tx: TenantTx): Promise<boolean> {
  for (const { table, column } of SECRET_COLUMNS) {
    const result = await tx.execute(
      sql`select 1 from ${sql.identifier(table)} where ${sql.identifier(column)} is not null limit 1`,
    );
    if (result.rows.length) return true;
  }
  return false;
}
export function configuredKeys(keys?: string | MasterKeys): MasterKeys {
  return typeof keys === 'object' ? keys : parseMasterKeys(keys ?? process.env.OCMGR_MASTER_KEYS);
}
export interface WorkspaceVault {
  /** Domain-separated keyed digest; the workspace DEK never leaves the vault. */
  digest(purpose: string, value: string): string;
  encrypt(table: string, column: string, rowId: string, plaintext: Buffer): Buffer;
  decrypt(table: string, column: string, rowId: string, ciphertext: Buffer): Buffer;
}
/**
 * A `workspace_keys` row read in one statement with the ciphertext it opens.
 *
 * One statement is one snapshot, and a workspace rotation commits the new key
 * and every re-encrypted value together, so the pair always match without a
 * lock. Reading them in two statements needs the vault lock instead.
 */
export interface WorkspaceKeyRow {
  masterKeyId: string;
  wrappedDek: Buffer;
}
function vaultForDek(workspaceId: string, dek: Buffer): WorkspaceVault {
  return {
    digest: (purpose, value) =>
      createHmac('sha256', createHmac('sha256', dek).update(`ocmgr:${purpose}:v1`).digest())
        .update(value)
        .digest('hex'),
    encrypt: (table, column, rowId, plaintext) =>
      seal(dek, plaintext, formatAad(workspaceId, table, column, rowId)),
    decrypt: (table, column, rowId, ciphertext) =>
      open(dek, ciphertext, formatAad(workspaceId, table, column, rowId)),
  };
}
async function readWorkspaceKey(tx: TenantTx) {
  const [row] = await tx
    .select()
    .from(schema.workspaceKeys)
    .where(eq(schema.workspaceKeys.workspaceId, tx.workspaceId));
  return row;
}

// A lazy creator may commit the key and its first ciphertext between reads.
export async function inspectWorkspaceKey(tx: TenantTx) {
  const row = await readWorkspaceKey(tx);
  if (row || !(await workspaceHasCiphertext(tx))) return { row, missing: false };
  const committed = await readWorkspaceKey(tx);
  return { row: committed, missing: !committed };
}

export function createVault(options: { masterKeys?: string | MasterKeys } = {}) {
  const keys = configuredKeys(options.masterKeys);
  // Only coalesce in-flight loads: a savepoint rollback may discard a newly created key.
  const cache = new WeakMap<TenantTx, Promise<WorkspaceVault>>();
  return {
    /**
     * A handle on a key row the caller read, taking no lock and never creating a
     * key. Its caller answers for the key staying current as long as it uses the
     * handle: an authenticated open proves that for a decrypt, and an encrypt is
     * safe only with the key read under the row lock `rotateWorkspace` must take
     * before it reads.
     */
    fromKeyRow(workspaceId: string, row: WorkspaceKeyRow): WorkspaceVault {
      return vaultForDek(
        workspaceId,
        unwrapDek(keys, row.masterKeyId, row.wrappedDek, keyAad(workspaceId)),
      );
    },
    forWorkspace(tx: TenantTx): Promise<WorkspaceVault> {
      let pending = cache.get(tx);
      if (!pending) {
        pending = (async () => {
          // Vault fence shared: only excludes erasure and rotation (ADR 0053).
          await requireVaultFence(tx);
          const state = await inspectWorkspaceKey(tx);
          if (state.missing)
            throw new VaultError('Workspace key is missing for stored credentials');
          let row = state.row;
          if (!row) {
            const wrapped = wrapDek(keys.active, randomBytes(32), keyAad(tx.workspaceId));
            await tx
              .insert(schema.workspaceKeys)
              .values({ masterKeyId: wrapped.keyId, wrappedDek: wrapped.wrapped })
              .onConflictDoNothing({ target: schema.workspaceKeys.workspaceId });
            // Always seal with the winning DEK, including the canary.
            row = await readWorkspaceKey(tx);
          }
          if (!row) throw new VaultError('Workspace key is missing after initialization');
          const dek = unwrapDek(keys, row.masterKeyId, row.wrappedDek, keyAad(tx.workspaceId));
          // Rebuild only absent canaries, after authenticating the existing DEK.
          // Never overwrite a present canary: corruption must remain diagnosable.
          const [canary] = await tx
            .select({ workspaceId: schema.vaultCanary.workspaceId })
            .from(schema.vaultCanary)
            .where(eq(schema.vaultCanary.workspaceId, tx.workspaceId));
          if (!canary) {
            await tx
              .insert(schema.vaultCanary)
              .values({
                ciphertext: seal(
                  dek,
                  CANARY,
                  formatAad(tx.workspaceId, 'vault_canary', 'ciphertext', tx.workspaceId),
                ),
              })
              .onConflictDoNothing({ target: schema.vaultCanary.workspaceId });
          }
          const live = transactionDeks.get(tx) ?? new Set<Buffer>();
          live.add(dek);
          transactionDeks.set(tx, live);
          return vaultForDek(tx.workspaceId, dek);
        })().finally(() => cache.delete(tx));
        cache.set(tx, pending);
      }
      return pending;
    },
  };
}
