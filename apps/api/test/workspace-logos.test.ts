import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { schema } from '@ocmgr/db';
import { setCredentials, workspaceLogoView } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  type AuthHarness,
  authHarness,
  databaseUrl,
  jar,
  PUBLIC_URL,
} from '../../../packages/auth/test/harness.js';
import { emailSignIn } from '../../../packages/auth/test/two-factor-helpers.js';
import { createApp } from '../src/app.js';
import { RateLimiter } from '../src/rate-limit.js';
import { withLogos } from '../src/workspace-logos.js';

/** A 1×1 PNG: decodable, so the server re-encodes it as a 256px WebP. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
/** The same picture past the 1 MB every other request body is held to. */
const LARGE = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]);

/** A Discourse forum with a small logo, which can hold its answers back. */
async function startForum() {
  let asked = 0;
  let open = 0;
  let peak = 0;
  let gate = Promise.resolve();
  const server = createServer(async (_request, response) => {
    asked++;
    open++;
    peak = Math.max(peak, open);
    await gate;
    open--;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ logo_small_url: 'https://pictures.example/a.png' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    asked: () => asked,
    open: () => open,
    peak: () => peak,
    hold() {
      let release = () => {};
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe.skipIf(databaseUrl() === null)('workspace logos', () => {
  let h: AuthHarness;
  let app: ReturnType<typeof createApp>;
  let ours: string;
  let theirs: string;
  let owner: string[];
  let member: string[];
  let outsider: string[];
  let forum: Awaited<ReturnType<typeof startForum>>;

  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `logos:${randomBytes(32).toString('base64')}`);
    vi.stubEnv('OCMGR_EGRESS_PRIVATE', 'allow');
    forum = await startForum();
    h = await authHarness();
    ours = await h.workspace('Ours');
    theirs = await h.workspace('Theirs');
    app = createApp({
      db: h.t.db,
      auth: h.auth,
      publicUrl: PUBLIC_URL,
      limiter: new RateLimiter({ limit: 1000, intervalSeconds: 60 }),
      photos: {
        fetch: (async (input: string | URL | Request) => {
          const url = String(input instanceof Request ? input.url : input);
          return url.includes('pictures.example')
            ? new Response(new Uint8Array(PNG))
            : new Response(null, { status: 404 });
        }) as typeof fetch,
      },
    });
    const person = async (email: string, workspace: string, role: 'owner' | 'member') => {
      await emailSignIn(h, email);
      await h.joinWorkspace(email, workspace, role);
      return jar([], (await emailSignIn(h, email)).cookies);
    };
    owner = await person('owner@example.test', ours, 'owner');
    member = await person('member@example.test', ours, 'member');
    outsider = await person('outsider@example.test', theirs, 'owner');
  });
  afterAll(async () => {
    await forum?.close();
    await h?.close();
    vi.unstubAllEnvs();
  });

  const request = (path: string, cookies: string[], body?: unknown) =>
    app.request(`${PUBLIC_URL}${path}`, {
      method: body === undefined ? 'GET' : 'PATCH',
      headers: {
        cookie: cookies.join('; '),
        origin: PUBLIC_URL,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const logoFor = async (cookies: string[]) => {
    const body = (await (await request('/auth/context', cookies)).json()) as {
      workspaces: { id: string; logo: string | null }[];
    };
    return body.workspaces[0]?.logo;
  };

  it('has no logo and no picture to serve at first', async () => {
    expect(await logoFor(owner)).toBeNull();
    expect((await request(`/auth/workspace-logo/${ours}`, owner)).status).toBe(404);
  });

  it('takes an upload over the ordinary body limit from an owner, and serves it to the workspace only', async () => {
    const saved = await request('/v1/settings', owner, { logo: LARGE.toString('base64') });
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(await saved.json()).toMatchObject({ logo: { source: 'upload', foundFrom: null } });

    const address = await logoFor(member);
    expect(address).toMatch(new RegExp(`^/auth/workspace-logo/${ours}\\?v=[0-9a-f]{16}$`));
    const served = await request(address as string, member);
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('image/webp');
    expect(served.headers.get('cache-control')).toMatch(/private/);
    const bytes = Buffer.from(await served.arrayBuffer());
    expect(bytes.subarray(8, 12).toString()).toBe('WEBP');
    expect(bytes.length).toBeLessThanOrEqual(65536);

    expect((await request(address as string, outsider)).status).toBe(404);
    expect((await request(address as string, [])).status).toBe(401);
    expect((await request('/auth/workspace-logo/not-an-id', owner)).status).toBe(404);
  });

  it('refuses a member, and a file that is not an image', async () => {
    const image = PNG.toString('base64');
    expect((await request('/v1/settings', member, { logo: image })).status).toBe(403);
    const before = await logoFor(owner);
    const refused = await request('/v1/settings', owner, {
      logo: Buffer.from('hello').toString('base64'),
    });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: { message: expect.stringContaining('not an image Datum can read') },
    });
    expect(
      (await request('/v1/settings', owner, { logo: 'data:image/png;base64,AA' })).status,
    ).toBe(400);
    expect(await logoFor(owner)).toBe(before);
  });

  it('keeps the other settings when only the logo changes', async () => {
    await request('/v1/settings', owner, { reply_sla_hours: 7 });
    const removed = await request('/v1/settings', owner, { logo: null });
    expect(await removed.json()).toMatchObject({
      logo: { source: null, foundFrom: null },
      replySlaHours: 7,
    });
    expect(await logoFor(owner)).toBeNull();
  });

  const connect = (workspace: string, name: string, values: Record<string, unknown> = {}) =>
    h.t.db.tenant(workspace, async (tx) => {
      const [row] = await tx
        .insert(schema.connections)
        .values({
          kind: 'discourse',
          name,
          status: 'active',
          config: { baseUrl: forum.url },
          ...values,
        })
        .returning({ id: schema.connections.id });
      if (!row) throw new Error('no connection');
      await setCredentials(tx, row.id, { apiKey: 'key', apiUsername: 'system' });
    });

  it('finds a logo behind the page load when a source is connected, and only for that workspace', async () => {
    await connect(ours, 'Forum');
    // The page does not wait for the source: this answer still has no logo.
    expect(await logoFor(owner)).toBeNull();
    await vi.waitFor(async () => expect(await logoFor(member)).toMatch(/\?v=/), { timeout: 5000 });
    expect(forum.asked()).toBe(1);
    expect(await h.t.db.tenant(ours, workspaceLogoView)).toEqual({
      source: 'connection',
      foundFrom: 'discourse',
    });
    expect((await request((await logoFor(member)) as string, member)).status).toBe(200);
    expect(await logoFor(outsider)).toBeNull();
    await h.t.db.tenant(ours, (tx) =>
      tx
        .update(schema.connections)
        .set({ status: 'disconnected' })
        .where(eq(schema.connections.name, 'Forum')),
    );
    expect(await logoFor(owner)).toBeNull();
  });

  it('runs two lookups at once at most, and answers again without asking about closed workspaces', async () => {
    const email = 'many@example.test';
    await emailSignIn(h, email);
    const spaces: string[] = [];
    for (let n = 0; n < 5; n++) {
      const id = await h.workspace(`Many ${n}`);
      await h.joinWorkspace(email, id, 'owner');
      await connect(id, 'Forum');
      spaces.push(id);
    }
    const cookies = jar([], (await emailSignIn(h, email)).cookies);
    const release = forum.hold();
    expect((await request('/auth/context', cookies)).status).toBe(200);
    await vi.waitFor(() => expect(forum.open()).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(forum.open()).toBe(2);
    release();
    const logos = async () =>
      (
        (await (await request('/auth/context', cookies)).json()) as {
          workspaces: { logo: string | null }[];
        }
      ).workspaces.filter((w) => w.logo !== null).length;
    await vi.waitFor(async () => expect(await logos()).toBe(5), { timeout: 10_000 });
    expect(forum.peak()).toBe(2);
    // Once the last lookup has ended, only the open workspace is read again.
    await vi.waitFor(async () => {
      const read = vi.spyOn(h.t.db, 'tenant');
      const shown = await logos();
      const reads = new Set(read.mock.calls.map(([id]) => id));
      read.mockRestore();
      expect(shown).toBe(5);
      expect(spaces.filter((id) => reads.has(id)).length).toBeLessThanOrEqual(1);
    });
  });

  it('answers with initials when a logo cannot be read', async () => {
    const failing = vi.spyOn(h.t.db, 'tenant').mockImplementationOnce(() => {
      throw new Error('no connection to spare');
    });
    const memberships = [{ workspaceId: ours, name: 'Ours', slug: 'ours', role: 'owner' as const }];
    expect(await withLogos(h.t.db, memberships, ours, undefined)).toMatchObject([{ logo: null }]);
    failing.mockRestore();
  });

  it('serves the picture only after the second factor a workspace asks for', async () => {
    await request('/v1/settings', owner, { logo: PNG.toString('base64') });
    const address = (await logoFor(member)) as string;
    const require = (requireTwoFactor: boolean) =>
      h.t.db.tenant(ours, (tx) => tx.update(schema.workspaceSettings).set({ requireTwoFactor }));
    await require(true);
    expect((await request(address, member)).status).toBe(404);
    await require(false);
    expect((await request(address, member)).status).toBe(200);
  });

  it('is under the same request limit as the page itself', async () => {
    const response = await request(`/auth/workspace-logo/${ours}`, owner);
    expect(response.headers.get('x-ratelimit-limit')).toBe('1000');
  });
});
