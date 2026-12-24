import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { ConnectorSetup } from '../api/sources.js';
import { useCopyText } from '../lib/clipboard.js';
import { Control, cx } from './primitives.js';

type Guide = NonNullable<ConnectorSetup['ownApp']>;

function SetupValue({ row }: { row: Guide['steps'][number]['values'][number] }) {
  const copy = useCopyText();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const label = row.group ?? row.label;
  const text = Array.isArray(row.value) ? row.value.join('\n') : (row.value ?? '');
  const copyable =
    row.kind !== 'empty' &&
    row.kind !== 'after_connect' &&
    (row.copy ?? ['url', 'scope', 'scopes', 'events'].includes(row.kind ?? ''));
  const chips = Array.isArray(row.value) || row.kind === 'events';
  const boxed =
    ['url', 'scope', 'scopes'].includes(row.kind ?? '') ||
    (!row.kind && copyable) ||
    (copyable && row.mono);
  return (
    <div className="grid min-w-0 gap-2 sm:grid-cols-[112px_minmax(0,1fr)]">
      <dt className="pt-2 text-fine text-muted">{label}</dt>
      <dd className="min-w-0">
        <div className="flex min-w-0 items-start gap-2">
          {row.kind === 'empty' ? (
            <span className="py-2 text-muted">Leave empty</span>
          ) : row.kind === 'after_connect' ? (
            <input
              aria-label={label}
              disabled
              value={row.value ? text : 'Shown after you connect'}
              className="min-w-0 grow rounded-control border border-rule bg-wash px-2 py-2 text-fine text-muted"
            />
          ) : chips ? (
            <fieldset aria-label={label} className="flex grow flex-wrap gap-1">
              {(Array.isArray(row.value) ? row.value : text.split(/\s+/)).map((value) => (
                <span key={value} className="rounded-chip bg-wash px-2 py-1 font-mono text-fine">
                  {value}
                </span>
              ))}
            </fieldset>
          ) : boxed ? (
            <textarea
              aria-label={label}
              readOnly
              rows={text.includes('\n') ? Math.min(8, text.split('\n').length) : 1}
              value={text}
              onFocus={(event) => event.currentTarget.select()}
              className="min-w-0 grow rounded-control border border-rule bg-wash px-2 py-2 font-mono text-fine"
            />
          ) : (
            <span className="whitespace-pre-wrap break-words py-2">{text}</span>
          )}
          {copyable && (
            <Control
              aria-label={`Copy ${label}`}
              className="size-8 min-h-8 shrink-0 justify-center p-0!"
              onClick={async () => {
                if (await copy(text, 'Select the value and copy it manually.')) {
                  clearTimeout(timer.current);
                  setCopied(true);
                  timer.current = setTimeout(() => setCopied(false), 2000);
                }
              }}
            >
              <span aria-hidden="true">{copied ? '✓' : '⧉'}</span>
              <span className="sr-only">{copied ? 'Copied' : 'Copy'}</span>
            </Control>
          )}
        </div>
        {row.note && <p className="mt-2 text-fine text-muted">{row.note}</p>}
      </dd>
    </div>
  );
}

export function SetupValues({ values }: { values: Guide['steps'][number]['values'] }) {
  return (
    <dl className="flex min-w-0 flex-col gap-3 text-base">
      {values.map((row) => (
        <SetupValue key={`${row.group ?? ''}:${row.label}`} row={row} />
      ))}
    </dl>
  );
}

/** Read-only guidance for saved connections and destination authorization. */
export function SetupGuide({ setup }: { setup: ConnectorSetup }) {
  if (!setup.ownApp) return null;
  const steps = <OwnAppSteps guide={setup.ownApp} renderInputs={() => null} />;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {setup.instanceApp && setup.ownApp.instance && (
        <>
          <p>{setup.ownApp.instance.description}</p>
          <SetupValues values={setup.ownApp.instance.values} />
          <p className="text-fine text-muted">{setup.ownApp.instance.note}</p>
        </>
      )}
      {setup.instanceApp
        ? setup.ownApp.customerApp && (
            <details>
              <summary>Use your own {setup.ownApp.vendor} app</summary>
              <div className="mt-4">{steps}</div>
            </details>
          )
        : steps}
      <SetupCliFooter kind={setup.kind} />
    </div>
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
              <h3 className="text-base font-semibold">
                {step.title}
                {step.optional && (
                  <span className="ml-2 text-fine font-normal text-muted">Optional</span>
                )}
              </h3>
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
                className="pressable self-start rounded-control border border-rule px-3 py-2 text-base text-ink"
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
