import { CopyField } from '../../ui/Copy.js';
import { cx } from '../../ui/primitives.js';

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

/** The server's start URL for this provider (also `ocmgr sso provider show --json`). */
export function SsoStartUrl({ startUrl }: { startUrl: string }) {
  return (
    <div className="flex flex-col gap-2">
      <CopyField label="Sign-in start URL" value={startUrl} />
      <p className="text-fine text-muted">Initiate login URI / Application login URI</p>
    </div>
  );
}
