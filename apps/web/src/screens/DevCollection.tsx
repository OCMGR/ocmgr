import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

export function DevCollection({
  connectionId,
  enabled: initial,
}: {
  connectionId: string;
  enabled: boolean;
}) {
  const client = useQueryClient();
  const [enabled, setEnabled] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const save = useMutation({
    mutationFn: async () => {
      try {
        await unwrap(
          await api.PATCH('/v1/connections/{id}', {
            params: { path: { id: connectionId } },
            body: { config: { enabled } },
          }),
        );
      } catch {
        throw new Error('Could not save daily sync. Retry when connection access is available.');
      }
    },
    onSuccess: () => {
      setSaved(enabled);
      void client.invalidateQueries({ queryKey: ['connection', connectionId] });
      void client.invalidateQueries({ queryKey: ['connections'] });
    },
  });
  return (
    <section aria-label="DEV collection" className="flex flex-col gap-3">
      <h3 className="text-title font-semibold text-ink">Collection</h3>
      <SettingsLeaveGuard dirty={enabled !== saved} pending={save.isPending} />
      <form
        className="flex flex-col items-start gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!save.isPending) save.mutate();
        }}
      >
        <label className="flex gap-2 text-base">
          <input
            type="checkbox"
            checked={enabled}
            disabled={save.isPending}
            onChange={(event) => {
              setEnabled(event.target.checked);
              save.reset();
            }}
          />
          Sync daily
        </label>
        <p className="text-fine text-muted">
          Rechecks members, published articles and comments, including replies on older articles.
          Large organizations take longer. Run now is always available.
        </p>
        <Control type="submit" disabled={save.isPending || enabled === saved}>
          {save.isPending ? 'Saving…' : 'Save'}
        </Control>
        {save.error && <p role="alert">{save.error.message}</p>}
        {save.isSuccess && <p role="status">Daily sync {saved ? 'on' : 'off'}.</p>}
      </form>
    </section>
  );
}
