import { pieceInventory } from '@ocmgr/db';
import { locatePiece, pieceMappings, pieceRoots } from '@ocmgr/pieces-host';
/** Register image-shipped pins after migrations. Missing pins are reported by doctor. */
export async function syncPieceInventory(
  pool: Parameters<typeof pieceInventory>[0],
  env: NodeJS.ProcessEnv = process.env,
) {
  for (const mapping of pieceMappings()) {
    let installed: Awaited<ReturnType<typeof locatePiece>>['installed'];
    try {
      installed = (await locatePiece(mapping, pieceRoots(env))).installed;
    } catch {
      continue;
    }
    await pieceInventory(pool).record(installed);
  }
}
