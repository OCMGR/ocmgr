import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { Workspace } from '../../api/auth.js';
import { resetTwoFactor } from '../../api/auth.js';
import { signInLabel, useWorkspaceUsers, WORKSPACE_USERS_KEY } from '../../api/two-factor.js';
import { useCopyText } from '../../lib/clipboard.js';
import { dayMonthYear } from '../../lib/language.js';
import { Confirm } from '../../ui/Confirm.js';
import { Field, inputClass } from '../../ui/Field.js';
import { Control, cx, MoreMenu, Panel } from '../../ui/primitives.js';
import { SettingsHeading } from '../../ui/SettingsHeading.js';
import { SettingsLeaveGuard } from '../../ui/SettingsLeaveGuard.js';
import { message } from './shared.js';
import { useMembershipSettings } from './use-members.js';

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------

export function Members({
  workspaceId,
  isOwner,
}: {
  workspaceId: string | undefined;
  isOwner: boolean;
}) {
  const {
    updateRole,
    session,
    members,
    invitations,
    invite,
    cancel,
    remove,
    toast,
    email,
    setEmail,
    role,
    setRole,
    removing,
    setRemoving,
  } = useMembershipSettings({ workspaceId, isOwner });
  const users = useWorkspaceUsers(isOwner);
  const queryClient = useQueryClient();
  const [resetting, setResetting] = useState<{ userId: string; name: string } | null>(null);
  const reset = useMutation({
    mutationFn: resetTwoFactor,
    onSuccess: () => {
      setResetting(null);
      void queryClient.invalidateQueries({ queryKey: WORKSPACE_USERS_KEY });
      toast({ message: 'Two-factor reset. All their sessions have ended.' });
    },
    onError: (error) => toast({ message: message(error) }),
  });
  const [unsent, setUnsent] = useState<{ email: string; url: string; expiresAt: string } | null>(
    null,
  );

  if (!isOwner) {
    return (
      <section className="flex flex-col gap-5">
        <SettingsHeading title="Members" description="Manage who can access this workspace." />
        <p className="text-base text-muted">
          Only workspace owners can invite people, change roles or remove members. Ask an owner if
          you need to change someone’s access.
        </p>
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-5">
      <SettingsLeaveGuard dirty={email !== ''} pending={invite.isPending} />
      <SettingsHeading title="Members" description="Manage who can access this workspace." />

      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (invite.isPending) return;
          const address = email.trim();
          if (address === '') return;
          invite.mutate(
            { email: address, role },
            {
              onSuccess: (created) => {
                setEmail('');
                if (created.inviteUrl !== undefined) {
                  setUnsent({
                    email: address,
                    url: created.inviteUrl,
                    expiresAt: created.expiresAt,
                  });
                  return;
                }
                setUnsent(null);
                toast({ message: `Invited ${address}. They'll get an email with a link.` });
              },
            },
          );
        }}
      >
        <Field label="Invite by email">
          <input
            disabled={invite.isPending}
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="colleague@example.com"
            aria-label="Invite by email"
            className={cx(inputClass, 'w-[280px]')}
          />
        </Field>
        <Field label="Role">
          <select
            disabled={invite.isPending}
            value={role}
            aria-label="Role"
            onChange={(e) =>
              setRole(
                e.target.value === 'owner'
                  ? 'owner'
                  : e.target.value === 'viewer'
                    ? 'viewer'
                    : 'member',
              )
            }
            className={inputClass}
          >
            <option value="member">Member</option>
            <option value="viewer">Viewer</option>
            <option value="owner">Owner</option>
          </select>
        </Field>
        <Control variant="accent" type="submit" disabled={invite.isPending || email.trim() === ''}>
          {invite.isPending ? 'Inviting…' : 'Send invitation'}
        </Control>
      </form>
      {invite.isError && (
        <p className="text-fine text-ink" role="alert">
          {message(invite.error)}
        </p>
      )}
      {unsent !== null && (
        <UnsentInvitation
          email={unsent.email}
          url={unsent.url}
          expiresAt={unsent.expiresAt}
          dismiss={() => setUnsent(null)}
        />
      )}

      <div>
        <h3 className="text-base font-semibold">Workspace members</h3>
        <p className="mt-1 text-fine text-muted">Sign-in shows how each person gets in.</p>
      </div>
      {users.isError && (
        <p role="alert" className="text-fine text-ink">
          {message(users.error)}
        </p>
      )}
      <div className="overflow-x-auto rounded-sheet border border-rule">
        <table className="settings-phone-table w-full text-left">
          <thead className="h-thead bg-panel text-fine text-muted">
            <tr>
              <th className="px-4 font-normal">Name</th>
              <th className="pr-4 font-normal">Role</th>
              <th className="pr-4 font-normal">Sign-in</th>
              <th className="pr-4 font-normal">Joined</th>
              <th className="w-px">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {(members.data ?? []).map((m, _index, all) => {
              const you = m.userId === session.data?.user?.id;
              const signIn = users.data?.users.find((user) => user.userId === m.userId);
              const confirmReset = () =>
                setResetting({ userId: m.userId, name: m.user.name || m.user.email });
              const removeMember = () => setRemoving(m.user.email);
              return (
                <tr key={m.id} className="border-t border-rule hover:bg-wash">
                  <td className="px-4 py-3">
                    <span className="flex items-center gap-3">
                      <span
                        aria-hidden="true"
                        className="flex size-8 shrink-0 items-center justify-center rounded-full bg-wash text-fine text-muted"
                      >
                        {(m.user.name || m.user.email)
                          .split(/\s+/)
                          .slice(0, 2)
                          .map((part) => part[0])
                          .join('')
                          .toUpperCase()}
                      </span>
                      <span className="flex min-w-0 flex-col gap-px">
                        <span className="text-row font-medium">
                          {m.user.name || m.user.email}
                          {you && <span className="text-muted"> · you</span>}
                          {signIn?.provisioned && (
                            <span className="ml-2 rounded-chip bg-wash px-2 py-0.5 text-fine font-normal text-muted">
                              Provisioned
                            </span>
                          )}
                        </span>
                        <span className="text-fine text-muted">{m.user.email}</span>
                      </span>
                    </span>
                  </td>
                  <td className="pr-4">
                    <select
                      aria-label={`Role for ${m.user.email}`}
                      className={inputClass}
                      value={m.role}
                      disabled={
                        updateRole.isPending ||
                        (m.role === 'owner' &&
                          all.filter((person) => person.role === 'owner').length === 1)
                      }
                      onChange={(e) =>
                        updateRole.mutate(
                          { memberId: m.id, role: e.target.value as Workspace['role'] },
                          { onError: (err) => toast({ message: message(err) }) },
                        )
                      }
                    >
                      <option value="owner">Owner</option>
                      <option value="member">Member</option>
                      <option value="viewer">Viewer</option>
                    </select>
                  </td>
                  <td className="whitespace-nowrap pr-4 text-fine">
                    <span
                      className={cx(
                        signIn?.lastSignInMethod &&
                          signIn.lastSignInMethod !== 'email_link' &&
                          'rounded-chip bg-wash px-2 py-1',
                      )}
                    >
                      {users.isPending
                        ? 'Loading…'
                        : users.isError
                          ? 'Unavailable'
                          : signInLabel(signIn?.lastSignInMethod)}
                    </span>
                  </td>
                  <td className="whitespace-nowrap pr-4 text-fine text-muted">
                    {dayMonthYear(m.createdAt)}
                  </td>
                  <td className="pr-3 text-right">
                    {!you && signIn?.twoFactorEnabled ? (
                      <MoreMenu label={`Actions for ${m.user.email}`}>
                        {(close) => (
                          <>
                            <button
                              type="button"
                              role="menuitem"
                              className="px-3 py-2 text-left text-base hover:bg-wash"
                              onClick={() => {
                                close();
                                confirmReset();
                              }}
                            >
                              Reset two-factor
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className="px-3 py-2 text-left text-base hover:bg-wash"
                              disabled={remove.isPending}
                              onClick={() => {
                                close();
                                removeMember();
                              }}
                            >
                              Remove
                            </button>
                          </>
                        )}
                      </MoreMenu>
                    ) : !you ? (
                      <Control
                        variant="ghost"
                        aria-label={`Remove ${m.user.email}`}
                        disabled={remove.isPending}
                        onClick={removeMember}
                      >
                        Remove
                      </Control>
                    ) : signIn?.twoFactorEnabled ? (
                      <Control variant="ghost" onClick={confirmReset}>
                        Reset two-factor
                      </Control>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {members.data?.length === 0 && (
          <p className="px-4 py-3 text-base text-muted">Nobody yet, which cannot be right.</p>
        )}
      </div>
      {resetting && (
        <Confirm
          title={`Reset ${resetting.name}'s two-factor?`}
          action="Reset two-factor"
          busy={reset.isPending}
          onClose={() => setResetting(null)}
          onConfirm={() => reset.mutate(resetting.userId)}
        >
          Their authenticator app, passkeys, backup codes and trusted devices stop working. All
          their sessions end. If this workspace requires two-factor, they must set it up again at
          their next sign-in.
        </Confirm>
      )}
      {removing !== null && (
        <Confirm
          title={`Remove ${removing}?`}
          action="Remove"
          busy={remove.isPending}
          onClose={() => setRemoving(null)}
          onConfirm={() =>
            remove.mutate(removing, {
              onSuccess: () => {
                setRemoving(null);
                toast({ message: `Removed ${removing}.` });
              },
              onError: (err) => {
                setRemoving(null);
                toast({ message: message(err) });
              },
            })
          }
        >
          They lose access to this workspace at once, and any agent they connected stops with them.
          Everything they did stays on the record, and they can be invited again.
        </Confirm>
      )}

      {(invitations.data ?? []).length > 0 && (
        <>
          <h3 className="text-cell font-semibold text-ink">Invited, not yet signed in</h3>
          <Panel>
            {(invitations.data ?? []).map((i, index, all) => (
              <div
                key={i.id}
                className={cx(
                  'flex items-center gap-3 px-4 py-3',
                  index < all.length - 1 && 'border-b border-rule',
                )}
              >
                <span className="flex min-w-0 grow flex-col gap-px">
                  <span className="truncate text-cell text-ink">{i.email}</span>
                  <span className="text-fine text-muted">
                    {i.role ?? 'member'} · expires {dayMonthYear(i.expiresAt)}
                  </span>
                </span>
                <Control
                  variant="ghost"
                  className="shrink-0"
                  disabled={cancel.isPending}
                  onClick={() =>
                    cancel.mutate(i.id, {
                      onSuccess: () =>
                        toast({ message: `Cancelled the invitation to ${i.email}.` }),
                      onError: (err) => toast({ message: message(err) }),
                    })
                  }
                >
                  Cancel
                </Control>
              </div>
            ))}
          </Panel>
        </>
      )}
    </section>
  );
}

/**
 * An invitation the instance could not email. The link is only in the
 * response to this owner's request, so this is the one
 * place it can be copied: once dismissed, cancel and invite again for a new one.
 */
function UnsentInvitation({
  email,
  url,
  expiresAt,
  dismiss,
}: {
  email: string;
  url: string;
  expiresAt: string;
  dismiss: () => void;
}) {
  const copy = useCopyText();
  return (
    <Panel className="gap-3 p-4">
      <h3 className="text-cell font-semibold text-ink">No email was sent to {email}</h3>
      <p className="text-base text-muted">
        Email isn't set up on this instance. Send them this link yourself, privately. It expires{' '}
        {dayMonthYear(expiresAt)}, and they sign in with {email} to accept it. It's shown only now.
      </p>
      <code className="break-all rounded-control bg-wash p-3 font-mono text-fine">{url}</code>
      <div className="flex gap-2">
        <Control onClick={() => copy(url, 'Copy failed. Select the link and copy it manually.')}>
          Copy invitation link
        </Control>
        <Control variant="ghost" onClick={dismiss}>
          Done
        </Control>
      </div>
    </Panel>
  );
}
