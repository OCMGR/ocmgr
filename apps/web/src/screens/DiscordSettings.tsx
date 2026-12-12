import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

/** Collection options remain editable after connecting, without replacing credentials or server. */
export function DiscordSettings({
  connectionId,
  config,
}: {
  connectionId: string;
  config: Record<string, unknown>;
}) {
  const client = useQueryClient();
  const [saved, setSaved] = useState(() => ({
    messages: config.messages !== false,
    enabled: config.enabled === true,
  }));
  const [selection, setSelection] = useState(saved);
  const [stored, setStored] = useState(false);
  const dirty = saved.messages !== selection.messages || saved.enabled !== selection.enabled;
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
    <section aria-label="Discord collection" className="flex flex-col gap-3">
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
            checked={selection.messages}
            disabled={save.isPending}
            onChange={(event) =>
              setSelection((previous) => ({ ...previous, messages: event.target.checked }))
            }
          />
          <span>Read message activity</span>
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
          Automatic sync checks members, messages and accessible public threads. It is not a message
          edit or deletion feed. With automatic sync off, use Run now to import updates.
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
