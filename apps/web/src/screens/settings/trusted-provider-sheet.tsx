import { useEffect, useState } from 'react';
import { expectedFor } from '../../api/edit.js';
import type { SsoProvider } from '../../api/sso.js';
import {
  type TrustedIssuer,
  useAddTrustedIssuer,
  useDiscoverTrustedIssuer,
  useUpdateTrustedIssuer,
} from '../../api/trusted-issuers.js';
import { useEditForm } from '../../lib/use-edit-form.js';
import { Checkbox } from '../../ui/Checkbox.js';
import { EditConflicts } from '../../ui/EditConflicts.js';
import { Field, FieldSet, TextInput } from '../../ui/Field.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { Overlay, SheetFooter } from '../../ui/Overlay.js';
import { Control } from '../../ui/primitives.js';
import { RadioCard } from '../../ui/RadioCard.js';
import { Switch } from '../../ui/Switch.js';
import { AddressCheck } from './address-check.js';
import { idpLabel } from './idp-label.js';
import { message, samePolicyValues } from './shared.js';

export function TrustedProviderSheet({
  initial,
  sso,
  onClose,
}: {
  initial?: TrustedIssuer | undefined;
  sso: SsoProvider | null;
  onClose: () => void;
}) {
  const oidc = sso?.protocol === 'oidc' ? sso : null;
  const [fromSso, setFromSso] = useState(Boolean(oidc));
  const [url, setUrl] = useState('');
  const issuer = initial?.issuer ?? (fromSso ? (oidc?.issuer ?? '') : url.trim());
  const [settledIssuer, setSettledIssuer] = useState(issuer);
  useEffect(() => {
    const timer = setTimeout(() => setSettledIssuer(issuer), 400);
    return () => clearTimeout(timer);
  }, [issuer]);
  const discovery = useDiscoverTrustedIssuer(
    issuer,
    fromSso,
    !initial && Boolean(issuer) && issuer === settledIssuer,
  );
  const parse = (s: string) =>
    s
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
  const form = useEditForm(
    initial?.id ?? '',
    {
      grants: initial?.allowedGrants ?? (['jwt_bearer'] as TrustedIssuer['allowedGrants']),
      audience:
        initial?.acceptedAudiences.join(', ') ??
        discovery.data?.issuer.acceptedAudiences.join(', ') ??
        window.location.origin,
      enabled: initial?.enabled ?? true,
    },
    {
      equal: { grants: samePolicyValues, audience: (a, b) => samePolicyValues(parse(a), parse(b)) },
    },
  );
  const { grants, audience: audienceValue, enabled } = form.values;
  const add = useAddTrustedIssuer();
  const update = useUpdateTrustedIssuer();
  const busy = add.isPending || update.isPending;
  const failure = add.error ?? update.error;
  const label = issuer ? idpLabel(issuer) : 'your identity provider';
  const audiences = parse(audienceValue);
  const discovered = issuer === settledIssuer && discovery.isSuccess;
  const edits = initial
    ? {
        ...(form.field('grants').dirty ? { allowedGrants: grants } : {}),
        ...(form.field('audience').dirty ? { acceptedAudiences: audiences } : {}),
        ...(form.field('enabled').dirty ? { enabled } : {}),
      }
    : null;
  const valid =
    grants.length > 0 &&
    audiences.length > 0 &&
    (edits ? Object.keys(edits).length > 0 : discovered);

  function toggleGrant(grant: TrustedIssuer['allowedGrants'][number], checked: boolean) {
    form.change('grants', (current) =>
      checked ? [...current, grant] : current.filter((value) => value !== grant),
    );
  }
  async function save() {
    if (!valid || busy) return;
    const policy = { allowedGrants: grants, acceptedAudiences: audiences, enabled };
    try {
      if (initial)
        await update.mutateAsync({
          id: initial.id,
          ...edits,
          ...expectedFor(edits ?? {}, initial),
        });
      else await add.mutateAsync({ ...(fromSso ? { fromSso: true } : { issuer }), ...policy });
      onClose();
    } catch {
      // Keep the form and the API's error visible for correction or retry.
    }
  }

  return (
    <Overlay side title={initial ? `Edit ${label}` : 'Add a trusted provider'} onClose={onClose}>
      <form
        className="flex grow flex-col gap-7"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {initial ? (
          <Field label="Issuer URL">
            <TextInput readOnly mono value={issuer} title={issuer} />
          </Field>
        ) : (
          <FieldSet
            legend="Provider"
            disabled={busy}
            hint={
              sso?.protocol === 'saml' &&
              'SAML single sign-on cannot be copied. Enter an OIDC issuer URL.'
            }
          >
            {oidc && (
              <RadioCard
                name="trusted-provider"
                title="Same as your single sign-on"
                description={<span className="font-mono wrap-anywhere">{oidc.issuer}</span>}
                checked={fromSso}
                onChange={() => setFromSso(true)}
              />
            )}
            <RadioCard
              name="trusted-provider"
              title="Another issuer URL"
              checked={!fromSso}
              onChange={() => setFromSso(false)}
            />
            {!fromSso && (
              <Field label="Issuer URL" className="mt-2">
                <TextInput
                  type="url"
                  required
                  mono
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                  placeholder="https://your-org.okta.com"
                />
              </Field>
            )}
          </FieldSet>
        )}
        {!initial && issuer && (
          <AddressCheck
            title="Found at the issuer"
            checking="Checking issuer…"
            keysUrl={discovered ? discovery.data.issuer.jwksUri : undefined}
            error={discovery.error}
            onRetry={() => void discovery.refetch()}
          />
        )}
        <FieldSet
          legend="Agents may use"
          disabled={busy}
          className="gap-3"
          hint={
            grants.length === 0
              ? 'Choose at least one way agents may sign in.'
              : initial && 'Narrowing what agents may use ends tokens minted under the old policy.'
          }
        >
          <Checkbox
            label="Agent sign-in"
            description={`Claude and VS Code sign in through ${label} (ID-JAG).`}
            checked={grants.includes('jwt_bearer')}
            onChange={(event) => toggleGrant('jwt_bearer', event.target.checked)}
          />
          <Checkbox
            label="Gateway exchange"
            description={`A gateway trades a token from ${label} for Datum access.`}
            checked={grants.includes('token_exchange')}
            onChange={(event) => toggleGrant('token_exchange', event.target.checked)}
          />
        </FieldSet>
        <Field
          label="Tokens must be addressed to"
          hint={`Datum’s own address. Change it only if ${label} says otherwise.`}
        >
          <TextInput
            required
            mono
            aria-label="Tokens must be addressed to"
            disabled={busy}
            value={audienceValue}
            onChange={(event) => form.change('audience', event.target.value)}
          />
        </Field>
        <Switch
          label="Enable now"
          description="Agents can sign in as soon as you add it."
          on={enabled}
          disabled={busy}
          onChange={form.field('enabled').setValue}
        />
        <ErrorLine>{failure && message(failure)}</ErrorLine>
        <EditConflicts
          conflicts={form.conflicts}
          labels={{
            audience: 'Accepted audiences',
            grants: 'Allowed grants',
            enabled: 'Enable now',
          }}
          disabled={busy}
          reset={form.resetConflicts}
          overwrite
        />
        <SheetFooter>
          <Control onClick={onClose}>Cancel</Control>
          <Control type="submit" variant="accent" disabled={!valid || busy}>
            {busy ? 'Saving…' : initial ? 'Save changes' : 'Add provider'}
          </Control>
        </SheetFooter>
      </form>
    </Overlay>
  );
}
