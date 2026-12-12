/**
 * The signed-in person's photo: where it comes from, and the four `/auth/avatar`
 * routes that serve and change it.
 *
 * First match wins: a photo the person uploaded, then the one their GitHub or
 * Slack sign-in gave Better Auth (`auth_user.image`), then Gravatar, then their
 * initial. Found photos are fetched here, on the server, through the egress
 * policy, and stored as a private 256px WebP — so a teammate's browser never
 * asks GitHub or Gravatar for anybody's face, and the app's image policy never
 * has to admit a third-party host.
 *
 * A lookup never holds a request: `/auth/context` answers with what is on file
 * and starts one in the background, and the photo appears on the next read.
 */
import { createHash } from 'node:crypto';
import {
  canSeeUserPhoto,
  clearUserPhoto,
  FOUND_PHOTO_REFRESH_MS,
  type FoundPhotoOrigin,
  type OcmgrAuth,
  resolveSession,
  setFoundUserPhoto,
  setUserPhoto,
  signInPhotoUrl,
  userPhotoBytes,
  userPhotoState,
} from '@ocmgr/auth';
import type { TenantDb } from '@ocmgr/db';
import { egressFetch, ResponseBodyLimitError, readBytesBounded } from '@ocmgr/egress';
import { profilePhoto } from '@ocmgr/engine';
import type { Context, Hono } from 'hono';
import { readBodyBytes } from './body.js';
import { badRequest, forbidden, unauthenticated } from './errors.js';
import { imageResponse } from './image-response.js';
import { type ApiEnv, crossSiteWrite } from './principal.js';
import { requireExpectedSession } from './workspace-precondition.js';

/** What `/auth/context` says about the photo. */
export interface ContextPhoto {
  /** A same-origin URL, versioned by content, or null for the initial. */
  image: string | null;
  imageSource: 'upload' | FoundPhotoOrigin | 'initials' | null;
}

/** The largest upload accepted; the stored photo is re-encoded far smaller. */
export const MAX_PHOTO_UPLOAD_BYTES = 8 * 1024 * 1024;

const FETCH_TIMEOUT_MS = 8_000;
const MAX_FETCHED_BYTES = 2 * 1024 * 1024;

/**
 * Which sign-in photo hosts are fetched, and what they are called. Better Auth
 * stores whatever the provider said, and `/auth/update-user` lets a person set
 * the field themselves, so the server only follows a URL to a host whose job
 * is serving avatars.
 */
export function signInPhotoOrigin(value: string): FoundPhotoOrigin | null {
  const url = URL.parse(value);
  if (url?.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase();
  if (host === 'avatars.githubusercontent.com') return 'github';
  if (host === 'avatars.slack-edge.com') return 'slack';
  if (/^lh[0-9]+\.googleusercontent\.com$/.test(host)) return 'google';
  if (['gravatar.com', 'www.gravatar.com', 'secure.gravatar.com'].includes(host)) return 'gravatar';
  return null;
}

/** Gravatar's address for an email: SHA-256 of the trimmed, lower-cased address. */
export function gravatarUrl(email: string): string {
  const hash = createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
  // d=404: a real photo or nothing, never Gravatar's generated placeholder.
  return `https://www.gravatar.com/avatar/${hash}?s=256&d=404`;
}

/** Present means lookups are on; `fetch` is injected in tests, egress otherwise. */
export interface PhotoDeps {
  fetch?: typeof fetch;
}

async function fetchPhoto(url: string, deps: PhotoDeps): Promise<Buffer | null> {
  const request = deps.fetch ?? egressFetch(undefined, undefined, { kind: 'user-photo' });
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const response = await request(url, { redirect: 'error', signal });
  if (!response.ok || !response.headers.get('content-type')?.toLowerCase().startsWith('image/')) {
    await response.body?.cancel();
    if (response.status === 429 || response.status >= 500)
      throw new Error('Photo provider temporarily unavailable');
    return null;
  }
  if (!response.body) return null;
  try {
    return await profilePhoto(
      await readBytesBounded(response, { maxBytes: MAX_FETCHED_BYTES, signal }),
    );
  } catch (error) {
    if (error instanceof ResponseBodyLimitError) return null;
    throw error;
  }
}

/** Look for a photo for this person and store the answer, found or not. */
export async function lookUpPhoto(
  auth: OcmgrAuth,
  user: { userId: string; email: string },
  deps: PhotoDeps = {},
): Promise<void> {
  const signIn = await signInPhotoUrl(auth, user.userId);
  const origin = signIn === null ? null : signInPhotoOrigin(signIn);
  if (signIn !== null && origin !== null) {
    const image = await fetchPhoto(signIn, deps);
    if (image) return setFoundUserPhoto(auth, user.userId, { image, from: origin });
  }
  const image = await fetchPhoto(gravatarUrl(user.email), deps);
  await setFoundUserPhoto(auth, user.userId, image ? { image, from: 'gravatar' } : null);
}

/** One lookup per person at a time in this process; the rest wait for it. */
const lookups = new Map<string, Promise<void>>();

export function lookUpPhotoOnce(
  auth: OcmgrAuth,
  user: { userId: string; email: string },
  deps: PhotoDeps = {},
): Promise<void> {
  const running = lookups.get(user.userId);
  if (running) return running;
  const started = lookUpPhoto(auth, user, deps).then(
    () => {
      lookups.delete(user.userId);
    },
    () => {
      // Keep the last good photo. Coalesce repeated reads during a provider outage.
      setTimeout(() => lookups.delete(user.userId), 5 * 60_000).unref();
      auth.log('photo lookup failed', { userId: user.userId });
    },
  );
  lookups.set(user.userId, started);
  return started;
}

const avatarPath = (userId: string, digest: string) =>
  `/auth/avatar/${encodeURIComponent(userId)}?v=${digest.slice(0, 16)}`;

/**
 * The photo for `/auth/context`, starting a lookup when there is no answer on
 * file or the found one is a month old. Never waits for the lookup.
 */
export async function contextPhoto(
  auth: OcmgrAuth,
  user: { userId: string; email: string },
  deps: PhotoDeps | undefined,
): Promise<ContextPhoto> {
  const state = await userPhotoState(auth, user.userId);
  const stale =
    state === null ||
    ((state.source === 'found' || state.source === 'missing') &&
      Date.now() - state.checkedAt.getTime() > FOUND_PHOTO_REFRESH_MS);
  if (stale && deps) void lookUpPhotoOnce(auth, user, deps);
  if (state === null) return { image: null, imageSource: null };
  if (state.source === 'initials') return { image: null, imageSource: 'initials' };
  if (state.digest === null) return { image: null, imageSource: null };
  return {
    image: avatarPath(user.userId, state.digest),
    imageSource: state.source === 'upload' ? 'upload' : (state.foundFrom ?? null),
  };
}

/** A session that may change its own photo: same-site, and the expected person. */
async function writer(c: Context<ApiEnv>, auth: OcmgrAuth) {
  if (c.req.header('authorization')) throw forbidden('Change your photo from a signed-in session.');
  const session = await resolveSession(auth, c.req.raw.headers);
  if (session === null) throw unauthenticated('this endpoint needs a session');
  requireExpectedSession(c.req.raw.headers, session);
  if (crossSiteWrite(c.req.raw.headers, c.req.method, auth.publicUrl))
    throw forbidden('a session cookie cannot authorise a cross-site request');
  return session;
}

export function mountUserPhotos(
  app: Hono<ApiEnv>,
  auth: OcmgrAuth,
  db: TenantDb,
  deps: PhotoDeps | undefined,
): void {
  /**
   * The stored photo. Visible to the person and to teammates who can read the
   * shared workspace member list; everybody else gets the same 404 as "no photo", so
   * the route cannot be used to ask whether an account exists.
   */
  app.get('/auth/avatar/:userId', async (c) => {
    const session = await resolveSession(auth, c.req.raw.headers);
    if (session === null) throw unauthenticated('this endpoint needs a session');
    const userId = c.req.param('userId');
    const image = (await canSeeUserPhoto(auth, db, session, userId))
      ? await userPhotoBytes(auth, userId)
      : null;
    return imageResponse(c, image, 'private, no-cache');
  });

  /** Upload: the raw image as the body. Stored re-encoded, never as sent. */
  app.post('/auth/avatar', async (c) => {
    const session = await writer(c, auth);
    const type = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (!type.startsWith('image/'))
      throw badRequest('Send the photo as the request body.', 'Use a PNG, JPEG, GIF or WebP file.');
    const body = await readBodyBytes(c, MAX_PHOTO_UPLOAD_BYTES);
    const image = await profilePhoto(body);
    if (image === null)
      throw badRequest('That file is not a photo Datum can read.', 'Use a PNG, JPEG, GIF or WebP.');
    await setUserPhoto(auth, session.userId, { source: 'upload', image });
    return c.json(await contextPhoto(auth, session, deps));
  });

  /** "Use initials": turn found photos off, and drop an upload. */
  app.post('/auth/avatar/initials', async (c) => {
    const session = await writer(c, auth);
    await setUserPhoto(auth, session.userId, { source: 'initials' });
    return c.json(await contextPhoto(auth, session, deps));
  });

  /** Remove the upload or the initials choice, and look for a photo again. */
  app.delete('/auth/avatar', async (c) => {
    const session = await writer(c, auth);
    await clearUserPhoto(auth, session.userId);
    // Wait briefly so the answer usually carries the photo; a slow vendor
    // finishes in the background and shows on the next read.
    if (deps)
      await Promise.race([
        lookUpPhotoOnce(auth, session, deps),
        new Promise((resolve) => setTimeout(resolve, 5_000).unref()),
      ]);
    return c.json(await contextPhoto(auth, session, deps));
  });
}
