import { createHash, createHmac, randomBytes } from 'node:crypto';
import { RequestRefusedError } from '@ocmgr/engine';
import { createVault, formatAad, open, seal } from '@ocmgr/vault';
import type { ToolContext } from './context.js';

const prefix = 'ap1.';
const localKey = randomBytes(32);

// Only a keyless, unauthenticated local process needs a process-lifetime key.
// Hosted replicas share the authentication secret or the workspace vault key.
async function cipher(ctx: ToolContext, tool: string, mode: string) {
  const purpose = 'agent-page-cursor';
  const secret = process.env.OCMGR_AUTH_SECRET;
  let key = localKey as Buffer;
  if (secret) key = createHmac('sha256', secret).update(purpose).digest();
  else if (process.env.OCMGR_MASTER_KEYS)
    key = await ctx.run(async (tx) =>
      // Vault fence shared (or held exclusive): only excludes erasure and rotation (ADR 0053).
      Buffer.from((await createVault().forWorkspace(tx)).digest(purpose, 'encryption-key'), 'hex'),
    );
  const aad = formatAad(ctx.workspaceId, purpose, tool, mode);
  return {
    seal: (bytes: Buffer) => seal(key, bytes, aad),
    open: (bytes: Buffer) => open(key, bytes, aad),
  };
}

// Bind source-issued positions to the precise connection and source resource
// they came from, including case-sensitive provider IDs.
export function cursorScope(tool: string, args: unknown): string {
  if (tool !== 'list_discovered_targets') return tool;
  const input = args as { connection_id: string; resource_id?: string };
  return createHash('sha256')
    .update(JSON.stringify([tool, input.connection_id.toLowerCase(), input.resource_id]))
    .digest('hex');
}

export async function privateCursor(ctx: ToolContext, tool: string, mode: string, value: string) {
  return prefix + (await cipher(ctx, tool, mode)).seal(Buffer.from(value)).toString('base64url');
}

export async function cursorInput(ctx: ToolContext, tool: string, mode: string, value: string) {
  // Existing positions continue to be validated by the read that issued them.
  if (!value.startsWith(prefix)) return value;
  const codec = await cipher(ctx, tool, mode);
  try {
    if (value.length > 64 * 1024) throw new Error();
    return codec.open(Buffer.from(value.slice(prefix.length), 'base64url')).toString('utf8');
  } catch {
    throw new RequestRefusedError('USAGE', 'Invalid page cursor. Restart from the first page.');
  }
}
