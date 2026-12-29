import { useState } from 'react';
import {
  type SsoProvider,
  useRemoveSsoProvider,
  useSetSsoProvider,
  useTestSsoProvider,
} from '../../api/sso.js';
import { providerHref } from '../../lib/redirect.js';
import { useEditForm } from '../../lib/use-edit-form.js';
import { Confirm } from '../../ui/Confirm.js';
import { CopyField } from '../../ui/Copy.js';
import { EditConflicts } from '../../ui/EditConflicts.js';
import { Field, Textarea, TextInput } from '../../ui/Field.js';
import { DoneLine, ErrorLine } from '../../ui/FormMessage.js';
import { Segmented } from '../../ui/LogTable.js';
import { Overlay, SheetFooter } from '../../ui/Overlay.js';
import { Control } from '../../ui/primitives.js';
import { SectionHeading } from '../../ui/SectionHeading.js';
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
  const [created, setCreated] = useState<SsoProvider>();
  const saved = provider ?? created;
  const form = useEditForm(saved?.redirectUri ?? 'new', {
    metadata: {
      mode: 'url' as 'url' | 'xml' | 'manual',
      metadataUrl: saved?.saml?.idpMetadataUrl ?? '',
      metadataXml: '',
      entryPoint: '',
      idpEntityId: '',
      certificate: '',
    },
    displayName: saved?.displayName ?? '',
    emailAttribute: saved?.saml?.emailAttribute ?? 'email',
  });
  const { metadata, displayName, emailAttribute } = form.values;
  const { mode, metadataUrl, metadataXml, entryPoint, idpEntityId, certificate } = metadata;
  const dirtyMetadata = form.field('metadata').dirty;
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
    if (!provider) setCreated(response.provider);
    form.clearSubmitted();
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
  return (
    <Overlay side title="Set up single sign-on" onClose={onClose}>
      <p className="-mt-2 text-fine text-muted">SAML 2.0</p>
      <SsoSteps labels={['Provider', 'Connect', 'Test']} step={step} />
      <section className="flex flex-col gap-4">
        <SectionHeading level="card" title="Copy into your identity provider" />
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
        <SectionHeading level="card" title="Connect your identity provider" />
        <Segmented
          disabled={busy}
          label="How to connect"
          className="flex-wrap"
          value={mode}
          onChange={(value) => {
            form.change('metadata', { ...metadata, mode: value });
          }}
          options={[
            { value: 'url', label: 'Metadata URL' },
            { value: 'xml', label: 'Metadata XML' },
            { value: 'manual', label: 'Enter manually' },
          ]}
        />
        {mode === 'url' ? (
          <Field label="IdP metadata URL">
            <TextInput
              disabled={busy}
              type="url"
              value={metadataUrl}
              onChange={(e) => {
                form.change('metadata', { ...metadata, metadataUrl: e.target.value });
              }}
              placeholder="https://idp.example.com/metadata"
            />
          </Field>
        ) : mode === 'xml' ? (
          <Field label="IdP metadata XML">
            <Textarea
              disabled={busy}
              mono
              rows={6}
              value={metadataXml}
              onChange={(e) => {
                form.change('metadata', { ...metadata, metadataXml: e.target.value });
              }}
            />
          </Field>
        ) : (
          <>
            <Field label="SSO URL">
              <TextInput
                disabled={busy}
                type="url"
                value={entryPoint}
                onChange={(e) => {
                  form.change('metadata', { ...metadata, entryPoint: e.target.value });
                }}
              />
            </Field>
            <Field label="IdP entity ID">
              <TextInput
                disabled={busy}
                value={idpEntityId}
                onChange={(e) => {
                  form.change('metadata', { ...metadata, idpEntityId: e.target.value });
                }}
              />
            </Field>
            <Field label="Signing certificate PEM">
              <Textarea
                disabled={busy}
                mono
                rows={6}
                value={certificate}
                onChange={(e) => {
                  form.change('metadata', { ...metadata, certificate: e.target.value });
                }}
              />
            </Field>
          </>
        )}
        <Field
          label="Display name"
          hint={`Sign-in button: Continue with ${displayName.trim() || 'SSO'}`}
        >
          <TextInput
            disabled={busy}
            maxLength={40}
            value={displayName}
            placeholder="SSO"
            onChange={(e) => form.change('displayName', e.target.value)}
          />
        </Field>
        <Field
          label="Email attribute"
          hint="Uses emailAddress NameID when no email attribute is sent."
        >
          <TextInput
            disabled={busy}
            maxLength={256}
            value={emailAttribute}
            onChange={(e) => form.change('emailAttribute', e.target.value)}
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
            <SectionHeading level="card" title="Identity provider details" />
            <CopyField label="IdP entity ID" value={saved.saml.idpEntityId} />
            <CopyField label="SSO URL" value={saved.saml.entryPoint} />
            {saved.saml.certificates.map((cert) => (
              <div key={cert.fingerprint} className="flex flex-col gap-2">
                <CopyField label="Certificate SHA-256 fingerprint" value={cert.fingerprint} />
                <p className="text-fine text-muted">
                  Expires {new Date(cert.expiresAt).toLocaleDateString()}
                </p>
                {cert.expiresSoon && (
                  <ErrorLine>
                    This certificate expires in fewer than 30 days. Refresh metadata or replace it
                    before it expires.
                  </ErrorLine>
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
            <SectionHeading
              level="card"
              title="Test sign-in"
              description="Complete sign-in in a new tab before turning on SSO."
            />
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
      <DoneLine>{result}</DoneLine>
      <EditConflicts
        conflicts={form.conflicts}
        labels={{
          displayName: 'Display name',
          emailAttribute: 'Email attribute',
          metadata: 'Identity provider metadata',
        }}
        disabled={busy}
        reset={form.resetConflicts}
        overwrite
      />
      <ErrorLine>{error}</ErrorLine>
      <SheetFooter
        note={
          saved?.enabled
            ? 'SSO appears on the sign-in page.'
            : 'The direct sign-in URL works while SSO is hidden. Remove the provider to stop new SSO sign-ins.'
        }
      >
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
      </SheetFooter>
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
          {saved?.displayName || 'This SAML provider'} stops signing in people from {domain}. They
          will use an email link. A new provider gets a new ACS URL and entity ID.
        </Confirm>
      )}
    </Overlay>
  );
}
