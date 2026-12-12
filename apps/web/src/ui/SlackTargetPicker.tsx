import type { UseQueryResult } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type { DiscoveredTargets } from '../api/client.js';
import { Control, cx } from './primitives.js';
import { Tooltip } from './Tooltip.js';

/** The look of every field in a send or routing form. */
export const formFieldClass =
  'rounded-control border border-rule bg-ground px-3 py-2 text-base text-ink outline-none focus:border-accent';

export type SlackTargetKind = 'channel' | 'user';

/**
 * Where a Slack card goes: the connection, a channel or a colleague, chosen
 * from the connection's own `discover` answer. The "Send X" dialog and the
 * routing rule form both use it, so they look and behave the same.
 *
 * `discover` has already left out bots, deactivated accounts and everybody
 * who is not on this customer's own team, so "a colleague" can only be staff.
 * With `manualFallback`, a typed Slack id can also reach targets discovery
 * does not list, or stand in when discovery fails or returns no options.
 */
export function SlackTargetPicker({
  connections,
  connectionId,
  onConnectionChange,
  kind,
  onKindChange,
  value,
  onChange,
  targets,
  disabled = false,
  heldLabel,
  manualFallback = false,
  help,
  docsHref,
  search = '',
}: {
  connections: { id: string; name: string }[];
  connectionId: string | undefined;
  onConnectionChange: (id: string) => void;
  kind: SlackTargetKind;
  onKindChange: (kind: SlackTargetKind) => void;
  value: string;
  onChange: (id: string) => void;
  targets: UseQueryResult<DiscoveredTargets, Error>;
  disabled?: boolean;
  /** What to show for a saved value that `discover` does not list. */
  heldLabel?: string | undefined;
  manualFallback?: boolean;
  help: string;
  docsHref: string;
  /** Narrows the listed options by name, for a separate search box. */
  search?: string;
}) {
  const [typed, setTyped] = useState(false);
  const options = (targets.data?.targets ?? []).filter((t) => t.kind === kind && t.selectable);
  const held = value !== '' && !options.some((t) => t.id === value);
  const manual =
    manualFallback && (typed || targets.isError || (targets.isSuccess && options.length === 0));
  const label = kind === 'channel' ? 'Channel' : 'Person';
  const fieldId = useId();

  return (
    <>
      {connections.length > 1 && (
        <label className="flex flex-col gap-1.5">
          <span className="text-base text-muted">From</span>
          <select
            aria-label="Slack connection"
            disabled={disabled}
            value={connectionId ?? ''}
            onChange={(e) => {
              setTyped(false);
              onConnectionChange(e.target.value);
            }}
            className={formFieldClass}
          >
            {connections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
      )}

      <div className="flex items-center gap-2">
        {(['channel', 'user'] as const).map((k) => (
          <Control
            key={k}
            disabled={disabled}
            variant={k === kind ? 'solid' : 'outline'}
            aria-pressed={k === kind}
            onClick={() => {
              if (k !== kind) onKindChange(k);
            }}
          >
            {k === 'channel' ? 'To a channel' : 'To a colleague'}
          </Control>
        ))}
      </div>

      <div className="flex flex-col gap-1.5">
        <label htmlFor={fieldId} className="text-base text-muted">
          <Tooltip content={help} docsHref={docsHref}>
            {label}
          </Tooltip>
        </label>
        {manual ? (
          <input
            id={fieldId}
            aria-label={kind === 'user' ? 'Slack user id' : 'Channel id'}
            disabled={disabled}
            value={value}
            placeholder={kind === 'user' ? 'U0123456' : 'C0123456'}
            onChange={(e) => onChange(e.target.value.trim())}
            className={cx(formFieldClass, 'font-mono')}
          />
        ) : (
          <select
            id={fieldId}
            aria-label={label}
            disabled={disabled}
            value={value}
            onChange={(e) => {
              if (manualFallback && e.target.value === '__manual') setTyped(true);
              else onChange(e.target.value);
            }}
            className={formFieldClass}
          >
            <option value="">
              {targets.isPending
                ? 'Asking Slack…'
                : options.length === 0
                  ? 'Nothing to send to'
                  : 'Choose…'}
            </option>
            {held && <option value={value}>{heldLabel ?? value}</option>}
            {options
              .filter((t) => t.name.toLowerCase().includes(search.toLowerCase()))
              .map((t) => (
                <option key={t.id} value={t.id}>
                  {kind === 'channel' ? `#${t.name}` : t.name}
                  {t.note !== undefined ? ` · ${t.note}` : ''}
                </option>
              ))}
            {manualFallback && <option value="__manual">Enter a Slack id…</option>}
          </select>
        )}
        {manual && typed && !targets.isError && options.length > 0 && (
          <button
            type="button"
            disabled={disabled}
            className="self-start text-fine text-accent-text"
            onClick={() => setTyped(false)}
          >
            Choose from the list
          </button>
        )}
      </div>

      {targets.isError && (
        <p role="alert" className="text-base text-ink">
          Could not read that connection’s channels: {targets.error.message}
          {manual ? ' Enter a Slack id instead.' : ''}{' '}
          <button type="button" className="text-accent-text" onClick={() => void targets.refetch()}>
            Try again
          </button>
        </p>
      )}
    </>
  );
}
