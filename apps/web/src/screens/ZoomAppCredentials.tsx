import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { connectionStartHref } from '../api/browser-session.js';
import { api, unwrap } from '../api/client.js';
import { useScreenRequest } from '../api/screen-request.js';
import { Disclosure } from '../ui/Disclosure.js';
import { Field, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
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
    <Disclosure title="Replace OAuth app">
      <section aria-label="Zoom OAuth app credentials" className="flex flex-col gap-3">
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
            <Field key={label} label={label} className="w-full">
              <TextInput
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
            </Field>
          ))}
          <Control type="submit" disabled={!clientId || !clientSecret || save.isPending}>
            Save app credentials
          </Control>
          {save.error && <ErrorLine>Could not save app credentials. Please try again.</ErrorLine>}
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
    </Disclosure>
  );
}
