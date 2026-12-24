/**
 * Serving the web UI off the same origin as the API.
 *
 * `pnpm --filter @ocmgr/web build` writes `apps/web/dist`; this hands it
 * out from the process that already answers `/v1`. Same origin means the SPA's
 * requests are relative, so there is nothing to configure, no CORS, and no way
 * for a deployment to end up with a UI pointed at the wrong instance (ADR 0013).
 *
 * Four rules make this safe to mount over everything:
 *
 * 1. **The API wins.** `/v1`, `/mcp`, `/community`, `/api`, `/auth`,
 *    `/webhooks`, `/.well-known`, `/healthz` and `/openapi.json` fall through
 *    to `next()`, so a request for a route that does not exist under them still
 *    gets the JSON 404 the error contract promises rather than an HTML page. A
 *    client parsing a 404 body must never be handed `<!doctype html>`. `/auth`
 *    and `/webhooks` stay reserved even when their routes are not mounted:
 *    the failure of forgetting is silent and looks like a working page.
 * 2. **Only what is in `dist`.** The path is resolved, symlinks and all, and
 *    then checked to be inside the root, so `GET /../../etc/passwd` — in any of
 *    its encodings, and via any link somebody dropped in the build — reads a
 *    file that is not there rather than one that is.
 * 3. **`index.html` is a fallback for navigations only.** The router is in the
 *    browser, so `/members/8f3a…` is a real address of the app and a real 404
 *    of the filesystem; but a `fetch()` that misses is a 404, not a page. The
 *    `Accept` header is what tells them apart, and anything that is not asking
 *    for HTML falls through to the JSON 404.
 * 4. **Nothing here is trusted to be script.** Every response carries `nosniff`
 *    and a CSP; the page cannot be framed, and the API it talks to is on this
 *    same origin, so a clickjacked UI would be a clickjacked API session.
 */
import { createReadStream, realpathSync, statSync } from 'node:fs';
import { join, normalize, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import type { Hono } from 'hono';
import { PAGE_HEADERS, transportSecurityHeaders } from './browser-page.js';
import type { ApiEnv } from './principal.js';

/** Reserved API paths. A request under these is never a file. */
export const API_PREFIXES = [
  '/v1',
  '/mcp',
  '/community',
  '/api',
  '/auth',
  '/webhooks',
  '/.well-known',
  '/healthz',
  '/openapi.json',
  // The OAuth consent page (ADR 0009). Server-rendered, so it must win against
  // the SPA's catch-all — and this is the entry rule 1 is about: forgetting it
  // would serve `index.html` to somebody deciding whether to connect an agent,
  // and the SPA has no route for it, so they would see the members list and
  // wonder what happened.
  '/consent',
];

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const typeOf = (path: string): string => {
  const dot = path.lastIndexOf('.');
  return (dot < 0 ? undefined : TYPES[path.slice(dot).toLowerCase()]) ?? 'application/octet-stream';
};

/**
 * The headers every response from this mount carries.
 *
 * Vite emits external scripts, styles and fonts. React positions rows through
 * individual CSS properties, which work with inline style attributes blocked.
 * Slack export previews use a bundled worker. QR codes and saved charts use
 * data and blob images. Only the local API serves portraits and accepts fetches.
 */
export const SECURITY_HEADERS: Record<string, string> = {
  ...PAGE_HEADERS,
  'content-security-policy': [
    "default-src 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "script-src 'self'",
    "script-src-attr 'none'",
    "style-src 'self'",
    "style-src-attr 'none'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    "connect-src 'self'",
    "worker-src 'self'",
    "frame-src 'none'",
  ].join('; '),
};

/** The canonical path, or the path itself when it does not exist yet. */
function realpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Resolve a URL path to a file inside `root`, or `undefined`.
 *
 * The containment check is on the *real* path rather than on the URL, because
 * the interesting attacks are the ones that only become `..` after decoding and
 * normalising — and because a symlink in the build directory would otherwise
 * pass a check on the lexical path and then read whatever it points at.
 */
function fileIn(root: string, urlPath: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    // A malformed escape is not a path we have.
    return undefined;
  }
  if (decoded.includes('\0')) return undefined;
  const candidate = resolve(join(root, normalize(decoded)));
  if (candidate !== root && !candidate.startsWith(root + sep)) return undefined;
  try {
    if (!statSync(candidate).isFile()) return undefined;
    const real = realpathSync(candidate);
    return real === root || real.startsWith(root + sep) ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Is this request a browser asking for a page, rather than code asking for a
 * file? Only the first gets the SPA's `index.html` when the path is not a file.
 */
function wantsHtml(accept: string | undefined): boolean {
  if (accept === undefined || accept.trim() === '') return false;
  return accept.split(',').some((part) => {
    const [mediaType, ...parameters] = part.split(';');
    const type = (mediaType ?? '').trim().toLowerCase();
    const quality = parameters.find((parameter) => /^\s*q\s*=/i.test(parameter));
    if (quality !== undefined && !(Number(quality.split('=')[1]) > 0)) return false;
    // Fetch sends */* by default; only an explicit HTML preference signals a
    // navigation. An explicitly excluded HTML type (q=0) is not one either.
    return type === 'text/html' || type === 'application/xhtml+xml';
  });
}

/**
 * Vite names every bundled asset with a content hash, and only those may be
 * cached for a year. `favicon.svg` and `robots.txt` sit at the root under names
 * that never change and whose *content* does; telling a browser they are
 * immutable is a year-long cache of a file the next deploy replaces.
 */
const HASHED = /-[A-Za-z0-9_-]{8,}\.[a-z0-9]+(\.map)?$/;

// A wildcard alone may come from a proxy. Prefer explicit encodings unless
// identity is forbidden. Prefer Brotli on ties. Each sibling must pass the
// same real-path containment check as the original file.
function compressedAsset(root: string, path: string, file: string, accept: string | undefined) {
  if (!accept) return;
  const quality: Partial<Record<'br' | 'gzip' | 'identity' | '*', number>> = {};
  for (const part of accept.split(',')) {
    const [token, ...params] = part.split(';');
    const encoding = token?.trim().toLowerCase();
    if (encoding !== 'br' && encoding !== 'gzip' && encoding !== 'identity' && encoding !== '*')
      continue;
    const q = params.find((p) => /^\s*q\s*=/i.test(p));
    const weight = q === undefined ? 1 : Number(q.split('=')[1]);
    if (weight >= 0 && weight <= 1) quality[encoding] = weight;
  }
  const identityAllowed = (quality.identity ?? quality['*']) !== 0;
  const fallback = identityAllowed ? 0 : (quality['*'] ?? 0);
  const weights = { br: quality.br ?? fallback, gzip: quality.gzip ?? fallback };
  const order = weights.gzip > weights.br ? (['gzip', 'br'] as const) : (['br', 'gzip'] as const);
  for (const encoding of order) {
    if (!weights[encoding] || weights[encoding] < (quality.identity ?? 0)) continue;
    const suffix = encoding === 'br' ? '.br' : '.gz';
    const variant = fileIn(root, path + suffix);
    if (variant === file + suffix) return { file: variant, encoding };
  }
  if (!identityAllowed) return null;
}

export interface StaticOptions {
  /** `apps/web/dist`. Nothing is served when it does not exist. */
  root: string;
  publicUrl?: string;
}

/**
 * Whether this instance's web pages should carry `noindex`. `OCMGR_NOINDEX`
 * decides when set; otherwise a hosted instance (`OCMGR_HOSTED=1`) is noindex
 * unless it serves the live demo (`OCMGR_DEMO_WORKSPACE`), whose sign-in page
 * is the one hosted page meant to be found.
 */
export function noindexFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.OCMGR_NOINDEX === '1') return true;
  if (env.OCMGR_NOINDEX === '0') return false;
  return env.OCMGR_HOSTED === '1' && !env.OCMGR_DEMO_WORKSPACE;
}

/**
 * Mount the SPA. Call it *after* every API route, so those match first and this
 * only sees what is left.
 */
export function mountWebUi(app: Hono<ApiEnv>, options: StaticOptions): void {
  /**
   * The root is canonicalised too, not just the candidate. Comparing a real
   * path against a lexical one fails for every root that is *reached* through a
   * symlink — `/tmp` and `/var` on macOS, an `/opt/ocmgr` somebody linked
   * to a data volume — and it fails closed, which is the kind of bug that ships
   * because the API still works and only the UI is missing.
   */
  const root = realpath(resolve(options.root));
  // The fallback is a file read too: apply the same symlink containment check
  // as direct asset requests, and keep its canonical path for cache decisions.
  const index = fileIn(root, '/index.html');
  if (index === undefined) return;
  const indexFile = index;

  app.get('*', async (c, next) => {
    const path = c.req.path;
    if (API_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`))) return next();

    const found = fileIn(root, path);
    // No file, and not a navigation: fall through to the JSON 404. An SPA route
    // is a page request; a `fetch('/v1x/thing')` that missed is not, and must
    // not be answered with a 200 and a document.
    if (found === undefined && !wantsHtml(c.req.header('accept'))) return next();
    const file = found ?? indexFile;

    const immutable = file !== indexFile && HASHED.test(file);
    const compressible = immutable && /\.(js|css|json)$/.test(file);
    const compressed = compressible
      ? compressedAsset(root, path, file, c.req.header('accept-encoding'))
      : undefined;
    if (compressed === null)
      return c.body(null, 406, {
        ...SECURITY_HEADERS,
        ...transportSecurityHeaders(options.publicUrl),
        vary: 'Accept-Encoding',
        'cache-control': 'no-store',
      });
    const headers = {
      ...SECURITY_HEADERS,
      ...(compressible ? { vary: 'Accept-Encoding' } : {}),
      ...(compressed ? { 'content-encoding': compressed.encoding } : {}),
      ...transportSecurityHeaders(options.publicUrl),
      'content-type': typeOf(file),
      // The bundle's filenames carry a content hash, so they are immutable;
      // `index.html` and anything else unhashed must not be, or a deploy is
      // invisible until every browser's cache expires.
      'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    };
    // Hono routes HEAD through GET and discards the body without cancelling it.
    // Keep the metadata, but do not open a stream that nobody will consume.
    if (c.req.method === 'HEAD') return c.body(null, 200, headers);
    return c.body(
      Readable.toWeb(createReadStream(compressed?.file ?? file)) as ReadableStream,
      200,
      headers,
    );
  });
}
