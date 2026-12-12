/**
 * A person's photo: the avatar the app draws for whoever is signed in.
 *
 * Account-level, like everything else in this package: one photo per person
 * across every workspace, read and written on the restricted `ocmgr_auth`
 * connection (`auth_user_image`, migration 0298). The bytes arrive here already
 * re-encoded — `apps/api` decodes uploads and fetched photos with sharp — so
 * nothing in this file ever sees a file somebody sent.
 *
 * The row is a decision, and no row is "not decided yet": look for a photo.
 */
import { createHash } from 'node:crypto';
import { needsWorkspaceFactor, schema, type TenantDb } from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';
import type { OcmgrAuth } from './config.js';
import type { SessionPrincipal } from './session.js';

export type UserPhotoSource = 'upload' | 'found' | 'missing' | 'initials';

export type FoundPhotoOrigin = 'github' | 'slack' | 'google' | 'gravatar';

export interface UserPhotoRow {
  source: UserPhotoSource;
  digest: string | null;
  foundFrom: FoundPhotoOrigin | null;
  checkedAt: Date;
}

/** Found and missing photos are looked up again after this long. */
export const FOUND_PHOTO_REFRESH_MS = 30 * 24 * 60 * 60 * 1000;

/** The decision on file for one person, without the bytes. */
export async function userPhotoState(
  auth: OcmgrAuth,
  userId: string,
): Promise<UserPhotoRow | null> {
  const [row] = await auth.db
    .select({
      source: schema.authUserImage.source,
      digest: schema.authUserImage.contentDigest,
      foundFrom: schema.authUserImage.foundFrom,
      checkedAt: schema.authUserImage.checkedAt,
    })
    .from(schema.authUserImage)
    .where(eq(schema.authUserImage.userId, userId));
  if (!row) return null;
  return {
    source: row.source as UserPhotoSource,
    digest: row.digest,
    foundFrom: row.foundFrom as FoundPhotoOrigin | null,
    checkedAt: row.checkedAt,
  };
}

/** The stored bytes, for the image route. */
export async function userPhotoBytes(
  auth: OcmgrAuth,
  userId: string,
): Promise<{ image: Buffer; digest: string } | null> {
  const [row] = await auth.db
    .select({ image: schema.authUserImage.image, digest: schema.authUserImage.contentDigest })
    .from(schema.authUserImage)
    .where(eq(schema.authUserImage.userId, userId));
  return row?.image && row.digest ? { image: row.image, digest: row.digest } : null;
}

/** Record the person's own decision: an uploaded photo, or initials. */
export async function setUserPhoto(
  auth: OcmgrAuth,
  userId: string,
  choice: { source: 'upload'; image: Buffer } | { source: 'initials' },
): Promise<void> {
  const image = choice.source === 'upload' ? choice.image : null;
  const digest = image ? createHash('sha256').update(image).digest('hex') : null;
  const values = {
    source: choice.source,
    image,
    contentDigest: digest,
    foundFrom: null,
    checkedAt: new Date(),
  };
  await auth.db
    .insert(schema.authUserImage)
    .values({ userId, ...values })
    .onConflictDoUpdate({ target: schema.authUserImage.userId, set: values });
}

/**
 * Store a looked-up photo, unless the person decided something since the
 * lookup started: an upload or "use initials" made while GitHub was answering
 * must not be overwritten by the answer.
 */
export async function setFoundUserPhoto(
  auth: OcmgrAuth,
  userId: string,
  found: { image: Buffer; from: FoundPhotoOrigin } | null,
): Promise<void> {
  const image = found?.image ?? null;
  const digest = image ? createHash('sha256').update(image).digest('hex') : null;
  const values = {
    source: found ? 'found' : 'missing',
    image,
    contentDigest: digest,
    foundFrom: found?.from ?? null,
    checkedAt: new Date(),
  };
  await auth.db
    .insert(schema.authUserImage)
    .values({ userId, ...values })
    .onConflictDoUpdate({
      target: schema.authUserImage.userId,
      set: values,
      setWhere: sql`${schema.authUserImage.source} in ('found', 'missing')`,
    });
}

/** Forget the decision, so the next read looks for a photo again. */
export async function clearUserPhoto(auth: OcmgrAuth, userId: string): Promise<void> {
  await auth.db.delete(schema.authUserImage).where(eq(schema.authUserImage.userId, userId));
}

/** The photo URL Better Auth saved from a GitHub or Slack sign-in, if any. */
export async function signInPhotoUrl(auth: OcmgrAuth, userId: string): Promise<string | null> {
  const [row] = await auth.db
    .select({ image: schema.authUser.image })
    .from(schema.authUser)
    .where(eq(schema.authUser.id, userId));
  return row?.image ?? null;
}

/** Self, or a shared workspace where this session can read the member list. */
export async function canSeeUserPhoto(
  auth: OcmgrAuth,
  db: TenantDb,
  session: SessionPrincipal,
  userId: string,
): Promise<boolean> {
  if (session.userId === userId) return true;
  const theirs = schema.authMember;
  const shared = await auth.db
    .select({ workspaceId: theirs.organizationId })
    .from(theirs)
    .where(
      and(
        eq(theirs.userId, userId),
        sql`exists (select 1 from auth_member mine
          where mine.user_id = ${session.userId} and mine.organization_id = ${theirs.organizationId}
            and mine.role in ('owner', 'member'))`,
      ),
    );
  for (const { workspaceId } of shared) {
    if (!(await needsWorkspaceFactor(db, session, workspaceId))) return true;
  }
  return false;
}
