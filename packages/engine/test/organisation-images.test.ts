import * as dbModule from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { decodeAvatar } from '../src/avatar-image.js';
import { imageThumbnail } from '../src/image-thumbnail.js';
import {
  discoverLogoLinks,
  fetchOrganisationLogo,
  LOGO_HTML_CAP,
  type LogoSource,
  organisationImageJob,
  refreshOrganisationLogos,
} from '../src/organisation-images.js';
import * as teamState from '../src/team-state.js';
import { photoPng, publicLookup, truncatedPhoto } from './avatar-fixtures.js';

const source = { key: 'domain:acme.test', domain: 'acme.test', githubUrl: null };
describe('private logo discovery', () => {
  it.each(['<!--'.repeat(128 * 1024), `<!--${'x'.repeat(512 * 1024)}`, '<link '.repeat(87_000)])(
    'scans adversarial HTML within 100ms (%#)',
    (html) => {
      const start = performance.now();
      expect(discoverLogoLinks(html, 'https://acme.test/', 'acme.test')).toEqual([]);
      expect(performance.now() - start).toBeLessThan(100);
    },
  );
  it('stops at the head boundary or 64 KiB, skips comments and raw text, and handles quoted >', () => {
    const icon = '<link rel="icon" href="/real.png" title="a > b">';
    expect(
      discoverLogoLinks(
        `<head><!-- <link rel=icon href=/comment> --><script>'<link rel=icon href=/script>'</script>${icon}</head><link rel=icon href=/body>`,
        'https://acme.test/',
        'acme.test',
      ),
    ).toEqual(['https://acme.test/real.png']);
    expect(
      discoverLogoLinks('x'.repeat(LOGO_HTML_CAP) + icon, 'https://acme.test/', 'acme.test'),
    ).toEqual([]);
    expect(
      discoverLogoLinks(`<!-- unterminated ${icon}`, 'https://acme.test/', 'acme.test'),
    ).toEqual([]);
  });
  it.each(["O'Reilly", 'a"b', "a='b", 'a="b'])(
    'does not open a quote inside the unquoted attribute value %s',
    (value) => {
      expect(
        discoverLogoLinks(
          `<head><meta content=${value}><link rel=icon href=/real.png></head>`,
          'https://acme.test/',
          'acme.test',
        ),
      ).toEqual(['https://acme.test/real.png']);
    },
  );
  it.each(['xn--.com', 'a.test/path', 'a.test:443', 'user@a.test', 'a.test?x'])(
    'skips an invalid domain %s',
    async (domain) => {
      const fetch = vi.fn();
      expect(
        await fetchOrganisationLogo({ ...source, domain }, { fetch, lookup: publicLookup }),
      ).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it.each(['dns', 'pacer', 'fetch', 'body'])(
    'bounds the entire organisation, including stalled %s',
    async (stage) => {
      const never = () => new Promise<never>(() => {});
      const fetch = vi.fn(
        stage === 'fetch' ? never : async () => new Response(new ReadableStream({ pull: never })),
      );
      const start = performance.now();
      expect(
        await fetchOrganisationLogo(source, {
          organisationTimeoutMs: 25,
          lookup: stage === 'dns' ? never : publicLookup,
          beforeFetch: stage === 'pacer' ? never : async () => {},
          fetch,
        }),
      ).toBeNull();
      expect(performance.now() - start).toBeLessThan(250);
      expect(fetch.mock.calls.length).toBeLessThanOrEqual(1);
    },
  );
  it('shares one deadline across link candidates and redirects', async () => {
    const calls: string[] = [];
    await fetchOrganisationLogo(source, {
      organisationTimeoutMs: 40,
      lookup: publicLookup,
      fetch: async (url) => {
        calls.push(url);
        if (url.endsWith('/'))
          return new Response(
            Array.from({ length: 12 }, (_, i) => `<link rel=icon href=/icon${i}>`).join(''),
          );
        await new Promise((resolve) => setTimeout(resolve, 15));
        return new Response(null, { status: 302, headers: { location: '/redirect' } });
      },
    });
    expect(calls.length).toBeLessThanOrEqual(4);
  });
  it('reads a usable prefix of a larger document', async () => {
    const png = await photoPng();
    const logo = await fetchOrganisationLogo(source, {
      lookup: publicLookup,
      fetch: async (url) =>
        url.endsWith('/')
          ? new Response(`<head><link rel=icon href=/icon.png></head>${'x'.repeat(512 * 1024)}`)
          : new Response(new Uint8Array(png)),
    });
    expect(logo?.url).toBe('https://acme.test/icon.png');
  });
  it('resolves relative links and prefers apple icons, then the largest declared size', () => {
    expect(
      discoverLogoLinks(
        `<link rel="icon" sizes="512x512" href="/big.png"><link rel='apple-touch-icon' href='apple.png'><link rel="icon" sizes="32x32" href="../small.png">`,
        'https://acme.test/about/',
        'acme.test',
      ),
    ).toEqual([
      'https://acme.test/about/apple.png',
      'https://acme.test/big.png',
      'https://acme.test/small.png',
    ]);
  });
  it('uses the favicon fallback and never contacts a third-party logo service, even through redirects', async () => {
    const image = await photoPng();
    const calls: string[] = [];
    const logo = await fetchOrganisationLogo(source, {
      lookup: publicLookup,
      fetch: async (url) => {
        calls.push(url);
        if (url.endsWith('favicon.ico')) return new Response(new Uint8Array(image));
        if (url.endsWith('/redirect'))
          return new Response(null, {
            status: 302,
            headers: { location: 'https://logo.clearbit.com/acme.test' },
          });
        return new Response(
          '<link rel="icon" href="https://www.google.com/s2/favicons?domain=acme.test"><link rel="icon" href="https://icons.duckduckgo.com/ip3/acme.test.ico"><link rel="icon" href="/redirect">',
        );
      },
    });
    expect(logo?.url).toBe('https://acme.test/favicon.ico');
    expect(calls).toEqual([
      'https://acme.test/',
      'https://acme.test/redirect',
      'https://acme.test/favicon.ico',
    ]);
  });
  it('caps HTML and image bodies and refuses private DNS on every hop', async () => {
    const calls: string[] = [];
    const logo = await fetchOrganisationLogo(source, {
      lookup: publicLookup,
      fetch: async (url) => {
        calls.push(url);
        return new Response('oversized', {
          headers: {
            'content-length': String(url.endsWith('/') ? LOGO_HTML_CAP + 1 : 2 * 1024 * 1024 + 1),
          },
        });
      },
    });
    expect(logo).toBeNull();
    expect(calls).toHaveLength(2);
    const fetch = vi.fn();
    expect(
      await fetchOrganisationLogo(source, { lookup: async () => ['127.0.0.1'], fetch }),
    ).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    const redirect = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://private.acme.test/a.png' },
        }),
    );
    await fetchOrganisationLogo(source, {
      lookup: async (host) => [host.startsWith('private') ? '127.0.0.1' : '93.184.216.34'],
      fetch: redirect,
    });
    expect(redirect).toHaveBeenCalledTimes(2); // home and fallback only
  });
  it('tries the already fetched GitHub avatar before the domain', async () => {
    const fetch = vi.fn(async () => new Response(new Uint8Array(await photoPng())));
    const logo = await fetchOrganisationLogo(
      { ...source, githubUrl: 'https://avatars.githubusercontent.com/u/1?v=4' },
      { fetch, lookup: publicLookup },
    );
    expect(logo?.url).toContain('avatars.githubusercontent.com');
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe('bounded thumbnail encoding', () => {
  it.each(['jpeg', 'png'] as const)(
    'keeps a hash and thumbnail for a truncated %s',
    async (format) => {
      const bytes = await truncatedPhoto(format);
      expect(await decodeAvatar(bytes)).not.toBeNull();
      expect(await imageThumbnail(bytes)).not.toBeNull();
    },
  );
  it('writes 96x96 WebP without source metadata', async () => {
    const input = await sharp(await photoPng())
      .withMetadata()
      .jpeg()
      .toBuffer();
    const image = await imageThumbnail(input);
    expect(image).not.toBeNull();
    if (!image) throw new Error('missing thumbnail');
    const meta = await sharp(image).metadata();
    expect(meta).toMatchObject({ format: 'webp', width: 96, height: 96 });
    expect(meta.exif).toBeUndefined();
    expect(image.length).toBeLessThan(32769);
  });
  it('refuses every SVG, including self-contained and resource-bearing SVG', async () => {
    const svg = (extra = '', width = 96) =>
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="96"><rect width="96" height="96" fill="red"/>${extra}</svg>`,
      );
    expect(await imageThumbnail(svg())).toBeNull();
    expect(await decodeAvatar(svg())).toBeNull();
    expect(await imageThumbnail(svg('', 100000))).toBeNull();
    expect(await imageThumbnail(svg('<image href="https://private.acme.test/x"/>'))).toBeNull();
    expect(await imageThumbnail(svg('<style>@import "https://example.com/x"</style>'))).toBeNull();
    expect(
      await imageThumbnail(
        Buffer.from('<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg>&x;</svg>'),
      ),
    ).toBeNull();
    expect(await imageThumbnail(Buffer.from(svg().toString(), 'utf16le'))).toBeNull();
  });
  it.each([1, 4, 8, 24, 32])('decodes a bounded %i-bit ICO bitmap', async (depth) => {
    const w = 2,
      h = 2,
      palette = depth <= 8 ? 1 << depth : 0;
    const stride = Math.ceil((w * depth) / 32) * 4;
    const data = Buffer.alloc(40 + palette * 4 + stride * h + 4 * h);
    data.writeUInt32LE(40);
    data.writeInt32LE(w, 4);
    data.writeInt32LE(h * 2, 8);
    data.writeUInt16LE(1, 12);
    data.writeUInt16LE(depth, 14);
    if (palette) data[42] = 255;
    else
      for (let y = 0; y < h; y++)
        for (let x = 0; x < w; x++) {
          const at = 40 + y * stride + (x * depth) / 8;
          data[at + 2] = 255;
          if (depth === 32) data[at + 3] = 255;
        }
    const header = Buffer.alloc(22);
    header.writeUInt16LE(1, 2);
    header.writeUInt16LE(1, 4);
    header[6] = w;
    header[7] = h;
    header.writeUInt32LE(data.length, 14);
    header.writeUInt32LE(22, 18);
    const image = await imageThumbnail(Buffer.concat([header, data]));
    if (!image) throw new Error('ICO decoding failed');
    const pixel = await sharp(image).removeAlpha().raw().toBuffer();
    expect(pixel[0]).toBeGreaterThan(200);
    expect(pixel[1]).toBeLessThan(30);
  });
  it('decodes ICO PNG entries and rejects invalid offsets', async () => {
    const png = await photoPng(1, 96);
    const header = Buffer.alloc(22);
    header.writeUInt16LE(1, 2);
    header.writeUInt16LE(1, 4);
    header[6] = 96;
    header[7] = 96;
    header.writeUInt32LE(png.length, 14);
    header.writeUInt32LE(22, 18);
    expect(await imageThumbnail(Buffer.concat([header, png]))).not.toBeNull();
    expect(await decodeAvatar(Buffer.concat([header, png]))).not.toBeNull();
    header.writeUInt32LE(0xffffffff, 18);
    expect(await imageThumbnail(Buffer.concat([header, png]))).toBeNull();
  });
});

describe('logo sweep failure isolation and budgets', () => {
  it.each([0, 1, 200, 202])(
    'reports %i due in a dry run without fetching or locking',
    async (due) => {
      const execute = vi.fn().mockResolvedValue({ rows: [{ due }] });
      const tenant = vi.fn(async (_id: string, work: (tx: unknown) => unknown) =>
        work({ execute }),
      );
      const db = { tenant } as unknown as dbModule.TenantDb;
      const fetch = vi.fn();
      const lock = vi.spyOn(dbModule, 'lockWorkspace');
      const settings = vi
        .spyOn(teamState, 'getWorkspaceSettings')
        .mockResolvedValue(teamState.DEFAULT_WORKSPACE_SETTINGS);
      try {
        expect(await refreshOrganisationLogos(db, 'workspace', { dryRun: true, fetch })).toEqual({
          due,
          wouldProcessThisRun: Math.min(due, 200),
          dryRun: true,
          fetched: 0,
          stored: 0,
        });
        expect(tenant).toHaveBeenCalledTimes(1);
        expect(execute).toHaveBeenCalledTimes(1);
        expect(fetch).not.toHaveBeenCalled();
        expect(lock).not.toHaveBeenCalled();
      } finally {
        settings.mockRestore();
        lock.mockRestore();
      }
    },
  );
  it('continues with later workspaces and fails the job at the end', async () => {
    const failure = new Error('unreachable workspace');
    const tenant = vi.fn(async (id: string) => {
      if (id === 'bad') throw failure;
      return [];
    });
    const db = {
      tenant,
      sweeper: async () => [{ id: 'bad' }, { id: 'good' }],
    } as unknown as dbModule.TenantDb;
    const log = vi.fn();
    await expect(organisationImageJob(db).run({}, { log } as unknown as JobContext)).rejects.toBe(
      failure,
    );
    expect(tenant.mock.calls.map(([id]) => id)).toContain('good');
    expect(log).toHaveBeenCalledWith('images: workspace logo refresh failed', {
      workspaceId: 'bad',
    });
  });
  it.each(['store failure', 'workspace deadline', 'withdrawn source'] as const)(
    'leaves attempted rows paced and continues or defers after %s',
    async (scenario) => {
      const sources: LogoSource[] = [
        source,
        { ...source, key: 'domain:next.test', domain: 'next.test' },
      ];
      const attempted: string[] = [],
        stored: string[] = [];
      const failure = new Error('write failed');
      let withdrawn = false;
      const requestedHosts: string[] = [];
      const dialect = new PgDialect();
      let clock = 0;
      const tx = {
        execute: async (query: SQL) => {
          const compiled = dialect.sqlToQuery(query);
          if (compiled.sql.includes('for key share')) return { rows: [{ exists: 1 }] };
          if (compiled.sql.includes('with s as')) {
            const only = sources.find((s) => compiled.params.includes(s.key));
            return { rows: only ? (withdrawn && only.key === source.key ? [] : [only]) : sources };
          }
          if (compiled.sql.includes('insert into entity_images')) {
            attempted.push(compiled.params[0] as string);
            return { rows: [{ id: 'claim' }] };
          }
          if (compiled.sql.includes('update entity_images set image')) {
            const key = sources.find((s) => compiled.params.includes(s.key))?.key ?? '';
            if (key === source.key && scenario === 'store failure') throw failure;
            stored.push(key);
            return { rows: [{ id: 'stored' }] };
          }
          return { rows: [] };
        },
      };
      const db = {
        tenant: async (_id: string, work: (tx: unknown) => unknown) => work(tx),
      } as unknown as dbModule.TenantDb;
      const lock = vi.spyOn(dbModule, 'lockWorkspace').mockResolvedValue(undefined);
      const settings = vi
        .spyOn(teamState, 'getWorkspaceSettings')
        .mockResolvedValue(teamState.DEFAULT_WORKSPACE_SETTINGS);
      const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
      const png = await photoPng();
      const log = vi.fn();
      try {
        const run = refreshOrganisationLogos(db, 'workspace', {
          log,
          lookup: publicLookup,
          beforeFetch: async () => {
            if (scenario === 'withdrawn source') withdrawn = true;
          },
          workspaceBudgetMs: 1000,
          fetch: async (input) => {
            requestedHosts.push(new URL(String(input)).hostname);
            if (scenario === 'workspace deadline') clock = 1001;
            return new Response(new Uint8Array(png));
          },
        });
        if (scenario === 'store failure') {
          await expect(run).rejects.toBe(failure);
          expect(attempted).toEqual(sources.map((s) => s.key));
          expect(stored).toEqual(['domain:next.test']);
          expect(log).toHaveBeenCalledWith('images: organisation logo failed', {
            workspaceId: 'workspace',
          });
        } else if (scenario === 'withdrawn source') {
          await expect(run).resolves.toMatchObject({ fetched: 2, stored: 1 });
          expect(requestedHosts.length).toBeGreaterThan(0);
          expect(requestedHosts.every((host) => host === 'next.test')).toBe(true);
        } else {
          await expect(run).resolves.toMatchObject({ fetched: 1, due: 2 });
          expect(attempted).toEqual([source.key]);
        }
      } finally {
        now.mockRestore();
        settings.mockRestore();
        lock.mockRestore();
      }
    },
  );
});

it.each([1, 2, 3, 4, 5, 6, 7, 8])(
  'preserves thumbnail orientation %i while reusing pixels',
  async (orientation) => {
    const input = await sharp(await photoPng())
      .withMetadata({ orientation })
      .png()
      .toBuffer();
    const expected = await sharp(input)
      .rotate()
      .resize(96, 96, { fit: 'cover' })
      .webp({ quality: 70, effort: 4 })
      .toBuffer();
    const actual = await imageThumbnail(input);
    if (!actual) throw new Error('missing thumbnail');
    const referencePixels = await sharp(expected).raw().toBuffer();
    const pixels = await sharp(actual).raw().toBuffer();
    expect(pixels.length).toBe(referencePixels.length);
    // Resizing decoded pixels can round differently from the compressed-source pipeline.
    const error = pixels.reduce(
      (total, value, index) => total + Math.abs(value - (referencePixels[index] ?? 0)),
      0,
    );
    expect(error / pixels.length).toBeLessThan(1);
  },
);
