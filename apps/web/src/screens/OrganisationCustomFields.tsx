import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, type OrganisationDetail } from '../api/client.js';
import { unwrapEdit } from '../api/edit.js';
import { useCanWrite } from '../api/permissions.js';
import { useSessionScope } from '../api/screen-request.js';
import { useEditForm } from '../lib/use-edit-form.js';
import { Checkbox } from '../ui/Checkbox.js';
import { EditConflicts } from '../ui/EditConflicts.js';
import { CustomFieldInput, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';
import { SectionHeading } from '../ui/SectionHeading.js';

export function OrganisationCustomFields({ organisation }: { organisation: OrganisationDetail }) {
  const canWrite = useCanWrite();
  const [field, setField] = useState('');
  const saved = organisation.customFields?.find((f) => f.key === field);
  const form = useEditForm(organisation.id, { value: saved?.value ?? '' });
  const { value, setValue } = form.field('value');
  const [both, setBoth] = useState(false);
  const client = useQueryClient();
  const current = useSessionScope();
  const mutation = useMutation({
    mutationFn: async ({
      field,
      value,
      share = false,
    }: {
      field: string;
      value: string | null;
      share?: boolean;
    }) =>
      await unwrapEdit(
        client,
        ['organisation'],
        await api.POST('/v1/organisations/{id}/custom-fields', {
          params: { path: { id: organisation.id } },
          body: {
            field,
            value,
            expected: {
              value: organisation.customFields?.find((f) => f.key === field)?.value ?? null,
            },
            ...(share ? { subject: 'both' as const } : {}),
          },
        }),
      ),
    onSuccess: async (result, variables) => {
      if (!current()) return;
      const stored = result.value === undefined ? variables.value : result.value;
      client.setQueriesData<OrganisationDetail>({ queryKey: ['organisation'] }, (data) =>
        data?.id === organisation.id && data.customFields
          ? {
              ...data,
              customFields: data.customFields.map((f) =>
                f.key === variables.field ? { ...f, value: stored } : f,
              ),
            }
          : data,
      );
      // Only the form's save empties it: clearing another row must preserve the
      // draft.
      if (
        variables.field === field &&
        variables.value === (value.trim() === '' ? null : value) &&
        variables.share === both
      ) {
        setField('');
        form.clearSubmitted();
        setBoth(false);
      }
      void client.invalidateQueries({ queryKey: ['organisation'] });
      await client.invalidateQueries({ queryKey: ['custom-fields'] });
      if (variables.share) await client.invalidateQueries({ queryKey: ['segment-fields'] });
    },
  });
  const locked = mutation.isPending && !!saved;
  return (
    <section className="space-y-3 rounded-panel border border-rule p-3">
      <SectionHeading level="card" title="Custom fields" />
      {(organisation.customFields ?? []).map((f) => (
        <div key={f.key} className="flex items-center gap-3 text-base">
          <span>{f.name}</span>
          <span className="whitespace-pre-wrap">{f.value ?? 'Cleared'}</span>
          {canWrite && (
            <>
              <Control
                disabled={locked}
                onClick={() => {
                  setField(f.key);
                  form.reset();
                  setBoth(false);
                }}
              >
                Edit {f.name}
              </Control>
              <Control
                disabled={f.value === null || mutation.isPending}
                onClick={() => mutation.mutate({ field: f.key, value: null })}
              >
                Clear {f.name}
              </Control>{' '}
            </>
          )}
        </div>
      ))}
      {canWrite && (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!field.trim() || mutation.isPending) return;
            // An empty value clears the field (null), as on a member's row;
            // "" would be stored as an empty string.
            // The share box is the form's: "Clear <field>" on a row never sends
            // it, or clearing a value would also share that field's definition
            // with members (`subject: both` promotes an existing definition).
            mutation.mutate({ field, value: value.trim() === '' ? null : value, share: both });
          }}
        >
          <TextInput
            disabled={locked}
            aria-label="Organization field"
            placeholder="Field key"
            value={field}
            onChange={(e) => {
              const key = e.target.value;
              // Selecting a different stored field starts a new edit. If the
              // current field first appears on refetch, keep its draft.
              if (saved || organisation.customFields?.some((f) => f.key === key)) form.reset();
              setField(key);
            }}
          />
          <CustomFieldInput
            disabled={locked}
            aria-label="Organization field value"
            placeholder="Value"
            className="w-56 max-w-full"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          <Checkbox
            disabled={locked}
            checked={both}
            onChange={(e) => setBoth(e.target.checked)}
            label="Share definition with members"
          />
          <EditConflicts
            conflicts={form.conflicts}
            labels={{ value: saved?.name ?? 'Value' }}
            disabled={locked}
            reset={form.resetConflicts}
            overwrite
          />
          <Control type="submit" disabled={!field.trim() || mutation.isPending}>
            Save field
          </Control>
        </form>
      )}
      <ErrorLine>{mutation.error?.message}</ErrorLine>
    </section>
  );
}
