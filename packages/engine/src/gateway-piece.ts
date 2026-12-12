import { randomUUID } from 'node:crypto';
import { schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import {
  actionMappingById,
  actionPropParts,
  createPieceConnector,
  type GatewayAction,
  invokeGatewayPieceAction,
  isPieceCancelledError,
  isPieceCapacityError,
  pieceConfigSchema,
  pieceFailureDetails,
  pieceMapping,
} from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { storedConnectorSettings } from './connector-config.js';
import { RequestRefusedError } from './errors.js';
import type { GatewayReference } from './gateway-resolve.js';
import { resolveConnectionCredentials } from './oauth.js';

type Server = typeof schema.gatewayServers.$inferSelect;
export function gatewayPieceMapping(id: string) {
  try {
    return actionMappingById(id);
  } catch {
    throw new RequestRefusedError('USAGE', 'Unknown or invalid reviewed gateway action mapping.');
  }
}
export async function gatewayPieceConnection(tx: TenantTx, id: string, mapping: string) {
  const reviewed = gatewayPieceMapping(mapping);
  const piece = pieceMapping(reviewed.piece);
  const [connection] = await tx
    .select()
    .from(schema.connections)
    .where(eq(schema.connections.id, id));
  if (!connection || connection.config.connector !== `piece:${piece.id}`)
    throw new RequestRefusedError(
      'USAGE',
      'Gateway mapping requires a connection for its reviewed piece.',
    );
  if (connection.status !== 'active' || connection.config.enabled === false)
    throw new RequestRefusedError('CONFLICT', 'Gateway piece connection must be active.');
  return { connection, piece };
}
export function gatewayPieceAction(server: Server, tool: string, args: unknown): GatewayAction {
  const action = gatewayPieceMapping(server.mapping ?? '').actions.find((a) => a.tool === tool);
  if (!action) throw new RequestRefusedError('USAGE', 'Unknown gateway piece action.');
  const shape = action.inputSchema;
  if (!args || typeof args !== 'object' || Array.isArray(args))
    throw new RequestRefusedError('USAGE', 'Piece arguments must be an object.');
  const object = args as Record<string, unknown>;
  if (
    shape.required.some((k) => !Object.hasOwn(object, k)) ||
    Object.entries(object).some(([key, value]) => {
      const definition = shape.properties[key];
      return (
        !Object.hasOwn(shape.properties, key) ||
        !definition ||
        typeof value !== 'string' ||
        value.length < definition.minLength ||
        value.length > definition.maxLength
      );
    })
  )
    throw new RequestRefusedError(
      'USAGE',
      'Piece arguments do not match the reviewed input schema.',
    );
  return action;
}
export function checkPieceReferenceProps(action: GatewayAction, refs: readonly GatewayReference[]) {
  for (const ref of refs) {
    const bindings = action.arguments.filter((b) => ref.path === `$/${b.argument}`);
    if (!bindings.length || bindings.some((b) => !b.fields.includes(ref.field)))
      throw new RequestRefusedError(
        'FORBIDDEN',
        `${ref.path}: field ${ref.field} is not allowed by the reviewed piece prop mapping.`,
      );
  }
}
export function gatewayPieceProps(action: GatewayAction, args: Record<string, unknown>) {
  const props = structuredClone(action.props);
  for (const binding of action.arguments) {
    const parts = actionPropParts(binding.prop);
    const leaf = parts.pop() as string;
    let target = props;
    for (const part of parts) target = target[part] as Record<string, unknown>;
    if (Object.hasOwn(args, binding.argument)) target[leaf] = args[binding.argument];
    else delete target[leaf];
  }
  return props;
}
/** Vault-only credentials, including the same OAuth refresh flow as sinks. */
export async function prepareGatewayPiece(db: TenantDb, workspace: string, server: Server) {
  const loaded = await db.tenant(workspace, (tx) =>
    gatewayPieceConnection(tx, server.connectionId ?? '', server.mapping ?? ''),
  );
  let snapshot: Record<string, string> | undefined;
  const credentials = await resolveConnectionCredentials(
    (fn) => db.tenant(workspace, fn),
    loaded.connection,
    () => createPieceConnector(loaded.piece),
    {
      onSnapshot: (stored) => {
        snapshot = stored;
      },
    },
  );
  return {
    loaded,
    snapshot,
    ctx: {
      connectionId: loaded.connection.id,
      ingestRunId: randomUUID(),
      config: pieceConfigSchema(loaded.piece).parse(
        storedConnectorSettings(loaded.connection.config),
      ),
      credentials,
      now: () => new Date().toISOString(),
      pieceStore: {},
      pieceAdmissionDeadline: Date.now() + 30000,
    },
  };
}
export async function callGatewayPiece(
  server: Server,
  action: GatewayAction,
  args: Record<string, unknown>,
  prepared: Awaited<ReturnType<typeof prepareGatewayPiece>>,
) {
  // Revalidate after substitution too: a member value must obey the vendor bound.
  gatewayPieceAction(server, action.tool, args);
  return invokeGatewayPieceAction(
    server.mapping as string,
    action,
    gatewayPieceProps(action, args),
    prepared.ctx,
  );
}

/**
 * Closed piece metadata for a gateway error: the HTTP status, vendor reason codes
 * or the host's failure kind (timeout, sandbox, unavailable…). Never a body,
 * stderr or provider message, so it is safe to show the agent and the log.
 */
export function gatewayPieceFailureText(error: unknown): string | undefined {
  // Cancelled is a subclass of capacity, so ask about it first.
  if (isPieceCancelledError(error))
    return 'UPSTREAM: Piece call was stopped before it finished; retry shortly.';
  if (isPieceCapacityError(error)) return 'UPSTREAM: Piece runner is busy; retry shortly.';
  const details = pieceFailureDetails(error);
  if (details?.status !== undefined) {
    const reasons = details.reasons?.length ? `; ${details.reasons.join(', ')}` : '';
    return `UPSTREAM: Piece action failed (HTTP ${details.status}${reasons}).`;
  }
  if (details?.failure) return `UPSTREAM: Piece action failed (${details.failure}).`;
  return undefined;
}
