import { createHash } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';
import type { ApiEnv } from './principal.js';

export const PAGE_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  // Keep passkeys and user-initiated copy available on this origin.
  'permissions-policy': [
    'camera=()',
    'microphone=()',
    'geolocation=()',
    'display-capture=()',
    'payment=()',
    'usb=()',
    'serial=()',
    'hid=()',
    'clipboard-read=()',
    'clipboard-write=(self)',
    'publickey-credentials-get=(self)',
    'publickey-credentials-create=(self)',
  ].join(', '),
};

export function isHtmlDocument(response: Response): boolean {
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  return type === 'text/html' || type === 'application/xhtml+xml';
}

/** Cover standalone forms and library responses even when the SPA isn't installed. */
export function browserPagePolicy(): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    await next();
    const response = c.res;
    if (!isHtmlDocument(response)) {
      if (
        response.status >= 300 &&
        response.status < 400 &&
        response.headers.has('location') &&
        !response.headers.has('referrer-policy')
      )
        c.header('referrer-policy', 'no-referrer');
      return;
    }
    const authError = c.req.path === '/auth/error' || c.req.path === '/auth/error/';
    if (response.status >= 500 || authError) {
      // A dependency's HTML error may contain diagnostics. Keep the status and cookies.
      void response.body?.cancel().catch(() => {});
      const title = authError ? 'Sign-in could not be completed' : 'This page is unavailable';
      c.res = new Response(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head><body><main><h1>${title}</h1><p>Try again in a few minutes.</p><a href="/">Return home</a></main></body></html>`,
        {
          status: response.status,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        },
      );
      for (const name of ['content-length', 'content-encoding', 'etag', 'refresh'])
        c.header(name, undefined);
      c.header('cache-control', 'no-store');
    }
    for (const [name, value] of Object.entries(PAGE_HEADERS)) {
      const current = c.res.headers.get(name);
      // Same-origin POST forms rely on a non-null Origin for CSRF checks.
      if (name === 'referrer-policy' && current === 'same-origin') continue;
      if (current !== value) c.header(name, value);
    }
    // Preserve nonce, hash and form-action directives on SAML and consent pages.
    const policy = c.res.headers.get('content-security-policy');
    if (!policy)
      c.header(
        'content-security-policy',
        "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      );
    else if (!/(?:^|;)\s*frame-ancestors\s+'none'\s*(?:;|$)/i.test(policy))
      c.header('content-security-policy', "frame-ancestors 'none'", { append: true });
  };
}

/** Mark HTML after routing, including auth/error pages, without changing API or asset policy. */
export function noindexHtml(): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    await next();
    if (isHtmlDocument(c.res)) c.header('x-robots-tag', 'noindex, nofollow');
  };
}

/** Transport policy follows the configured public origin, including behind a proxy. */
export function transportSecurityHeaders(publicUrl?: string): Record<string, string> {
  return publicUrl && new URL(publicUrl).protocol === 'https:'
    ? { 'strict-transport-security': 'max-age=31536000; includeSubDomains' }
    : {};
}

export function transportSecurity(publicUrl: string): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(transportSecurityHeaders(publicUrl)))
      c.header(name, value);
  };
}

/** Escape text and double-quoted HTML attributes. */
export const html = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const pageCss = `
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         padding: 3rem 1.5rem; background: Canvas; color: CanvasText;
         font: 15px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { width: 100%; max-width: 30rem; }
  h1 { font-size: 1.25rem; line-height: 1.3; margin: 0 0 .75rem; }
  p { margin: 0 0 .75rem; }
  .lead { color: inherit; }
  .attribution, .provenance, .narrowed, .footnote, .refusal { opacity: .78; font-size: .875rem; }
  .refusal { opacity: 1; }
  dl.facts { margin: 1.25rem 0; display: grid; gap: .5rem; font-size: .875rem; }
  dl.facts dt { font-weight: 600; }
  dl.facts dd { margin: 0 0 .375rem; opacity: .85; }
  dl.facts code, dl.facts strong { opacity: 1; }
  code { font: 600 .8125rem ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-all; }
  ul.scopes { list-style: none; margin: 1.25rem 0 .625rem; padding: 0; display: grid; gap: .625rem; }
  ul.scopes li, label.optin { display: grid; gap: .2rem; padding: .625rem .75rem; border: 1px solid;
                 border-color: color-mix(in srgb, CanvasText 18%, transparent); border-radius: .5rem; }
  ul.scopes span, label.optin span { font-size: .8125rem; opacity: .8; }
  label.optin { grid-template-columns: auto 1fr; gap: .5rem; align-items: start; cursor: pointer; }
  label.optin input { margin-top: .2rem; }
  div.buttons { display: flex; gap: .5rem; margin: 1.25rem 0 .75rem; }
  button { font: inherit; padding: .5rem 1rem; border-radius: .5rem; cursor: pointer; }
  .primary { border: 1px solid CanvasText; background: CanvasText; color: Canvas; font-weight: 600; }
  .secondary { border: 1px solid color-mix(in srgb, CanvasText 30%, transparent);
               background: transparent; color: inherit; }
`;

// The standalone sign-in and consent forms also work without a web bundle.
export const BROWSER_PAGE_STYLE = `<style>${pageCss}</style>`;
export const BROWSER_PAGE_STYLE_POLICY = `style-src 'sha256-${createHash('sha256').update(pageCss).digest('base64')}'`;
