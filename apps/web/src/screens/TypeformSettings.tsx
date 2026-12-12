import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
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
      return unwrap(
        await api.POST('/v1/connections/{id}/verify', {
          params: { path: { id: connectionId } },
          body: {},
        }),
      );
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
        <details className="text-base">
          <summary className="cursor-pointer text-accent-text">Advanced identity settings</summary>
          <label className="mt-3 flex flex-col gap-1.5">
            Hidden member ID field
            <input
              value={selection.identity}
              disabled={save.isPending}
              pattern="[A-Za-z0-9_]{1,64}"
              maxLength={64}
              onChange={(event) =>
                setSelection((previous) => ({ ...previous, identity: event.target.value }))
              }
              className="rounded-control border border-rule bg-ground px-3 py-2"
            />
            <span className="text-fine text-muted">
              Optional. A hidden field your site fills with its own member ID. Changing the form
              clears its previous identity settings.
            </span>
          </label>
        </details>
        <Control type="submit" disabled={!selection.form || save.isPending}>
          {save.isPending ? 'Saving…' : 'Save and verify'}
        </Control>
        {save.error && (
          <p role="alert">
            {stored ? 'Selection saved. Verification failed: ' : ''}
            {save.error.message}
          </p>
        )}
        {save.data && (
          <p role="status">
            {save.data.ok
              ? 'Selection saved and access verified. Run now to import this form’s history.'
              : `Selection saved. Verification failed: ${save.data.message}`}
          </p>
        )}
      </form>
    </section>
  );
}

type IdentityChoices = Record<string, { email_field_ref?: string; identity_field?: string }>;
function AllFormSettings({
  connectionId,
  config,
}: {
  connectionId: string;
  config: Record<string, unknown>;
}) {
  const client = useQueryClient();
  const [saved, setSaved] = useState(() => (config.form_overrides ?? {}) as IdentityChoices);
  const [choices, setChoices] = useState(saved);
  const [form, setForm] = useState('');
  const [stored, setStored] = useState(false);
  const dirty = JSON.stringify(saved) !== JSON.stringify(choices);
  const update = (key: 'email_field_ref' | 'identity_field', value: string) =>
    setChoices((previous) => ({
      ...previous,
      [form]: { ...previous[form], [key]: value || undefined },
    }));
  const save = useMutation({
    mutationFn: async () => {
      setStored(false);
      const patch = Object.fromEntries(
        Object.entries(choices).map(([id, fields]) => [
          id,
          {
            ...(fields.email_field_ref
              ? { email_field_ref: fields.email_field_ref }
              : saved[id]?.email_field_ref
                ? { email_field_ref: null }
                : {}),
            ...(fields.identity_field
              ? { identity_field: fields.identity_field }
              : saved[id]?.identity_field
                ? { identity_field: null }
                : {}),
          },
        ]),
      );
      await unwrap(
        await api.PATCH('/v1/connections/{id}', {
          params: { path: { id: connectionId } },
          body: { config: { form_overrides: patch } },
        }),
      );
      setSaved(choices);
      setStored(true);
      void client.invalidateQueries({ queryKey: ['connection', connectionId] });
      return unwrap(
        await api.POST('/v1/connections/{id}/verify', {
          params: { path: { id: connectionId } },
          body: {},
        }),
      );
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ['connections'] });
    },
  });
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
          if (!save.isPending) save.mutate();
        }}
      >
        <TypeformFields
          id={connectionId}
          form={form}
          email={choices[form]?.email_field_ref ?? ''}
          disabled={save.isPending}
          onForm={setForm}
          onEmail={(email) => update('email_field_ref', email)}
        />
        {form && (
          <label className="flex flex-col gap-1.5">
            Hidden member ID field
            <input
              value={choices[form]?.identity_field ?? ''}
              pattern="[A-Za-z0-9_]{1,64}"
              maxLength={64}
              disabled={save.isPending}
              onChange={(event) => update('identity_field', event.target.value)}
              className="rounded-control border border-rule bg-ground px-3 py-2"
            />
          </label>
        )}
        <Control type="submit" disabled={!form || save.isPending}>
          {save.isPending ? 'Saving…' : 'Save and verify'}
        </Control>
        {save.error && (
          <p role="alert">
            {stored ? 'Choices saved. Verification failed: ' : ''}
            {save.error.message}
          </p>
        )}
        {save.data && (
          <p role="status">
            {save.data.ok
              ? 'Choices saved and form discovery verified.'
              : `Choices saved. Verification failed: ${save.data.message}`}
          </p>
        )}
      </form>
    </section>
  );
}
