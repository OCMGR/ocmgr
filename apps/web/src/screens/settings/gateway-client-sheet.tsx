import { useEffect, useRef, useState } from 'react';
import { expectedFor } from '../../api/edit.js';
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
import { useEditForm } from '../../lib/use-edit-form.js';
import { Checkbox } from '../../ui/Checkbox.js';
import { Confirm } from '../../ui/Confirm.js';
import { CopyField } from '../../ui/Copy.js';
import { EditConflicts } from '../../ui/EditConflicts.js';
import { Field, FieldSet, TextInput } from '../../ui/Field.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { LoadError } from '../../ui/LoadError.js';
import { Overlay, SheetFooter } from '../../ui/Overlay.js';
import { Control } from '../../ui/primitives.js';
import { RadioCard } from '../../ui/RadioCard.js';
import { KeepCredential, SettingsLeaveGuard } from '../../ui/SettingsLeaveGuard.js';
import { ResultDot } from '../../ui/StatusDot.js';
import { Switch } from '../../ui/Switch.js';
import { AddressCheck } from './address-check.js';
import { message, samePolicyValues } from './shared.js';

export function GatewayClientSheet({
  initial,
  rotate = false,
  onClose,
}: {
  initial?: GatewayClient | undefined;
  rotate?: boolean;
  onClose: () => void;
}) {
  const form = useEditForm(
    initial?.id ?? '',
    {
      name: initial?.name ?? '',
      url: initial?.jwksUri ?? '',
      grants: initial?.allowedGrants ?? (['token_exchange'] as GatewayClient['allowedGrants']),
      enabled: initial?.enabled ?? true,
    },
    {
      equal: {
        name: (a, b) => a.trim() === b.trim(),
        url: (a, b) => a.trim() === b.trim(),
        grants: samePolicyValues,
      },
    },
  );
  const { name, url, grants, enabled } = form.values;
  const [method, setMethod] = useState<GatewayClient['authMethod']>(
    initial?.authMethod ?? 'client_secret_basic',
  );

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
        ...(form.field('name').dirty ? { name: name.trim() } : {}),
        ...(form.field('grants').dirty ? { allowedGrants: grants } : {}),
        ...(form.field('enabled').dirty ? { enabled } : {}),
        ...(needsDiscovery ? { jwksUri } : {}),
      }
    : null;
  const valid =
    !!name.trim() &&
    grants.length > 0 &&
    (!needsDiscovery || discovered) &&
    (!edits || Object.keys(edits).length > 0);

  function close() {
    // The answer holds the secret, once: wait for it.
    if (issuingRef.current) return;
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
      await update.mutateAsync({
        id: initial.id,
        ...edits,
        ...expectedFor(edits ?? {}, initial),
      });
      close();
    } catch {
      // Keep the form and API refusal available for correction.
    }
  }

  if (issued) return <GatewayClientCredentials issued={issued} rotated={rotate} onClose={close} />;
  if (rotate && initial)
    return (
      <>
        <SettingsLeaveGuard dirty={false} pending={issuing} />
        <Confirm
          title={`Rotate secret for ${initial.name}?`}
          action="Rotate secret"
          busy={busy}
          hold={issuing}
          onClose={close}
          onConfirm={() => void issue()}
        >
          The old secret stops working now. Tokens already issued last until they expire, at most an
          hour.
          <ErrorLine as="span" className="mt-2 block">
            {error != null && message(error)}
          </ErrorLine>
        </Confirm>
      </>
    );

  return (
    <Overlay side title={initial ? `Edit ${initial.name}` : 'Add a gateway client'} onClose={close}>
      <SettingsLeaveGuard dirty={false} pending={issuing} />
      <form
        className="flex grow flex-col gap-7"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <Field label="Name" hint="Shown in Settings and in History.">
          <TextInput
            aria-label="Name"
            required
            maxLength={200}
            disabled={busy}
            value={name}
            onChange={(event) => form.change('name', event.target.value)}
          />
        </Field>
        <FieldSet legend="Signs in with" disabled={busy || !!initial}>
          <RadioCard
            name="client-auth-method"
            title="A secret"
            description={
              initial ? undefined : 'Shown once, after you add the client. Kong uses this.'
            }
            checked={!privateKey}
            disabled={busy || !!initial}
            onChange={() => setMethod('client_secret_basic')}
          />
          <RadioCard
            name="client-auth-method"
            title="A private key"
            checked={privateKey}
            disabled={busy || !!initial}
            onChange={() => setMethod('private_key_jwt')}
          />
        </FieldSet>
        {privateKey && (
          <Field label="Keys URL">
            <TextInput
              type="url"
              required
              mono
              disabled={busy}
              value={url}
              onChange={(event) => form.change('url', event.target.value)}
              placeholder="https://gateway.example.com/keys"
            />
          </Field>
        )}
        {needsDiscovery && jwksUri && (
          <AddressCheck
            title="Found at the keys URL"
            checking="Checking keys…"
            keysUrl={discovered ? discovery.data.jwksUri : undefined}
            error={discovery.error}
            onRetry={() => void discovery.refetch()}
          />
        )}
        <FieldSet
          legend="This client may use"
          disabled={busy}
          className="gap-3"
          hint={
            grants.length === 0
              ? 'Choose at least one way this client may sign in.'
              : initial &&
                'Changing what this client may use or its keys ends tokens minted before the change.'
          }
        >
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
            <Checkbox
              key={grant}
              label={label}
              description={hint}
              checked={grants.includes(grant)}
              onChange={({ target: { checked } }) =>
                form.change('grants', (current) =>
                  checked ? [...current, grant] : current.filter((value) => value !== grant),
                )
              }
            />
          ))}
        </FieldSet>
        <Switch
          label="Enable now"
          description="The gateway can sign in as soon as you add it."
          on={enabled}
          disabled={busy}
          onChange={form.field('enabled').setValue}
        />
        <ErrorLine>{(error ?? update.error) != null && message(error ?? update.error)}</ErrorLine>
        <EditConflicts
          conflicts={form.conflicts}
          labels={{
            name: 'Name',
            url: 'JWKS URL',
            grants: 'Allowed grants',
            enabled: 'Enable now',
          }}
          disabled={busy}
          reset={form.resetConflicts}
          overwrite
        />
        <SheetFooter>
          <Control disabled={issuing} onClick={close}>
            Cancel
          </Control>
          <Control type="submit" variant="accent" disabled={!valid || busy}>
            {busy ? 'Saving…' : initial ? 'Save changes' : 'Add client'}
          </Control>
        </SheetFooter>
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
  const [asking, setAsking] = useState(false);
  return (
    <Overlay
      side
      title={`${client.name} ${rotated ? 'has a new secret' : 'is added'}`}
      onClose={clientSecret ? () => setAsking(true) : onClose}
    >
      <SettingsLeaveGuard dirty={false} secret={Boolean(clientSecret)} onLeave={onClose} />
      {asking && <KeepCredential onStay={() => setAsking(false)} onLeave={onClose} />}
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
            <ResultDot tone="accent">Copy it now. Datum shows the secret only once.</ResultDot>
          </div>
        )}
        {metadata.data ? (
          <CopyField label="Token endpoint" value={metadata.data.token_endpoint} />
        ) : metadata.isError ? (
          <LoadError
            what="the token endpoint"
            reason={message(metadata.error)}
            onRetry={() => void metadata.refetch()}
          />
        ) : (
          <p role="status" className="text-fine text-muted">
            Loading token endpoint…
          </p>
        )}
        <SheetFooter>
          <Control variant="accent" onClick={onClose}>
            Done
          </Control>
        </SheetFooter>
      </div>
    </Overlay>
  );
}
