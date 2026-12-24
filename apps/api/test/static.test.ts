import * as fs from 'node:fs';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiEnv } from '../src/principal.js';
import { mountWebUi } from '../src/static.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, createReadStream: vi.fn(actual.createReadStream) };
});

const directories: string[] = [];
function directory() {
  const root = mkdtempSync(join(tmpdir(), 'ocmgr-static-test-'));
  directories.push(root);
  return root;
}
function appFor(root: string) {
  const app = new Hono<ApiEnv>();
  mountWebUi(app, { root });
  return app;
}
afterEach(() => {
  for (const root of directories.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('SPA fallback confinement', () => {
  it('negotiates immutable precompressed assets without changing their metadata', async () => {
    const root = directory();
    const body = 'export default 42;';
    const compressed = gzipSync(body);
    writeFileSync(join(root, 'index.html'), 'app');
    writeFileSync(join(root, 'bundle-abcdefgh.js'), body);
    writeFileSync(join(root, 'bundle-abcdefgh.js.gz'), compressed);
    const app = appFor(root);
    for (const [encoding, accepted] of [
      ['br, gzip, deflate', true],
      ['GZIP; q=0.5', true],
      ['gzip;q=0, *', false],
      ['br', false],
      ['', false],
    ] as const) {
      for (const method of ['GET', 'HEAD']) {
        const response = await app.request('/bundle-abcdefgh.js', {
          method,
          headers: { 'accept-encoding': encoding },
        });
        expect(response.headers.get('vary')).toBe('Accept-Encoding');
        expect(response.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
        expect(response.headers.get('cache-control')).toContain('immutable');
        expect(response.headers.get('content-encoding')).toBe(accepted ? 'gzip' : null);
        expect(Buffer.from(await response.arrayBuffer())).toEqual(
          method === 'HEAD' ? Buffer.alloc(0) : accepted ? compressed : Buffer.from(body),
        );
      }
    }
  });
  it('honours compression preferences and serves the original if neither encoding is accepted', async () => {
    const root = directory();
    const body = Buffer.from('export default 42;');
    const br = brotliCompressSync(body);
    const gzip = gzipSync(body);
    writeFileSync(join(root, 'index.html'), 'app');
    writeFileSync(join(root, 'bundle-abcdefgh.js'), body);
    writeFileSync(join(root, 'bundle-abcdefgh.js.gz'), gzip);
    writeFileSync(join(root, 'bundle-abcdefgh.js.br'), br);
    const app = appFor(root);
    for (const [accept, encoding, bytes] of [
      ['gzip, deflate, br', 'br', br],
      ['BR; q=0.8', 'br', br],
      ['gzip, br;q=0.4', 'gzip', gzip],
      ['br;q=0, gzip', 'gzip', gzip],
      ['br;q=0, gzip;q=0, *', null, body],
      ['br;q=0.5, identity', null, body],
      ['identity;q=0, br;q=0, *', 'gzip', gzip],
      ['*;q=0, identity', null, body],
    ] as const) {
      for (const method of ['GET', 'HEAD']) {
        const response = await app.request('/bundle-abcdefgh.js', {
          method,
          headers: { 'accept-encoding': accept },
        });
        expect(response.headers.get('vary')).toBe('Accept-Encoding');
        expect(response.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
        expect(response.headers.get('content-encoding')).toBe(encoding);
        expect(Buffer.from(await response.arrayBuffer())).toEqual(
          method === 'HEAD' ? Buffer.alloc(0) : bytes,
        );
      }
    }
  });
  it('rejects an unavailable encoding when the client forbids the original', async () => {
    const root = directory();
    writeFileSync(join(root, 'index.html'), 'app');
    writeFileSync(join(root, 'bundle-abcdefgh.js'), 'export default 42;');
    const app = appFor(root);
    for (const accept of ['br, identity;q=0', '*;q=0']) {
      for (const method of ['GET', 'HEAD']) {
        const response = await app.request('/bundle-abcdefgh.js', {
          method,
          headers: { 'accept-encoding': accept },
        });
        expect(response.status).toBe(406);
        expect(response.headers.get('vary')).toBe('Accept-Encoding');
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.text()).toBe('');
      }
    }
  });
  it('keeps the original when a compressed copy is absent or outside the root', async () => {
    const root = directory();
    const outside = directory();
    writeFileSync(join(root, 'index.html'), 'app');
    writeFileSync(join(root, 'style-abcdefgh.css'), 'body{}');
    writeFileSync(join(outside, 'other.gz'), 'outside');
    const app = appFor(root);
    for (const link of [false, true]) {
      if (link) {
        symlinkSync(join(outside, 'other.gz'), join(root, 'style-abcdefgh.css.gz'));
        symlinkSync(join(outside, 'other.gz'), join(root, 'style-abcdefgh.css.br'));
      }
      const res = await app.request('/style-abcdefgh.css', {
        headers: { 'accept-encoding': 'br, gzip' },
      });
      expect(res.headers.get('content-encoding')).toBeNull();
      expect(await res.text()).toBe('body{}');
    }
  });

  it('answers repeated asset and navigation HEAD requests without opening streams', async () => {
    const root = directory();
    const content = 'x'.repeat(1024 * 1024);
    writeFileSync(join(root, 'index.html'), '<title>app</title>');
    writeFileSync(join(root, 'bundle-abcdefgh.js'), content);
    const app = appFor(root);
    const openStream = vi.mocked(fs.createReadStream);
    openStream.mockClear();
    try {
      for (let n = 0; n < 5; n++) {
        for (const path of ['/bundle-abcdefgh.js', '/members/123']) {
          const response = await app.request(path, {
            method: 'HEAD',
            headers: { accept: 'text/html' },
          });
          expect(response.status).toBe(200);
          expect(response.headers.get('cache-control')).toBe(
            path.endsWith('.js') ? 'public, max-age=31536000, immutable' : 'no-cache',
          );
          expect(response.headers.get('content-type')).toBe(
            path.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8',
          );
          expect(response.headers.get('x-content-type-options')).toBe('nosniff');
          expect(await response.text()).toBe('');
        }
      }
      expect(openStream).not.toHaveBeenCalled();
      const get = await app.request('/bundle-abcdefgh.js');
      expect(await get.text()).toBe(content);
      expect(openStream).toHaveBeenCalledTimes(1);
    } finally {
      // Close any leaked streams when the assertion fails.
      for (const result of openStream.mock.results) {
        if (result.type === 'return') result.value.destroy();
      }
    }
  });

  it('does not serve an index symlink outside the build root', async () => {
    const root = directory();
    const outside = directory();
    writeFileSync(join(outside, 'secret.html'), 'outside-secret');
    symlinkSync(join(outside, 'secret.html'), join(root, 'index.html'));
    const app = appFor(root);
    for (const path of ['/', '/members/123', '/index.html']) {
      const response = await app.request(path, { headers: { accept: 'text/html' } });
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain('outside-secret');
    }
  });

  it('serves a contained index symlink as an uncached navigation', async () => {
    const root = directory();
    writeFileSync(join(root, 'page-abcdefgh.html'), '<title>app</title>');
    symlinkSync(join(root, 'page-abcdefgh.html'), join(root, 'index.html'));
    const response = await appFor(root).request('/members/123', {
      headers: { accept: 'text/html' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-cache');
    expect(await response.text()).toContain('<title>app</title>');
  });

  it.each(['*/*', 'application/json, */*', 'text/html;q=0, */*'])(
    'does not turn a fetch miss accepting %s into a successful page',
    async (accept) => {
      const root = directory();
      writeFileSync(join(root, 'index.html'), '<title>app</title>');
      const response = await appFor(root).request('/missing', { headers: { accept } });
      expect(response.status).toBe(404);
    },
  );
});

it.each(['https://datum.example', 'http://localhost:3000'])(
  'scopes app transport headers to %s',
  async (publicUrl) => {
    const root = directory();
    writeFileSync(join(root, 'index.html'), '<title>Datum</title>');
    const app = new Hono<ApiEnv>();
    mountWebUi(app, { root, publicUrl });
    const response = await app.request('/', { headers: { accept: 'text/html' } });
    expect(response.headers.get('strict-transport-security')).toBe(
      publicUrl.startsWith('https:') ? 'max-age=31536000; includeSubDomains' : null,
    );
    await response.text();
  },
);
