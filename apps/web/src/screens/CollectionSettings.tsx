import { useSaveAndVerify } from '../api/verification.js';
import { useDraftField } from '../lib/use-draft-field.js';
import { Checkbox } from '../ui/Checkbox.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

export function CollectionSettings({
  kind,
  connectionId,
  config,
}: {
  kind: 'discord' | 'stackoverflow';
  connectionId: string;
  config: Record<string, unknown>;
}) {
  const discord = kind === 'discord';
  const key = discord ? 'messages' : 'comments';
  const activity = useDraftField(config[key] !== false);
  const sync = useDraftField(config.enabled === true);
  const dirty = activity.dirty || sync.dirty;
  const { save, stored } = useSaveAndVerify({
    connectionId,
    kind,
    config,
    onStored: () => {
      activity.reset();
      sync.reset();
    },
  });
  return (
    <section
      aria-label={discord ? 'Discord collection' : 'Stack Overflow collection'}
      className="flex flex-col gap-3"
    >
      <h3 className="text-title font-semibold text-ink">Collection</h3>
      <SettingsLeaveGuard dirty={dirty} pending={save.isPending} />
      <form
        className="flex flex-col items-start gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!save.isPending)
            save.mutate({
              ...(activity.dirty ? { [key]: activity.value } : {}),
              ...(sync.dirty ? { enabled: sync.value } : {}),
            });
        }}
      >
        <Checkbox
          label={discord ? 'Read message activity' : 'Include question and answer comments'}
          checked={activity.value}
          disabled={save.isPending}
          onChange={(event) => {
            save.reset();
            activity.setValue(event.target.checked);
          }}
        />
        <Checkbox
          label="Sync automatically every 15 minutes"
          checked={sync.value}
          disabled={save.isPending}
          onChange={(event) => {
            save.reset();
            sync.setValue(event.target.checked);
          }}
        />
        <p className="text-fine text-muted">
          {discord
            ? 'Automatic sync checks members, messages and accessible public threads. It is not a message edit or deletion feed.'
            : 'Comments also require a daily history scan. Both use your Stack Exchange API quota, and an optional application key raises the daily allowance.'}{' '}
          With automatic sync off, use Run now to import updates.
        </p>
        <Control type="submit" disabled={save.isPending}>
          {save.isPending ? 'Saving…' : 'Save and verify'}
        </Control>
        {save.error && (
          <ErrorLine>
            {stored ? 'Settings saved. ' : ''}
            {save.error.message}
          </ErrorLine>
        )}
        {save.data && (
          <p role="status">
            {save.data.ok
              ? 'Settings saved and access verified. Run now to check for updates.'
              : `Settings saved. ${save.data.message}`}
          </p>
        )}
      </form>
    </section>
  );
}
