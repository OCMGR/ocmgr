import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, type Json200 } from '../api/client.js';
import { connectionEdit, unwrapEdit } from '../api/edit.js';
import { useScreenScope } from '../api/screen-request.js';
import { docsUrl } from '../lib/docs.js';
import { useEditForm } from '../lib/use-edit-form.js';
import { EditConflicts } from '../ui/EditConflicts.js';
import { Field, Select, Textarea, TextInput } from '../ui/Field.js';
import { DoneLine, ErrorLine } from '../ui/FormMessage.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

/** The stored mapping as the form shows it: a catalogue id, or inline JSON. */
const mappingText = (mapping: unknown) =>
  mapping === undefined
    ? ''
    : typeof mapping === 'string'
      ? mapping
      : JSON.stringify(mapping, null, 2);

const labels = {
  mapping: 'JSON mapping',
  dedupeKey: 'Delivery ID JSON pointer',
  trusted: 'Trust pushed email verification',
};

const randomSecret = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');

/**
 * An owner can change a webhook source's mapping, delivery authentication and
 * secret. Updating the mapping lets failed deliveries be fixed and replayed.
 * `update_connection` requires the admin scope an owner's session holds; the
 * secret is sent once and never read back.
 */
export function GenericSourceSettings({
  connectionId,
  config,
  onUrlChanged,
}: {
  connectionId: string;
  config: Record<string, unknown>;
  /** The webhook URL a provider holds may have changed: offer to refresh it. */
  onUrlChanged: () => void;
}) {
  const client = useQueryClient();
  const currentScreen = useScreenScope();
  const signature = (config.signature ?? {}) as { algorithm?: string };
  const secretUrl = signature.algorithm === 'none';
  const [secret, setSecret] = useState('');
  const [shown, setShown] = useState(false);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Beside the control it answers: the mapping form is a screen above the rest.
  const [saying, setSaying] = useState<'mapping' | 'secret'>('secret');
  const form = useEditForm(
    connectionId,
    {
      mapping: mappingText(config.mapping),
      dedupeKey: String(config.dedupeKey ?? ''),
      trusted: String(config.trusted === true),
    },
    { pending: busy },
  );
  const { dirty, conflicts, patch: edited } = form;
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: ['connection', connectionId] }),
      client.invalidateQueries({ queryKey: ['connections'] }),
      client.invalidateQueries({ queryKey: ['setup-status'] }),
    ]);
  // Keep the request and its callbacks local. A cached mutation can retain
  // the form's secret through its variables or a callback's closure.
  const patch = async (
    body: {
      config: Record<string, unknown>;
      expectedConfig?: Record<string, unknown>;
      expected?: { config: Record<string, unknown> };
      replace?: boolean;
      credentials?: { secret: string };
    },
    onSaved: () => void,
  ) => {
    setBusy(true);
    setError('');
    try {
      const result = await unwrapEdit(
        client,
        ['connection', connectionId],
        await api.PATCH('/v1/connections/{id}', {
          params: { path: { id: connectionId } },
          body,
        }),
      );
      if (!currentScreen()) return;
      // Keep the server's normalized mapping even if the subsequent read fails.
      if ((body.expectedConfig || body.expected) && result.config) {
        client.setQueryData<Json200<'get_connection'>>(
          ['connection', connectionId],
          (current) => current && { ...current, config: result.config },
        );
      }
      await refresh();
      if (currentScreen()) onSaved();
    } catch (err) {
      if (!currentScreen()) return;
      setError(
        body.credentials
          ? 'Could not replace the webhook secret. Check connection access and retry.'
          : err instanceof Error
            ? err.message
            : 'Could not save the webhook settings.',
      );
    } finally {
      setBusy(false);
    }
  };
  const saveMapping = () => {
    setSaying('mapping');
    setError('');
    setNotice('');
    if (conflicts.length) return;
    const changes: Record<string, unknown> = {};
    if (edited.mapping !== undefined) {
      const text = edited.mapping.trim();
      try {
        changes.mapping = text.startsWith('{') ? JSON.parse(text) : text || null;
      } catch {
        setError('The mapping is not valid JSON. Enter a catalogue mapping name or a JSON object.');
        return;
      }
    }
    // A trailing space is part of a JSON key. Only an empty input clears it.
    if (edited.dedupeKey !== undefined) changes.dedupeKey = edited.dedupeKey || null;
    if (edited.trusted !== undefined) changes.trusted = edited.trusted === 'true';

    // The engine recursively merges objects. An inline mapping is a whole
    // document, so replace it against the exact config the form just read.
    const replace = changes.mapping !== null && typeof changes.mapping === 'object';
    const next = replace ? { ...config, ...changes } : changes;
    if (replace) {
      delete next.connector;
      delete next._reauthPriorStatus;
      if (next.dedupeKey === null) delete next.dedupeKey;
    }
    // An inline mapping's samples can hold values the server refuses in
    // `expected`, so moving away from one compares the whole config too.
    const inline =
      changes.mapping !== undefined && !!config.mapping && typeof config.mapping === 'object';
    void patch(
      replace
        ? { config: next, expectedConfig: config, replace: true }
        : inline
          ? { config: next, expectedConfig: config }
          : connectionEdit(config, next),
      () => {
        form.clearSubmitted();
        setNotice(
          'Saved. New deliveries use these settings. Replay a failed delivery from the Intake log to import it again.',
        );
      },
    );
  };
  const switchAuthentication = () => {
    setSaying('secret');
    setNotice('');
    void patch(
      connectionEdit(config, { signature: { algorithm: secretUrl ? 'hmac-sha256' : 'none' } }),
      () => {
        setNotice(
          secretUrl
            ? 'HMAC-SHA256 signing is enabled. To retire the previous secret URL, replace the webhook secret, refresh the webhook URL and configure the sender with the new address and signing secret.'
            : 'Deliveries are now authenticated by a secret URL. Refresh the webhook URL below and give the new address to the sender.',
        );
        onUrlChanged();
      },
    );
  };
  const replaceSecret = () => {
    setSaying('secret');
    setNotice('');
    void patch({ config: {}, credentials: { secret } }, () => {
      setSecret('');
      setShown(false);
      setNotice(
        secretUrl
          ? 'Secret replaced. The old secret URL no longer works: refresh the webhook URL below and update the sender.'
          : 'Secret replaced. Update the signing secret at the sender; deliveries signed with the old one are refused.',
      );
      onUrlChanged();
    });
  };
  const feedback = (
    <>
      <ErrorLine>{error}</ErrorLine>
      <DoneLine>{notice}</DoneLine>
    </>
  );
  return (
    <section aria-label="Webhook source settings" className="flex flex-col gap-4">
      <h3 className="text-title font-semibold text-ink">Webhook source</h3>
      <SettingsLeaveGuard dirty={dirty || secret !== ''} pending={busy} />
      <form
        className="flex flex-col items-start gap-4"
        onChange={() => {
          if (saying === 'mapping') {
            setNotice('');
            setError('');
          }
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (dirty && !busy) saveMapping();
        }}
      >
        <Field
          label="JSON mapping"
          hint="A catalogue mapping name, or a mapping as JSON. Empty uses the standard format."
          className="w-full"
        >
          <Textarea
            mono
            rows={5}
            id="generic-mapping"
            value={form.values.mapping}
            disabled={busy}
            placeholder="generic-users-activities"
            onChange={(event) => form.change('mapping', event.target.value)}
          />
        </Field>
        <Field label="Delivery ID JSON pointer" className="w-full">
          <TextInput
            mono
            id="generic-dedupe"
            value={form.values.dedupeKey}
            disabled={busy}
            placeholder="/id"
            onChange={(event) => form.change('dedupeKey', event.target.value)}
          />
        </Field>
        <Field label="Trust pushed email verification">
          <Select
            id="generic-trusted"
            value={form.values.trusted}
            disabled={busy}
            onChange={(event) => form.change('trusted', event.target.value)}
          >
            <option value="false">No</option>
            <option value="true">
              Yes: addresses from this source can link people automatically
            </option>
          </Select>
        </Field>
        <Control type="submit" disabled={!dirty || busy || conflicts.length > 0}>
          {busy ? 'Saving…' : 'Save mapping settings'}
        </Control>
        <EditConflicts
          conflicts={conflicts}
          labels={labels}
          disabled={busy}
          reset={() => {
            form.resetConflicts();
            if (saying === 'mapping') setError('');
          }}
        />
        {!conflicts.length && saying === 'mapping' && feedback}
      </form>

      <div className="flex flex-col items-start gap-2">
        <h4 className="text-base font-semibold text-ink">How deliveries are authenticated</h4>
        <p className="text-base text-muted">
          {secretUrl
            ? 'By a secret URL: the secret is the last part of the webhook address.'
            : 'Use an HMAC-SHA256 signature with the webhook secret. Previously shared secret URLs still work until you replace the secret.'}{' '}
          <a
            href={docsUrl('sources/webhooks', 'signing-and-secret-urls')}
            target="_blank"
            rel="noreferrer"
            className="text-accent-text"
          >
            Signing and secret URLs ↗
          </a>
        </p>
        <Control disabled={busy} onClick={switchAuthentication}>
          {secretUrl ? 'Use HMAC signing' : 'Use a secret URL instead'}
        </Control>
      </div>

      <form
        className="flex w-full flex-col items-start gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (secret && !busy) replaceSecret();
        }}
      >
        <Field
          label="Replace webhook secret"
          hint="At least 32 characters for a secret URL. For a signed source, copy it to the sender before saving: it is not shown again. The current secret stops working once you save."
          className="w-full"
        >
          <TextInput
            mono
            id="generic-secret"
            type={shown ? 'text' : 'password'}
            autoComplete="new-password"
            value={secret}
            disabled={busy}
            placeholder="Stored in the vault"
            onChange={(event) => {
              setShown(false);
              setSecret(event.target.value);
            }}
          />
        </Field>
        <div className="flex gap-2">
          <Control
            disabled={busy}
            onClick={() => {
              setSecret(randomSecret());
              setShown(true);
            }}
          >
            Generate
          </Control>
          <Control type="submit" disabled={!secret || busy}>
            Replace secret
          </Control>
        </div>
      </form>
      {saying === 'secret' && feedback}
    </section>
  );
}
