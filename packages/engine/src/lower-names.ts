import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';

/** Every character is ASCII, where JavaScript and Postgres lower-case alike. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the whole ASCII range.
export const isAscii = (value: string): boolean => /^[\x00-\x7f]*$/.test(value);

/**
 * A function that lower-cases these names as Postgres does, which decides
 * whether two labels have one name. JavaScript differs for some letters, such
 * as "İ" and a capital sigma that ends a word.
 */
export async function lowerNames(
  tx: TenantTx,
  names: readonly string[],
): Promise<(name: string) => string> {
  const other = [...new Set(names)].filter((name) => !isAscii(name));
  const lowered = new Map<string, string>();
  if (other.length > 0) {
    const { rows } = await tx.execute<{ name: string; lowered: string }>(
      sql`select name, lower(name) as lowered from unnest(${sql.param(other)}::text[]) as n(name)`,
    );
    for (const row of rows) lowered.set(row.name, row.lowered);
  }
  return (name) => lowered.get(name) ?? name.toLowerCase();
}
