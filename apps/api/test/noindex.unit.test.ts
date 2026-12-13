import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OcmgrAuth } from '@ocmgr/auth';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { noindexHtml } from '../src/browser-page.js';
import type { ApiEnv } from '../src/principal.js';
import { noindexFromEnv, SECURITY_HEADERS } from '../src/static.js';

const directories: string[] = [];
function webRoot() {
  const root = mkdtempSync(join(tmpdir(), 'ocmgr-noindex-test-'));
  directories.push(root);
  for (const [name, body] of Object.entries({
    'index.html': '<title>app</title>',
    'error.html': '<title>error</title>',
    'bundle-abcdefgh.js': 'export {}',
    'style-abcdefgh.css': 'body {}',
    'favicon.svg': '<svg></svg>',
    'data.json': '{}',
  }))
    writeFileSync(join(root, name), body);
  return root;
}

afterEach(() => {
  for (const root of directories.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function fixture(noindex: boolean, root?: string) {
  vi.stubEnv('OCMGR_LINKS', 'off');
  const publicUrl = 'https://customer.example';
  const handler = vi.fn(async (request: Request) => {
    if (new URL(request.url).pathname === '/auth/error')
      return new Response('<title>Authentication error</title>', {
        status: 400,
        headers: { 'content-type': 'text/html', 'cache-control': 'no-store' },
      });
    return Response.json({ ok: true });
  });
  return createApp({
    db: {} as never,
    publicUrl,
    noindex,
    ...(root ? { webRoot: root } : {}),
    auth: { publicUrl, handler, api: { getSession: async () => null } } as unknown as OcmgrAuth,
  });
}

describe('HTML noindex policy', () => {
  it.each(['GET', 'HEAD'])('marks sign-in, SPA fallback and other HTML on %s', async (method) => {
    const app = fixture(true, webRoot());
    for (const path of [
      '/',
      '/sign-in',
      '/members/123',
      '/missing-page',
      '/index.html',
      '/error.html',
    ]) {
      const response = await app.request(path, {
        method,
        headers: { accept: 'text/html', host: 'demo.example', 'x-forwarded-host': 'demo.example' },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
      expect(response.headers.get('cache-control')).toBe('no-cache');
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
      expect(response.headers.get('permissions-policy')).toContain('camera=()');
      for (const [name, value] of Object.entries(SECURITY_HEADERS))
        expect(response.headers.get(name)).toBe(value);
      expect(response.headers.get('strict-transport-security')).toBe(
        'max-age=31536000; includeSubDomains',
      );
      expect(await response.text()).toBe(
        method === 'HEAD'
          ? ''
          : path === '/error.html'
            ? '<title>error</title>'
            : '<title>app</title>',
      );
    }
  });

  it.each([true, false])(
    'covers server-rendered auth/error HTML with SPA build=%s',
    async (withBuild) => {
      const app = fixture(true, withBuild ? webRoot() : undefined);
      for (const [path, init, status] of [
        ['/auth/error', {}, 400],
        ['/auth/sso/start?providerId=one', { headers: { 'sec-fetch-site': 'cross-site' } }, 200],
        ['/auth/sso/saml2/sp/acs/one', { method: 'POST', body: '' }, 400],
      ] as const) {
        const response = await app.request(path, init);
        expect(response.status).toBe(status);
        expect(response.headers.get('content-type')).toContain('text/html');
        expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
        expect(response.headers.get('content-security-policy')).not.toContain('unsafe-inline');
        expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
        expect(response.headers.get('cache-control')).toContain('no-store');
        expect(response.headers.get('strict-transport-security')).toBe(
          'max-age=31536000; includeSubDomains',
        );
        await response.text();
      }
    },
  );

  it('keeps the tracked-link crawler policy on both link and instance hosts', async () => {
    const app = fixture(true);
    vi.stubEnv('OCMGR_LINK_POOL_HOSTS', 'go.example');
    for (const url of ['https://go.example/missing', 'https://customer.example/l/missing']) {
      const response = await app.request(url);
      expect(response.status).toBe(404);
      expect(response.headers.get('x-robots-tag')).toBe('noindex');
    }

    vi.stubEnv('OCMGR_LINKS', 'on');
    vi.stubEnv('OCMGR_LINK_POOL_ROOT_URL', '');
    const landing = await app.request('https://go.example/');
    expect(landing.status).toBe(200);
    expect(landing.headers.get('content-type')).toContain('text/html');
    expect(landing.headers.get('x-robots-tag')).toBeNull();
  });

  it('leaves JSON errors, API responses and non-HTML assets alone', async () => {
    const app = fixture(true, webRoot());
    for (const path of ['/v1/missing', '/auth/get-session', '/openapi.json', '/missing']) {
      const response = await app.request(path);
      expect(response.status).toBeLessThan(500);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(response.headers.get('x-robots-tag')).toBeNull();
      await response.text();
    }
    for (const path of [
      '/bundle-abcdefgh.js',
      '/style-abcdefgh.css',
      '/favicon.svg',
      '/data.json',
    ]) {
      const response = await app.request(path, { headers: { accept: 'text/html' } });
      expect(response.status).toBe(200);
      expect(response.headers.get('x-robots-tag')).toBeNull();
      expect(response.headers.get('cache-control')).toBe(
        path.includes('-abcdefgh') ? 'public, max-age=31536000, immutable' : 'no-cache',
      );
      await response.text();
    }
  });

  it.each([
    {},
    { OCMGR_HOSTED: '1', OCMGR_DEMO_WORKSPACE: '00000000-0000-4000-8000-000000000000' },
    { OCMGR_HOSTED: '1', OCMGR_NOINDEX: '0' },
  ])('adds no header to demo/self-host/opt-out HTML for %j', async (env) => {
    const app = fixture(noindexFromEnv(env), webRoot());
    for (const path of ['/', '/sign-in', '/error.html', '/auth/error']) {
      const response = await app.request(path, { headers: { accept: 'text/html' } });
      expect(response.headers.get('x-robots-tag')).toBeNull();
      await response.text();
    }
  });

  it('marks HTML rendered by onError and XHTML while preserving unrelated headers', async () => {
    const app = new Hono<ApiEnv>();
    app.use('*', noindexHtml());
    app.onError((_error, c) => c.html('<title>Error</title>', 500));
    app.get('/error', () => {
      throw new Error('test');
    });
    app.get('/xhtml', (c) =>
      c.body('<html/>', 200, {
        'content-type': 'Application/XHTML+XML; charset=utf-8',
        'content-security-policy': "default-src 'none'",
        'cache-control': 'private, no-store',
        'set-cookie': 'state=opaque; HttpOnly; Secure',
      }),
    );
    const error = await app.request('/error');
    expect(error.status).toBe(500);
    expect(error.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    const response = await app.request('/xhtml');
    expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(response.headers.get('content-security-policy')).toBe("default-src 'none'");
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('set-cookie')).toBe('state=opaque; HttpOnly; Secure');
  });
});

it.each([
  [{}, false],
  [{ OCMGR_HOSTED: '0' }, false],
  [{ OCMGR_HOSTED: '1' }, true],
  [{ OCMGR_HOSTED: '1', OCMGR_DEMO_WORKSPACE: '' }, true],
  [{ OCMGR_HOSTED: '1', OCMGR_NOINDEX: '' }, true],
  [{ OCMGR_HOSTED: '1', OCMGR_DEMO_WORKSPACE: '00000000-0000-4000-8000-000000000000' }, false],
  [{ OCMGR_HOSTED: '1', OCMGR_NOINDEX: '0' }, false],
  [{ OCMGR_NOINDEX: '1' }, true],
  [
    {
      OCMGR_HOSTED: '1',
      OCMGR_DEMO_WORKSPACE: '00000000-0000-4000-8000-000000000000',
      OCMGR_NOINDEX: '1',
    },
    true,
  ],
])('decides noindex from %j: %s', (env, expected) => {
  expect(noindexFromEnv(env)).toBe(expected);
});
