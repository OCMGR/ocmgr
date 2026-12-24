import QRCode from 'qrcode';
import { useEffect, useRef, useState } from 'react';
import {
  AuthError,
  enableTwoFactor,
  type TwoFactorSetup,
  verifyTwoFactor,
} from '../../api/auth.js';
import { useCopyText } from '../../lib/clipboard.js';
import { Control } from '../../ui/primitives.js';
import { BackupCodes, CodeInput, FactorError } from './fields.js';

/** Secrets stay in this mounted component, never query caches or browser storage. */
export function AuthenticatorSetup({
  email,
  onDone,
  required = false,
  callback = '/account',
  alreadyEnabled = false,
  onVerified,
}: {
  email: string;
  onDone: () => void;
  required?: boolean;
  callback?: string;
  alreadyEnabled?: boolean;
  onVerified?: () => void;
}) {
  const [setup, setSetup] = useState<TwoFactorSetup | null>(null);
  const [qr, setQr] = useState('');
  const [code, setCode] = useState('');
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const started = useRef(false);
  const copy = useCopyText();
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (alreadyEnabled) {
      setError(
        new AuthError(
          403,
          'Sign in again to verify your existing authenticator.',
          'FRESH_SESSION_REQUIRED',
        ),
      );
      return;
    }
    void enableTwoFactor()
      .then(async (data) => {
        setSetup(data);
        setQr(
          await QRCode.toDataURL(data.totpURI, {
            width: 216,
            margin: 2,
            errorCorrectionLevel: 'M',
          }),
        );
      })
      .catch(setError);
  }, [alreadyEnabled]);
  useEffect(() => {
    if (verified) onVerified?.();
  }, [verified, onVerified]);
  if (verified && setup)
    return <BackupCodes codes={setup.backupCodes} onDone={onDone} required={required} />;
  const key = setup?.totpURI ? (new URL(setup.totpURI).searchParams.get('secret') ?? '') : '';
  return (
    <form
      className="flex flex-col gap-7"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy || code.length !== 6) return;
        setBusy(true);
        setError(null);
        try {
          await verifyTwoFactor(code);
          setVerified(true);
        } catch (err) {
          setError(err);
        } finally {
          setBusy(false);
        }
      }}
    >
      <FactorError error={error} email={email} callback={callback} />
      {!setup && !error ? (
        <p role="status">Preparing your authenticator…</p>
      ) : (
        setup && (
          <>
            <section className="flex flex-col gap-4">
              <h3 className="text-base font-semibold">1 · Scan this QR code with the app</h3>
              <div className="flex flex-wrap items-start gap-5">
                {qr && (
                  <img
                    src={qr}
                    width={216}
                    height={216}
                    alt="Scan this QR code with your authenticator app"
                    className="rounded-sheet border border-rule"
                  />
                )}
                <div className="flex min-w-[13rem] flex-1 flex-col gap-3">
                  <p className="text-fine text-muted">Can't scan it? Enter this key instead.</p>
                  <code className="break-all rounded-control border border-rule p-3 font-mono text-base">
                    {key.match(/.{1,4}/g)?.join(' ')}
                  </code>
                  <Control
                    className="self-start"
                    onClick={() =>
                      void copy(key, 'Could not copy. Select the key and copy it manually.')
                    }
                  >
                    Copy
                  </Control>
                  <p className="text-fine text-muted">Account: {email} · Datum</p>
                </div>
              </div>
            </section>
            <section className="flex flex-col gap-4">
              <h3 className="text-base font-semibold">2 · Enter the 6-digit code it shows</h3>
              <CodeInput value={code} onChange={setCode} />
            </section>
            <div className="flex flex-wrap items-center justify-between gap-4">
              <p className="text-fine text-muted">The code changes every 30 seconds.</p>
              <Control type="submit" variant="accent" disabled={busy || code.length !== 6}>
                {busy ? 'Verifying…' : required ? 'Verify and continue →' : 'Verify'}
              </Control>
            </div>
            {required && <p className="text-fine text-muted">Next you'll save 10 backup codes.</p>}
          </>
        )
      )}
    </form>
  );
}
