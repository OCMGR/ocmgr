import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { api, unwrap } from '../api/client.js';
import type { operations } from '../api/schema.js';
import type { ConnectorSetup } from '../api/sources.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

// Explicit opt-in: setup inputs also contain credentials, identity-scope pins,
// and settings with dedicated editors. None belong in a general settings form.
const EDITABLE: Record<string, readonly string[]> = {
  circle: ['posts', 'comments', 'events', 'enabled', 'monthlyRequestBudget', 'pageSize'],
};
type Input = ConnectorSetup['inputs'][number];
type Values = Record<string, string>;
type ImportResult = operations['run_backfill']['responses'][202]['content']['application/json'];
const read = (inputs: Input[], config: Record<string, unknown>): Values =>
  Object.fromEntries(inputs.map(({ name }) => [name, String(config[name] ?? '')]));

/** Reuses the setup descriptor and existing config-merge API; never reads or sends secrets. */
export function SavedConnectorSettings({
  connectionId,
  config,
  setup,
  onRestart,
  importing,
}: {
  connectionId: string;
  config: Record<string, unknown>;
  setup: ConnectorSetup;
  onRestart: () => Promise<ImportResult>;
  importing: boolean;
}) {
  const inputs = (EDITABLE[setup.kind] ?? []).flatMap((name) => {
    const input = setup.inputs.find((candidate) => candidate.name === name);
    return input && ['boolean', 'json'].includes(input.kind) ? [input] : [];
  });
  if (!inputs.length) return null;
  return (
    <SettingsForm key={connectionId} {...{ connectionId, config, inputs, onRestart, importing }} />
  );
}

function SettingsForm({
  connectionId,
  config,
  inputs,
  onRestart,
  importing,
}: {
  connectionId: string;
  config: Record<string, unknown>;
  inputs: Input[];
  onRestart: () => Promise<ImportResult>;
  importing: boolean;
}) {
  const client = useQueryClient();
  const [saved, setSaved] = useState(() => read(inputs, config));
  const [values, setValues] = useState(saved);
  const seen = useRef(config);
  const [restartRequired, setRestartRequired] = useState(false);
  const restart = useMutation({
    mutationFn: onRestart,
    onSuccess: (result) => {
      if (result.status === 'enqueued') setRestartRequired(false);
    },
  });
  const dirty = inputs.some(({ name }) => values[name] !== saved[name]);
  const save = useMutation({
    mutationFn: async () => {
      const patch: Record<string, unknown> = {};
      const changed: Values = {};
      for (const input of inputs) {
        const value = values[input.name] ?? '';
        if (value === saved[input.name]) continue;
        changed[input.name] = value;
        // Null is the shared config-merge API's "use connector default" operation.
        patch[input.name] =
          value === '' ? null : input.kind === 'boolean' ? value === 'true' : Number(value);
      }
      await unwrap(
        await api.PATCH('/v1/connections/{id}', {
          params: { path: { id: connectionId } },
          body: { config: patch },
        }),
      );
      const next = { ...read(inputs, config), ...changed };
      seen.current = config;
      setSaved(next);
      setValues(next);
      if (['posts', 'comments', 'events', 'pageSize'].some((name) => name in patch)) {
        setRestartRequired(true);
        restart.reset();
      }
      await Promise.all([
        client.invalidateQueries({ queryKey: ['connection', connectionId] }),
        client.invalidateQueries({ queryKey: ['connections'] }),
        client.invalidateQueries({ queryKey: ['setup-status'] }),
      ]);
    },
  });
  // A clean form follows server defaults/changes. Background refreshes must not
  // discard edits or replace values while PATCH is pending.
  useEffect(() => {
    if (seen.current === config || dirty || save.isPending) return;
    seen.current = config;
    const next = read(inputs, config);
    setSaved(next);
    setValues(next);
  }, [config, inputs, dirty, save.isPending]);

  const field = (input: Input) => (
    <label
      key={input.name}
      htmlFor={`saved-${input.name}`}
      className="flex flex-col gap-1.5 text-base"
    >
      <span>{input.label}</span>
      {input.kind === 'boolean' ? (
        <select
          id={`saved-${input.name}`}
          value={values[input.name] ?? ''}
          disabled={save.isPending || restart.isPending}
          onChange={(event) => {
            save.reset();
            restart.reset();
            setValues({ ...values, [input.name]: event.target.value });
          }}
          className="rounded-control border border-rule bg-ground px-3 py-2"
        >
          <option value="">Use connector default</option>
          <option value="true">Enabled</option>
          <option value="false">Disabled</option>
        </select>
      ) : (
        <input
          id={`saved-${input.name}`}
          type="number"
          step="1"
          required={input.required}
          value={values[input.name] ?? ''}
          disabled={save.isPending || restart.isPending}
          onChange={(event) => {
            save.reset();
            restart.reset();
            setValues({ ...values, [input.name]: event.target.value });
          }}
          className="rounded-control border border-rule bg-ground px-3 py-2"
        />
      )}
    </label>
  );
  const restartControl = (
    <div className="flex flex-col items-start gap-2">
      <Control
        disabled={
          dirty ||
          save.isPending ||
          restart.isPending ||
          importing ||
          restart.data?.status === 'enqueued'
        }
        onClick={() => restart.mutate()}
      >
        {restart.isPending ? 'Starting…' : 'Restart import'}
      </Control>
      {restart.data?.status === 'enqueued' && (
        <p role="status">Import queued with the saved settings.</p>
      )}
      {restart.data?.status === 'no_worker' && (
        <p role="alert">No worker is available. Start a worker, then retry.</p>
      )}
      {restart.data?.status === 'dry_run' && (
        <p role="alert">Import was not started. Retry with dry-run mode off.</p>
      )}
      {restart.error && <p role="alert">Could not restart the import. Try again.</p>}
    </div>
  );
  const showRestart = restartRequired || restart.data?.status === 'enqueued';
  return (
    <section aria-label="Collection settings" className="flex flex-col gap-3">
      <h3 className="text-title font-semibold text-ink">Collection</h3>
      <SettingsLeaveGuard dirty={dirty} pending={save.isPending || restart.isPending} />
      <form
        className="flex flex-col items-start gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (dirty && !save.isPending && !restart.isPending) save.mutate();
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          {inputs.filter((input) => input.kind === 'boolean').map(field)}
        </div>
        <p className="text-fine text-muted">
          Daily reconciliation is off by default. With it off, use Run now to import updates.
        </p>
        <details className="w-full text-base">
          <summary className="cursor-pointer text-accent-text">Advanced limits</summary>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            {inputs.filter((input) => input.kind === 'json').map(field)}
          </div>
          <p className="mt-2 text-fine text-muted">
            Keep the request budget below your remaining Circle allowance; it is not a billing cap.
          </p>
          {!showRestart && (
            <div className="mt-3">
              <p className="mb-2 text-fine text-muted">
                Restart an unfinished import after changing collection settings.
              </p>
              {restartControl}
            </div>
          )}
        </details>
        <Control type="submit" disabled={!dirty || save.isPending || restart.isPending}>
          {save.isPending ? 'Saving…' : 'Save collection settings'}
        </Control>
        {save.error && <p role="alert">{save.error.message}</p>}
        {save.isSuccess && (
          <p role="status">
            {restart.data?.status === 'enqueued'
              ? 'Settings saved.'
              : restartRequired
                ? 'Settings saved. Restart the import to apply the changed collection settings.'
                : 'Settings saved. Changes apply to the next import.'}
          </p>
        )}
      </form>
      {showRestart && restartControl}
    </section>
  );
}
