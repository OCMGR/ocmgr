/** Exact connection-local account keys carried by standard user/activity records. */
export function standardPushAccountKeys(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const input = payload as Record<string, unknown>;
  const keys = new Set<string>();
  for (const [field, idField] of [
    ['users', 'id'],
    ['activities', 'userId'],
  ] as const) {
    const records = input[field];
    if (!Array.isArray(records)) continue;
    for (const record of records) {
      if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
      const id = (record as Record<string, unknown>)[idField];
      if (typeof id === 'string' || typeof id === 'number') keys.add(`id:${String(id).trim()}`);
    }
  }
  return [...keys];
}

/** Keep only complete, attributable records belonging to other accounts in a standard push. */
export function redactStandardPush(
  payload: unknown,
  erasedExternalIds: ReadonlySet<string>,
): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const input = payload as Record<string, unknown>;
  const output: Record<string, unknown[]> = {};
  let kept = 0;
  for (const [field, idField] of [
    ['users', 'id'],
    ['activities', 'userId'],
  ] as const) {
    if (input[field] === undefined) continue;
    if (!Array.isArray(input[field])) return null;
    const records: unknown[] = [];
    for (const record of input[field]) {
      if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
      const id = (record as Record<string, unknown>)[idField];
      // A malformed record cannot be attributed safely; do not guess from names or emails.
      if (typeof id !== 'string' && typeof id !== 'number') return null;
      if (!erasedExternalIds.has(`id:${String(id).trim()}`)) records.push(record);
    }
    output[field] = records;
    kept += records.length;
  }
  // Unknown top-level metadata can contain the erased person too. Never retain it.
  return kept ? output : null;
}
