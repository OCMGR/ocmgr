import { useState } from 'react';
import {
  type SsoProvider,
  useRemoveSsoProvider,
  useSetSsoProvider,
  useTestSsoProvider,
} from '../../api/sso.js';
import { providerHref } from '../../lib/redirect.js';
import { Confirm } from '../../ui/Confirm.js';
import { CopyField } from '../../ui/Copy.js';
import { Field, inputClass } from '../../ui/Field.js';
import { Overlay } from '../../ui/Overlay.js';
import { Control, cx } from '../../ui/primitives.js';
import { message } from './shared.js';
import { SsoStartUrl, SsoSteps } from './sso-shared.js';

export function SamlProviderSheet({
  provider,
  domain,
  onBack,
  onClose,
}: {
  provider: SsoProvider | null;
  domain: string;
  onBack: () => void;
  onClose: () => void;
}) {
  const [saved, setSaved] = useState(provider);
  const [mode, setMode] = useState<'url' | 'xml' | 'manual'>('url');
  const [metadataUrl, setMetadataUrl] = useState(provider?.saml?.idpMetadataUrl ?? '');
  const [metadataXml, setMetadataXml] = useState('');
  const [entryPoint, setEntryPoint] = useState('');
  const [idpEntityId, setIdpEntityId] = useState('');
  const [certificate, setCertificate] = useState('');
  const [displayName, setDisplayName] = useState(provider?.displayName ?? '');
  const [emailAttribute, setEmailAttribute] = useState(provider?.saml?.emailAttribute ?? 'email');
  const [dirtyMetadata, setDirtyMetadata] = useState(false);
  const [step, setStep] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const save = useSetSsoProvider();
  const test = useTestSsoProvider();
  const remove = useRemoveSsoProvider();
  const busy = save.isPending || test.isPending || remove.isPending;
  const valid =
    emailAttribute.trim() &&
    ((saved && !dirtyMetadata) ||
      (mode === 'url'
        ? metadataUrl.trim()
        : mode === 'xml'
          ? metadataXml.trim()
          : entryPoint.trim() && idpEntityId.trim() && certificate.trim()));
  async function persist(enabled?: boolean, refreshMetadata = false) {
    const source = refreshMetadata
      ? { refreshMetadata: true }
      : saved && !dirtyMetadata
        ? {}
        : mode === 'url'
          ? { metadataUrl: metadataUrl.trim() }
          : mode === 'xml'
            ? { metadataXml }
            : {
                manual: {
                  entryPoint: entryPoint.trim(),
                  idpEntityId: idpEntityId.trim(),
                  certificate,
                },
              };
    const response = await save.mutateAsync({
      protocol: 'saml',
      domain,
      ...source,
      displayName: displayName.trim() || null,
      emailAttribute: emailAttribute.trim(),
      ...(enabled === undefined ? {} : { enabled }),
    });
    if (!response.provider) throw new Error('The provider was not saved. Try again.');
    setSaved(response.provider);
    setDirtyMetadata(false);
    setMetadataUrl(response.provider.saml?.idpMetadataUrl ?? '');
    return response.provider;
  }
  async function run(action: () => Promise<void>) {
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(message(e));
    }
  }
  const fieldClass = cx(inputClass, 'w-full');
  return (
    <Overlay side title="Set up single sign-on" onClose={onClose}>
      <p className="-mt-2 text-fine text-muted">SAML 2.0</p>
      <SsoSteps labels={['Provider', 'Connect', 'Test']} step={step} />
      <section className="flex flex-col gap-4">
        <h3 className="text-base font-semibold">Copy into your identity provider</h3>
        {saved?.saml ? (
          <>
            <CopyField label="ACS URL" value={saved.saml.acsUrl} />
            <CopyField label="Entity ID" value={saved.saml.entityId} />
            <CopyField label="Metadata URL" value={saved.saml.metadataUrl} />
            <SsoStartUrl startUrl={saved.startUrl} />
            <p className="text-fine text-muted">
              App tiles, including Google Workspace, start a fresh sign-in through Datum.
            </p>
            <CopyField label="NameID format" value={saved.saml.nameIdFormat} />
            <CopyField label="Attribute names" value={saved.saml.attributes.join(', ')} />
          </>
        ) : (
          <p className="rounded-control bg-panel p-3 text-fine text-muted">
            Save your identity provider below to get the ACS URL, entity ID and metadata URL.
          </p>
        )}
      </section>
      <section className="flex flex-col gap-4">
        <h3 className="text-base font-semibold">Connect your identity provider</h3>
        <div className="flex flex-wrap gap-2">
          {(['url', 'xml', 'manual'] as const).map((value) => (
            <Control
              key={value}
              aria-pressed={mode === value}
              onClick={() => {
                setMode(value);
                setDirtyMetadata(true);
              }}
            >
              {value === 'url'
                ? 'Use metadata URL'
                : value === 'xml'
                  ? 'Paste XML instead'
                  : 'Enter manually'}
            </Control>
          ))}
        </div>
        {mode === 'url' ? (
          <Field label="IdP metadata URL">
            <input
              type="url"
              className={fieldClass}
              value={metadataUrl}
              onChange={(e) => {
                setMetadataUrl(e.target.value);
                setDirtyMetadata(true);
              }}
              placeholder="https://idp.example.com/metadata"
            />
          </Field>
        ) : mode === 'xml' ? (
          <Field label="IdP metadata XML">
            <textarea
              className={fieldClass}
              rows={6}
              value={metadataXml}
              onChange={(e) => {
                setMetadataXml(e.target.value);
                setDirtyMetadata(true);
              }}
            />
          </Field>
        ) : (
          <>
            <Field label="SSO URL">
              <input
                type="url"
                className={fieldClass}
                value={entryPoint}
                onChange={(e) => {
                  setEntryPoint(e.target.value);
                  setDirtyMetadata(true);
                }}
              />
            </Field>
            <Field label="IdP entity ID">
              <input
                className={fieldClass}
                value={idpEntityId}
                onChange={(e) => {
                  setIdpEntityId(e.target.value);
                  setDirtyMetadata(true);
                }}
              />
            </Field>
            <Field label="Signing certificate PEM">
              <textarea
                className={fieldClass}
                rows={6}
                value={certificate}
                onChange={(e) => {
                  setCertificate(e.target.value);
                  setDirtyMetadata(true);
                }}
              />
            </Field>
          </>
        )}
        <Field
          label="Display name"
          hint={`Sign-in button: Continue with ${displayName.trim() || 'SSO'}`}
        >
          <input
            className={fieldClass}
            maxLength={40}
            value={displayName}
            placeholder="SSO"
            onChange={(e) => setDisplayName(e.target.value)}
          />
        </Field>
        <Field
          label="Email attribute"
          hint="Uses emailAddress NameID when no email attribute is sent."
        >
          <input
            className={fieldClass}
            maxLength={256}
            value={emailAttribute}
            onChange={(e) => setEmailAttribute(e.target.value)}
          />
        </Field>
        <Control
          className="self-start"
          disabled={busy || !valid}
          onClick={() =>
            void run(async () => {
              await persist(saved ? undefined : false);
              setStep(2);
            })
          }
        >
          {saved ? 'Save connection changes' : 'Save connection'}
        </Control>
      </section>
      {saved?.saml && (
        <>
          <section className="flex flex-col gap-3">
            <h3 className="text-base font-semibold">Identity provider details</h3>
            <CopyField label="IdP entity ID" value={saved.saml.idpEntityId} />
            <CopyField label="SSO URL" value={saved.saml.entryPoint} />
            {saved.saml.certificates.map((cert) => (
              <div key={cert.fingerprint} className="flex flex-col gap-2">
                <CopyField label="Certificate SHA-256 fingerprint" value={cert.fingerprint} />
                <p className="text-fine text-muted">
                  Expires {new Date(cert.expiresAt).toLocaleDateString()}
                </p>
                {cert.expiresSoon && (
                  <p role="alert" className="text-fine text-ink">
                    This certificate expires in fewer than 30 days. Refresh metadata or replace it
                    before it expires.
                  </p>
                )}
              </div>
            ))}
            {saved.saml.lastRefreshedAt && (
              <p className="text-fine text-muted">
                Last refreshed {new Date(saved.saml.lastRefreshedAt).toLocaleString()}
              </p>
            )}
            {saved.saml.idpMetadataUrl && (
              <Control
                className="self-start"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await persist(undefined, true);
                    setResult('Metadata refreshed. Test sign-in with the new certificate.');
                  })
                }
              >
                Refresh metadata
              </Control>
            )}
          </section>
          <section className="flex flex-col gap-3">
            <h3 className="text-base font-semibold">Test sign-in</h3>
            <p className="text-fine text-muted">
              Complete sign-in in a new tab before turning on SSO.
            </p>
            <Control
              className="self-start"
              disabled={busy || !valid}
              onClick={() => {
                const popup = window.open('about:blank', '_blank');
                if (popup) popup.opener = null;
                void run(async () => {
                  try {
                    await persist();
                    const diagnostics = await test.mutateAsync();
                    if (!popup) throw new Error('Allow pop-ups, then test sign-in again.');
                    popup.location.href = providerHref(diagnostics.signInUrl, 'sso');
                    setStep(2);
                    setResult(
                      'Metadata checked. Complete sign-in in the new tab, then return here to turn on SSO.',
                    );
                  } catch (e) {
                    popup?.close();
                    throw e;
                  }
                });
              }}
            >
              Test sign-in
            </Control>
          </section>
          <p className="text-fine text-muted">
            To change protocol, IdP entity ID or domain, remove this provider first.
          </p>
          <Control
            className="self-start"
            variant="ghost"
            disabled={busy}
            onClick={() => setRemoving(true)}
          >
            Remove provider
          </Control>
        </>
      )}
      {result && (
        <p role="status" className="text-fine text-muted">
          {result}
        </p>
      )}
      {error && (
        <p role="alert" className="text-fine text-ink">
          {error}
        </p>
      )}
      <div className="mt-auto flex flex-wrap items-center justify-end gap-2 border-t border-rule pt-4">
        <p className="mr-auto text-fine text-muted">
          {saved?.enabled
            ? 'SSO appears on the sign-in page.'
            : 'The direct sign-in URL works while SSO is hidden. Remove the provider to stop new SSO sign-ins.'}
        </p>
        {!saved && <Control onClick={onBack}>Back</Control>}
        {saved?.enabled && (
          <Control
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await save.mutateAsync({ protocol: 'saml', enabled: false });
                onClose();
              })
            }
          >
            Hide from sign-in page
          </Control>
        )}
        <Control
          variant="accent"
          disabled={busy || !valid || !saved}
          onClick={() =>
            void run(async () => {
              await persist(true);
              onClose();
            })
          }
        >
          {saved?.enabled ? 'Save changes' : 'Turn on SSO'}
        </Control>
      </div>
      {removing && (
        <Confirm
          title="Remove identity provider?"
          action="Remove provider"
          busy={remove.isPending}
          onClose={() => setRemoving(false)}
          onConfirm={() =>
            run(async () => {
              await remove.mutateAsync();
              onClose();
            })
          }
        >
          People will use an email link to sign in. A new provider gets a new ACS URL and entity ID.
        </Confirm>
      )}
    </Overlay>
  );
}
