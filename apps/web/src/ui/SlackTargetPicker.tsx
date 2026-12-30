import type { UseQueryResult } from '@tanstack/react-query';
import { useId } from 'react';
import type { DiscoveredTargets } from '../api/client.js';
import { messagingLabel, provider, teamLabel } from '../lib/messaging.js';
import { uiErrorMessage } from '../lib/ui-error-text.js';
import { missingChoice } from '../lib/use-edit-form.js';
import { Field, Select } from './Field.js';
import { ErrorLine } from './FormMessage.js';
import { HeldOption } from './HeldOption.js';
import { Segmented } from './LogTable.js';
import { Tooltip } from './Tooltip.js';

type MessagingChoice = { id: string; name: string; kind?: string; connector?: string | null };
export function MessagingConnectionSelect({
  connections,
  connectionsLoaded,
  connectionId,
  disabled,
  onChange,
}: {
  connections: MessagingChoice[];
  connectionsLoaded: boolean;
  connectionId: string | undefined;
  disabled: boolean;
  onChange: (id: string) => void;
}) {
  const missing = missingChoice(
    connectionId ?? '',
    connections.map((c) => c.id),
  );
  if (connections.length < 2 && !missing) return null;
  return (
    <Field label="From">
      <Select
        label={`${messagingLabel(connections)} connection`}
        disabled={disabled}
        value={connectionId ?? ''}
        onChange={(e) => onChange(e.target.value)}
      >
        <HeldOption
          value={connectionId ?? ''}
          choices={connections.map((c) => c.id)}
          loaded={connectionsLoaded}
          unavailable="Saved connection unavailable"
        />
        {connections.map((c) => (
          <option key={c.id} value={c.id}>
            {provider(c) === 'Teams' ? 'Teams · ' : ''}
            {c.name}
          </option>
        ))}
      </Select>
    </Field>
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
  connectionsLoaded,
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
  connectionsLoaded: boolean;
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
  const savedLabel = heldLabel ?? (kind === 'user' ? 'Saved colleague' : 'Saved channel');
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
        connectionsLoaded={connectionsLoaded}
        connections={connections}
        connectionId={connectionId}
        disabled={disabled}
        onChange={onConnectionChange}
      />
      <Segmented
        label="Send to"
        disabled={disabled}
        value={kind}
        onChange={(next) => {
          if (next !== kind) onKindChange(next);
        }}
        options={[
          { value: 'channel', label: 'To a channel' },
          { value: 'user', label: 'To a colleague' },
        ]}
      />

      <div className="flex flex-col gap-1.5">
        <label htmlFor={fieldId} className="text-fine font-medium text-muted">
          <Tooltip content={help} docsHref={docsHref}>
            {label}
          </Tooltip>
        </label>
        <Select
          id={fieldId}
          label={label}
          disabled={disabled || !options.length}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">
            {targets.isPending
              ? `Asking ${service}…`
              : options.length === 0
                ? 'Nothing to send to'
                : 'Choose…'}
          </option>
          <HeldOption
            value={value}
            choices={options.map((t) => t.id)}
            loaded={targets.isSuccess}
            label={savedLabel}
            unavailable={`${savedLabel} (not listed)`}
          />
          {options
            .filter((t) => t.id === value || t.name.toLowerCase().includes(search.toLowerCase()))
            .map((t) => (
              <option key={t.id} value={t.id}>
                {kind === 'channel' ? `#${t.name}` : t.name}
                {t.note !== undefined ? ` · ${t.note}` : ''}
              </option>
            ))}
        </Select>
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
        <ErrorLine onRetry={() => void targets.refetch()}>
          Could not read the {service} {kind === 'user' ? 'roster' : 'channels'}.{' '}
          {uiErrorMessage(targets.error)}
        </ErrorLine>
      )}
    </>
  );
}
