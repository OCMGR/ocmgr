import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { useSaveAndVerify, verifyConnection } from '../api/verification.js';
import { Disclosure } from '../ui/Disclosure.js';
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
  const [saved, setSaved] = useState(() => ({
    form: String(config.form_id ?? ''),
    email: String(config.email_field_ref ?? ''),
    identity: String(config.identity_field ?? ''),
  }));
  const [selection, setSelection] = useState(saved);
  const [stored, setStored] = useState(false);
  const dirty =
    saved.form !== selection.form ||
    saved.email !== selection.email ||
    saved.identity !== selection.identity;
  const save = useMutation({
    mutationFn: async () => {
      setStored(false);
      await unwrap(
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
      setSaved(selection);
      setStored(true);
      void client.invalidateQueries({ queryKey: ['connection', connectionId] });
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
          onForm={(form) => setSelection({ form, email: '', identity: '' })}
          onEmail={(email) => setSelection((previous) => ({ ...previous, email }))}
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
              onChange={(event) =>
                setSelection((previous) => ({ ...previous, identity: event.target.value }))
              }
            />
          </Field>
        </Disclosure>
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
type IdentityEdit = { form: string; key: IdentityKey; before: string; value: string };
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
  const [edits, setEdits] = useState<IdentityEdit[]>([]);
  const [form, setForm] = useState('');
  const read = (id: string, key: IdentityKey) => saved[id]?.[key] ?? '';
  const selected = (key: IdentityKey) =>
    edits.find((edit) => edit.form === form && edit.key === key)?.value ?? read(form, key);
  // Keep only the properties that were edited. An empty value explicitly clears a saved field.
  const changes = edits.filter((edit) => edit.value !== read(edit.form, edit.key));
  const dirty = changes.length > 0;
  const conflict = changes.some((edit) => edit.before !== read(edit.form, edit.key));
  // Once the server catches up to an edit it must not reappear after a later refresh.
  useEffect(() => {
    if (changes.length !== edits.length) setEdits(changes);
  }, [changes, edits.length]);
  const { save, stored } = useSaveAndVerify({
    connectionId,
    kind: 'piece:typeform',
    config,
    onStored: () => setEdits([]),
  });
  const submit = () => {
    const patch: Record<string, Partial<Record<IdentityKey, string | null>>> = {};
    for (const edit of changes) {
      patch[edit.form] = { ...patch[edit.form], [edit.key]: edit.value || null };
    }
    save.mutate(dirty ? { form_overrides: patch } : {});
  };
  const update = (key: IdentityKey, value: string) => {
    save.reset();
    const prior = edits.find((edit) => edit.form === form && edit.key === key);
    const next = edits.filter((edit) => edit !== prior);
    if (value !== read(form, key))
      next.push({ form, key, value, before: prior?.before ?? read(form, key) });
    setEdits(next);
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
        {conflict && (
          <ErrorLine>
            A saved identity field changed while you were editing. Saving will replace the newer
            value.
          </ErrorLine>
        )}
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
