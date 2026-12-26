import { useRef, useState } from 'react';
import { AuthError, sendMagicLink } from '../../api/auth.js';
import { Checkbox } from '../../ui/Checkbox.js';
import { CopyButton } from '../../ui/Copy.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { Control } from '../../ui/primitives.js';
import styles from '../SignIn.module.css';

export function CodeInput({
  value,
  onChange,
}: {
  value: string;
  onChange: (code: string) => void;
}) {
  const inputs = useRef<(HTMLInputElement | null)[]>([]);
  return (
    <fieldset
      className={`flex min-w-0 max-w-full gap-2 ${styles.codeInputs}`}
      aria-label="Authenticator code"
    >
      {[0, 1, 2, 3, 4, 5].map((index) => (
        <input
          key={index}
          ref={(node) => {
            inputs.current[index] = node;
          }}
          aria-label={`Digit ${index + 1}`}
          inputMode="numeric"
          autoComplete={index === 0 ? 'one-time-code' : 'off'}
          value={value[index] ?? ''}
          maxLength={6}
          onFocus={(event) => event.currentTarget.select()}
          className={`h-row w-full min-w-0 max-w-14 rounded-control border border-rule bg-ground text-center font-mono text-title text-ink focus:border-accent focus:outline-none ${index === 3 ? 'ml-2' : ''}`}
          onChange={(event) => {
            const digits = event.target.value.replace(/\D/g, '');
            if (digits.length > 1) {
              onChange(digits.slice(0, 6));
              inputs.current[Math.min(5, digits.length)]?.focus();
            } else {
              onChange((value.slice(0, index) + digits + value.slice(index + 1)).slice(0, 6));
              if (digits) inputs.current[Math.min(5, index + 1)]?.focus();
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Backspace' && !value[index])
              inputs.current[Math.max(0, index - 1)]?.focus();
          }}
          onPaste={(event) => {
            const digits = event.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
            if (digits) {
              event.preventDefault();
              onChange(digits);
              inputs.current[Math.min(5, digits.length)]?.focus();
            }
          }}
        />
      ))}
    </fieldset>
  );
}

export function BackupCodes({
  codes,
  onDone,
  required = false,
}: {
  codes: string[];
  onDone: () => void;
  required?: boolean;
}) {
  const [saved, setSaved] = useState(false);
  const text = codes.join('\n');
  const download = () => {
    const url = URL.createObjectURL(
      new Blob([`Datum backup codes\nEach code works once.\n\n${text}\n`], { type: 'text/plain' }),
    );
    const link = document.createElement('a');
    link.href = url;
    link.download = 'datum-backup-codes.txt';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <div className="flex flex-col gap-6">
      <p className="text-base">Two-factor sign-in is on. Save these codes somewhere safe.</p>
      <ol className="grid grid-flow-col grid-rows-5 gap-x-6 gap-y-3 rounded-sheet border border-rule p-6 font-mono text-base">
        {codes.map((code, index) => (
          <li key={code} className="whitespace-nowrap">
            <span className="mr-3 text-muted">{index + 1}</span>
            {code}
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap items-center gap-2">
        <Control onClick={download}>Download</Control>
        <CopyButton
          value={text}
          label="Copy codes"
          failed="Could not copy. Download the codes instead."
        />
        <span className="text-fine text-muted">Each code works once.</span>
      </div>
      <Checkbox
        label="I've saved my backup codes"
        checked={saved}
        onChange={(event) => setSaved(event.target.checked)}
      />
      <Control className={styles.factorPrimary} variant="accent" disabled={!saved} onClick={onDone}>
        {required ? 'Continue to Datum →' : 'Done'}
      </Control>
    </div>
  );
}

export function FactorError({
  error,
  email,
  callback,
}: {
  error: unknown;
  email: string;
  callback: string;
}) {
  const [sent, setSent] = useState(false);
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState('');
  if (!error) return null;
  return (
    <div className="flex flex-col gap-2 text-base">
      <ErrorLine>{error instanceof Error ? error.message : 'Please try again.'}</ErrorLine>
      {error instanceof AuthError && error.code === 'FRESH_SESSION_REQUIRED' && (
        <>
          <Control
            className="self-start"
            disabled={sending || sent}
            onClick={async () => {
              setSending(true);
              try {
                await sendMagicLink(email, callback);
                setSent(true);
              } catch (err) {
                setFailure(err instanceof Error ? err.message : 'Could not send a sign-in link.');
              } finally {
                setSending(false);
              }
            }}
          >
            {sent ? 'Check your inbox' : sending ? 'Sending…' : 'Send a fresh sign-in link'}
          </Control>
          {failure && <ErrorLine>{failure}</ErrorLine>}
        </>
      )}
    </div>
  );
}
