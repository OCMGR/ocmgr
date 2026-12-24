import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { connectionStartHref } from '../api/browser-session.js';
import { api, unwrap } from '../api/client.js';
import { useScreenRequest } from '../api/screen-request.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

/** Existing source/history stays in place when a separate Zoom app is needed. */
export function ZoomAppCredentials({ connectionId }: { connectionId: string }) {
  const client = useQueryClient();
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [saved, setSaved] = useState(false);
  const save = useScreenRequest(
    async () => {
      try {
        await unwrap(
          await api.PATCH('/v1/connections/{id}', {
            params: { path: { id: connectionId } },
            body: { credentials: { clientId, clientSecret } },
          }),
        );
      } catch {
        throw new Error('Could not save app credentials. Please try again.');
      }
    },
    () => {
      setClientId('');
      setClientSecret('');
      setSaved(true);
      void client.invalidateQueries({ queryKey: ['connections'] });
      void client.invalidateQueries({ queryKey: ['connection', connectionId] });
    },
  );
  const dirty = Boolean(clientId || clientSecret);
  return (
    <details className="text-base">
      <summary className="cursor-pointer text-accent-text">Replace OAuth app</summary>
      <section aria-label="Zoom OAuth app credentials" className="mt-3 flex flex-col gap-3">
        <SettingsLeaveGuard dirty={dirty} pending={save.isPending} />
        <p className="text-muted">
          Use a separate Zoom app for each product. Replacing the app keeps imported history and
          requires reconnecting.
        </p>
        <form
          className="flex flex-col items-start gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!clientId || !clientSecret || save.isPending) return;
            setSaved(false);
            void save.run();
          }}
        >
          {[
            { label: 'OAuth client ID', value: clientId, set: setClientId },
            { label: 'OAuth client secret', value: clientSecret, set: setClientSecret },
          ].map(({ label, value, set }) => (
            <label className="w-full" key={label}>
              {label}
              <input
                className="mt-2 block w-full rounded-control border border-input-rule bg-ground px-3 py-2"
                type="password"
                autoComplete="off"
                required
                disabled={save.isPending}
                value={value}
                onChange={(event) => {
                  set(event.target.value);
                  setSaved(false);
                }}
              />
            </label>
          ))}
          <Control type="submit" disabled={!clientId || !clientSecret || save.isPending}>
            Save app credentials
          </Control>
          {save.error && <p role="alert">Could not save app credentials. Please try again.</p>}
          {saved && (
            <p role="status">
              App credentials saved.{' '}
              <a
                className="text-accent-text"
                href={connectionStartHref('piece:zoom', connectionId)}
              >
                Reconnect Zoom
              </a>
            </p>
          )}
        </form>
      </section>
    </details>
  );
}
