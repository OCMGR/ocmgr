import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

/** Collection options remain editable after connecting, without replacing credentials or tags. */
export function StackoverflowSettings({
  connectionId,
  config,
}: {
  connectionId: string;
  config: Record<string, unknown>;
}) {
  const client = useQueryClient();
  const [saved, setSaved] = useState(() => ({
    comments: config.comments !== false,
    enabled: config.enabled === true,
  }));
  const [selection, setSelection] = useState(saved);
  const [stored, setStored] = useState(false);
  const dirty = saved.comments !== selection.comments || saved.enabled !== selection.enabled;
  const save = useMutation({
    mutationFn: async () => {
      setStored(false);
      await unwrap(
        await api.PATCH('/v1/connections/{id}', {
          params: { path: { id: connectionId } },
          body: { config: selection },
        }),
      );
      setSaved(selection);
      setStored(true);
      void client.invalidateQueries({ queryKey: ['connection', connectionId] });
      return unwrap(
        await api.POST('/v1/connections/{id}/verify', {
          params: { path: { id: connectionId } },
          body: {},
        }),
      );
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ['connections'] });
    },
  });
  return (
    <section aria-label="Stack Overflow collection" className="flex flex-col gap-3">
      <h3 className="text-title font-semibold text-ink">Collection</h3>
      <SettingsLeaveGuard dirty={dirty} pending={save.isPending} />
      <form
        className="flex flex-col items-start gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!save.isPending) save.mutate();
        }}
      >
        <label className="flex items-start gap-2 text-base">
          <input
            type="checkbox"
            checked={selection.comments}
            disabled={save.isPending}
            onChange={(event) =>
              setSelection((previous) => ({ ...previous, comments: event.target.checked }))
            }
          />
          <span>Include question and answer comments</span>
        </label>
        <label className="flex items-start gap-2 text-base">
          <input
            type="checkbox"
            checked={selection.enabled}
            disabled={save.isPending}
            onChange={(event) =>
              setSelection((previous) => ({ ...previous, enabled: event.target.checked }))
            }
          />
          <span>Sync automatically every 15 minutes</span>
        </label>
        <p className="text-fine text-muted">
          Comments also require a daily history scan. Both use your Stack Exchange API quota; an
          optional application key raises the daily allowance. With automatic sync off, use Run now
          to import updates.
        </p>
        <Control type="submit" disabled={save.isPending}>
          {save.isPending ? 'Saving…' : 'Save and verify'}
        </Control>
        {save.error && (
          <p role="alert">
            {stored ? 'Settings saved. Verification failed: ' : ''}
            {save.error.message}
          </p>
        )}
        {save.data && (
          <p role="status">
            {save.data.ok
              ? 'Settings saved and access verified. Run now to check for updates.'
              : `Settings saved. Verification failed: ${save.data.message}`}
          </p>
        )}
      </form>
    </section>
  );
}
