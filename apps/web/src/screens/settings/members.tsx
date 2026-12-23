import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { Workspace } from '../../api/auth.js';
import { resetTwoFactor } from '../../api/auth.js';
import { signInLabel, useWorkspaceUsers, WORKSPACE_USERS_KEY } from '../../api/two-factor.js';
import { dayMonthYear } from '../../lib/language.js';
import { ActionMenu } from '../../ui/ActionMenu.js';
import { Confirm } from '../../ui/Confirm.js';
import { Field, Select, TextInput } from '../../ui/Field.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { LoadError } from '../../ui/LoadError.js';
import { Avatar, Control, Tag } from '../../ui/primitives.js';
import { SecretOnce } from '../../ui/SecretOnce.js';
import { SettingsHeading } from '../../ui/SettingsHeading.js';
import { SettingsLeaveGuard } from '../../ui/SettingsLeaveGuard.js';
import { SettingsSection } from '../../ui/SettingsSection.js';
import {
  CellAnchor,
  Table,
  TableBody,
  TableHead,
  TableMessage,
  TableRow,
  Td,
  Th,
} from '../../ui/Table.js';
import { useWidth } from '../../ui/useWidth.js';
import { message } from './shared.js';
import { useMembershipSettings } from './use-members.js';

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------

const ROLE: Record<string, string> = { owner: 'Owner', member: 'Member', viewer: 'Viewer' };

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
  const [box, width] = useWidth();
  const narrow = width < 640;
  const queryClient = useQueryClient();
  const [resetting, setResetting] = useState<{ userId: string; name: string } | null>(null);
  const reset = useMutation({
    mutationFn: resetTwoFactor,
    onSuccess: () => {
      setResetting(null);
      void queryClient.invalidateQueries({ queryKey: WORKSPACE_USERS_KEY });
      toast({ message: 'Two-factor reset. All their sessions have ended.' });
    },
    onError: (error) => toast({ message: message(error), tone: 'error' }),
  });
  const [unsent, setUnsent] = useState<{ email: string; url: string; expiresAt: string } | null>(
    null,
  );

  if (!isOwner) {
    return (
      <section className="flex flex-col gap-7">
        <SettingsHeading title="Members" description="Manage who can access this workspace." />
        <p className="text-base text-muted">
          Only workspace owners can invite people, change roles or remove members. Ask an owner if
          you need to change someone’s access.
        </p>
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-7">
      <SettingsLeaveGuard
        dirty={email !== ''}
        pending={invite.isPending}
        secret={unsent !== null}
        onLeave={() => setUnsent(null)}
      />
      <SettingsHeading title="Members" description="Manage who can access this workspace." />

      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (invite.isPending || unsent !== null) return;
          const address = email.trim();
          if (address === '') return;
          invite.mutateAsync({ email: address, role }).then(
            (created) => {
              setEmail('');
              if (created.inviteUrl !== undefined) {
                setUnsent({
                  email: address,
                  url: created.inviteUrl,
                  expiresAt: created.expiresAt,
                });
                return;
              }
              toast({ message: `Invited ${address}. They'll get an email with a link.` });
            },
            () => {
              /* The error is shown below. */
            },
          );
        }}
      >
        <Field label="Invite by email" className="w-[280px] max-md:w-full">
          <TextInput
            disabled={invite.isPending}
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="colleague@example.com"
          />
        </Field>
        <Field label="Role">
          <Select
            label="Role"
            disabled={invite.isPending}
            value={role}
            onChange={(e) =>
              setRole(
                e.target.value === 'owner'
                  ? 'owner'
                  : e.target.value === 'viewer'
                    ? 'viewer'
                    : 'member',
              )
            }
          >
            <option value="member">Member</option>
            <option value="viewer">Viewer</option>
            <option value="owner">Owner</option>
          </Select>
        </Field>
        <Control
          variant="accent"
          type="submit"
          disabled={invite.isPending || unsent !== null || email.trim() === ''}
          title={unsent === null ? undefined : 'Copy the link below and press Done first.'}
        >
          {invite.isPending ? 'Inviting…' : 'Send invitation'}
        </Control>
      </form>
      <ErrorLine>{invite.error && message(invite.error)}</ErrorLine>
      {unsent !== null && (
        <UnsentInvitation
          email={unsent.email}
          url={unsent.url}
          expiresAt={unsent.expiresAt}
          dismiss={() => setUnsent(null)}
        />
      )}

      <SettingsSection
        wide
        title="Workspace members"
        description="Sign-in shows how each person gets in."
      >
        {members.isError && (
          <LoadError
            what={members.data ? 'the latest members' : 'members'}
            reason={message(members.error)}
            onRetry={() => void members.refetch()}
          />
        )}
        {users.isError && (
          <LoadError
            what="sign-in methods"
            reason={message(users.error)}
            onRetry={() => void users.refetch()}
          />
        )}
        {members.isPending && <p className="text-base text-muted">Loading members…</p>}
        {members.data && (
          <div ref={box} className="contain-inline-size">
            <Table framed label="Workspace members">
              <TableHead>
                <Th>Name</Th>
                <Th width={narrow ? 'w-[112px]' : 'w-[132px]'}>Role</Th>
                {!narrow && (
                  <>
                    <Th width="w-[124px]">Sign-in</Th>
                    <Th width="w-[116px]">Joined</Th>
                  </>
                )}
                <Th width={narrow ? 'w-12' : 'w-16'}>
                  <span className="sr-only">Actions</span>
                </Th>
              </TableHead>
              {members.data.length === 0 ? (
                <TableMessage colSpan={narrow ? 3 : 5}>
                  Nobody yet, which cannot be right.
                </TableMessage>
              ) : (
                <TableBody>
                  {members.data.map((m, _index, all) => {
                    const you = m.userId === session.data?.user?.id;
                    const signIn = users.data?.users.find((user) => user.userId === m.userId);
                    const name = m.user.name || m.user.email;
                    const method = users.isPending
                      ? 'Loading…'
                      : users.isError
                        ? 'Unavailable'
                        : signInLabel(signIn?.lastSignInMethod);
                    const joined = dayMonthYear(m.createdAt);
                    const actions = [
                      ...(signIn?.twoFactorEnabled
                        ? [
                            {
                              label: 'Reset two-factor',
                              onSelect: () => setResetting({ userId: m.userId, name }),
                            },
                          ]
                        : []),
                      ...(you
                        ? []
                        : [
                            {
                              label: 'Remove',
                              disabled: remove.isPending,
                              onSelect: () => setRemoving(m.user.email),
                            },
                          ]),
                    ];
                    return (
                      <TableRow key={m.id}>
                        <Td kind="anchor" className="py-2">
                          <CellAnchor
                            lead={<Avatar name={name} />}
                            secondary={
                              signIn?.provisioned && !narrow ? (
                                <>Provisioned · {m.user.email}</>
                              ) : (
                                m.user.email
                              )
                            }
                            fold={
                              narrow && [
                                signIn?.provisioned && 'Provisioned',
                                method,
                                `Joined ${joined}`,
                              ]
                            }
                          >
                            {name}
                            {you && <span className="text-muted"> · you</span>}
                          </CellAnchor>
                        </Td>
                        <Td>
                          <Select
                            label={`Role for ${m.user.email}`}
                            className="w-full"
                            value={m.role}
                            disabled={
                              updateRole.isPending ||
                              (m.role === 'owner' &&
                                all.filter((person) => person.role === 'owner').length === 1)
                            }
                            onChange={(e) =>
                              updateRole.mutate(
                                { memberId: m.id, role: e.target.value as Workspace['role'] },
                                {
                                  onError: (err) => toast({ message: message(err), tone: 'error' }),
                                },
                              )
                            }
                          >
                            <option value="owner">Owner</option>
                            <option value="member">Member</option>
                            <option value="viewer">Viewer</option>
                          </Select>
                        </Td>
                        {!narrow && (
                          <>
                            <Td>
                              {signIn?.lastSignInMethod &&
                              signIn.lastSignInMethod !== 'email_link' ? (
                                <Tag>{method}</Tag>
                              ) : (
                                method
                              )}
                            </Td>
                            <Td kind="meta">{joined}</Td>
                          </>
                        )}
                        <Td align="right" className="overflow-visible">
                          {actions.length > 0 && <ActionMenu name={m.user.email} items={actions} />}
                        </Td>
                      </TableRow>
                    );
                  })}
                </TableBody>
              )}
            </Table>
          </div>
        )}
      </SettingsSection>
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
                toast({ message: message(err), tone: 'error' });
              },
            })
          }
        >
          They lose access to this workspace at once, and any agent they connected stops with them.
          Everything they did stays on the record, and they can be invited again.
        </Confirm>
      )}

      {(invitations.data ?? []).length > 0 && (
        <SettingsSection wide title="Invited, not yet signed in">
          <Table framed label="Invitations">
            <TableHead>
              <Th>Email</Th>
              <Th width="w-[92px]">
                <span className="sr-only">Actions</span>
              </Th>
            </TableHead>
            <TableBody>
              {(invitations.data ?? []).map((i) => (
                <TableRow key={i.id}>
                  <Td kind="anchor">
                    <CellAnchor
                      secondary={`${ROLE[i.role ?? 'member'] ?? i.role} · expires ${dayMonthYear(i.expiresAt)}`}
                    >
                      {i.email}
                    </CellAnchor>
                  </Td>
                  <Td align="right">
                    <Control
                      variant="ghost"
                      aria-label={`Cancel the invitation to ${i.email}`}
                      disabled={cancel.isPending}
                      onClick={() =>
                        cancel.mutate(i.id, {
                          onSuccess: () =>
                            toast({ message: `Cancelled the invitation to ${i.email}.` }),
                          onError: (err) => toast({ message: message(err), tone: 'error' }),
                        })
                      }
                    >
                      Cancel
                    </Control>
                  </Td>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </SettingsSection>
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
  return (
    <SecretOnce
      title={`No email was sent to ${email}`}
      value={url}
      copy="Copy invitation link"
      done="Done"
      onDone={dismiss}
    >
      Email isn't set up on this instance. Send them this link yourself, privately. It expires{' '}
      {dayMonthYear(expiresAt)}, and they sign in with {email} to accept it. It's shown only now.
    </SecretOnce>
  );
}
