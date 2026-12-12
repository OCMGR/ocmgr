import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { type MasterKey, type MasterKeys, VaultError } from './keys.js';

/**
 * `workspace_id|table|column|row_id`, case-folded.
 *
 * Every component is either a uuid or a lowercase schema literal, and a uuid is
 * the same uuid however it is spelled: Postgres compares `A1B2…` and `a1b2…` as
 * one value, `isWorkspaceId` and `z.uuid()` both accept either, and nothing in
 * the stack canonicalises `OCMGR_WORKSPACE`, a `--workspace` flag, a REST path
 * segment or `/mcp/{workspace}`. Without the fold the AAD would be the one place
 * in the system where the spelling mattered: a workspace first used through an
 * upper-case id would write a wrapped DEK nothing could unwrap afterwards, and
 * `doctor` would report a master key that no longer round-trips, sending the
 * operator to a key backup that was never lost.
 *
 * The fold takes nothing away: it collapses exactly the pairs Postgres already
 * treats as equal, so a ciphertext still cannot move between rows, columns or
 * tenants.
 */
export function formatAad(
  workspaceId: string,
  table: string,
  column: string,
  rowId: string,
): Buffer {
  const parts = [workspaceId, table, column, rowId];
  if (parts.some((p) => !p || p.includes('|'))) throw new VaultError('Invalid vault AAD');
  return Buffer.from(parts.join('|').toLowerCase(), 'utf8');
}
/** v1|key_id|base64(iv)|base64(ciphertext)|base64(tag), stored as bytea. */
export function seal(key: Buffer, plaintext: Buffer, aad: Buffer, keyId = 'dek'): Buffer {
  if (key.length !== 32 || !/^[a-zA-Z0-9_-]+$/.test(keyId)) throw new VaultError();
  const iv = randomBytes(12);
  const header = `v1|${keyId}|`;
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.concat([Buffer.from(header), aad]));
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.from(
    `${header}${iv.toString('base64')}|${ct.toString('base64')}|${cipher.getAuthTag().toString('base64')}`,
  );
}
function decode(value: string): Buffer {
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) throw new VaultError();
  return bytes;
}
export function open(key: Buffer, ciphertext: Buffer, aad: Buffer, expectedId = 'dek'): Buffer {
  try {
    const parts = ciphertext.toString('utf8').split('|');
    if (parts.length !== 5 || parts[0] !== 'v1' || parts[1] !== expectedId) throw new VaultError();
    const iv = decode(parts[2] ?? '');
    const ct = decode(parts[3] ?? '');
    const tag = decode(parts[4] ?? '');
    if (key.length !== 32 || iv.length !== 12 || tag.length !== 16) throw new VaultError();
    const cipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.concat([Buffer.from(`v1|${expectedId}|`), aad]));
    cipher.setAuthTag(tag);
    return Buffer.concat([cipher.update(ct), cipher.final()]);
  } catch {
    throw new VaultError();
  }
}
export function wrapDek(
  master: MasterKey,
  dek: Buffer,
  aad: Buffer,
): { keyId: string; wrapped: Buffer } {
  if (dek.length !== 32) throw new VaultError();
  return { keyId: master.id, wrapped: seal(master.key, dek, aad, master.id) };
}
export function unwrapDek(keys: MasterKeys, keyId: string, wrapped: Buffer, aad: Buffer): Buffer {
  const master = keys.all.get(keyId);
  if (!master) throw new VaultError(`Missing master key ID: ${keyId}`);
  const dek = open(master, wrapped, aad, keyId);
  if (dek.length !== 32) throw new VaultError();
  return dek;
}
