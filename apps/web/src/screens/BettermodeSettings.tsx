import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

export function BettermodeSettings({
  connectionId,
  config,
  onImport,
  importing,
}: {
  connectionId: string;
  config: Record<string, unknown>;
  onImport: () => Promise<{ status: string }>;
  importing: boolean;
}) {
  const client = useQueryClient();
  const [saved, setSaved] = useState(() =>
    Array.isArray(config.spaceIds)
      ? config.spaceIds.filter((id): id is string => typeof id === 'string').join('\n')
      : '',
  );
  const [draft, setDraft] = useState(saved);
  const ids = [
    ...new Set(
      draft
        .split('\n')
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ].sort();
  const invalid = ids.length > 100 || ids.some((id) => /[\s,]/.test(id));
  const dirty = draft !== saved;
  const save = useMutation({
    mutationFn: async () => {
      try {
        await unwrap(
          await api.PATCH('/v1/connections/{id}', {
            params: { path: { id: connectionId } },
            body: { config: { spaceIds: ids } },
          }),
        );
      } catch {
        throw new Error('Could not save the space scope. Your changes are still here; try again.');
      }
      const text = ids.join('\n');
      setSaved(text);
      setDraft(text);
      void client.invalidateQueries({ queryKey: ['connection', connectionId] });
      void client.invalidateQueries({ queryKey: ['connections'] });
      return true;
    },
  });
  const restart = useMutation({
    mutationFn: async () => {
      try {
        return await onImport();
      } catch {
        throw new Error('Could not restart the import. Try again.');
      }
    },
  });
  const pending = save.isPending || restart.isPending || importing;
  return (
    <section aria-label="Bettermode space scope" className="flex flex-col items-start gap-3">
      <h3 className="text-title font-semibold text-ink">Space scope</h3>
      <SettingsLeaveGuard dirty={dirty} pending={save.isPending || restart.isPending} />
      <form
        className="flex w-full flex-col items-start gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!pending && dirty && !invalid) save.mutate();
        }}
      >
        <label className="w-full text-base">
          Space IDs
          <textarea
            value={draft}
            rows={3}
            disabled={pending}
            aria-describedby="bettermode-space-help"
            aria-invalid={invalid}
            onChange={(event) => {
              setDraft(event.target.value);
              save.reset();
              restart.reset();
            }}
            className="mt-2 block w-full rounded-control border border-input-rule bg-ground px-3 py-2"
          />
        </label>
        <p id="bettermode-space-help" className="text-fine text-muted">
          One ID per line, up to 100. Leave blank for all readable spaces. Members are always
          imported across the network.
        </p>
        <p className="text-fine text-muted">
          Scope applies to posts, replies, reactions and space-membership webhooks. Existing history
          stays. After changing scope, restart the import from the beginning.
        </p>
        {invalid && (
          <p role="alert">Enter up to 100 space IDs, one per line, without spaces or commas.</p>
        )}
        <Control type="submit" disabled={pending || !dirty || invalid}>
          {save.isPending ? 'Saving…' : 'Save scope'}
        </Control>
        {save.error && <p role="alert">{save.error.message}</p>}
        {save.data && (
          <p role="status">Space scope saved. Restart the import to read this scope.</p>
        )}
      </form>
      <Control
        disabled={pending || dirty}
        onClick={() => {
          if (!pending && !dirty) restart.mutate();
        }}
      >
        {pending ? 'Please wait…' : 'Restart import'}
      </Control>
      {restart.error && <p role="alert">{restart.error.message}</p>}
      {restart.data?.status === 'enqueued' && (
        <p role="status">Import queued from the beginning. Check Runs for progress.</p>
      )}
      {restart.data?.status === 'no_worker' && (
        <p role="alert">No worker is available. Start a worker, then retry.</p>
      )}
      {restart.data?.status === 'dry_run' && (
        <p role="alert">Import was not started. Retry with dry-run mode off.</p>
      )}
    </section>
  );
}
