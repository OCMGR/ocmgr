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
  cacheControl = 'private, max-age=86400',
): Response {
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Content-Security-Policy', "default-src 'none'; sandbox");
  c.header('Cross-Origin-Resource-Policy', 'same-origin');
  c.header('Vary', 'Cookie, Authorization');
  if (!image) {
    c.header('Cache-Control', 'private, no-store');
    return c.body(null, 404);
  }
  c.header('Cache-Control', cacheControl);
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
