import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { useScreenRequest } from '../api/screen-request.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

/** Update either credential without replacing the other stored vault value. */
export function LumaCredentials({
  connectionId,
  credential = 'apiKey',
}: {
  connectionId: string;
  credential?: 'apiKey' | 'webhookSecret';
}) {
  const client = useQueryClient();
  const [value, setValue] = useState('');
  const label = credential === 'apiKey' ? 'Calendar API key' : 'Webhook signing secret';
  const save = useScreenRequest(
    async () => {
      const credentials = { [credential]: value };
      try {
        await unwrap(
          await api.PATCH('/v1/connections/{id}', {
            params: { path: { id: connectionId } },
            body: { credentials },
          }),
        );
      } catch {
        throw new Error('Could not save the credential. Check connection access and retry.');
      }
    },
    () => {
      setValue('');
      void client.invalidateQueries({ queryKey: ['connections'] });
      void client.invalidateQueries({ queryKey: ['connection', connectionId] });
    },
  );
  const dirty = Boolean(value);
  return (
    <section aria-label={`${label} settings`} className="flex flex-col gap-3">
      <SettingsLeaveGuard dirty={dirty} pending={save.isPending} />

      <form
        className="flex flex-col items-start gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!dirty || save.isPending) return;
          // No secret values are stored in the mutation variables or response cache.
          void save.run();
        }}
      >
        <label className="w-full text-base">
          {label}
          <input
            className="mt-2 block w-full rounded-control border border-input-rule bg-ground px-3 py-2"
            type="password"
            autoComplete="off"
            placeholder="Leave empty to keep the saved value"
            disabled={save.isPending}
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              save.reset();
            }}
          />
        </label>
        <Control type="submit" disabled={!dirty || save.isPending}>
          {credential === 'apiKey' ? 'Save API key' : 'Save signing secret'}
        </Control>
        {save.error && <p role="alert">{save.error.message}</p>}
        {save.status === 'success' && <p role="status">Credentials saved.</p>}
      </form>
    </section>
  );
}
