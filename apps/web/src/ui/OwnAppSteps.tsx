import type { ReactNode } from 'react';
import type { ConnectorSetup } from '../api/sources.js';
import { useCopyText } from '../lib/clipboard.js';
import { Control, cx } from './primitives.js';

type Guide = NonNullable<ConnectorSetup['ownApp']>;

export function SetupValues({ values }: { values: Guide['steps'][number]['values'] }) {
  const copy = useCopyText();
  return (
    <dl className="flex min-w-0 flex-col gap-3 text-base">
      {values.map((row) => (
        <div key={row.label} className="grid min-w-0 gap-2 sm:grid-cols-[112px_minmax(0,1fr)]">
          <dt className="pt-2 text-fine text-muted">{row.label}</dt>
          <dd className="min-w-0">
            <div className="flex min-w-0 items-start gap-2">
              {row.copy ? (
                <textarea
                  aria-label={row.label}
                  readOnly
                  rows={1}
                  value={Array.isArray(row.value) ? row.value.join('\n') : row.value}
                  onFocus={(event) => event.currentTarget.select()}
                  className={cx(
                    'min-w-0 grow rounded-control border border-rule bg-wash px-2 py-2 text-fine',
                    row.mono !== false && 'font-mono',
                  )}
                />
              ) : Array.isArray(row.value) ? (
                <div className="flex flex-wrap gap-1">
                  {row.value.map((value) => (
                    <span
                      key={value}
                      className={cx(
                        'rounded-chip bg-wash px-2 py-1 text-fine',
                        row.mono && 'font-mono',
                      )}
                    >
                      {value}
                    </span>
                  ))}
                </div>
              ) : (
                <span
                  className={cx(
                    'whitespace-pre-wrap break-words py-2',
                    row.mono && 'font-mono text-fine',
                  )}
                >
                  {row.value}
                </span>
              )}
              {row.copy && (
                <Control
                  aria-label={`Copy ${row.label}`}
                  onClick={() =>
                    void copy(
                      Array.isArray(row.value) ? row.value.join('\n') : row.value,
                      'Select the value and copy it manually.',
                    )
                  }
                >
                  Copy
                </Control>
              )}
            </div>
            {row.note && <p className="mt-2 text-fine text-muted">{row.note}</p>}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Form fields stay owned by the caller; the descriptor chooses their step. */
export function OwnAppSteps({
  guide,
  connected = false,
  renderInputs,
  afterConnect,
}: {
  guide: Guide;
  connected?: boolean;
  renderInputs: (names: string[]) => ReactNode;
  afterConnect?: ReactNode;
}) {
  return (
    <ol className="flex min-w-0 flex-col gap-6">
      {guide.steps.map((step, index) => (
        <li
          key={step.title}
          className={cx('flex min-w-0 gap-3', step.afterConnect && !connected && 'text-muted')}
        >
          <span
            aria-hidden="true"
            className={cx(
              'flex size-6 shrink-0 items-center justify-center rounded-full border text-fine font-semibold',
              step.afterConnect && !connected ? 'border-rule' : 'border-ink bg-ink text-ground',
            )}
          >
            {index + 1}
          </span>
          <section
            aria-label={`${index + 1}. ${step.title}`}
            className="flex min-w-0 grow flex-col gap-3 border-l border-rule pl-3 pb-2"
          >
            <div>
              <h3 className="text-base font-semibold">{step.title}</h3>
              <p className="mt-1 text-fine text-muted">{step.instruction}</p>
            </div>
            <SetupValues values={step.values} />
            {step.warning && (
              <p className="rounded-control bg-wash p-3 text-fine text-ink">{step.warning}</p>
            )}
            {step.link && (
              <a
                href={step.link.url}
                target="_blank"
                rel="noreferrer"
                className="self-start rounded-control border border-rule px-3 py-2 text-base text-ink"
              >
                {step.link.label} ↗
              </a>
            )}
            {step.inputs && renderInputs(step.inputs)}
            {step.afterConnect && connected && afterConnect}
          </section>
        </li>
      ))}
    </ol>
  );
}

export function SetupCliFooter({ kind }: { kind: string }) {
  return (
    <div className="mt-3 border-t border-rule pt-4 text-fine">
      <p className="text-muted">The same values for an agent or a terminal:</p>
      <code className="mt-2 block break-all">ocmgr connection setup {kind} --json</code>
    </div>
  );
}
