import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ApiError, api, type Json200, unwrap } from '../api/client.js';
import { useScreenScope } from '../api/screen-request.js';
import { docsUrl } from '../lib/docs.js';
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

// Untouched fields follow refetches. A draft remembers the value it was
// based on so a concurrent edit to the same field can be reviewed.
function useMappingField(label: string, saved: string) {
  const [edit, setEdit] = useState<{ from: string; value: string }>();
  // A refresh can also bring the server into agreement with this draft.
  useEffect(() => {
    if (edit?.value === saved) setEdit(undefined);
  }, [edit, saved]);
  const value = edit?.value ?? saved;
  return {
    label,
    value,
    changed: value !== saved,
    conflict: edit !== undefined && edit.from !== saved && value !== saved,
    change: (next: string) =>
      setEdit(next === saved ? undefined : { from: edit?.from ?? saved, value: next }),
    reset: () => setEdit(undefined),
  };
}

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
  const mapping = useMappingField('JSON mapping', mappingText(config.mapping));
  const dedupeKey = useMappingField('Delivery ID JSON pointer', String(config.dedupeKey ?? ''));
  const trusted = useMappingField(
    'Trust pushed email verification',
    config.trusted === true ? 'true' : 'false',
  );
  const [secret, setSecret] = useState('');
  const [shown, setShown] = useState(false);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Beside the control it answers: the mapping form is a screen above the rest.
  const [saying, setSaying] = useState<'mapping' | 'secret'>('secret');
  const fields = [mapping, dedupeKey, trusted];
  const dirty = fields.some((field) => field.changed);
  const conflicts = fields.filter((field) => field.conflict);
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
      replace?: boolean;
      credentials?: { secret: string };
    },
    onSaved: () => void,
  ) => {
    setBusy(true);
    setError('');
    try {
      const result = unwrap(
        await api.PATCH('/v1/connections/{id}', {
          params: { path: { id: connectionId } },
          body,
        }),
      );
      if (!currentScreen()) return;
      // Keep the server's normalized mapping even if the subsequent read fails.
      if (body.expectedConfig && result.config) {
        client.setQueryData<Json200<'get_connection'>>(
          ['connection', connectionId],
          (current) => current && { ...current, config: result.config },
        );
      }
      await refresh();
      if (currentScreen()) onSaved();
    } catch (err) {
      if (!currentScreen()) return;
      if (body.expectedConfig && err instanceof ApiError && err.code === 'CONFLICT') {
        await refresh();
      }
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
    if (mapping.changed) {
      const text = mapping.value.trim();
      try {
        changes.mapping = text.startsWith('{') ? JSON.parse(text) : text || null;
      } catch {
        setError('The mapping is not valid JSON. Enter a catalogue mapping name or a JSON object.');
        return;
      }
    }
    // A trailing space is part of a JSON key. Only an empty input clears it.
    if (dedupeKey.changed) changes.dedupeKey = dedupeKey.value || null;
    if (trusted.changed) changes.trusted = trusted.value === 'true';

    // The engine recursively merges objects. An inline mapping is a whole
    // document, so replace it against the exact config the form just read.
    const replace = changes.mapping !== null && typeof changes.mapping === 'object';
    const next = replace ? { ...config, ...changes } : changes;
    if (replace) {
      delete next.connector;
      delete next._reauthPriorStatus;
      if (next.dedupeKey === null) delete next.dedupeKey;
    }
    void patch(
      { config: next, expectedConfig: config, ...(replace ? { replace: true } : {}) },
      () => {
        for (const field of fields) field.reset();
        setNotice(
          'Saved. New deliveries use these settings. Replay a failed delivery from the Intake log to import it again.',
        );
      },
    );
  };
  const switchAuthentication = () => {
    setSaying('secret');
    setNotice('');
    void patch({ config: { signature: { algorithm: secretUrl ? 'hmac-sha256' : 'none' } } }, () => {
      setNotice(
        secretUrl
          ? 'HMAC-SHA256 signing is enabled. To retire the previous secret URL, replace the webhook secret, refresh the webhook URL and configure the sender with the new address and signing secret.'
          : 'Deliveries are now authenticated by a secret URL. Refresh the webhook URL below and give the new address to the sender.',
      );
      onUrlChanged();
    });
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
            value={mapping.value}
            disabled={busy}
            placeholder="generic-users-activities"
            onChange={(event) => mapping.change(event.target.value)}
          />
        </Field>
        <Field label="Delivery ID JSON pointer" className="w-full">
          <TextInput
            mono
            id="generic-dedupe"
            value={dedupeKey.value}
            disabled={busy}
            placeholder="/id"
            onChange={(event) => dedupeKey.change(event.target.value)}
          />
        </Field>
        <Field label="Trust pushed email verification">
          <Select
            id="generic-trusted"
            value={trusted.value}
            disabled={busy}
            onChange={(event) => trusted.change(event.target.value)}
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
        {!busy && conflicts.length > 0 ? (
          <>
            <ErrorLine>
              {conflicts.map((field) => field.label).join(', ')} changed elsewhere. Reset the
              conflicting edits to review the latest values.
            </ErrorLine>
            <Control
              type="button"
              onClick={() => {
                for (const field of conflicts) field.reset();
                if (saying === 'mapping') setError('');
              }}
            >
              Reset conflicting edits
            </Control>
          </>
        ) : (
          saying === 'mapping' && feedback
        )}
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
