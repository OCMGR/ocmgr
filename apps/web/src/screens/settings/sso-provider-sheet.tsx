import { useState } from 'react';
import {
  type SsoDomain,
  type SsoProvider,
  useRemoveSsoProvider,
  useSetSsoProvider,
  useTestSsoProvider,
} from '../../api/sso.js';
import { providerHref } from '../../lib/redirect.js';
import { type SsoPreset, ssoPreset, ssoPresets } from '../../lib/sso.js';
import { Confirm } from '../../ui/Confirm.js';
import { CopyField } from '../../ui/Copy.js';
import { Field, inputClass } from '../../ui/Field.js';
import { Overlay } from '../../ui/Overlay.js';
import { Control, cx } from '../../ui/primitives.js';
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
  const [saved, setSaved] = useState(provider);
  const [step, setStep] = useState(provider ? 1 : 0);
  const [preset, setPreset] = useState<SsoPreset>(ssoPreset(provider?.preset ?? 'okta'));
  const [domain, setDomain] = useState(provider?.domain ?? domains[0]?.domain ?? '');
  const [issuer, setIssuer] = useState(provider?.issuer ?? '');
  const [clientId, setClientId] = useState(provider?.clientId ?? '');
  const [displayName, setDisplayName] = useState(provider?.displayName ?? '');
  const [tokenAuth, setTokenAuth] = useState<'auto' | 'basic' | 'post'>(
    provider?.tokenAuthOverride ?? 'auto',
  );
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
    setSaved(response.provider);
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
          <fieldset className="flex flex-col gap-3">
            <legend className="sr-only">Identity provider</legend>
            {(Object.keys(ssoPresets) as SsoPreset[]).map((key) => (
              <label
                key={key}
                className={cx(
                  'flex cursor-pointer items-center gap-3 rounded-sheet border p-4',
                  protocol === 'oidc' && preset === key ? 'border-accent' : 'border-rule',
                )}
              >
                <input
                  type="radio"
                  name="provider"
                  value={key}
                  checked={protocol === 'oidc' && preset === key}
                  onChange={() => {
                    setProtocol('oidc');
                    setPreset(key);
                  }}
                />
                <Tile>{ssoPresets[key].tile}</Tile>
                <span className="min-w-0">
                  <span className="block text-base font-semibold">{ssoPresets[key].label}</span>
                  <span className="text-fine text-muted">
                    {key === 'oidc'
                      ? 'Any provider that supports OpenID Connect.'
                      : 'OpenID Connect (OIDC).'}
                  </span>
                </span>
              </label>
            ))}
            <label
              className={cx(
                'flex cursor-pointer items-center gap-3 rounded-sheet border p-4',
                protocol === 'saml' ? 'border-accent' : 'border-rule',
              )}
            >
              <input
                type="radio"
                name="provider"
                checked={protocol === 'saml'}
                onChange={() => setProtocol('saml')}
              />
              <Tile>S</Tile> SAML 2.0
            </label>
          </fieldset>
          {domains.length > 1 && (
            <Field label="Verified domain">
              <select
                className={cx(inputClass, 'w-full')}
                value={domain}
                onChange={(e) => setDomain(e.target.value)}
              >
                {domains.map((d) => (
                  <option key={d.domain}>{d.domain}</option>
                ))}
              </select>
            </Field>
          )}
          <p className="text-fine text-muted">People on {domain} will sign in through it.</p>
        </>
      ) : (
        <>
          <section className="flex flex-col gap-4">
            <div>
              <h3 className="text-base font-semibold">Copy into {info.label}</h3>
              <p className="mt-1 text-fine text-muted">{info.instructions}</p>
            </div>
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
            <h3 className="text-base font-semibold">Paste from {info.label}</h3>
            {preset === 'oidc' && (
              <Field label="Display name" hint="Shown on the sign-in button.">
                <input
                  value={displayName}
                  maxLength={40}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Your identity provider"
                  className={cx(inputClass, 'w-full')}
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
              <input
                type="url"
                value={issuer}
                readOnly={!!saved}
                onChange={(e) => setIssuer(e.target.value)}
                placeholder={
                  preset === 'auth0'
                    ? 'https://acme.eu.auth0.com/'
                    : preset === 'entra'
                      ? 'https://login.microsoftonline.com/<tenant-id>/v2.0'
                      : 'https://acme.okta.com'
                }
                className={cx(inputClass, 'w-full')}
              />
            </Field>
            <Field label="Client ID">
              <input
                value={clientId}
                readOnly={!!saved}
                onChange={(e) => setClientId(e.target.value)}
                className={cx(inputClass, 'w-full')}
              />
            </Field>
            {replaceSecret ? (
              <Field label="Client secret">
                <input
                  type="password"
                  autoComplete="new-password"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  className={cx(inputClass, 'w-full')}
                />
              </Field>
            ) : (
              <Field label="Client secret" as="div">
                <div className="flex gap-2">
                  <input
                    aria-label="Client secret"
                    type="password"
                    readOnly
                    value="stored-secret"
                    className={cx(inputClass, 'w-full min-w-0')}
                  />
                  <Control onClick={() => setReplaceSecret(true)}>Replace</Control>
                </div>
              </Field>
            )}
          </section>
          <details className="flex flex-col gap-4">
            <summary className="cursor-pointer text-base font-semibold">Advanced</summary>
            <div className="mt-4">
              <Field
                label="Token authentication"
                hint="Automatic uses the method advertised by your provider."
              >
                <select
                  value={tokenAuth}
                  onChange={(e) => setTokenAuth(e.target.value as 'auto' | 'basic' | 'post')}
                  className={cx(inputClass, 'w-[240px] max-w-full')}
                >
                  <option value="auto">Automatic (discovery)</option>
                  <option value="basic">Client secret (Basic)</option>
                  <option value="post">Client secret (Post)</option>
                </select>
              </Field>
            </div>
          </details>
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
              <div>
                <h3 className="text-base font-semibold">Test sign-in</h3>
                <p className="mt-1 text-fine text-muted">
                  Sign in once with {info.label} before anyone else does.
                </p>
              </div>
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
              {result && (
                <p role="status" className="text-fine text-muted">
                  {result}
                </p>
              )}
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
      {error && (
        <p role="alert" className="text-fine text-ink">
          {error}
        </p>
      )}
      <div className="mt-auto flex flex-wrap items-center justify-end gap-2 border-t border-rule pt-4">
        <p className="mr-auto text-fine text-muted">
          {step === 0
            ? 'Step 1 of 3'
            : saved?.enabled
              ? 'SSO appears on the sign-in page.'
              : 'The direct sign-in URL works while SSO is hidden. Remove the provider to stop new SSO sign-ins.'}
        </p>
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
      </div>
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
          People will use an email link to sign in. Setting up a new provider creates a new redirect
          URI.
        </Confirm>
      )}
    </Overlay>
  );
}
