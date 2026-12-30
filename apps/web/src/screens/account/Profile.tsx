import { useRef, useState } from 'react';
import type { PhotoSource } from '../../api/auth.js';
import { activeWorkspace, useProfile, useSession } from '../../api/session.js';
import { useEditForm } from '../../lib/use-edit-form.js';
import { EditConflicts } from '../../ui/EditConflicts.js';
import { TextInput } from '../../ui/Field.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { Control, cx } from '../../ui/primitives.js';
import { UserAvatar } from '../../ui/UserAvatar.js';

const FOUND: Partial<Record<PhotoSource, string>> = {
  github: 'From your GitHub sign-in',
  slack: 'From your Slack sign-in',
  google: 'From your Google sign-in',
  gravatar: 'From Gravatar',
};

/** One line under "Photo": where the face in the header came from. */
function photoNote(source: PhotoSource | null | undefined, email: string): string {
  if (source === 'upload') return 'Uploaded by you.';
  if (source === 'initials') return 'Initials, by your choice.';
  const found = source ? FOUND[source] : undefined;
  if (found) return `${found}, for ${email}.`;
  return 'Showing your initial.';
}

/**
 * The Profile card on Account: the photo and name colleagues see in every
 * workspace. Both are account-level, so this sits above "Your sign-in" rather
 * than under any workspace's Settings.
 */
export function Profile() {
  const session = useSession();
  const profile = useProfile();
  const file = useRef<HTMLInputElement>(null);
  const [editing, setEditing] = useState(false);
  const [details, setDetails] = useState(false);

  const user = session.data?.user;
  const form = useEditForm(
    editing ? (user?.id ?? '') : '',
    { name: user?.name ?? '' },
    { pending: profile.rename.isPending },
  );
  const { value: name, setValue: setName } = form.field('name');
  if (user === undefined) return null;
  const workspace = activeWorkspace(session.data);
  const source = user.imageSource ?? null;
  const busy = profile.upload.isPending || profile.initials.isPending || profile.remove.isPending;
  const error =
    profile.upload.error ?? profile.initials.error ?? profile.remove.error ?? profile.rename.error;
  const save = () => {
    const next = name.trim();
    if (next === '' || next === user.name) return setEditing(false);
    profile.rename.mutate(next, { onSuccess: () => setEditing(false) });
  };

  return (
    <section className="flex flex-col gap-4">
      <header className="hidden md:block">
        <h2 className="text-title font-semibold">Profile</h2>
        <p className="mt-1 text-base text-muted">How your colleagues see you in every workspace.</p>
      </header>
      <div className="md:overflow-hidden md:rounded-sheet md:border md:border-rule">
        <div className="flex flex-wrap items-center gap-4 md:px-4 md:py-4">
          <UserAvatar user={user} size={56} className="account-avatar" />
          <div className="min-w-0 flex-1 md:hidden">
            <h1 className="break-words text-head font-semibold">{user.name || user.email}</h1>
            <p className="mt-1 text-nav text-muted">
              <span className="capitalize">{workspace?.role}</span>
              {workspace ? ` · ${workspace.name}` : ''}
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            className="shrink-0 text-row font-medium text-accent-text disabled:opacity-45 md:hidden"
            onClick={() => file.current?.click()}
          >
            Edit photo
          </button>
          <div className={cx('min-w-0 grow', !details && 'hidden md:block')}>
            <p className="font-medium">Photo</p>
            <p className="truncate text-fine text-muted">{photoNote(source, user.email)}</p>
          </div>
          <input
            ref={file}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            className="hidden"
            onChange={(e) => {
              const chosen = e.target.files?.[0];
              e.target.value = '';
              if (chosen) profile.upload.mutate(chosen);
            }}
          />
          <Control
            className={cx(!details && 'max-md:hidden')}
            disabled={busy}
            onClick={() => file.current?.click()}
          >
            {source === 'upload' ? 'Replace photo' : 'Upload photo'}
          </Control>
          {source === 'upload' || source === 'initials' ? (
            <Control
              className={cx(!details && 'max-md:hidden')}
              variant="ghost"
              disabled={busy}
              onClick={() => profile.remove.mutate()}
            >
              {source === 'upload' ? 'Remove' : 'Find my photo'}
            </Control>
          ) : null}
          {source !== 'initials' ? (
            <Control
              className={cx(!details && 'max-md:hidden')}
              variant="ghost"
              disabled={busy}
              onClick={() => profile.initials.mutate()}
            >
              Use initials
            </Control>
          ) : null}
        </div>
        <button
          type="button"
          aria-expanded={details}
          aria-controls="account-profile-details"
          className="mt-3 text-base text-muted md:hidden"
          onClick={() => setDetails(!details)}
        >
          {details ? 'Close profile details' : 'Edit name and photo options'}
        </button>
        <div
          id="account-profile-details"
          className={cx(
            'min-h-row flex-wrap items-center gap-4 border-t border-rule px-4 py-3 md:flex',
            details ? 'flex' : 'hidden',
          )}
        >
          <div className="min-w-0 grow">
            <p className="font-medium">Name</p>
            <p className="text-fine text-muted">Shown on notes, merges and the audit log.</p>
          </div>
          {editing ? (
            <form
              className="flex min-w-0 flex-wrap items-center gap-2 md:flex-nowrap"
              onSubmit={(e) => {
                e.preventDefault();
                save();
              }}
            >
              <TextInput
                autoFocus
                aria-label="Name"
                disabled={profile.rename.isPending}
                maxLength={120}
                value={name}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => e.key === 'Escape' && setEditing(false)}
                className="w-full md:w-56"
              />
              <Control
                variant="accent"
                type="submit"
                disabled={profile.rename.isPending || name.trim() === ''}
              >
                Save
              </Control>
              <EditConflicts
                conflicts={form.conflicts}
                labels={{ name: 'Name' }}
                disabled={profile.rename.isPending}
                reset={form.resetConflicts}
                overwrite
              />
              <Control
                variant="ghost"
                disabled={profile.rename.isPending}
                onClick={() => setEditing(false)}
              >
                Cancel
              </Control>
            </form>
          ) : (
            <>
              <span className="truncate text-base">{user.name || 'Not set'}</span>
              <Control
                onClick={() => {
                  setEditing(true);
                }}
              >
                Edit
              </Control>
            </>
          )}
        </div>
      </div>
      {error ? (
        <ErrorLine>
          {error instanceof Error ? error.message : 'That did not work. Try again.'}
        </ErrorLine>
      ) : null}
    </section>
  );
}
