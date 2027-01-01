import { schema, type TenantTx } from '@ocmgr/db';
import { ne, sql } from 'drizzle-orm';

/** The existing v1 display ID for UUIDs. A 48-bit integer fits exactly in a JS number. */
export function commonRoomNumericId(uuid: string): number {
  let hash = 0xcbf29ce4n;
  for (const byte of Buffer.from(uuid.replaceAll('-', ''), 'hex')) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return Number(hash % 0x1000000000000n);
}

/**
 * Preserve native integer IDs first, then allocate UUID-derived IDs in a
 * stable order. A padded key is a different field. Archived definitions
 * still reserve their numbers so restoring one cannot redirect another.
 */
function nativeId(key: string) {
  const n = Number(key);
  return Number.isSafeInteger(n) && n >= 0 && String(n) === key ? n : undefined;
}

// Both queries use the same unique key order for collision resolution.
function numbered<T extends { id: string; key: string }>(fields: T[]) {
  const occupied = new Set<number>();
  for (const field of fields) {
    const id = nativeId(field.key);
    if (id !== undefined) occupied.add(id);
  }
  return fields.map((field) => {
    let id = nativeId(field.key);
    if (id === undefined) {
      id = commonRoomNumericId(field.id);
      while (occupied.has(id)) id++;
      occupied.add(id);
    }
    return { id, field };
  });
}

const { customFields, memberCustomValues } = schema;
const contactField = ne(customFields.subject, 'organisation');

export async function commonRoomFieldKeys(tx: TenantTx) {
  const fields = await tx
    .select({ id: customFields.id, key: customFields.key })
    .from(customFields)
    .where(contactField)
    .orderBy(customFields.key);
  const keys = new Map<string, string>();
  for (const { id, field } of numbered(fields)) {
    keys.set(field.key, field.key);
    keys.set(String(id), field.key);
  }
  // Existing UUID references have the same precedence as findCustomFieldRow.
  for (const field of fields) keys.set(field.id, field.key);
  return keys;
}

export async function commonRoomFields(tx: TenantTx) {
  const fields = await tx
    .select({
      id: customFields.id,
      key: customFields.key,
      name: customFields.name,
      type: customFields.valueType,
      providedBy: customFields.providedBy,
      archivedAt: customFields.archivedAt,
      multivalue: sql<boolean>`exists(select from ${memberCustomValues} v where v.field_id = ${customFields.id} and v.is_array)`,
    })
    .from(customFields)
    .where(contactField)
    .orderBy(customFields.key);
  return numbered(fields)
    .filter(({ field }) => field.archivedAt === null)
    .map(({ id, field: f }) => ({
      id,
      name: f.name,
      type: f.type,
      multivalue: f.multivalue,
      ...(f.providedBy !== null ? { providedBy: f.providedBy } : {}),
    }));
}
