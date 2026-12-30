import { useMutation, useQueryClient } from '@tanstack/react-query';
import { connectionStartHref } from '../api/browser-session.js';
import type { Json200 } from '../api/client.js';
import { isConflict, saveConnectionSettings } from '../api/edit.js';
import { useSessionScope } from '../api/screen-request.js';
import { useEditForm } from '../lib/use-edit-form.js';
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
  const currentSession = useSessionScope();
  const saved = config.webinar_attendance === 'all-occurrences' ? 'all-occurrences' : 'latest';
  const save = useMutation({
    mutationFn: async (attendance: string) =>
      saveConnectionSettings(client, connectionId, config, { webinar_attendance: attendance }),
    onSuccess: async (updated, attendance) => {
      const queryKey = ['connection', connectionId];
      if (!currentSession()) return;
      client.setQueryData<Json200<'get_connection'>>(
        queryKey,
        (current) =>
          current && {
            ...current,
            config: updated.config ?? { ...current.config, webinar_attendance: attendance },
          },
      );
      void client.invalidateQueries({ queryKey: ['connections'] });
      await client.invalidateQueries({ queryKey });
      // Older connections may omit the setting on read. Keep the confirmed
      // value in that case, without replacing a newer explicit selection.
      if (!currentSession()) return;
      const failed = client.getQueryState(queryKey)?.status === 'error';
      client.setQueryData<Json200<'get_connection'>>(queryKey, (current) => {
        if (!current || (!failed && current.config.webinar_attendance !== undefined)) return;
        return {
          ...current,
          config: {
            ...current.config,
            webinar_attendance: updated.config?.webinar_attendance ?? attendance,
          },
        };
      });
    },
  });
  const form = useEditForm(connectionId, { attendance: saved }, { pending: save.isPending });
  const { value: selection, setValue: setSelection, dirty } = form.field('attendance');
  return (
    <Disclosure title="Webinar attendance">
      <form
        className="flex flex-col items-start gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (dirty && !save.isPending) save.mutate(selection);
        }}
      >
        <SettingsLeaveGuard dirty={dirty} pending={save.isPending} />
        <Field label="Webinar attendance history">
          <Select
            value={selection}
            disabled={save.isPending}
            onChange={(event) => {
              setSelection(event.target.value);
              save.reset();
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
        <Control type="submit" disabled={!dirty || save.isPending}>
          Save attendance settings
        </Control>
        {save.error && (
          <ErrorLine>
            {isConflict(save.error)
              ? save.error.message
              : 'Could not save attendance settings. Please try again.'}
          </ErrorLine>
        )}
        {save.isSuccess && save.variables === saved && (
          <p role="status">Attendance settings saved. Existing history is preserved.</p>
        )}
        {selection === 'all-occurrences' && !dirty && (
          <a className="text-accent-text" href={connectionStartHref('piece:zoom', connectionId)}>
            Reconnect for occurrence history
          </a>
        )}
      </form>
    </Disclosure>
  );
}
