/**
 * What the image pre-installs: every reviewed piece, read *and* write.
 *
 * The pieces catalogue is the read direction. The sinks catalogue is the write
 * direction (ADR 0031) and names packages nothing ingests from — Salesforce,
 * Snowflake, Postgres, S3. These must be installed too: a hosted install would
 * otherwise refuse sink deliveries with "piece is not installed at its reviewed
 * pin", and a self-host one would go to npm at the first upsert.
 *
 * `sinkPieceMappings()` is the same set the registry turns into `piece:*`
 * connection kinds, so the image holds exactly what an install can create a
 * connection of — and a mapping missing its `integrity` or its `setup` fails the
 * build rather than being skipped, because a kind nothing can be installed for
 * is worse than a mapping that does not load.
 */

import { PieceInvocation } from '@ocmgr/pieces-runner';
import { pieceMappings, sinkPieceMappings } from './catalogue.js';
import { installPiece } from './install.js';
import { invokePiece } from './invoke.js';
import { sinkActionNames, sinkMappingById } from './sinks.js';

const root = process.argv[2];
if (!root) throw new Error('Pass the image pieces directory');
const pieces = pieceMappings();
const sinkPieces = sinkPieceMappings().map((piece) => ({
  mapping: sinkMappingById(piece.id),
  piece,
}));
for (const m of pieces) {
  await installPiece(root, m);
  const described = await invokePiece({
    piecesDir: root,
    name: m.piece.name,
    version: m.piece.version,
    invocation: PieceInvocation.parse({ kind: 'describe' }),
    captureStderr: true,
  });
  if (!described.ok)
    throw new Error(
      `Pinned piece cannot load in the sandbox: ${m.id} (${described.error})${described.detail ? `\n${described.detail}` : ''}`,
    );
  const metadata = described.result as { auth: { type: string }[]; actions: { name: string }[] };
  if (
    !metadata.auth.some((a) => a.type === m.piece.auth_type) ||
    m.piece.backfill.some((r) => !metadata.actions.some((a) => a.name === r.action))
  )
    throw new Error(`Piece metadata does not match its reviewed mapping: ${m.id}`);
  process.stdout.write(`${m.id}@${m.piece.version} installed\n`);
}
for (const { mapping, piece } of sinkPieces) {
  await installPiece(root, piece);
  const described = await invokePiece({
    piecesDir: root,
    name: piece.piece.name,
    version: piece.piece.version,
    invocation: PieceInvocation.parse({ kind: 'describe' }),
    captureStderr: true,
  });
  if (!described.ok)
    throw new Error(
      `Pinned sink piece cannot load in the sandbox: ${mapping.id} (${described.error})${described.detail ? `\n${described.detail}` : ''}`,
    );
  const metadata = described.result as { auth: { type: string }[]; actions: { name: string }[] };
  // The actions a sink mapping names, rather than an ingest recipe's: a sink
  // that pinned a version whose action was renamed must fail at build time, not
  // at the first customer's upsert.
  const missing = sinkActionNames(mapping).filter(
    (name) => !metadata.actions.some((a) => a.name === name),
  );
  if (missing.length > 0) {
    throw new Error(
      `Sink mapping names actions this piece does not have: ${mapping.id} (${missing.join(', ')})`,
    );
  }
  process.stdout.write(`sink ${mapping.id}@${piece.piece.version} installed\n`);
}
