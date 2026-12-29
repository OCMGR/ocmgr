import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, type OrganisationDetail, unwrap } from '../api/client.js';
import { useCanWrite } from '../api/permissions.js';
import { Checkbox } from '../ui/Checkbox.js';
import { CustomFieldInput, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';
import { SectionHeading } from '../ui/SectionHeading.js';

export function OrganisationCustomFields({ organisation }: { organisation: OrganisationDetail }) {
  const canWrite = useCanWrite();
  const [field, setField] = useState('');
  const [value, setValue] = useState('');
  const [both, setBoth] = useState(false);
  const client = useQueryClient();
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
      unwrap(
        await api.POST('/v1/organisations/{id}/custom-fields', {
          params: { path: { id: organisation.id } },
          body: { field, value, ...(share ? { subject: 'both' as const } : {}) },
        }),
      ),
    onSuccess: async (_result, variables) => {
      // Only the form's save empties it: clearing another row must preserve the
      // draft.
      if (
        variables.field === field &&
        variables.value === (value.trim() === '' ? null : value) &&
        variables.share === both
      ) {
        setField('');
        setValue('');
        setBoth(false);
      }
      await client.invalidateQueries({ queryKey: ['organisation'] });
      await client.invalidateQueries({ queryKey: ['custom-fields'] });
      if (variables.share) await client.invalidateQueries({ queryKey: ['segment-fields'] });
    },
  });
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
                onClick={() => {
                  setField(f.key);
                  setValue(f.value ?? '');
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
            aria-label="Organization field"
            placeholder="Field key"
            value={field}
            onChange={(e) => {
              setField(e.target.value);
              if (field) setBoth(false);
            }}
          />
          <CustomFieldInput
            aria-label="Organization field value"
            placeholder="Value"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          <Checkbox
            checked={both}
            onChange={(e) => setBoth(e.target.checked)}
            label="Share definition with members"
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
