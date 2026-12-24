import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { connectionStartHref } from '../api/browser-session.js';
import { api, unwrap } from '../api/client.js';
import { Disclosure } from '../ui/Disclosure.js';
import { Field, Select } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

export function ZoomAttendanceSettings({
  connectionId,
  config,
}: {
  connectionId: string;
  config: Record<string, unknown>;
}) {
  const client = useQueryClient();
  const initial = config.webinar_attendance === 'all-occurrences' ? 'all-occurrences' : 'latest';
  const [selection, setSelection] = useState(initial);
  const [saved, setSaved] = useState(false);
  const save = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.PATCH('/v1/connections/{id}', {
          params: { path: { id: connectionId } },
          body: { config: { webinar_attendance: selection } },
        }),
      ),
    onSuccess: () => {
      setSaved(true);
      void client.invalidateQueries({ queryKey: ['connections'] });
      void client.invalidateQueries({ queryKey: ['connection', connectionId] });
    },
  });
  return (
    <Disclosure title="Webinar attendance">
      <form
        className="flex flex-col items-start gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (selection !== initial && !save.isPending) save.mutate();
        }}
      >
        <SettingsLeaveGuard dirty={!saved && selection !== initial} pending={save.isPending} />
        <Field label="Webinar attendance history">
          <Select
            value={selection}
            disabled={save.isPending}
            onChange={(event) => {
              setSelection(event.target.value);
              setSaved(false);
            }}
          >
            <option value="latest">Latest occurrence</option>
            <option value="all-occurrences">All retained occurrences</option>
          </Select>
        </Field>
        <p className="text-muted">
          Each recurring series stays one event. Earlier occurrences add session attendance.
        </p>
        {selection === 'all-occurrences' && (
          <p className="text-muted">
            Add <code>webinar:read:list_past_instances</code> to your Webinars app, save, then
            reconnect Zoom.
          </p>
        )}
        <Control type="submit" disabled={selection === initial || save.isPending}>
          Save attendance settings
        </Control>
        {save.error && <ErrorLine>Could not save attendance settings. Please try again.</ErrorLine>}
        {saved && <p role="status">Attendance settings saved. Existing history is preserved.</p>}
        {selection === 'all-occurrences' && (saved || selection === initial) && (
          <a className="text-accent-text" href={connectionStartHref('piece:zoom', connectionId)}>
            Reconnect for occurrence history
          </a>
        )}
      </form>
    </Disclosure>
  );
}
