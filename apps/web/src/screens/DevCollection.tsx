import { useMutation, useQueryClient } from '@tanstack/react-query';
import { saveConnectionSettings } from '../api/edit.js';
import { useRecordConnectionSettings } from '../api/queries/connections.js';
import { useEditForm } from '../lib/use-edit-form.js';
import { Checkbox } from '../ui/Checkbox.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

export function DevCollection({
  connectionId,
  config,
}: {
  connectionId: string;
  config: Record<string, unknown>;
}) {
  const client = useQueryClient();
  const record = useRecordConnectionSettings();
  const form = useEditForm(connectionId, { enabled: config.enabled === true });
  const { value: enabled, setValue: setEnabled, dirty } = form.field('enabled');
  const save = useMutation({
    mutationFn: async () => {
      const updated = await saveConnectionSettings(
        client,
        connectionId,
        config,
        { enabled },
        { failure: 'Could not save daily sync. Retry when connection access is available.' },
      );
      return { updated, enabled };
    },
    onSuccess: ({ updated }) => {
      record(updated, connectionId);
      form.clearSubmitted();
      void client.invalidateQueries({ queryKey: ['connections'] });
    },
  });
  return (
    <section aria-label="DEV collection" className="flex flex-col gap-3">
      <h3 className="text-title font-semibold text-ink">Collection</h3>
      <SettingsLeaveGuard dirty={dirty} pending={save.isPending} />
      <form
        className="flex flex-col items-start gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!save.isPending) save.mutate();
        }}
      >
        <Checkbox
          label="Sync daily"
          checked={enabled}
          disabled={save.isPending}
          onChange={(event) => {
            setEnabled(event.target.checked);
            save.reset();
          }}
        />
        <p className="text-fine text-muted">
          Rechecks members, published articles and comments, including replies on older articles.
          Large organizations take longer. Run now is always available.
        </p>
        <Control type="submit" disabled={save.isPending || !dirty}>
          {save.isPending ? 'Saving…' : 'Save'}
        </Control>
        <ErrorLine>{save.error?.message}</ErrorLine>
        {save.isSuccess && <p role="status">Daily sync {save.data.enabled ? 'on' : 'off'}.</p>}
      </form>
    </section>
  );
}
