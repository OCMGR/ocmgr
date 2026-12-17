import type { UseQueryResult } from '@tanstack/react-query';
import { useId } from 'react';
import type { DiscoveredTargets } from '../api/client.js';
import { messagingLabel, provider, teamLabel } from '../lib/messaging.js';
import { uiErrorMessage } from '../lib/ui-error-text.js';
import { Control } from './primitives.js';
import { Tooltip } from './Tooltip.js';

/** The look of every field in a send or routing form. */
export const formFieldClass =
  'rounded-control border border-rule bg-ground px-3 py-2 text-base text-ink outline-none focus:border-accent';

type MessagingChoice = { id: string; name: string; kind?: string; connector?: string | null };
export function MessagingConnectionSelect({
  connections,
  connectionId,
  disabled,
  onChange,
}: {
  connections: MessagingChoice[];
  connectionId: string | undefined;
  disabled: boolean;
  onChange: (id: string) => void;
}) {
  if (connections.length < 2) return null;
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-base text-muted">From</span>
      <select
        aria-label={`${messagingLabel(connections)} connection`}
        disabled={disabled}
        value={connectionId ?? ''}
        onChange={(e) => onChange(e.target.value)}
        className={formFieldClass}
      >
        {connections.map((c) => (
          <option key={c.id} value={c.id}>
            {provider(c) === 'Teams' ? 'Teams · ' : ''}
            {c.name}
          </option>
        ))}
      </select>
    </label>
  );
}

export function DestinationSummary({
  connection,
  details,
  target,
}: {
  connection: MessagingChoice | undefined;
  details?: Record<string, unknown> | undefined;
  target?: string | undefined;
}) {
  if (!connection) return null;
  const service = provider(connection);
  const team = teamLabel(details);
  return (
    <span className="block rounded-control bg-wash px-3 py-2 text-cell" aria-live="polite">
      <strong>
        {service} · {team ?? `via ${connection.name}`}
      </strong>
      {target && <> → {target}</>}
      {team && team !== connection.name && (
        <span className="block text-fine text-muted">Via {connection.name}</span>
      )}
      {!team && details && (
        <span className="block text-fine text-muted">
          {service === 'Teams'
            ? 'Team name unavailable. Check the connection before posting. If it lacks permission to read team names, reconnect.'
            : 'Workspace name unavailable. Check the Slack connection before posting.'}
        </span>
      )}
    </span>
  );
}

export type SlackTargetKind = 'channel' | 'user';

/**
 * Where a routing card goes: the connection, a channel or a colleague, chosen
 * from the connection's own `discover` answer. The "Send X" dialog and the
 * routing rule form both use it, so they look and behave the same.
 *
 * `discover` has already left out bots, deactivated accounts and everybody
 * who is not on this customer's own team, so "a colleague" can only be staff.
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
  help,
  docsHref,
  search = '',
}: {
  connections: MessagingChoice[];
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
  help: string;
  docsHref: string;
  /** Narrows the listed options by name, for a separate search box. */
  search?: string;
}) {
  const current = connections.find((c) => c.id === connectionId);
  const service = provider(current);
  const options = (targets.data?.targets ?? []).filter((t) => t.kind === kind && t.selectable);
  const held = value !== '' && !options.some((t) => t.id === value);
  const selected = options.find((t) => t.id === value);
  const destination = selected
    ? kind === 'user'
      ? `DM · ${selected.name}`
      : `#${selected.name}`
    : held
      ? heldLabel
      : undefined;
  const label = kind === 'channel' ? 'Channel' : 'Person';
  const fieldId = useId();

  return (
    <>
      <MessagingConnectionSelect
        connections={connections}
        connectionId={connectionId}
        disabled={disabled}
        onChange={onConnectionChange}
      />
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
        <select
          id={fieldId}
          aria-label={label}
          disabled={disabled || !options.length}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className={formFieldClass}
        >
          <option value="">
            {targets.isPending
              ? `Asking ${service}…`
              : options.length === 0
                ? 'Nothing to send to'
                : 'Choose…'}
          </option>
          {held && (
            <option value={value}>
              {heldLabel ?? (kind === 'user' ? 'Saved colleague' : 'Saved channel')}
            </option>
          )}
          {options
            .filter((t) => t.id === value || t.name.toLowerCase().includes(search.toLowerCase()))
            .map((t) => (
              <option key={t.id} value={t.id}>
                {kind === 'channel' ? `#${t.name}` : t.name}
                {t.note !== undefined ? ` · ${t.note}` : ''}
              </option>
            ))}
        </select>
      </div>
      <DestinationSummary
        connection={current}
        details={targets.data?.details}
        target={destination}
      />
      {targets.isSuccess && !options.length && (
        <p className="text-fine text-muted">
          {kind === 'user'
            ? `Sync the ${service} roster and mark colleagues as team in Datum to send direct messages.${service === 'Teams' ? ' Choose someone other than the connected sender.' : ''}`
            : `No available channels. Check the connected account’s access to this ${service === 'Teams' ? 'team' : 'workspace'}.`}
        </p>
      )}
      {targets.isError && (
        <p role="alert" className="text-base text-ink">
          Could not read the {service} {kind === 'user' ? 'roster' : 'channels'}.{' '}
          {uiErrorMessage(targets.error)}{' '}
          <button type="button" className="text-accent-text" onClick={() => void targets.refetch()}>
            Try again
          </button>
        </p>
      )}
    </>
  );
}
