import { Field, inputClass } from '../../ui/Field.js';
import { Control, CopyIcon, cx } from '../../ui/primitives.js';
import { useToast } from '../../ui/Toast.js';

export function LetterTile({ children }: { children: string }) {
  return (
    <span
      aria-hidden="true"
      className="flex size-9 shrink-0 items-center justify-center rounded-control bg-wash text-base font-semibold text-ink"
    >
      {children}
    </span>
  );
}
export function SsoStatus({ on, children }: { on: boolean; children: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-base text-ink">
      <span
        aria-hidden="true"
        className={cx('size-1.5 shrink-0 rounded-full', on ? 'bg-healthy' : 'border border-muted')}
      />
      {children}
    </span>
  );
}
export function SsoSteps({ labels, step }: { labels: string[]; step: number }) {
  return (
    <ol aria-label="Setup progress" className="flex flex-wrap items-center gap-4 py-3">
      {labels.map((label, i) => (
        <li
          key={label}
          aria-current={step === i ? 'step' : undefined}
          className={cx(
            'flex items-center gap-2 text-fine',
            i === step ? 'font-semibold text-ink' : 'text-muted',
          )}
        >
          <span className="flex size-6 items-center justify-center rounded-full bg-wash">
            {i < step ? '✓' : i + 1}
          </span>
          {label}
        </li>
      ))}
    </ol>
  );
}
export function CopyField({ label, value }: { label: string; value: string }) {
  const toast = useToast();
  return (
    <Field label={label} as="div">
      <div className="flex min-w-0 gap-2">
        <input
          aria-label={label}
          readOnly
          value={value}
          className={cx(inputClass, 'w-full min-w-0 font-mono text-fine')}
        />
        <Control
          aria-label={`Copy ${label.toLowerCase()}`}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(value);
              toast({ message: 'Copied.' });
            } catch {
              toast({
                message: 'Could not copy. Select the value and copy it manually.',
                tone: 'error',
              });
            }
          }}
        >
          <CopyIcon />
          Copy
        </Control>
      </div>
    </Field>
  );
}

/** The server's start URL for this provider (also `ocmgr sso provider show --json`). */
export function SsoStartUrl({ startUrl }: { startUrl: string }) {
  return (
    <div className="flex flex-col gap-2">
      <CopyField label="Sign-in start URL" value={startUrl} />
      <p className="text-fine text-muted">Initiate login URI / Application login URI</p>
    </div>
  );
}
