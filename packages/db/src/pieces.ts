import type { Pool } from 'pg';
/** Operator and startup instance inventory; the application role can only read it. */
export function pieceInventory(pool: Pool) {
  return {
    async record(row: {
      name: string;
      version: string;
      integrity: string;
      licence: string;
      treeHash: string;
      installedAt: string;
    }) {
      await pool.query(
        'insert into ops.pieces_installed(name,version,integrity,licence,tree_hash,installed_at) values($1,$2,$3,$4,$5,$6) on conflict(name,version) do update set integrity=excluded.integrity,licence=excluded.licence,tree_hash=excluded.tree_hash,installed_at=excluded.installed_at,removed_at=null',
        [row.name, row.version, row.integrity, row.licence, row.treeHash, row.installedAt],
      );
    },
    async remove(name: string, version: string) {
      await pool.query(
        'update ops.pieces_installed set removed_at=now() where name=$1 and version=$2',
        [name, version],
      );
    },
  };
}
