import { schema } from '@ocmgr/db';
import { refreshWorkspaceLogo, workspaceLogoView } from '@ocmgr/engine';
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

/** A 1×1 PNG: decodable, so the server re-encodes it as a 256px WebP. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
/** The same picture past the 1 MB every other request body is held to. */
const LARGE = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]);

describe.skipIf(databaseUrl() === null)('workspace logos', () => {
  let h: AuthHarness;
  let app: ReturnType<typeof createApp>;
  let ours: string;
  let theirs: string;
  let owner: string[];
  let member: string[];
  let outsider: string[];

  beforeAll(async () => {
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
    await h?.close();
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

  it('looks behind the page load when a source is connected, and only for that workspace', async () => {
    await h.t.db.tenant(ours, (tx) =>
      tx.insert(schema.connections).values({
        kind: 'generic',
        name: 'Luma',
        status: 'active',
        config: { connector: 'luma' },
      }),
    );
    // The page does not wait for the source: this answer still has no logo.
    expect(await logoFor(owner)).toBeNull();
    await vi.waitFor(async () => {
      const { rows } = await h.t.superuser.query(
        `select workspace_id from workspace_logos where source = 'connection'`,
      );
      expect(rows).toEqual([{ workspace_id: ours }]);
    });
    const found = await refreshWorkspaceLogo(
      h.t.db,
      ours,
      {
        connectorFor: () =>
          ({
            name: 'luma',
            setup: { inputs: [] },
            configSchema: { parse: (value: unknown) => value },
            logo: async () => ({ url: 'https://pictures.example/a' }),
          }) as never,
        credentialsFor: (_connector, stored) => stored,
        fetch: (async () => new Response(new Uint8Array(PNG))) as typeof fetch,
      },
      { force: true },
    );
    expect(found).toMatchObject({ source: 'connection', foundFrom: 'luma' });
    expect(await logoFor(member)).toMatch(/\?v=/);
    expect(await logoFor(outsider)).toBeNull();
    await h.t.db.tenant(ours, (tx) =>
      tx
        .update(schema.connections)
        .set({ status: 'disconnected' })
        .where(eq(schema.connections.name, 'Luma')),
    );
    expect(await h.t.db.tenant(ours, workspaceLogoView)).toEqual({ source: null, foundFrom: null });
  });
});
