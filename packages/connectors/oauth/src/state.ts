import { randomUUID } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import { createVault, lockWorkspace } from '@ocmgr/vault';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { hashState, newState, newVerifier } from './client.js';
export class OAuthStateError extends Error {
  constructor(readonly reason: 'not_found' | 'session') {
    super(
      reason === 'session'
        ? 'Finish the connection from the browser you started it in.'
        : 'This connection attempt is missing, expired, or already used. Start again from Settings → Sources.',
    );
    this.name = 'OAuthStateError';
  }
}
const Payload = z
  .object({
    binding: z.string().min(1),
    verifier: z.string().optional(),
    redirectUri: z.string().optional(),
  })
  .strict();
export async function createOAuthState(
  tx: TenantTx,
  input: {
    /** Logical target ID; kind gateway stores it in gateway_server_id. */
    connectionId: string;
    kind: string;
    sessionId: string;
    pkce: boolean;
    binding: string;
    redirectUri?: string;
    now?: Date;
  },
): Promise<{ state: string; verifier?: string }> {
  const id = randomUUID();
  const state = newState();
  const verifier = input.pkce ? newVerifier() : undefined;
  // Vault fence shared (or held exclusive): only excludes erasure and rotation (ADR 0053).
  const vault = await createVault().forWorkspace(tx);
  await tx.insert(schema.oauthStates).values({
    id,
    ...(input.kind === 'gateway'
      ? { gatewayServerId: input.connectionId }
      : { connectionId: input.connectionId }),
    kind: input.kind,
    sessionId: input.sessionId,
    stateHash: hashState(state),
    verifierEnc: vault.encrypt(
      'oauth_states',
      'verifier_enc',
      id,
      Buffer.from(
        JSON.stringify({ binding: input.binding, verifier, redirectUri: input.redirectUri }),
      ),
    ),
    expiresAt: new Date((input.now ?? new Date()).getTime() + 600_000),
  });
  return { state, ...(verifier === undefined ? {} : { verifier }) };
}
export async function consumeOAuthState(
  tx: TenantTx,
  input: { state: string; kind: string; sessionId: string; now?: Date },
): Promise<{ connectionId: string; binding: string; verifier?: string; redirectUri?: string }> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(input.state)) throw new OAuthStateError('not_found');
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  await lockWorkspace(tx, 'shared');
  const [row] = await tx
    .select()
    .from(schema.oauthStates)
    .where(
      and(
        eq(schema.oauthStates.stateHash, hashState(input.state)),
        eq(schema.oauthStates.kind, input.kind),
      ),
    )
    .limit(1)
    .for('update');
  const now = input.now ?? new Date();
  if (!row || row.consumedAt !== null || row.expiresAt <= now || !row.verifierEnc)
    throw new OAuthStateError('not_found');
  if (row.sessionId !== input.sessionId) throw new OAuthStateError('session');
  const target = input.kind === 'gateway' ? row.gatewayServerId : row.connectionId;
  if (!target) throw new OAuthStateError('not_found');
  // Vault fence shared (or held exclusive): only excludes erasure and rotation (ADR 0053).
  const vault = await createVault().forWorkspace(tx);
  const payload = Payload.parse(
    JSON.parse(
      vault.decrypt('oauth_states', 'verifier_enc', row.id, row.verifierEnc).toString('utf8'),
    ),
  );
  await tx
    .update(schema.oauthStates)
    .set({ consumedAt: now, verifierEnc: null })
    .where(eq(schema.oauthStates.id, row.id));
  return {
    connectionId: target,
    binding: payload.binding,
    ...(payload.redirectUri === undefined ? {} : { redirectUri: payload.redirectUri }),
    ...(payload.verifier === undefined ? {} : { verifier: payload.verifier }),
  };
}
