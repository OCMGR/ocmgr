import { setFoundUserPhoto, setUserPhoto, userPhotoState } from '@ocmgr/auth';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
import {
  gravatarUrl,
  lookUpPhoto,
  lookUpPhotoOnce,
  signInPhotoOrigin,
} from '../src/user-photos.js';

/** A 1×1 PNG: decodable, so the server re-encodes it as a 256px WebP. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

describe('signInPhotoOrigin', () => {
  it('follows only https avatar hosts', () => {
    expect(signInPhotoOrigin('https://avatars.githubusercontent.com/u/1?v=4')).toBe('github');
    expect(signInPhotoOrigin('https://avatars.slack-edge.com/2026/a_512.png')).toBe('slack');
    expect(signInPhotoOrigin('https://lh3.googleusercontent.com/a/x')).toBe('google');
    expect(signInPhotoOrigin('https://raw.githubusercontent.com/example/image')).toBeNull();
    expect(signInPhotoOrigin('http://avatars.githubusercontent.com/u/1')).toBeNull();
    expect(signInPhotoOrigin('https://githubusercontent.com.evil.test/u/1')).toBeNull();
    expect(signInPhotoOrigin('https://169.254.169.254/latest')).toBeNull();
    expect(signInPhotoOrigin('not a url')).toBeNull();
  });

  it('hashes the trimmed, lower-cased address for Gravatar and asks for no placeholder', () => {
    expect(gravatarUrl(' Ada@Example.test ')).toBe(gravatarUrl('ada@example.test'));
    expect(gravatarUrl('ada@example.test')).toMatch(
      /^https:\/\/www\.gravatar\.com\/avatar\/[0-9a-f]{64}\?s=256&d=404$/,
    );
  });
});

describe.skipIf(databaseUrl() === null)('signed-in photos', () => {
  let h: AuthHarness;
  let app: ReturnType<typeof createApp>;
  let workspaceId: string;
  const fetched: string[] = [];
  /** GitHub has a photo; Gravatar has none for anybody. */
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    fetched.push(url);
    return url.includes('githubusercontent.com')
      ? new Response(PNG, { headers: { 'content-type': 'image/png' } })
      : new Response(null, { status: 404 });
  }) as typeof fetch;

  beforeAll(async () => {
    h = await authHarness();
    workspaceId = await h.workspace('Photos');
    app = createApp({
      db: h.t.db,
      auth: h.auth,
      publicUrl: PUBLIC_URL,
      limiter: new RateLimiter({ limit: 1000, intervalSeconds: 60 }),
      photos: { fetch: fakeFetch },
    });
  });
  afterAll(async () => {
    await h?.close();
  });

  const request = (
    path: string,
    cookies: string[],
    init: {
      method?: string;
      body?: Buffer;
      type?: string;
      origin?: string;
      headers?: Record<string, string>;
    } = {},
  ) =>
    app.request(`${PUBLIC_URL}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        cookie: cookies.join('; '),
        origin: init.origin ?? PUBLIC_URL,
        ...init.headers,
        ...(init.type ? { 'content-type': init.type } : {}),
      },
      ...(init.body ? { body: init.body } : {}),
    });
  async function person(email: string, workspace = workspaceId) {
    await emailSignIn(h, email);
    const userId = await h.joinWorkspace(email, workspace);
    return { userId, cookies: jar([], (await emailSignIn(h, email)).cookies) };
  }
  const context = async (cookies: string[]) => {
    const body = (await (await request('/auth/context', cookies)).json()) as {
      user: { image: string | null; imageSource: string | null };
    };
    return { image: body.user.image, imageSource: body.user.imageSource };
  };

  it('uploads, serves to teammates only, switches to initials and finds the sign-in photo again', async () => {
    const ada = await person('ada@example.test');
    const ben = await person('ben@example.test');
    const stranger = await person('cy@example.test', await h.workspace('Elsewhere'));
    await h.auth.db
      .update(schema.authUser)
      .set({ image: 'https://avatars.githubusercontent.com/u/1?v=4' })
      .where(eq(schema.authUser.id, ada.userId));

    const uploaded = await request('/auth/avatar', ada.cookies, {
      method: 'POST',
      body: PNG,
      type: 'image/png',
    });
    expect(uploaded.status).toBe(200);
    const state = (await uploaded.json()) as { image: string; imageSource: string };
    expect(state.imageSource).toBe('upload');
    expect(state.image).toMatch(new RegExp(`^/auth/avatar/${ada.userId}\\?v=[0-9a-f]{16}$`));
    expect(await context(ada.cookies)).toEqual(state);

    const served = await request(state.image, ben.cookies);
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('image/webp');
    expect(served.headers.get('cache-control')).toBe('private, no-cache');
    const bytes = Buffer.from(await served.arrayBuffer());
    expect(bytes.toString('ascii', 8, 12)).toBe('WEBP');
    expect((await request(state.image, stranger.cookies)).status).toBe(404);
    expect((await request(state.image, [])).status).toBe(401);

    const initials = await request('/auth/avatar/initials', ada.cookies, { method: 'POST' });
    expect(await initials.json()).toEqual({ image: null, imageSource: 'initials' });
    expect((await request(state.image, ben.cookies)).status).toBe(404);

    const found = await request('/auth/avatar', ada.cookies, { method: 'DELETE' });
    expect(await found.json()).toMatchObject({ imageSource: 'github' });
    expect(fetched).toContain('https://avatars.githubusercontent.com/u/1?v=4');
  });

  it('revalidates teammate access before returning cached bytes or a 304', async () => {
    const shared = await h.workspace('Photo access');
    const owner = await person('photo-owner@example.test', shared);
    const reader = await person('photo-reader@example.test', shared);
    await setUserPhoto(h.auth, owner.userId, { source: 'upload', image: PNG });
    const path = `/auth/avatar/${owner.userId}`;
    const response = await request(path, reader.cookies);
    expect(response.status).toBe(200);
    const conditional = { headers: { 'if-none-match': response.headers.get('etag') ?? '' } };
    expect((await request(path, reader.cookies, conditional)).status).toBe(304);
    await h.t.db.tenant(shared, (tx) =>
      tx
        .insert(schema.workspaceSettings)
        .values({ requireTwoFactor: true })
        .onConflictDoUpdate({
          target: schema.workspaceSettings.workspaceId,
          set: { requireTwoFactor: true },
        }),
    );
    expect((await request(path, reader.cookies, conditional)).status).toBe(404);
    expect((await request(path, owner.cookies, conditional)).status).toBe(304);
    await h.t.db.tenant(shared, (tx) =>
      tx.update(schema.workspaceSettings).set({ requireTwoFactor: false }),
    );
    await h.auth.db
      .update(schema.authMember)
      .set({ role: 'viewer' })
      .where(eq(schema.authMember.userId, reader.userId));
    expect((await request(path, reader.cookies, conditional)).status).toBe(404);
  });

  it('rejects profile writes prepared for a different signed-in account', async () => {
    const user = await person('photo-binding@example.test');
    const headers = { 'x-ocmgr-user': 'previous-user' };
    for (const [path, method, body, type] of [
      ['/auth/avatar', 'POST', PNG, 'image/png'],
      ['/auth/avatar', 'DELETE', undefined, undefined],
      ['/auth/avatar/initials', 'POST', undefined, undefined],
      [
        '/auth/update-user',
        'POST',
        Buffer.from(JSON.stringify({ name: 'New name' })),
        'application/json',
      ],
    ] as const) {
      const response = await request(path, user.cookies, {
        headers,
        method,
        ...(body && type ? { body, type } : {}),
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: { details: { reason: 'user_changed' } },
      });
    }
    expect(await userPhotoState(h.auth, user.userId)).toBeNull();
  });

  it('keeps a found photo and backs off when its provider is unavailable', async () => {
    const email = 'photo-refresh@example.test';
    const { userId } = await person(email);
    await setFoundUserPhoto(h.auth, userId, { image: PNG, from: 'gravatar' });
    const previous = await userPhotoState(h.auth, userId);
    let calls = 0;
    const deps = {
      fetch: async () => {
        calls++;
        return new Response(null, { status: 503 });
      },
    };
    await lookUpPhotoOnce(h.auth, { userId, email }, deps);
    await lookUpPhotoOnce(h.auth, { userId, email }, deps);
    expect(calls).toBe(1);
    expect(await userPhotoState(h.auth, userId)).toEqual(previous);
  });

  it('falls back to Gravatar, and remembers that nothing was found', async () => {
    const dee = await person('dee@example.test');
    const removed = await request('/auth/avatar', dee.cookies, { method: 'DELETE' });
    expect(await removed.json()).toEqual({ image: null, imageSource: null });
    expect(fetched).toContain(gravatarUrl('dee@example.test'));
    const [row] = await h.auth.db
      .select()
      .from(schema.authUserImage)
      .where(eq(schema.authUserImage.userId, dee.userId));
    expect(row?.source).toBe('missing');
  });

  it('never lets a lookup overwrite a choice the person made meanwhile', async () => {
    const eve = await person('eve@example.test');
    await setUserPhoto(h.auth, eve.userId, { source: 'initials' });
    await h.auth.db
      .update(schema.authUser)
      .set({ image: 'https://avatars.githubusercontent.com/u/2?v=4' })
      .where(eq(schema.authUser.id, eve.userId));
    await lookUpPhoto(
      h.auth,
      { userId: eve.userId, email: 'eve@example.test' },
      { fetch: fakeFetch },
    );
    expect(await context(eve.cookies)).toEqual({ image: null, imageSource: 'initials' });
  });

  it('refuses files it cannot read, cross-site writes and API keys', async () => {
    const fay = await person('fay@example.test');
    const text = await request('/auth/avatar', fay.cookies, {
      method: 'POST',
      body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
      type: 'image/svg+xml',
    });
    expect(text.status).toBe(400);
    const crossSite = await request('/auth/avatar/initials', fay.cookies, {
      method: 'POST',
      origin: 'https://evil.test',
    });
    expect(crossSite.status).toBe(403);
    const keyed = await app.request(`${PUBLIC_URL}/auth/avatar/initials`, {
      method: 'POST',
      headers: { authorization: 'Bearer ocmgr_live_x_y', origin: PUBLIC_URL },
    });
    expect(keyed.status).toBe(403);
  });

  it('looks nothing up when the app was built without photo lookups', async () => {
    const quiet = createApp({
      db: h.t.db,
      auth: h.auth,
      publicUrl: PUBLIC_URL,
      limiter: new RateLimiter({ limit: 1000, intervalSeconds: 60 }),
    });
    const gus = await person('gus@example.test');
    const before = fetched.length;
    const response = await quiet.request(`${PUBLIC_URL}/auth/context`, {
      headers: { cookie: gus.cookies.join('; ') },
    });
    expect(((await response.json()) as { user: object }).user).toMatchObject({
      image: null,
      imageSource: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetched.length).toBe(before);
  });
});
