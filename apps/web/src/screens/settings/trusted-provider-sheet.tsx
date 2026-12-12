import { useEffect, useState } from 'react';
import type { SsoProvider } from '../../api/sso.js';
import {
  type TrustedIssuer,
  useAddTrustedIssuer,
  useDiscoverTrustedIssuer,
  useUpdateTrustedIssuer,
} from '../../api/trusted-issuers.js';
import { Field, inputClass } from '../../ui/Field.js';
import { Overlay } from '../../ui/Overlay.js';
import { Control, cx } from '../../ui/primitives.js';
import { idpLabel } from './idp-label.js';
import { message, samePolicyValues } from './shared.js';
import { SsoStatus } from './sso-shared.js';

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
  const [grants, setGrants] = useState<TrustedIssuer['allowedGrants']>(
    initial?.allowedGrants ?? ['jwt_bearer'],
  );
  const [audience, setAudience] = useState<string | null>(
    initial?.acceptedAudiences.join(', ') ?? null,
  );
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const add = useAddTrustedIssuer();
  const update = useUpdateTrustedIssuer();
  const busy = add.isPending || update.isPending;
  const failure = add.error ?? update.error;
  const label = issuer ? idpLabel(issuer) : 'your identity provider';
  const audienceValue =
    audience ?? discovery.data?.issuer.acceptedAudiences.join(', ') ?? window.location.origin;
  const audiences = audienceValue
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const discovered = issuer === settledIssuer && discovery.isSuccess;
  const edits = initial
    ? {
        ...(!samePolicyValues(grants, initial.allowedGrants) ? { allowedGrants: grants } : {}),
        ...(audienceValue !== initial.acceptedAudiences.join(', ') &&
        !samePolicyValues(audiences, initial.acceptedAudiences)
          ? { acceptedAudiences: audiences }
          : {}),
        ...(enabled !== initial.enabled ? { enabled } : {}),
      }
    : null;
  const valid =
    grants.length > 0 &&
    audiences.length > 0 &&
    (edits ? Object.keys(edits).length > 0 : discovered);

  function toggleGrant(grant: TrustedIssuer['allowedGrants'][number], checked: boolean) {
    setGrants((current) =>
      checked ? [...current, grant] : current.filter((value) => value !== grant),
    );
  }
  async function save() {
    if (!valid || busy) return;
    const policy = { allowedGrants: grants, acceptedAudiences: audiences, enabled };
    try {
      if (initial) await update.mutateAsync({ id: initial.id, ...edits });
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
        <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4">
          <legend className="mb-3 text-fine text-muted">Provider</legend>
          {initial ? (
            <Field label="Issuer URL">
              <input
                readOnly
                value={issuer}
                title={issuer}
                className={cx(inputClass, 'w-full truncate font-mono text-fine')}
              />
            </Field>
          ) : (
            <>
              {oidc && (
                <label
                  className={cx(
                    'flex min-w-0 cursor-pointer items-start gap-3 rounded-sheet border p-4',
                    fromSso ? 'border-accent' : 'border-rule',
                  )}
                >
                  <input
                    type="radio"
                    name="trusted-provider"
                    checked={fromSso}
                    onChange={() => setFromSso(true)}
                    className="size-4 shrink-0 accent-ink"
                  />
                  <span className="min-w-0">
                    <span className="block text-base font-semibold">
                      Same as your single sign-on
                    </span>
                    <span
                      className="mt-0.5 block truncate font-mono text-fine text-muted"
                      title={oidc.issuer}
                    >
                      {oidc.issuer}
                    </span>
                  </span>
                </label>
              )}
              {sso?.protocol === 'saml' && (
                <p className="text-fine text-muted">
                  SAML single sign-on cannot be copied. Enter an OIDC issuer URL.
                </p>
              )}
              <label
                className={cx(
                  'flex cursor-pointer items-center gap-3 rounded-sheet border p-4',
                  !fromSso ? 'border-accent' : 'border-rule',
                )}
              >
                <input
                  type="radio"
                  name="trusted-provider"
                  checked={!fromSso}
                  onChange={() => setFromSso(false)}
                  className="size-4 shrink-0 accent-ink"
                />
                <span className="text-base font-semibold">Another issuer URL</span>
              </label>
              {!fromSso && (
                <Field label="Issuer URL">
                  <input
                    type="url"
                    required
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                    placeholder="https://your-org.okta.com"
                    className={cx(inputClass, 'w-full font-mono text-fine')}
                  />
                </Field>
              )}
            </>
          )}
        </fieldset>
        {!initial && issuer && (
          <section
            className="flex min-w-0 flex-col gap-3"
            aria-labelledby="issuer-discovery-heading"
          >
            <h3 id="issuer-discovery-heading" className="text-fine text-muted">
              Found at the issuer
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
                  title={discovery.data.issuer.jwksUri}
                >
                  {discovery.data.issuer.jwksUri} · pinned
                </dd>
                <dt className="text-fine text-muted">Check</dt>
                <dd>
                  <SsoStatus on>Public, reachable</SsoStatus>
                </dd>
              </dl>
            ) : (
              <p role="status" className="text-fine text-muted">
                Checking issuer…
              </p>
            )}
          </section>
        )}
        <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4">
          <legend className="mb-3 text-fine text-muted">Agents may use</legend>
          <label className="flex items-start gap-3">
            <input
              type="checkbox"
              checked={grants.includes('jwt_bearer')}
              onChange={(event) => toggleGrant('jwt_bearer', event.target.checked)}
              className="size-4 shrink-0 accent-ink"
            />
            <span className="min-w-0">
              <span className="block text-base">Agent sign-in</span>
              <span className="mt-0.5 block text-fine text-muted">
                Claude and VS Code sign in through {label} (ID-JAG).
              </span>
            </span>
          </label>
          <label className="flex items-start gap-3">
            <input
              type="checkbox"
              checked={grants.includes('token_exchange')}
              onChange={(event) => toggleGrant('token_exchange', event.target.checked)}
              className="size-4 shrink-0 accent-ink"
            />
            <span className="min-w-0">
              <span className="block text-base">Gateway exchange</span>
              <span className="mt-0.5 block text-fine text-muted">
                A gateway trades a {label} token for Datum access.
              </span>
            </span>
          </label>
          {!grants.length && (
            <p className="text-fine text-muted">Choose at least one way agents may sign in.</p>
          )}
          {initial && (
            <p className="text-fine text-muted">
              Narrowing what agents may use ends tokens minted under the old policy.
            </p>
          )}
        </fieldset>
        <Field
          label="Tokens must be addressed to"
          hint={`Datum’s own address. Change it only if ${label} says otherwise.`}
        >
          <input
            required
            aria-label="Tokens must be addressed to"
            disabled={busy}
            value={audienceValue}
            onChange={(event) => setAudience(event.target.value)}
            className={cx(inputClass, 'w-full font-mono text-fine')}
          />
        </Field>
        <label className="flex items-center justify-between gap-4">
          <span>
            <span className="block text-base">Enable now</span>
            <span className="mt-1 block text-fine text-muted">
              Agents can sign in as soon as you add it.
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
        {failure && (
          <p role="alert" className="rounded-sheet bg-panel p-4 text-base text-ink">
            {message(failure)}
          </p>
        )}
        <div className="-mx-6 -mb-6 mt-auto flex justify-end gap-2 bg-panel px-6 py-4">
          <Control onClick={onClose}>Cancel</Control>
          <Control type="submit" variant="accent" disabled={!valid || busy}>
            {busy ? 'Saving…' : initial ? 'Save changes' : 'Add provider'}
          </Control>
        </div>
      </form>
    </Overlay>
  );
}
