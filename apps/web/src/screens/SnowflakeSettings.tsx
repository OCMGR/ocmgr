import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { docsUrl } from '../lib/docs.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

const fields = [
  { key: 'schema', label: 'Schema' },
  { key: 'table', label: 'Members table' },
  { key: 'organisations_table', label: 'Organisations table' },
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
  const [saved, setSaved] = useState<Tables>(() => {
    const table = typeof config.table === 'string' ? config.table : 'OCMGR_MEMBERS';
    return {
      schema: typeof config.schema === 'string' ? config.schema : 'PUBLIC',
      table,
      // Match warehouseSinkProps' legacy organisation-only fallback. Do not
      // display the default when production currently writes a custom table.
      organisations_table:
        typeof config.organisations_table === 'string'
          ? config.organisations_table
          : table.toUpperCase() === 'OCMGR_MEMBERS'
            ? 'OCMGR_ORGANISATIONS'
            : table,
    };
  });
  const [explicitOrganisationTable, setExplicitOrganisationTable] = useState(
    typeof config.organisations_table === 'string',
  );
  const [selection, setSelection] = useState(saved);
  const dirty = fields.some(({ key }) => selection[key] !== saved[key]);
  const save = useMutation({
    mutationFn: async () => {
      const patch: Partial<Tables> = {};
      for (const { key } of fields) if (selection[key] !== saved[key]) patch[key] = selection[key];
      // Changing the members table would otherwise silently move the legacy
      // organisation fallback too. Keep the displayed organisation target.
      if (patch.table !== undefined && !explicitOrganisationTable)
        patch.organisations_table = selection.organisations_table;
      await unwrap(
        await api.PATCH('/v1/connections/{id}', {
          params: { path: { id: connectionId } },
          body: { config: patch },
        }),
      );
      if (patch.organisations_table !== undefined) setExplicitOrganisationTable(true);
      setSaved(selection);
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['connection', connectionId] });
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
          if (dirty && !save.isPending) save.mutate();
        }}
      >
        {fields.map(({ key, label }) => (
          <label key={key} className="w-full text-base">
            {label}
            <input
              className="mt-2 block w-full rounded-control border border-input-rule bg-ground px-3 py-2"
              value={selection[key]}
              required
              pattern="[A-Za-z_][A-Za-z0-9_$]*"
              disabled={save.isPending}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setSelection((previous) => ({ ...previous, [key]: event.target.value }));
                save.reset();
              }}
            />
          </label>
        ))}
        <Control type="submit" disabled={!dirty || save.isPending}>
          {save.isPending ? 'Saving…' : 'Save table settings'}
        </Control>
        {save.error && <p role="alert">{save.error.message}</p>}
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
