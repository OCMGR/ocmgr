import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { useRecordConnectionSettings } from '../api/queries/connections.js';
import { useSaveAndVerify, verifyConnection } from '../api/verification.js';
import { useEditForm } from '../lib/use-edit-form.js';
import { Disclosure } from '../ui/Disclosure.js';
import { EditConflicts } from '../ui/EditConflicts.js';
import { Field, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';
import { TypeformFields } from './TypeformFields.js';

/** Reuse discovery for saved connections; patch only the selection, never credentials. */
export function TypeformSettings({
  connectionId,
  config,
}: {
  connectionId: string;
  config: Record<string, unknown>;
}) {
  return config.form_mode === 'all' ? (
    <AllFormSettings connectionId={connectionId} config={config} />
  ) : (
    <SingleFormSettings connectionId={connectionId} config={config} />
  );
}

function SingleFormSettings({
  connectionId,
  config,
}: {
  connectionId: string;
  config: Record<string, unknown>;
}) {
  const client = useQueryClient();
  const record = useRecordConnectionSettings();
  const editor = useEditForm(connectionId, {
    form: String(config.form_id ?? ''),
    email: String(config.email_field_ref ?? ''),
    identity: String(config.identity_field ?? ''),
  });
  const { values: selection, dirty } = editor;
  const [stored, setStored] = useState(false);
  const save = useMutation({
    mutationFn: async () => {
      setStored(false);
      const updated = await unwrap(
        await api.PATCH('/v1/connections/{id}', {
          params: { path: { id: connectionId } },
          body: {
            config: {
              form_id: selection.form,
              email_field_ref: selection.email || null,
              identity_field: selection.identity || null,
            },
          },
        }),
      );
      record(updated, connectionId);
      editor.clearSubmitted();
      setStored(true);
      return verifyConnection(connectionId, 'piece:typeform');
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ['connections'] });
    },
  });
  return (
    <section aria-label="Typeform selection" className="flex flex-col gap-3">
      <h3 className="text-title font-semibold text-ink">Form and respondent</h3>
      <SettingsLeaveGuard dirty={dirty} pending={save.isPending} />
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!selection.form || save.isPending) return;
          save.mutate();
        }}
      >
        <TypeformFields
          id={connectionId}
          form={selection.form}
          email={selection.email}
          disabled={save.isPending}
          onForm={(form) => {
            editor.change('form', form);
            editor.change('email', '');
            editor.change('identity', '');
          }}
          onEmail={(email) => editor.change('email', email)}
        />
        <Disclosure title="Advanced identity settings">
          <Field
            label="Hidden member ID field"
            hint="Optional. A hidden field your site fills with its own member ID. Changing the form clears its previous identity settings."
          >
            <TextInput
              value={selection.identity}
              disabled={save.isPending}
              pattern="[A-Za-z0-9_]{1,64}"
              maxLength={64}
              onChange={(event) => editor.change('identity', event.target.value)}
            />
          </Field>
        </Disclosure>
        <EditConflicts
          conflicts={editor.conflicts}
          labels={{ form: 'Form', email: 'Email question', identity: 'Hidden member ID field' }}
          disabled={save.isPending}
          reset={editor.resetConflicts}
          overwrite
        />
        <Control type="submit" disabled={!selection.form || save.isPending}>
          {save.isPending ? 'Saving…' : 'Save and verify'}
        </Control>
        {save.error && (
          <ErrorLine>
            {stored ? 'Selection saved. ' : ''}
            {save.error.message}
          </ErrorLine>
        )}
        {save.data && (
          <p role="status">
            {save.data.ok
              ? 'Selection saved and access verified. Run now to import this form’s history.'
              : `Selection saved. ${save.data.message}`}
          </p>
        )}
      </form>
    </section>
  );
}

type IdentityKey = 'email_field_ref' | 'identity_field';
const identityKeys: IdentityKey[] = ['email_field_ref', 'identity_field'];
function AllFormSettings({
  connectionId,
  config,
}: {
  connectionId: string;
  config: Record<string, unknown>;
}) {
  const saved = (config.form_overrides ?? {}) as Record<
    string,
    Partial<Record<IdentityKey, string>>
  >;
  const [form, setForm] = useState('');
  // Selection only changes which fields are visible. An absent override stays
  // undefined both before its first edit and after clearing it.
  const values: Record<string, string | undefined> = {};
  for (const [id, overrides] of Object.entries(saved)) {
    for (const key of identityKeys) values[`${id}:${key}`] = overrides[key] || undefined;
  }
  const editor = useEditForm(connectionId, values);
  const selected = (key: IdentityKey) => editor.values[`${form}:${key}`] ?? '';
  const { dirty } = editor;
  const { save, stored } = useSaveAndVerify({
    connectionId,
    kind: 'piece:typeform',
    config,
    onStored: editor.clearSubmitted,
  });
  const submit = () => {
    const patch: Record<string, Partial<Record<IdentityKey, string | null>>> = {};
    for (const [path, value] of Object.entries(editor.patch)) {
      const split = path.lastIndexOf(':');
      const id = path.slice(0, split);
      patch[id] = { ...patch[id], [path.slice(split + 1)]: value || null };
    }
    save.mutate(dirty ? { form_overrides: patch } : {});
  };
  const update = (key: IdentityKey, value: string) => {
    save.reset();
    editor.change(`${form}:${key}`, value || undefined);
  };
  return (
    <section aria-label="Typeform selection" className="flex flex-col gap-3">
      <h3 className="text-title font-semibold text-ink">All accessible forms</h3>
      <p className="text-base text-muted">
        New forms are discovered automatically. Choose identity fields for a form below; other forms
        remain anonymous. Run now imports history for all accessible forms.
      </p>
      <SettingsLeaveGuard dirty={dirty} pending={save.isPending} />
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (form && !save.isPending) submit();
        }}
      >
        <TypeformFields
          id={connectionId}
          form={form}
          email={selected('email_field_ref')}
          disabled={save.isPending}
          onForm={setForm}
          onEmail={(email) => update('email_field_ref', email)}
        />
        {form && (
          <Field label="Hidden member ID field">
            <TextInput
              value={selected('identity_field')}
              pattern="[A-Za-z0-9_]{1,64}"
              maxLength={64}
              disabled={save.isPending}
              onChange={(event) => update('identity_field', event.target.value)}
            />
          </Field>
        )}
        <EditConflicts
          conflicts={editor.conflicts}
          labels={{
            ...Object.fromEntries(
              editor.conflicts.map((path) => [
                path,
                `${path.slice(0, path.lastIndexOf(':'))} ${path.endsWith(':identity_field') ? 'Hidden member ID field' : 'Email question'}`,
              ]),
            ),
          }}
          disabled={save.isPending}
          reset={editor.resetConflicts}
          subject="A saved identity field"
          overwrite
        />
        <Control type="submit" disabled={!form || save.isPending}>
          {save.isPending ? 'Saving…' : 'Save and verify'}
        </Control>
        {save.error && (
          <ErrorLine>
            {stored ? 'Choices saved. ' : ''}
            {save.error.message}
          </ErrorLine>
        )}
        {save.data && (
          <p role="status">
            {save.data.ok
              ? 'Choices saved and form discovery verified.'
              : `Choices saved. ${save.data.message}`}
          </p>
        )}
      </form>
    </section>
  );
}
