import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { RequestRefusedError } from '@ocmgr/engine';
import { createVault } from '@ocmgr/vault';
import { z } from 'zod';
import { ToolAccessError, type ToolContext } from '../context.js';
import { checkpointValue, type ExploreRequest } from './protocol.js';
import { runSandbox, type SandboxOptions } from './runner.js';

const PURPOSE = 'ocmgr/explore-continuation/v1';
const TTL = 60 * 60 * 1000;
export const CONTINUATION_BYTES = 96 * 1024;
const Payload = z.strictObject({
  v: z.literal(1),
  runKey: z.uuid().optional(),
  code: z.string(),
  workspace: z.string(),
  principal: z.string(),
  /** Agent privacy when the checkpoint was taken: it holds data projected under that mode. */
  privacy: z.enum(['standard', 'masked', 'pseudonymous']),
  checkpoint: z.unknown(),
  cutoff: z.iso.datetime(),
  expires: z.number().int(),
});
type Sign = (value: string) => Promise<string>;
/** Auth secret when configured; otherwise the vault's domain-separated signer.
 * Neither key nor vault handle enters QuickJS. */
export function continuationSigner(ctx: ToolContext): Sign {
  const secret = process.env.OCMGR_AUTH_SECRET;
  if (secret) {
    const key = createHmac('sha256', secret).update(PURPOSE).digest();
    return async (value) => createHmac('sha256', key).update(value).digest('base64url');
  }
  return (value) =>
    ctx.run(async (tx) =>
      // Vault fence shared (or held exclusive): only excludes erasure and rotation (ADR 0053).
      (await createVault().forWorkspace(tx)).digest('explore-continuation', value),
    );
}
function refuse(message: string): never {
  throw new ToolAccessError('FORBIDDEN', `Invalid explore continuation: ${message}`);
}
export async function runExploration(
  code: string,
  dispatch: (request: ExploreRequest) => Promise<unknown>,
  options: {
    workspaceId: string;
    principal: string;
    /** The workspace's agent privacy mode for this run (ADR 0047). */
    privacy: 'standard' | 'masked' | 'pseudonymous';
    sign: Sign;
    continuation?: string | undefined;
    /** Internal test seam; never supplied from public input. */
    timeoutMs?: number;
    resultBytes?: number;
    now?: number;
    bindings?: 'act';
    execute?: (options: SandboxOptions, runKey: string) => ReturnType<typeof runSandbox>;
  },
) {
  const now = options.now ?? Date.now();
  const codeHash = createHash('sha256').update(code).digest('hex');
  let cutoff = new Date(now).toISOString();
  let expires = now + TTL;
  let checkpoint: unknown = null;
  let runKey: string | undefined = options.bindings ? randomUUID() : undefined;
  if (options.continuation !== undefined) {
    const token = options.continuation;
    if (Buffer.byteLength(token) > CONTINUATION_BYTES) refuse('token exceeds its size limit');
    const [body, signature, extra] = token.split('.');
    if (!body || !signature || extra !== undefined) refuse('malformed token');
    const expected = Buffer.from(await options.sign(body));
    const actual = Buffer.from(signature);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      refuse('signature mismatch');
    let payload: z.infer<typeof Payload>;
    try {
      payload = Payload.parse(JSON.parse(Buffer.from(body, 'base64url').toString('utf8')));
    } catch {
      refuse('malformed payload');
    }
    if (payload.code !== codeHash)
      throw new RequestRefusedError(
        'USAGE',
        'Invalid explore continuation: code does not match; pass the original code again',
      );
    if (payload.workspace !== options.workspaceId) refuse('workspace does not match');
    if (payload.principal !== options.principal) refuse('principal does not match');
    // A checkpoint taken under a looser mode holds data this mode would not return.
    if (payload.privacy !== options.privacy)
      refuse('agent privacy changed since it was issued; start a new exploration');
    if (payload.expires <= now) refuse('token expired; start a new exploration');
    try {
      checkpoint = checkpointValue(JSON.stringify(payload.checkpoint));
    } catch {
      refuse('checkpoint exceeds its limits');
    }
    if (Boolean(payload.runKey) !== Boolean(options.bindings))
      refuse('sandbox binding set does not match');
    runKey = payload.runKey;
    cutoff = payload.cutoff;
    expires = payload.expires;
  }
  const sandboxOptions: SandboxOptions = {
    ...(options.bindings ? { bindings: options.bindings } : {}),
    workspaceId: options.workspaceId,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.resultBytes === undefined ? {} : { resultBytes: options.resultBytes }),
    resume: checkpoint,
    cutoff,
    onCheckpoint: (value) => {
      checkpoint = value;
    },
  };
  const result = options.execute
    ? await options.execute(sandboxOptions, runKey as string)
    : await runSandbox(code, dispatch, sandboxOptions);
  if (
    result.partial ||
    result.truncated ||
    ['LIMIT', 'TIMEOUT', 'RESULT_TOO_LARGE', 'SANDBOX'].includes(result.error?.code ?? '')
  ) {
    const body = Buffer.from(
      JSON.stringify({
        v: 1,
        ...(runKey ? { runKey } : {}),
        code: codeHash,
        workspace: options.workspaceId,
        principal: options.principal,
        privacy: options.privacy,
        checkpoint,
        cutoff,
        expires,
      }),
    ).toString('base64url');
    const continuation = `${body}.${await options.sign(body)}`;
    if (Buffer.byteLength(continuation) > CONTINUATION_BYTES)
      throw new Error('Continuation exceeds its fixed envelope');
    // A stop before the first checkpoint still resumes, from the beginning.
    // Keep a cooperative partial return free of any invented failure reason.
    const reason =
      result.reason ?? result.error?.code ?? (result.truncated ? 'RESULT_TOO_LARGE' : undefined);
    return { ...result, partial: true as const, ...(reason ? { reason } : {}), continuation };
  }
  return result;
}
