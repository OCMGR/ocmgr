/**
 * A private stored image: an entity thumbnail under `/v1`, or a person's photo
 * under `/auth/avatar`. Sandboxed, same-origin only, cached privately by
 * content, and 404 for "no image" whatever the reason.
 */
import type { Context } from 'hono';
import type { ApiEnv } from './principal.js';

export function imageResponse(
  c: Context<ApiEnv>,
  image: { image: Buffer; digest: string } | null,
): Response {
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Content-Security-Policy', "default-src 'none'; sandbox");
  c.header('Cross-Origin-Resource-Policy', 'same-origin');
  // Switching workspace can leave the cookie unchanged. Recheck browser
  // access before reusing bytes, even on a conditional request.
  c.header('Vary', 'Cookie, Authorization, X-OCMGR-Workspace, X-OCMGR-User');
  if (!image) {
    c.header('Cache-Control', 'private, no-store');
    return c.body(null, 404);
  }
  c.header(
    'Cache-Control',
    c.get('principal')?.kind === 'api_key' ? 'private, max-age=86400' : 'private, no-cache',
  );
  const etag = `"${image.digest}"`;
  c.header('ETag', etag);
  // Check existence and erasure before a conditional response.
  if (
    (c.req.header('if-none-match') ?? '')
      .split(',')
      .some((value) => value.trim().replace(/^W\//, '') === etag || value.trim() === '*')
  )
    return c.body(null, 304);
  c.header('Content-Type', 'image/webp');
  return c.body(new Uint8Array(image.image));
}
