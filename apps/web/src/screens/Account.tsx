import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import {
  disableTwoFactor,
  regenerateBackupCodes,
  twoFactorStatus,
  viewBackupCodes,
} from '../api/auth.js';
import { activeWorkspace, useSession, useSignOut, useSwitchWorkspace } from '../api/session.js';
import { firstCharacter } from '../lib/characters.js';
import { Confirm } from '../ui/Confirm.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Overlay } from '../ui/Overlay.js';
import { Control, cx } from '../ui/primitives.js';
import { SectionHeading } from '../ui/SectionHeading.js';
import { PageHeader, ScrollPage } from '../ui/Shell.js';
import { Profile } from './account/Profile.js';
import { BackupCodes, FactorError } from './two-factor/fields.js';
import { Passkeys } from './two-factor/passkeys.js';
import { AuthenticatorSetup } from './two-factor/setup.js';

export function Account() {
  const session = useSession();
  const workspace = activeWorkspace(session.data);
  const switchWorkspace = useSwitchWorkspace();
  const signOut = useSignOut();
  const [section, setSection] = useState<'passkeys' | 'two-factor' | null>(null);
  const signIn = useRef<HTMLElement>(null);
  const sectionOpener = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (section) {
      signIn.current?.focus({ preventScroll: true });
      signIn.current?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [section]);
  const status = useQuery({ queryKey: ['auth', 'two-factor-status'], queryFn: twoFactorStatus });
  const [setup, setSetup] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [confirm, setConfirm] = useState<'disable' | 'regenerate' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const email = session.data?.user?.email ?? '';
  const run = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await fn();
      await status.refetch();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <PageHeader
        title="Account"
        summary={session.data?.user?.name ?? ''}
        phoneParent={{ label: 'Back', to: '/' }}
      />
      <ScrollPage>
        <div className="flex min-w-0 max-w-5xl flex-col gap-6 px-4 pb-6 pt-1 md:gap-9 md:p-10">
          <Profile />
          <section className="flex flex-col gap-2">
            <SectionHeading title="Needs attention" />
            <Link className="text-accent-text" to="/attention" search={{ state: 'closed' }}>
              Resolved items →
            </Link>
            <Link className="text-accent-text" to="/attention" search={{ preferences: true }}>
              Notification preferences →
            </Link>
          </section>
          <section aria-labelledby="account-workspaces" className="flex flex-col gap-2 md:hidden">
            <h2 id="account-workspaces" className="text-base text-muted">
              Your workspaces
            </h2>
            <div className="overflow-hidden rounded-admin-card-m bg-panel">
              {session.data?.workspaces?.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-current={item.id === workspace?.id ? 'true' : undefined}
                  disabled={switchWorkspace.isPending}
                  onClick={() => {
                    if (item.id !== workspace?.id) switchWorkspace.mutate(item.id);
                  }}
                  className="flex min-h-admin-row-m w-full items-center gap-3 border-b border-rule px-3.5 py-3 text-left last:border-b-0 disabled:opacity-45"
                >
                  <span
                    aria-hidden="true"
                    className="flex size-workspace-m shrink-0 items-center justify-center rounded-control bg-solid text-base font-semibold text-solid-ink"
                  >
                    {firstCharacter(item.name).toUpperCase()}
                  </span>
                  <span className="min-w-0 grow break-words text-admin-row-m">{item.name}</span>
                  {item.id === workspace?.id && (
                    <span aria-hidden="true" className="text-accent-text">
                      ✓
                    </span>
                  )}
                </button>
              ))}
            </div>
          </section>
          <section aria-labelledby="account-sign-in" className="flex flex-col gap-2 md:hidden">
            <h2 id="account-sign-in" className="text-base text-muted">
              Sign-in
            </h2>
            <div className="overflow-hidden rounded-admin-card-m bg-panel">
              {status.data?.passkeysAllowed && (
                <button
                  type="button"
                  aria-expanded={section === 'passkeys'}
                  aria-controls="account-sign-in-details"
                  onClick={(event) => {
                    sectionOpener.current = event.currentTarget;
                    setSection(section === 'passkeys' ? null : 'passkeys');
                  }}
                  className="flex min-h-admin-row-m w-full items-center gap-3 border-b border-rule px-3.5 py-3 text-left"
                >
                  <span className="grow text-admin-row-m">Passkeys</span>
                  <span className="text-base text-muted">{status.data.passkeys}</span>
                  <span aria-hidden="true" className="text-section-m text-muted">
                    ›
                  </span>
                </button>
              )}
              <button
                type="button"
                aria-expanded={section === 'two-factor'}
                aria-controls="account-sign-in-details"
                onClick={(event) => {
                  sectionOpener.current = event.currentTarget;
                  setSection(section === 'two-factor' ? null : 'two-factor');
                }}
                className="flex min-h-admin-row-m w-full items-center gap-3 px-3.5 py-3 text-left"
              >
                <span className="grow text-admin-row-m">Two-step sign-in</span>
                <span
                  className={cx('text-base', status.data?.enabled ? 'text-healthy' : 'text-muted')}
                >
                  {status.isPending
                    ? 'Loading…'
                    : status.data
                      ? status.data.enabled
                        ? 'On'
                        : 'Off'
                      : 'Unavailable'}
                </span>
                <span aria-hidden="true" className="text-section-m text-muted">
                  ›
                </span>
              </button>
            </div>
          </section>
          <header className="hidden md:block">
            <h2 className="text-title font-semibold">Your sign-in</h2>
            <p className="mt-1 text-base text-muted">
              How you get into {activeWorkspace(session.data)?.name ?? 'your workspace'} on Datum.
            </p>
          </header>
          <FactorError error={error ?? status.error} email={email} callback="/account" />
          <section className="hidden flex-col gap-4 md:flex">
            <div>
              <h3 className="text-base font-semibold">Email</h3>
              <p className="mt-1 text-fine text-muted">Where your sign-in links go.</p>
            </div>
            <div className="flex h-row items-center justify-between gap-4 rounded-sheet border border-rule px-4">
              <span className="truncate font-medium" title={email}>
                {email}
              </span>
              <span className="text-fine text-muted">Verified</span>
            </div>
          </section>
          <section
            id="account-sign-in-details"
            ref={signIn}
            tabIndex={-1}
            className={cx('flex-col gap-4 md:flex', section ? 'flex' : 'hidden')}
          >
            <div>
              <h3 className="text-base font-semibold">
                <span className="hidden md:inline">Two-factor</span>
                <span className="md:hidden">
                  {section === 'passkeys' ? 'Passkeys' : 'Two-step sign-in'}
                </span>
              </h3>
              <button
                type="button"
                className="mt-2 text-base text-accent-text md:hidden"
                onClick={() => {
                  setSection(null);
                  sectionOpener.current?.focus();
                }}
              >
                Close sign-in details
              </button>
              <p className="mt-1 text-fine text-muted">
                A second step after your email link. SSO sign-ins skip it.
              </p>
            </div>
            <div className="overflow-hidden rounded-sheet border border-rule">
              <div
                className={cx(
                  'min-h-row flex-wrap items-center gap-4 px-4 py-3 md:flex',
                  section === 'passkeys' ? 'hidden' : 'flex',
                )}
              >
                <div className="min-w-0 grow">
                  <p className="font-medium">Authenticator app</p>
                  <p className="text-fine text-muted">A 6-digit code from your phone.</p>
                </div>
                <span className="text-base">
                  {status.isPending
                    ? 'Loading…'
                    : !status.data
                      ? 'Unavailable'
                      : status.data.totpEnabled
                        ? 'On'
                        : 'Not set up'}
                </span>
                <Control
                  disabled={busy || !status.data}
                  onClick={() =>
                    status.data?.totpEnabled ? setConfirm('disable') : setSetup(true)
                  }
                >
                  {status.data?.totpEnabled ? 'Remove' : 'Set up'}
                </Control>
              </div>
              {status.data?.passkeysAllowed && (
                <div className={cx('md:contents', section !== 'passkeys' && 'hidden')}>
                  <Passkeys
                    email={email}
                    onCodes={setCodes}
                    onChange={() => {
                      void status.refetch();
                      void session.refetch();
                    }}
                  />
                </div>
              )}
              <div className="flex min-h-row flex-wrap items-center gap-4 border-t border-rule px-4 py-3">
                <div className="min-w-0 grow">
                  <p className="font-medium">Backup codes</p>
                  <p className="text-fine text-muted">Each code works once.</p>
                </div>
                <span className="text-base tabular-nums">
                  {status.isPending
                    ? 'Loading…'
                    : !status.data
                      ? 'Unavailable'
                      : status.data.enabled
                        ? `${status.data.backupCodesRemaining} left`
                        : 'None'}
                </span>
                <Control
                  disabled={busy || !status.data?.enabled}
                  onClick={() =>
                    void run(async () => {
                      setCodes((await viewBackupCodes()).backupCodes);
                    })
                  }
                >
                  View
                </Control>
                <Control
                  disabled={busy || !status.data?.enabled}
                  onClick={() => setConfirm('regenerate')}
                >
                  Regenerate
                </Control>
              </div>
            </div>
          </section>
          <Control
            variant="bare"
            disabled={signOut.isPending}
            onClick={() => signOut.mutate()}
            className="max-md:min-h-admin-row-m max-md:rounded-admin-card-m max-md:bg-panel max-md:px-3.5 max-md:py-3 max-md:text-admin-row-m max-md:text-danger md:self-start md:border md:border-rule md:hover:bg-wash"
          >
            {signOut.isPending ? 'Signing out…' : 'Sign out'}
          </Control>
          {(switchWorkspace.error || signOut.error) && (
            <ErrorLine>{(switchWorkspace.error || signOut.error)?.message}</ErrorLine>
          )}
        </div>
      </ScrollPage>
      {setup && (
        <Overlay title="Set up an authenticator app" side onClose={() => setSetup(false)}>
          <p className="text-base text-muted">Any app that shows 6-digit codes works.</p>
          <AuthenticatorSetup
            email={email}
            onDone={() => {
              setSetup(false);
              void status.refetch();
            }}
          />
        </Overlay>
      )}
      {codes && (
        <Overlay title="Save your backup codes" side onClose={() => setCodes(null)}>
          <BackupCodes codes={codes} onDone={() => setCodes(null)} />
        </Overlay>
      )}
      {confirm && (
        <Confirm
          title={
            confirm === 'disable' ? 'Remove your authenticator app?' : 'Replace your backup codes?'
          }
          action={confirm === 'disable' ? 'Remove authenticator' : 'Regenerate codes'}
          busy={busy}
          onClose={() => setConfirm(null)}
          onConfirm={() => {
            const operation = confirm;
            setConfirm(null);
            void run(async () => {
              if (operation === 'disable') {
                await disableTwoFactor();
                await session.refetch();
              } else setCodes((await regenerateBackupCodes()).backupCodes);
            });
          }}
        >
          {confirm === 'disable'
            ? 'Your authenticator stops working. Passkeys and their backup codes keep working; if no factor remains, backup codes stop working too. Workspaces that require two-factor will ask you to set it up again.'
            : 'All your old backup codes stop working. Save the new codes before closing this page.'}
        </Confirm>
      )}
    </>
  );
}
