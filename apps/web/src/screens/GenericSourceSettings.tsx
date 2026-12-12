import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../api/client.js';
import { docsUrl } from '../lib/docs.js';
import { Control } from '../ui/primitives.js';
import { SettingsLeaveGuard } from '../ui/SettingsLeaveGuard.js';

const inputClass = 'w-full rounded-control border border-rule bg-ground px-3 py-2';

/** The stored mapping as the form shows it: a catalogue id, or inline JSON. */
const mappingText = (mapping: unknown) =>
  mapping === undefined
    ? ''
    : typeof mapping === 'string'
      ? mapping
      : JSON.stringify(mapping, null, 2);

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
  const signature = (config.signature ?? {}) as { algorithm?: string };
  const secretUrl = signature.algorithm === 'none';
  const [mapping, setMapping] = useState(mappingText(config.mapping));
  const [dedupeKey, setDedupeKey] = useState(String(config.dedupeKey ?? ''));
  const [trusted, setTrusted] = useState(config.trusted === true ? 'true' : 'false');
  const [secret, setSecret] = useState('');
  const [shown, setShown] = useState(false);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dirty =
    mapping !== mappingText(config.mapping) ||
    dedupeKey !== String(config.dedupeKey ?? '') ||
    trusted !== (config.trusted === true ? 'true' : 'false');
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: ['connection', connectionId] }),
      client.invalidateQueries({ queryKey: ['connections'] }),
      client.invalidateQueries({ queryKey: ['setup-status'] }),
    ]);
  // Keep the request and its callbacks local. A cached mutation can retain
  // the form's secret through its variables or a callback's closure.
  const patch = async (
    body: { config: Record<string, unknown>; credentials?: { secret: string } },
    onSaved: () => void,
  ) => {
    setBusy(true);
    setError('');
    try {
      unwrap(
        await api.PATCH('/v1/connections/{id}', {
          params: { path: { id: connectionId } },
          body,
        }),
      );
      await refresh();
      onSaved();
    } catch (err) {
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
    setNotice('');
    let parsed: unknown = null;
    const text = mapping.trim();
    if (text !== '') {
      try {
        parsed = text.startsWith('{') ? JSON.parse(text) : text;
      } catch {
        setNotice(
          'The mapping is not valid JSON. Enter a catalogue mapping name or a JSON object.',
        );
        return;
      }
    }
    void patch(
      {
        config: {
          mapping: parsed,
          dedupeKey: dedupeKey.trim() === '' ? null : dedupeKey.trim(),
          trusted: trusted === 'true',
        },
      },
      () =>
        setNotice(
          'Saved. New deliveries use these settings. Replay a failed delivery from the Intake log to import it again.',
        ),
    );
  };
  const switchAuthentication = () => {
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
  return (
    <section aria-label="Webhook source settings" className="flex flex-col gap-4">
      <h3 className="text-title font-semibold text-ink">Webhook source</h3>
      <SettingsLeaveGuard dirty={dirty || secret !== ''} pending={busy} />
      <form
        className="flex flex-col items-start gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (dirty && !busy) saveMapping();
        }}
      >
        <label htmlFor="generic-mapping" className="flex w-full flex-col gap-1.5 text-base">
          JSON mapping
          <textarea
            id="generic-mapping"
            value={mapping}
            disabled={busy}
            placeholder="generic-users-activities"
            onChange={(event) => setMapping(event.target.value)}
            className={`${inputClass} min-h-24 font-mono text-fine`}
          />
          <span className="text-fine text-muted">
            A catalogue mapping name, or a mapping as JSON. Empty uses the standard format.
          </span>
        </label>
        <label htmlFor="generic-dedupe" className="flex w-full flex-col gap-1.5 text-base">
          Delivery ID JSON pointer
          <input
            id="generic-dedupe"
            value={dedupeKey}
            disabled={busy}
            placeholder="/id"
            onChange={(event) => setDedupeKey(event.target.value)}
            className={`${inputClass} font-mono text-fine`}
          />
        </label>
        <label htmlFor="generic-trusted" className="flex flex-col gap-1.5 text-base">
          Trust pushed email verification
          <select
            id="generic-trusted"
            value={trusted}
            disabled={busy}
            onChange={(event) => setTrusted(event.target.value)}
            className="rounded-control border border-rule bg-ground px-3 py-2"
          >
            <option value="false">No</option>
            <option value="true">
              Yes: addresses from this source can link people automatically
            </option>
          </select>
        </label>
        <Control type="submit" disabled={!dirty || busy}>
          {busy ? 'Saving…' : 'Save mapping settings'}
        </Control>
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
        <label htmlFor="generic-secret" className="flex w-full flex-col gap-1.5 text-base">
          Replace webhook secret
          <input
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
            className={`${inputClass} font-mono text-fine`}
          />
          <span className="text-fine text-muted">
            At least 32 characters for a secret URL. For a signed source, copy it to the sender
            before saving: it is not shown again. The current secret stops working once you save.
          </span>
        </label>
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
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
