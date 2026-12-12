import { timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { type Connector, ConnectorCheckpointError } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { PieceCursor, pieceCursorMessage } from '@ocmgr/pieces-host';
import { createVault } from '@ocmgr/vault';
import { eq } from 'drizzle-orm';

/** Read the existing tenant key without creating one or writing during a preview. */
async function checkpointProof(
  tx: TenantTx,
  id: string,
  generation: number,
  position: typeof PieceCursor._output,
) {
  const [key] = await tx
    .select()
    .from(schema.workspaceKeys)
    .where(eq(schema.workspaceKeys.workspaceId, tx.workspaceId));
  if (!key) return undefined;
  return createVault()
    .fromKeyRow(tx.workspaceId, key)
    .digest('piece-backfill-checkpoint', pieceCursorMessage(id, generation, position));
}

/** The connector emits the position. Keep its durable shape readable by earlier workers. */
export async function externalPieceCheckpoint(
  tx: TenantTx,
  id: string,
  generation: number,
  cursor: unknown,
) {
  if (cursor == null) return null;
  const position = PieceCursor.parse(cursor);
  const proof = await checkpointProof(tx, id, generation, position);
  return proof ? { ...position, proof } : position;
}

export async function validateExternalCheckpoint(
  run: <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>,
  connector: Connector,
  id: string,
  generation: number,
  cursor: unknown,
  stored: unknown,
) {
  if (cursor == null) return;
  const parsed = connector.cursorSchema.parse(cursor);
  if (!connector.authenticatedPieceCursor) return;
  const { proof, ...position } = PieceCursor.parse(parsed);
  if ((position.step === 0 && position.cursor == null) || isDeepStrictEqual(stored, position))
    return;
  const expected = proof && (await run((tx) => checkpointProof(tx, id, generation, position)));
  if (proof && expected && timingSafeEqual(Buffer.from(proof), Buffer.from(expected))) return;
  throw new ConnectorCheckpointError(
    'This positioned piece checkpoint cannot be verified for this connection. Resume its stored position or restart with --cursor null.',
  );
}

/** A regrant can keep every visible setting yet change the provider account. */
export async function assertPieceGrant(tx: TenantTx, id: string, generation: number) {
  const [row] = await tx
    .select({ generation: schema.connections.routingScopeGeneration })
    .from(schema.connections)
    .where(eq(schema.connections.id, id))
    .for('share');
  if (row?.generation !== generation)
    throw new ConnectorCheckpointError(
      'The piece authorization changed during collection. Resume its new walk.',
    );
}
