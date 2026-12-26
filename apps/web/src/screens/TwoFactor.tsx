import '@fontsource-variable/inter-tight';
import '@fontsource-variable/parkinsans';
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { twoFactorStatus, verifyTwoFactor } from '../api/auth.js';
import {
  addPasskey,
  passkeysSupported,
  signInWithPasskey,
  verifyPasskeyFactor,
} from '../api/passkeys.js';
import { useSession, useSignOut } from '../api/session.js';
import { localCallback } from '../api/two-factor.js';
import { usePageTitle } from '../lib/page-title.js';
import { Checkbox } from '../ui/Checkbox.js';
import { TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { ToastHost } from '../ui/Toast.js';
import styles from './SignIn.module.css';
import { BackupCodes, CodeInput, FactorError } from './two-factor/fields.js';
import { AuthenticatorSetup } from './two-factor/setup.js';

export function FactorFrame({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  usePageTitle(title);
  return (
    <ToastHost>
      <div className={styles.screen} data-brand="datum">
        <aside className={styles.rail}>
          <a className={styles.wordmark} href="https://ocmgr.com/" aria-label="OCMGR home">
            <span className="sr-only">OCMGR home</span>
            <span aria-hidden="true">O</span>
            <span aria-hidden="true">C</span>
            <span aria-hidden="true">M</span>
            <span aria-hidden="true">G</span>
            <span aria-hidden="true">R</span>
          </a>
          <nav className={styles.nav}>
            <a className={styles.homeLink} href="https://ocmgr.com/">
              ← ocmgr.com
            </a>
            <a className={styles.docsLink} href="https://ocmgr.com/docs">
              Docs ↗
            </a>
          </nav>
        </aside>
        <main className={styles.main}>
          <div className={styles.centre}>
            <div className={styles.column}>
              <header className={styles.heading}>
                <div className={styles.datum} aria-hidden="true">
                  <span>D</span>
                  <span>A</span>
                  <span>T</span>
                  <span>U</span>
                  <span>M</span>
                </div>
                <h1>{title}</h1>
                <p className={styles.host}>{window.location.host}</p>
                <p>{description}</p>
              </header>
              <div className={styles.factorArea}>{children}</div>
            </div>
          </div>
        </main>
      </div>
    </ToastHost>
  );
}

export function TwoFactorChallenge() {
  const status = useQuery({
    queryKey: ['auth', 'challenge-factors'],
    queryFn: twoFactorStatus,
    retry: false,
  });
  const [code, setCode] = useState('');
  const [useBackup, setUseBackup] = useState(false);
  const hasTotp = !status.data?.passkeys || status.data.totpEnabled !== false;
  const backup = useBackup || !hasTotp;
  const [trust, setTrust] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const callback = localCallback(
    new URLSearchParams(globalThis.location.search).get('callbackURL'),
  );
  return (
    <FactorFrame
      title="One more step"
      description={
        backup
          ? 'Enter one of your backup codes. Each code works once.'
          : 'Enter the 6-digit code from your authenticator app.'
      }
    >
      <form
        className="flex flex-col gap-7"
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy) return;
          setBusy(true);
          setError('');
          try {
            await verifyTwoFactor(code.trim(), backup, trust);
            globalThis.location.assign(callback);
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not verify the code.');
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="flex flex-col gap-3">
          <label htmlFor={backup ? 'backup-code' : undefined}>
            {backup ? 'Backup code' : 'Authenticator code'}
          </label>
          {backup ? (
            <TextInput
              id="backup-code"
              autoComplete="off"
              value={code}
              onChange={(event) => setCode(event.target.value)}
            />
          ) : (
            <CodeInput value={code} onChange={setCode} />
          )}
        </div>
        <Checkbox
          label="Trust this device for 30 days"
          checked={trust}
          onChange={(event) => setTrust(event.target.checked)}
        />
        {error && <ErrorLine>{error}</ErrorLine>}
        <button
          type="submit"
          className={styles.submit}
          disabled={busy || (backup ? !code.trim() : code.length !== 6)}
        >
          {busy ? 'Verifying…' : 'Verify →'}
        </button>
        {hasTotp && (
          <button
            type="button"
            className={styles.secondary}
            onClick={() => {
              setUseBackup(!backup);
              setCode('');
              setError('');
            }}
          >
            {backup ? 'Use an authenticator code' : 'Use a backup code'}
          </button>
        )}
        {!!status.data?.passkeys && (
          <button
            type="button"
            className="self-start underline"
            disabled={busy || !passkeysSupported()}
            onClick={async () => {
              if (busy) return;
              setBusy(true);
              setError('');
              try {
                await verifyPasskeyFactor(trust);
                globalThis.location.assign(callback);
              } catch {
                setError("That passkey didn't work. Try again or use a code.");
              } finally {
                setBusy(false);
              }
            }}
          >
            Use a passkey
          </button>
        )}
        <a href="/" className="self-start underline">
          Start again
        </a>
      </form>
    </FactorFrame>
  );
}

export function RequiredTwoFactor() {
  const session = useSession();
  const signOut = useSignOut();
  const [codes, setCodes] = useState(false);
  const [method, setMethod] = useState<'authenticator' | null>(null);
  const [passkeyCodes, setPasskeyCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const status = useQuery({ queryKey: ['auth', 'two-factor-status'], queryFn: twoFactorStatus });
  const query = new URLSearchParams(globalThis.location.search);
  const callback = localCallback(
    query.get('callbackURL'),
    globalThis.location.pathname.startsWith('/two-factor')
      ? '/'
      : globalThis.location.pathname + globalThis.location.search,
  );
  return (
    <FactorFrame
      title={
        codes
          ? 'Save your codes'
          : session.data?.twoFactorEnabled
            ? 'Verify your sign-in'
            : 'Set up two-factor'
      }
      description={
        codes
          ? 'Two-factor is on. If you lose your phone, each of these codes gets you in once.'
          : session.data?.twoFactorEnabled
            ? 'Use an existing factor to continue.'
            : 'This sign-in needs two-factor. Set it up to continue.'
      }
    >
      <FactorError error={error} email={session.data?.user?.email ?? ''} callback={callback} />
      {passkeyCodes ? (
        <BackupCodes
          codes={passkeyCodes}
          required
          onDone={() => globalThis.location.assign(callback)}
        />
      ) : (
        <>
          {status.data?.passkeysAllowed &&
            (!session.data?.twoFactorEnabled || status.data.passkeys > 0) &&
            !codes && (
              <button
                type="button"
                className={styles.submit}
                disabled={busy || !passkeysSupported()}
                onClick={async () => {
                  setBusy(true);
                  setError(null);
                  try {
                    if (session.data?.twoFactorEnabled) {
                      await signInWithPasskey();
                      globalThis.location.assign(callback);
                    } else {
                      const result = await addPasskey();
                      if (result.backupCodes) {
                        setPasskeyCodes(result.backupCodes);
                        setCodes(true);
                      } else globalThis.location.assign(callback);
                    }
                  } catch (err) {
                    setError(err);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {session.data?.twoFactorEnabled ? 'Sign in with a passkey' : 'Add passkey'}
              </button>
            )}
          {!method && !session.data?.twoFactorEnabled && (
            <button
              type="button"
              className="mt-4 underline"
              onClick={() => setMethod('authenticator')}
            >
              Set up an authenticator app
            </button>
          )}
          {(method || session.data?.twoFactorEnabled) && (
            <AuthenticatorSetup
              email={session.data?.user?.email ?? ''}
              alreadyEnabled={session.data?.twoFactorEnabled ?? false}
              onVerified={() => setCodes(true)}
              required
              callback={
                session.data?.twoFactorEnabled
                  ? callback
                  : `/two-factor/setup?callbackURL=${encodeURIComponent(callback)}`
              }
              onDone={() => globalThis.location.assign(callback)}
            />
          )}
        </>
      )}
      <p className="mt-7 text-fine">
        Signed in as {session.data?.user?.email}.{' '}
        <button
          type="button"
          className="underline"
          disabled={signOut.isPending}
          onClick={() => signOut.mutate(undefined, { onError: setError })}
        >
          Start again
        </button>
      </p>
    </FactorFrame>
  );
}
