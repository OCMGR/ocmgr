import { actionMappingById, type GatewayAction } from '@ocmgr/connector-catalogue';
import type { ConnectorContext } from '@ocmgr/core';
import { pieceMapping } from './catalogue.js';
import { callPiece, type PieceConfig, PieceHttpError, type PieceRuntime } from './runtime.js';

export {
  actionMappingById,
  actionPropParts,
  type GatewayAction,
  loadActionMappings,
} from '@ocmgr/connector-catalogue';
/** Exactly the isolated, egress-checked action path used by sinks. */
export async function invokeGatewayPieceAction(
  mappingId: string,
  action: GatewayAction,
  props: Record<string, unknown>,
  ctx: ConnectorContext<PieceConfig>,
  runtime: PieceRuntime = {},
) {
  const mapping = actionMappingById(mappingId);
  const outcome = await callPiece(
    pieceMapping(mapping.piece),
    ctx,
    { kind: 'action', name: action.action, propsValue: props },
    runtime,
    30000,
  );
  const response = outcome.result;
  if (
    response &&
    typeof response === 'object' &&
    'status' in response &&
    (typeof response.status !== 'number' || response.status < 200 || response.status >= 300)
  )
    // The status is closed metadata (pieceFailureDetails); the body never leaves here.
    throw typeof response.status === 'number' && response.status >= 400 && response.status <= 599
      ? new PieceHttpError(response.status)
      : new Error('Piece action returned an unsuccessful status');
  if (Buffer.byteLength(JSON.stringify(response ?? null)) > 1024 * 1024)
    throw new Error('Piece response too large');
  const result = { content: [{ type: 'text' as const, text: JSON.stringify(response ?? null) }] };
  if (Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024)
    throw new Error('Piece response too large');
  return result;
}
