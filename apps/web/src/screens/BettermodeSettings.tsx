import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { Field, Textarea } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

function spaceIds(lines: string[]) {
  return [...new Set(lines.map((id) => id.trim()).filter(Boolean))].sort();
}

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
      ? spaceIds(config.spaceIds.filter((id): id is string => typeof id === 'string')).join('\n')
      : '',
  );
  const [draft, setDraft] = useState(saved);
  const ids = spaceIds(draft.split('\n'));
  const invalid = ids.length > 100 || ids.some((id) => /[\s,]/.test(id));
  const dirty = ids.join('\n') !== saved;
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
        <Field label="Space IDs" className="w-full">
          <Textarea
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
          />
        </Field>
        <p id="bettermode-space-help" className="text-fine text-muted">
          One ID per line, up to 100. Leave blank for all readable spaces. Members are always
          imported across the network.
        </p>
        <p className="text-fine text-muted">
          Scope applies to posts, replies, reactions and space-membership webhooks. Existing history
          stays. After changing scope, restart the import from the beginning.
        </p>
        {invalid && (
          <ErrorLine>Enter up to 100 space IDs, one per line, without spaces or commas.</ErrorLine>
        )}
        <Control type="submit" disabled={pending || !dirty || invalid}>
          {save.isPending ? 'Saving…' : 'Save scope'}
        </Control>
        <ErrorLine>{save.error?.message}</ErrorLine>
        {save.data && (
          <p role="status">Space scope saved. Restart the import to read this scope.</p>
        )}
      </form>
      <Control
        className="self-start"
        disabled={pending || dirty}
        onClick={() => {
          if (!pending && !dirty) restart.mutate();
        }}
      >
        {pending ? 'Please wait…' : 'Restart import'}
      </Control>
      <ErrorLine>{restart.error?.message}</ErrorLine>
      {restart.data?.status === 'enqueued' && (
        <p role="status">Import queued from the beginning. Check Runs for progress.</p>
      )}
      {restart.data?.status === 'no_worker' && (
        <ErrorLine>No worker is available. Start a worker, then retry.</ErrorLine>
      )}
      {restart.data?.status === 'dry_run' && (
        <ErrorLine>Import was not started. Retry with dry-run mode off.</ErrorLine>
      )}
    </section>
  );
}
