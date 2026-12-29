import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, unwrap } from '../api/client.js';
import { useRecordConnectionSettings } from '../api/queries/connections.js';
import { docsUrl } from '../lib/docs.js';
import { useEditForm } from '../lib/use-edit-form.js';
import { EditConflicts } from '../ui/EditConflicts.js';
import { Field, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

const fields = [
  { key: 'schema', label: 'Schema' },
  { key: 'table', label: 'Members table' },
  { key: 'organisations_table', label: 'Organizations table' },
] as const;
type Tables = Record<(typeof fields)[number]['key'], string>;

/** Table destinations can be repaired without copying or replacing a service token. */
export function SnowflakeSettings({
  connectionId,
  config,
}: {
  connectionId: string;
  config: Record<string, unknown>;
}) {
  const client = useQueryClient();
  const record = useRecordConnectionSettings();
  const table = typeof config.table === 'string' ? config.table : 'OCMGR_MEMBERS';
  const saved: Tables = {
    schema: typeof config.schema === 'string' ? config.schema : 'PUBLIC',
    table,
    // Match warehouseSinkProps' legacy organisation-only fallback.
    organisations_table:
      typeof config.organisations_table === 'string'
        ? config.organisations_table
        : table.toUpperCase() === 'OCMGR_MEMBERS'
          ? 'OCMGR_ORGANISATIONS'
          : table,
  };
  const form = useEditForm(connectionId, saved);
  const { values: selection, dirty, change: set, conflicts } = form;
  const save = useMutation({
    mutationFn: async () => {
      const patch = { ...form.patch };
      // Changing the members table would otherwise silently move the legacy
      // organisation fallback too. Keep the displayed organisation target.
      if (patch.table !== undefined && typeof config.organisations_table !== 'string')
        patch.organisations_table = selection.organisations_table;
      const updated = await unwrap(
        await api.PATCH('/v1/connections/{id}', {
          params: { path: { id: connectionId } },
          body: { config: patch },
        }),
      );
      record(updated, connectionId);
      form.clearSubmitted();
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['connections'] });
      void client.invalidateQueries({ queryKey: ['sinks'] });
    },
  });
  return (
    <section aria-label="Snowflake tables" className="flex flex-col gap-3">
      <h3 className="text-title font-semibold text-ink">Destination tables</h3>
      <p className="text-fine text-muted">
        These tables apply to every destination using this connection. Changing them requires each
        destination to be verified again.
      </p>
      <p role="note" className="text-fine text-ink">
        Erasures reach only the tables named here. After a change, personal rows in the old table
        stay there until you clear them by hand.
      </p>
      <SettingsLeaveGuard dirty={dirty} pending={save.isPending} />
      <form
        className="flex flex-col items-start gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (dirty && !save.isPending && !conflicts.length) save.mutate();
        }}
      >
        {fields.map(({ key, label }) => (
          <Field key={key} label={label} className="w-full">
            <TextInput
              value={selection[key]}
              required
              pattern="[A-Za-z_][A-Za-z0-9_$]*"
              disabled={save.isPending}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                set(key, event.target.value);
                save.reset();
              }}
            />
          </Field>
        ))}
        <EditConflicts
          conflicts={form.conflicts}
          labels={{ ...Object.fromEntries(fields.map((f) => [f.key, f.label])) }}
          disabled={save.isPending}
          reset={form.resetConflicts}
        />
        <Control type="submit" disabled={!dirty || save.isPending || conflicts.length > 0}>
          {save.isPending ? 'Saving…' : 'Save table settings'}
        </Control>
        <ErrorLine>{save.error?.message}</ErrorLine>
        {save.isSuccess && (
          <p role="status">Table settings saved. Verify each destination before sending records.</p>
        )}
      </form>
      <a
        href={docsUrl('sinks/crm-and-warehouse', 'snowflake-tables-and-permission-checks')}
        target="_blank"
        rel="noreferrer"
        className="text-base text-accent-text hover:underline"
      >
        Table setup and permissions ↗
      </a>
    </section>
  );
}
