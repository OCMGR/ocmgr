import { useEffect, useRef, useState } from 'react';
import {
  addGatewayClient,
  type GatewayClient,
  type GatewayClientIssued,
  rotateGatewayClientSecret,
  useDiscoverGatewayKeys,
  useInvalidateGatewayClients,
  useTokenEndpoint,
  useUpdateGatewayClient,
} from '../../api/gateway-clients.js';
import { Confirm } from '../../ui/Confirm.js';
import { Field, inputClass } from '../../ui/Field.js';
import { Overlay } from '../../ui/Overlay.js';
import { Control, cx } from '../../ui/primitives.js';
import { message, samePolicyValues } from './shared.js';
import { CopyField, SsoStatus } from './sso-shared.js';

export function GatewayClientSheet({
  initial,
  rotate = false,
  onClose,
}: {
  initial?: GatewayClient | undefined;
  rotate?: boolean;
  onClose: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [method, setMethod] = useState<GatewayClient['authMethod']>(
    initial?.authMethod ?? 'client_secret_basic',
  );
  const [url, setUrl] = useState(initial?.jwksUri ?? '');
  const jwksUri = url.trim();
  const [settledUrl, setSettledUrl] = useState(jwksUri);
  useEffect(() => {
    const timer = setTimeout(() => setSettledUrl(jwksUri), 400);
    return () => clearTimeout(timer);
  }, [jwksUri]);
  const privateKey = method === 'private_key_jwt';
  const needsDiscovery = privateKey && (!initial || jwksUri !== initial.jwksUri);
  const discovery = useDiscoverGatewayKeys(
    jwksUri,
    needsDiscovery && !!jwksUri && settledUrl === jwksUri,
  );
  const [grants, setGrants] = useState<GatewayClient['allowedGrants']>(
    initial?.allowedGrants ?? ['token_exchange'],
  );
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  // These responses must never be returned by a React Query mutation: even a
  // reset mutation can retain its result in the mutation cache until GC.
  const [issued, setIssued] = useState<GatewayClientIssued | null>(null);
  const [issuing, setIssuing] = useState(false);
  const issuingRef = useRef(false);
  const [error, setError] = useState<unknown>(null);
  const update = useUpdateGatewayClient();
  const invalidate = useInvalidateGatewayClients();
  const busy = issuing || update.isPending;
  const discovered = jwksUri === settledUrl && discovery.isSuccess;
  const edits = initial
    ? {
        ...(name.trim() !== initial.name ? { name: name.trim() } : {}),
        ...(!samePolicyValues(grants, initial.allowedGrants) ? { allowedGrants: grants } : {}),
        ...(enabled !== initial.enabled ? { enabled } : {}),
        ...(needsDiscovery ? { jwksUri } : {}),
      }
    : null;
  const valid =
    !!name.trim() &&
    grants.length > 0 &&
    (!needsDiscovery || discovered) &&
    (!edits || Object.keys(edits).length > 0);

  function close() {
    setIssued(null);
    onClose();
  }
  async function issue() {
    if (issuingRef.current) return;
    issuingRef.current = true;
    setIssuing(true);
    setError(null);
    try {
      const result =
        rotate && initial
          ? await rotateGatewayClientSecret(initial.id)
          : await addGatewayClient({
              name: name.trim(),
              authMethod: method,
              allowedGrants: grants,
              enabled,
              ...(privateKey ? { jwksUri } : {}),
            });
      setIssued(result);
      void invalidate();
    } catch (failure) {
      setError(failure);
    } finally {
      issuingRef.current = false;
      setIssuing(false);
    }
  }
  async function save() {
    if (!valid || busy) return;
    if (!initial) return issue();
    try {
      await update.mutateAsync({ id: initial.id, ...edits });
      close();
    } catch {
      // Keep the form and API refusal available for correction.
    }
  }

  if (issued) return <GatewayClientCredentials issued={issued} rotated={rotate} onClose={close} />;
  if (rotate && initial)
    return (
      <Confirm
        title={`Rotate secret for ${initial.name}?`}
        action="Rotate secret"
        busy={busy}
        onClose={close}
        onConfirm={() => void issue()}
      >
        The old secret stops working now. Tokens already issued last until they expire, at most an
        hour.
        {error != null && (
          <span role="alert" className="mt-2 block text-ink">
            {message(error)}
          </span>
        )}
      </Confirm>
    );

  return (
    <Overlay side title={initial ? `Edit ${initial.name}` : 'Add a gateway client'} onClose={close}>
      <form
        className="flex grow flex-col gap-7"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <Field label="Name" hint="Shown in Settings and in History.">
          <input
            aria-label="Name"
            required
            maxLength={200}
            disabled={busy}
            value={name}
            onChange={(event) => setName(event.target.value)}
            className={cx(inputClass, 'w-full')}
          />
        </Field>
        <fieldset disabled={busy || !!initial} className="flex min-w-0 flex-col gap-3">
          <legend className="mb-3 text-fine text-muted">Signs in with</legend>
          {(['client_secret_basic', 'private_key_jwt'] as const).map((value) => {
            const selected = value === 'private_key_jwt' ? privateKey : !privateKey;
            return (
              <label
                key={value}
                className={cx(
                  'flex items-start gap-3 rounded-sheet border p-4',
                  selected ? 'border-accent' : 'border-rule',
                  !initial && 'cursor-pointer',
                )}
              >
                <input
                  type="radio"
                  name="client-auth-method"
                  checked={selected}
                  onChange={() => setMethod(value)}
                  className="size-4 shrink-0 accent-ink"
                />
                <span>
                  <span className="block text-base font-semibold">
                    {value === 'private_key_jwt' ? 'A private key' : 'A secret'}
                  </span>
                  {value === 'client_secret_basic' && !initial && (
                    <span className="mt-0.5 block text-fine text-muted">
                      Shown once, after you add the client. Kong uses this.
                    </span>
                  )}
                </span>
              </label>
            );
          })}
        </fieldset>
        {privateKey && (
          <Field label="Keys URL">
            <input
              type="url"
              required
              disabled={busy}
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://gateway.example.com/keys"
              className={cx(inputClass, 'w-full font-mono text-fine')}
            />
          </Field>
        )}
        {needsDiscovery && jwksUri && (
          <section
            aria-labelledby="client-discovery-heading"
            className="flex min-w-0 flex-col gap-3"
          >
            <h3 id="client-discovery-heading" className="text-fine text-muted">
              Found at the keys URL
            </h3>
            {discovery.isError ? (
              <div className="rounded-sheet bg-panel p-4">
                <p role="alert" className="text-base text-ink">
                  {message(discovery.error)}
                </p>
                <Control
                  className="mt-3"
                  disabled={discovery.isFetching}
                  onClick={() => void discovery.refetch()}
                >
                  Try again
                </Control>
              </div>
            ) : discovered ? (
              <dl className="grid min-w-0 grid-cols-[100px_minmax(0,1fr)] items-center gap-x-3 gap-y-3 rounded-sheet bg-panel p-4">
                <dt className="text-fine text-muted">Signing keys</dt>
                <dd
                  className="min-w-0 truncate font-mono text-base text-ink"
                  title={discovery.data.jwksUri ?? jwksUri}
                >
                  {discovery.data.jwksUri} · pinned
                </dd>
                <dt className="text-fine text-muted">Check</dt>
                <dd>
                  <SsoStatus on>Public, reachable</SsoStatus>
                </dd>
              </dl>
            ) : (
              <p role="status" className="text-fine text-muted">
                Checking keys…
              </p>
            )}
          </section>
        )}
        <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4">
          <legend className="mb-3 text-fine text-muted">This client may use</legend>
          {(
            [
              [
                'token_exchange',
                'Gateway exchange',
                'The gateway trades a token from your provider for Datum access.',
              ],
              ['jwt_bearer', 'Agent sign-in', 'The gateway presents an ID-JAG from your provider.'],
            ] as const
          ).map(([grant, label, hint]) => (
            <label key={grant} className="flex items-start gap-3">
              <input
                type="checkbox"
                checked={grants.includes(grant)}
                onChange={(event) =>
                  setGrants((current) =>
                    event.target.checked
                      ? [...current, grant]
                      : current.filter((value) => value !== grant),
                  )
                }
                className="size-4 shrink-0 accent-ink"
              />
              <span>
                <span className="block text-base">{label}</span>
                <span className="mt-0.5 block text-fine text-muted">{hint}</span>
              </span>
            </label>
          ))}
          {!grants.length && (
            <p className="text-fine text-muted">Choose at least one way this client may sign in.</p>
          )}
          {initial && (
            <p className="text-fine text-muted">
              Changing what this client may use or its keys ends tokens minted before the change.
            </p>
          )}
        </fieldset>
        <label className="flex items-center justify-between gap-4">
          <span>
            <span className="block text-base">Enable now</span>
            <span className="mt-1 block text-fine text-muted">
              The gateway can sign in as soon as you add it.
            </span>
          </span>
          <input
            type="checkbox"
            role="switch"
            aria-label="Enable now"
            aria-checked={enabled}
            checked={enabled}
            disabled={busy}
            onChange={(event) => setEnabled(event.target.checked)}
            className="h-5 w-9 shrink-0 cursor-pointer appearance-none rounded-full bg-rule after:m-0.5 after:block after:size-4 after:rounded-full after:bg-ground after:transition-transform checked:bg-ink checked:after:translate-x-4 disabled:opacity-50"
          />
        </label>
        {(error ?? update.error) != null && (
          <p role="alert" className="rounded-sheet bg-panel p-4 text-base text-ink">
            {message(error ?? update.error)}
          </p>
        )}
        <div className="-mx-6 -mb-6 mt-auto flex justify-end gap-2 bg-panel px-6 py-4">
          <Control onClick={close}>Cancel</Control>
          <Control type="submit" variant="accent" disabled={!valid || busy}>
            {busy ? 'Saving…' : initial ? 'Save changes' : 'Add client'}
          </Control>
        </div>
      </form>
    </Overlay>
  );
}

function GatewayClientCredentials({
  issued,
  rotated,
  onClose,
}: {
  issued: GatewayClientIssued;
  rotated: boolean;
  onClose: () => void;
}) {
  const metadata = useTokenEndpoint();
  const { client, clientSecret } = issued;
  return (
    <Overlay
      side
      title={`${client.name} ${rotated ? 'has a new secret' : 'is added'}`}
      onClose={onClose}
    >
      <div className="flex grow flex-col gap-7">
        <div>
          <p className="text-base">Put these in {client.name}’s token exchange settings.</p>
          <p className="mt-2 text-fine text-muted">
            {client.authMethod === 'private_key_jwt'
              ? `${client.name} signs in with a private key, using the client ID and its pinned keys.`
              : client.authMethod === 'client_secret_post'
                ? `${client.name} signs in using the client ID and secret in the request body.`
                : `${client.name} signs in with HTTP Basic, using the client ID and secret.`}
          </p>
        </div>
        <CopyField label="Client ID" value={client.clientId} />
        {clientSecret && (
          <div className="flex flex-col gap-2">
            <CopyField label="Client secret" value={clientSecret} />
            <p className="flex items-center gap-2 text-fine text-ink">
              <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-accent" />
              Copy it now. Datum shows the secret only once.
            </p>
          </div>
        )}
        {metadata.data ? (
          <CopyField label="Token endpoint" value={metadata.data.token_endpoint} />
        ) : metadata.isError ? (
          <div>
            <p role="alert" className="text-fine text-ink">
              {message(metadata.error)}
            </p>
            <Control className="mt-2" onClick={() => void metadata.refetch()}>
              Try again
            </Control>
          </div>
        ) : (
          <p role="status" className="text-fine text-muted">
            Loading token endpoint…
          </p>
        )}
        <div className="-mx-6 -mb-6 mt-auto flex justify-end bg-panel px-6 py-4">
          <Control variant="accent" onClick={onClose}>
            Done
          </Control>
        </div>
      </div>
    </Overlay>
  );
}
