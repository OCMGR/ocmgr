import { pieceInventory, schema } from '@ocmgr/db';
import {
  allPieceMappings,
  dataPiecesDir,
  installPiece,
  listPieces,
  pieceMapping,
  pieceMappings,
  removePiece,
} from '@ocmgr/pieces-host';
import type { Command } from 'commander';
import { eq } from 'drizzle-orm';
import { openHandles } from '../context.js';
import { CliError } from '../errors.js';
import { type GlobalOptions, withOutput } from './shared.js';

/** A name nobody reviewed is the caller's typo, not a fault in Datum. */
function namedPiece(name: string) {
  const known = allPieceMappings().some(
    (m) => m.id === name || `piece:${m.id}` === name || m.piece.name === name,
  );
  if (!known)
    throw new CliError(
      'NOT_FOUND',
      `no reviewed piece is called ${JSON.stringify(name)}`,
      'Run `ocmgr pieces list` for the names this instance can install.',
    );
  return pieceMapping(name);
}

export function registerPieces(program: Command) {
  const command = program.command('pieces').description('Reviewed, pinned Activepieces sources');
  command
    .command('list')
    .description('The reviewed pins this instance can install')
    .action(withOutput(async (out) => out.result(await listPieces())));
  command
    .command('install [name]')
    .description('Install a reviewed pin into the instance data volume')
    .action(
      withOutput(async (out, opts: GlobalOptions, name?: string) => {
        const mappings = name ? [namedPiece(name)] : pieceMappings();
        if (opts.dryRun) {
          out.result({
            dryRun: true,
            pieces: mappings.map((m) => ({ name: m.piece.name, version: m.piece.version })),
          });
          return;
        }
        if (process.env.OCMGR_HOSTED === '1' || process.env.OCMGR_PIECES_IMAGE_ONLY === '1')
          throw new CliError('CONFIG', 'Hosted instances use only image-shipped pieces.');
        const h = openHandles();
        try {
          const inventory = pieceInventory(h.pool),
            installed = [];
          for (const m of mappings) {
            const row = await installPiece(dataPiecesDir(), m);
            await inventory.record(row);
            installed.push({ name: row.name, version: row.version });
          }
          out.result({ installed });
        } finally {
          await h.close();
        }
      }),
    );
  command
    .command('remove <name>')
    .description('Remove an unused pin from the data volume')
    .action(
      withOutput(async (out, opts: GlobalOptions, name: string) => {
        const mapping = namedPiece(name),
          h = openHandles();
        try {
          const targets = await h.db.sweeper((tx) =>
            tx
              .select({ workspaceId: schema.connections.workspaceId, id: schema.connections.id })
              .from(schema.connections),
          );
          for (const target of targets) {
            const used = await h.db.tenant(target.workspaceId, async (tx) => {
              const [row] = await tx
                .select({ config: schema.connections.config })
                .from(schema.connections)
                .where(eq(schema.connections.id, target.id));
              return row?.config.connector === `piece:${mapping.id}`;
            });
            if (used)
              throw new CliError(
                'CONFLICT',
                'A connection still references this pin; retain it with its ingest history.',
              );
          }
          if (!opts.dryRun) {
            await removePiece(dataPiecesDir(), mapping);
            await pieceInventory(h.pool).remove(mapping.piece.name, mapping.piece.version);
          }
          out.result({
            name: mapping.piece.name,
            version: mapping.piece.version,
            dryRun: opts.dryRun ?? false,
          });
        } finally {
          await h.close();
        }
      }),
    );
}
