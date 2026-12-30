import { useState } from 'react';
import type { AuthContext } from '../api/auth.js';
import { firstCharacter } from '../lib/characters.js';
import { cx } from './primitives.js';

type User = NonNullable<AuthContext['user']>;
type AvatarUser = Pick<User, 'name' | 'image'> & Partial<Pick<User, 'email'>>;

/** The first letter of the name the person goes by, or of their address. */
export function initialOf(user: AvatarUser | undefined): string {
  const label = user?.name !== undefined && user.name !== '' ? user.name : (user?.email ?? '');
  return firstCharacter(label).toUpperCase();
}

/**
 * A signed-in person's face: their photo when Datum has one, their initial on
 * ink when it does not, or when the photo will not load. The photo is always a
 * same-origin `/auth/avatar` URL, never a vendor's.
 */
export function UserAvatar({
  user,
  size,
  className,
}: {
  user: AvatarUser | undefined;
  size: 28 | 40 | 56;
  className?: string;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  // Only the authenticated avatar route may receive an image request.
  const photo = user?.image;
  const image =
    photo &&
    /^\/auth\/avatar\/(?:[\w.!~*'()-]|%[a-f0-9]{2})+(?:\?v=[a-f0-9]+)?$/i.test(photo) &&
    new URL(photo, globalThis.location.origin).pathname === photo.split('?')[0]
      ? photo
      : null;
  const box =
    size === 28 ? 'size-7 text-cap' : size === 40 ? 'size-10 text-row' : 'size-14 text-fact';
  if (image !== null && failed !== image)
    return (
      <img
        src={image}
        alt=""
        width={size}
        height={size}
        onError={() => setFailed(image)}
        className={cx('shrink-0 rounded-full bg-wash object-cover', box, className)}
      />
    );
  return (
    <span
      aria-hidden="true"
      className={cx(
        'inline-flex shrink-0 items-center justify-center rounded-full bg-solid font-semibold text-solid-ink',
        box,
        className,
      )}
    >
      {initialOf(user)}
    </span>
  );
}
