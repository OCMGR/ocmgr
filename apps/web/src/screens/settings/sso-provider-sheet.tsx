import { useState } from 'react';
import {
  type SsoDomain,
  type SsoProvider,
  useRemoveSsoProvider,
  useSetSsoProvider,
  useTestSsoProvider,
} from '../../api/sso.js';
import { providerHref } from '../../lib/redirect.js';
import { type SsoPreset, ssoPreset, ssoPresets, ssoProviderInfo } from '../../lib/sso.js';
import { useEditForm } from '../../lib/use-edit-form.js';
import { Confirm } from '../../ui/Confirm.js';
import { CopyField } from '../../ui/Copy.js';
import { Disclosure } from '../../ui/Disclosure.js';
import { EditConflicts } from '../../ui/EditConflicts.js';
import { Field, FieldSet, Select, TextInput } from '../../ui/Field.js';
import { DoneLine, ErrorLine } from '../../ui/FormMessage.js';
import { HeldOption } from '../../ui/HeldOption.js';
import { Overlay, SheetFooter } from '../../ui/Overlay.js';
import { Control } from '../../ui/primitives.js';
import { RadioCard } from '../../ui/RadioCard.js';
import { SectionHeading } from '../../ui/SectionHeading.js';
import { Tile } from '../../ui/Tile.js';
import { SamlProviderSheet } from './saml-provider-sheet.js';
import { message } from './shared.js';
import { SsoStartUrl, SsoSteps } from './sso-shared.js';

export function SsoProviderSheet({
  provider,
  domains,
  onClose,
}: {
  provider: SsoProvider | null;
  domains: SsoDomain[];
  onClose: () => void;
}) {
  const [protocol, setProtocol] = useState<'oidc' | 'saml'>(provider?.protocol ?? 'oidc');
  const [created, setCreated] = useState<SsoProvider>();
  const saved = provider ?? created;
  const [step, setStep] = useState(provider ? 1 : 0);
  const [domainChoice, setDomain] = useState(domains[0]?.domain ?? '');
  const domain = saved?.domain ?? domainChoice;
  const form = useEditForm(saved?.redirectUri ?? 'new', {
    preset: ssoPreset(saved?.preset ?? 'okta'),
    issuer: saved?.issuer ?? '',
    clientId: saved?.clientId ?? '',
    displayName: saved?.displayName ?? '',
    tokenAuth: (saved?.tokenAuthOverride ?? 'auto') as 'auto' | 'basic' | 'post',
  });
  const { preset, issuer, clientId, displayName, tokenAuth } = form.values;
  const [secret, setSecret] = useState('');
  const [replaceSecret, setReplaceSecret] = useState(!provider);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const save = useSetSsoProvider();
  const test = useTestSsoProvider();
  const remove = useRemoveSsoProvider();
  const info = ssoPresets[preset];
  const busy = save.isPending || test.isPending || remove.isPending;
  const valid = issuer.trim() && clientId.trim() && (!replaceSecret || secret.length > 0);
  async function persist(enabled?: boolean) {
    const response = await save.mutateAsync({
      issuer: issuer.trim(),
      clientId: clientId.trim(),
      ...(replaceSecret ? { clientSecret: secret } : {}),
      domain,
      preset,
      displayName: displayName.trim() || null,
      tokenAuth: tokenAuth === 'auto' ? null : tokenAuth,
      ...(enabled === undefined ? {} : { enabled }),
    });
    if (!response.provider) throw new Error('The provider was not saved. Try again.');
    if (!provider) setCreated(response.provider);
    form.clearSubmitted();
    setSecret('');
    setReplaceSecret(false);
    return response.provider;
  }
  async function saveAndClose(enabled: boolean) {
    setError(null);
    try {
      if (enabled) await persist(true);
      else if (saved)
        await save.mutateAsync({
          issuer: saved.issuer,
          clientId: saved.clientId,
          domain: saved.domain,
          enabled: false,
        });
      onClose();
    } catch (e) {
      setError(message(e));
    }
  }
  if (step > 0 && protocol === 'saml')
    return (
      <SamlProviderSheet
        provider={provider}
        domain={domain}
        onBack={() => setStep(0)}
        onClose={onClose}
      />
    );
  return (
    <Overlay side title="Set up single sign-on" onClose={onClose}>
      <p className="-mt-2 text-fine text-muted">
        {step === 0
          ? 'One identity provider for this workspace.'
          : `${info.label} · OpenID Connect (OIDC)`}
      </p>
      <SsoSteps labels={['Provider', 'Connect', 'Test']} step={step} />
      {step === 0 ? (
        <>
          <FieldSet legend="Identity provider">
            {(Object.keys(ssoPresets) as SsoPreset[]).map((key) => (
              <RadioCard
                key={key}
                name="provider"
                value={key}
                icon={<Tile>{ssoPresets[key].tile}</Tile>}
                title={ssoPresets[key].label}
                description={
                  key === 'oidc'
                    ? 'Any provider that supports OpenID Connect.'
                    : 'OpenID Connect (OIDC).'
                }
                checked={protocol === 'oidc' && preset === key}
                onChange={() => {
                  setProtocol('oidc');
                  form.change('preset', key);
                }}
              />
            ))}
            <RadioCard
              name="provider"
              icon={<Tile>S</Tile>}
              title="SAML 2.0"
              checked={protocol === 'saml'}
              onChange={() => setProtocol('saml')}
            />
          </FieldSet>
          {(domains.length > 1 || !domains.some((d) => d.domain === domain)) && (
            <Field label="Verified domain">
              <Select value={domain} onChange={(e) => setDomain(e.target.value)}>
                <HeldOption value={domain} choices={domains.map((d) => d.domain)} />
                {domains.map((d) => (
                  <option key={d.domain}>{d.domain}</option>
                ))}
              </Select>
            </Field>
          )}
          <p className="text-fine text-muted">People on {domain} will sign in through it.</p>
        </>
      ) : (
        <>
          <section className="flex flex-col gap-4">
            <SectionHeading
              level="card"
              title={`Copy into ${info.label}`}
              description={info.instructions}
            />
            {saved ? (
              <>
                <CopyField label="Sign-in redirect URI" value={saved.redirectUri} />
                <SsoStartUrl startUrl={saved.startUrl} />
                <p className="text-fine text-muted">{info.startInstructions}</p>
              </>
            ) : (
              <p className="rounded-control bg-panel p-3 text-fine text-muted">
                Enter your app's credentials below and save to get its redirect URI.
              </p>
            )}
          </section>
          <section className="flex flex-col gap-4">
            <SectionHeading level="card" title={`Paste from ${info.label}`} />
            {preset === 'oidc' && (
              <Field label="Display name" hint="Shown on the sign-in button.">
                <TextInput
                  disabled={busy}
                  value={displayName}
                  maxLength={40}
                  onChange={(e) => form.change('displayName', e.target.value)}
                  placeholder="Your identity provider"
                />
              </Field>
            )}
            <Field
              label="Issuer URL"
              hint={
                preset === 'auth0'
                  ? 'Include the trailing slash, for example https://acme.eu.auth0.com/.'
                  : preset === 'entra'
                    ? 'Use your tenant ID, not common, organizations or consumers.'
                    : undefined
              }
            >
              <TextInput
                disabled={busy}
                type="url"
                value={issuer}
                readOnly={!!saved}
                onChange={(e) => form.change('issuer', e.target.value)}
                placeholder={
                  preset === 'auth0'
                    ? 'https://acme.eu.auth0.com/'
                    : preset === 'entra'
                      ? 'https://login.microsoftonline.com/<tenant-id>/v2.0'
                      : 'https://acme.okta.com'
                }
              />
            </Field>
            <Field label="Client ID">
              <TextInput
                disabled={busy}
                value={clientId}
                readOnly={!!saved}
                onChange={(e) => form.change('clientId', e.target.value)}
              />
            </Field>
            {replaceSecret ? (
              <Field label="Client secret">
                <TextInput
                  disabled={busy}
                  type="password"
                  autoComplete="new-password"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                />
              </Field>
            ) : (
              <Field label="Client secret" as="div">
                <div className="flex gap-2">
                  <TextInput
                    disabled={busy}
                    aria-label="Client secret"
                    type="password"
                    readOnly
                    value="stored-secret"
                    className="grow"
                  />
                  <Control onClick={() => setReplaceSecret(true)}>Replace</Control>
                </div>
              </Field>
            )}
          </section>
          <Disclosure title="Advanced">
            <Field
              label="Token authentication"
              hint="Automatic uses the method advertised by your provider."
            >
              <Select
                disabled={busy}
                value={tokenAuth}
                onChange={(e) =>
                  form.change('tokenAuth', e.target.value as 'auto' | 'basic' | 'post')
                }
                className="w-[240px] max-w-full"
              >
                <option value="auto">Automatic (discovery)</option>
                <option value="basic">Client secret (Basic)</option>
                <option value="post">Client secret (Post)</option>
              </Select>
            </Field>
          </Disclosure>
          {!saved ? (
            <Control
              className="self-start"
              disabled={busy || !valid}
              onClick={async () => {
                setError(null);
                try {
                  await persist(false);
                  setStep(2);
                } catch (e) {
                  setError(message(e));
                }
              }}
            >
              Save connection
            </Control>
          ) : (
            <section className="flex flex-col gap-3">
              <SectionHeading
                level="card"
                title="Test sign-in"
                description={`Sign in once with ${info.label} before anyone else does.`}
              />
              <Control
                className="self-start"
                disabled={busy || !valid}
                onClick={async () => {
                  // Open synchronously so a slow discovery request does not trigger popup blocking.
                  const popup = window.open('about:blank', '_blank');
                  if (popup) popup.opener = null;
                  setError(null);
                  setResult(null);
                  try {
                    await persist();
                    const diagnostics = await test.mutateAsync();
                    if (!diagnostics.issuerMatch)
                      throw new Error('The discovery issuer does not match the issuer URL.');
                    if (
                      !diagnostics.authorizationEndpoint ||
                      !diagnostics.tokenEndpoint ||
                      !diagnostics.jwksUri
                    )
                      throw new Error('Discovery is missing an OIDC endpoint.');
                    if (!popup) throw new Error('Allow pop-ups, then test sign-in again.');
                    popup.location.href = providerHref(diagnostics.signInUrl, 'sso');
                    setStep(2);
                    setResult(
                      'Discovery checked. Complete sign-in in the new tab, then return here to show SSO on the sign-in page.',
                    );
                  } catch (e) {
                    popup?.close();
                    setError(message(e));
                  }
                }}
              >
                {busy ? 'Checking…' : 'Test sign-in'}
              </Control>
              <DoneLine>{result}</DoneLine>
            </section>
          )}
          {saved && (
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-fine text-muted">
                To change issuer, client ID or domain, remove this provider first.
              </p>
              <Control variant="ghost" disabled={busy} onClick={() => setRemoving(true)}>
                Remove provider
              </Control>
            </div>
          )}
        </>
      )}
      <EditConflicts
        conflicts={form.conflicts}
        labels={{
          preset: 'Provider preset',
          issuer: 'Issuer URL',
          displayName: 'Display name',
          tokenAuth: 'Token endpoint authentication',
          clientId: 'Client ID',
        }}
        disabled={busy}
        reset={form.resetConflicts}
        overwrite
      />
      <ErrorLine>{error}</ErrorLine>
      <SheetFooter
        note={
          step === 0
            ? 'Step 1 of 3'
            : saved?.enabled
              ? 'SSO appears on the sign-in page.'
              : 'The direct sign-in URL works while SSO is hidden. Remove the provider to stop new SSO sign-ins.'
        }
      >
        {step === 0 ? (
          <>
            <Control onClick={onClose}>Cancel</Control>
            <Control variant="accent" disabled={!domain} onClick={() => setStep(1)}>
              Continue
            </Control>
          </>
        ) : (
          <>
            {!saved && <Control onClick={() => setStep(0)}>Back</Control>}
            {saved && step === 2 && <Control onClick={() => setStep(1)}>Back</Control>}
            {saved?.enabled && (
              <Control disabled={busy} onClick={() => void saveAndClose(false)}>
                Hide from sign-in page
              </Control>
            )}
            <Control
              variant="accent"
              disabled={busy || !valid || !saved}
              onClick={() => void saveAndClose(true)}
            >
              {saved?.enabled ? 'Save changes' : 'Show on sign-in page'}
            </Control>
          </>
        )}
      </SheetFooter>
      {removing && (
        <Confirm
          title="Remove identity provider?"
          action="Remove provider"
          busy={remove.isPending}
          onClose={() => setRemoving(false)}
          onConfirm={async () => {
            try {
              await remove.mutateAsync();
              onClose();
            } catch (e) {
              setError(message(e));
              setRemoving(false);
            }
          }}
        >
          {saved ? ssoProviderInfo(saved).name : info.label} stops signing in people from {domain}.
          They will use an email link. Setting up a new provider creates a new redirect URI.
        </Confirm>
      )}
    </Overlay>
  );
}
