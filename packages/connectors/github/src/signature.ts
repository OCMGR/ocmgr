/** GitHub webhook authentication, independent of connector runtime dependencies. */
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyGitHubSignature(
  body: Uint8Array,
  signature: string | null | undefined,
  secret: string,
): boolean {
  if (!signature || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  const actual = createHmac('sha256', secret).update(body).digest();
  return timingSafeEqual(actual, Buffer.from(signature.slice(7), 'hex'));
}
