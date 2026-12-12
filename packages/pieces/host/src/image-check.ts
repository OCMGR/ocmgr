/**
 * Every pinned piece in the image, read direction and write direction, is
 * readable, immutable to the app user and loadable in the sandbox.
 *
 * The sinks half (ADR 0031) is here for the same reason it is in
 * `preinstall.ts`: sink mappings name packages nothing ingests from, and a
 * sink whose piece is missing from the image fails at a customer's
 * first upsert rather than at `docker build`.
 */
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { allPieceMappings } from './catalogue.js';
import { locatePiece } from './install.js';
import { invokePiece } from './invoke.js';

if (process.getuid?.() === 0) throw new Error('Image smoke check must run as the app user');
for (const mapping of allPieceMappings()) {
  const found = await locatePiece(mapping, ['/app/pieces']);
  const result = await invokePiece({
    piecesDir: found.root,
    name: mapping.piece.name,
    version: mapping.piece.version,
    invocation: { kind: 'describe', propsValue: {}, store: {} },
  });
  if (!result.ok) throw new Error(`Runtime user cannot load pinned piece: ${mapping.id}`);
  let writable = false;
  try {
    await access(found.installed.directory, constants.W_OK);
    writable = true;
  } catch {}
  if (writable) throw new Error('Image piece must be immutable to the app user');
  process.stdout.write(`${mapping.id}: readable, immutable and loadable as app user\n`);
}
