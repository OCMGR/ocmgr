import { z } from 'zod';
import { allPieceMappings } from './catalogue.js';
import { locatePiece, pieceRoots } from './install.js';
export const PieceList = z.strictObject({
  pieces: z.array(
    z.strictObject({
      kind: z.string(),
      name: z.string(),
      version: z.string(),
      integrity: z.string(),
      licence: z.string().nullable(),
      installed: z.boolean(),
      error: z.string().nullable(),
      triggers: z.array(z.strictObject({ name: z.string(), kind: z.string() })),
    }),
  ),
});
export async function listPieces(roots = pieceRoots()): Promise<z.infer<typeof PieceList>> {
  const pieces = [];
  for (const mapping of allPieceMappings()) {
    let installed = false,
      licence: string | null = null,
      error: string | null = null;
    try {
      const found = await locatePiece(mapping, roots);
      installed = true;
      licence = found.installed.licence;
    } catch {
      error = 'Missing or invalid pinned installation';
    }
    pieces.push({
      kind: `piece:${mapping.id}`,
      name: mapping.piece.name,
      version: mapping.piece.version,
      integrity: mapping.piece.integrity,
      licence,
      installed,
      error,
      triggers: mapping.piece.triggers.map((t) => ({ name: t.name, kind: t.kind })),
    });
  }
  return { pieces };
}
