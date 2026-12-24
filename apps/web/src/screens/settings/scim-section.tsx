import { useState } from 'react';
import {
  type ScimConnection,
  type ScimToken,
  useCreateScim,
  useRemoveScim,
  useRevokeScim,
  useRotateScim,
  useScimConnection,
} from '../../api/scim.js';
import type { SsoProvider } from '../../api/sso.js';
import { useCopyText } from '../../lib/clipboard.js';
import { dayMonthYear } from '../../lib/language.js';
import { ago } from '../../lib/since.js';
import { ssoProviderInfo } from '../../lib/sso.js';
import { Confirm } from '../../ui/Confirm.js';
import { inputClass } from '../../ui/Field.js';
import { Control, cx } from '../../ui/primitives.js';
import { connectionSubject } from './connection-confirm.js';
import { message } from './shared.js';
import { SsoStatus } from './sso-shared.js';

type Change = ScimConnection['events'][number];
function changeText(event: Change) {
  const person = event.email ?? 'a person';
  if (event.type === 'scim.person.provisioned')
    return `Added ${person} as ${event.role === 'viewer' ? 'Viewer' : 'Member'}.`;
  if (event.type === 'scim.person.deprovisioned')
    return `Removed ${person}. Signed out of this workspace${event.agentConnectionsEnded ? `, ${event.agentConnectionsEnded} agent${event.agentConnectionsEnded === 1 ? '' : 's'} disconnected` : ''}.`;
  if (event.type === 'scim.deprovision.refused')
    return `Kept ${person}. They're the last owner, so add another owner first.`;
  const labels: Record<string, string> = {
    'connection.created': 'Connected provisioning.',
    'token.issued': 'Issued a token.',
    'token.rotated': 'Rotated a token.',
    'token.revoked': 'Revoked a token.',
    'connection.removed': 'Disconnected provisioning.',
    'connection.decommissioned': 'Disconnected provisioning.',
  };
  return (
    labels[event.type.replace(/^scim\./, '').replace('credential.', 'token.')] ??
    'Updated provisioning.'
  );
}

/** OwnerSecurity is the access boundary; key this component by provider to discard one-time tokens. */
export function ScimSection({
  provider,
  defaultRole,
}: {
  provider: SsoProvider | null;
  defaultRole: 'member' | 'viewer';
}) {
  const verified = provider?.status === 'verified';
  const connection = useScimConnection(verified);
  const create = useCreateScim();
  const rotate = useRotateScim();
  const revoke = useRevokeScim();
  const remove = useRemoveScim();
  const copy = useCopyText();
  const [token, setToken] = useState<ScimToken | null>(null);
  const [confirm, setConfirm] = useState<'disconnect' | { credentialId: string } | null>(null);
  const label = provider ? ssoProviderInfo(provider).name : 'Your identity provider';
  const data = connection.data;
  const busy = create.isPending || rotate.isPending || revoke.isPending || remove.isPending;
  const failure = connection.error ?? create.error ?? rotate.error ?? revoke.error ?? remove.error;
  async function issue(kind: 'create' | 'rotate') {
    const mutation = kind === 'create' ? create : rotate;
    try {
      const issued = await mutation.mutateAsync();
      setToken(issued);
      mutation.reset();
    } catch {
      /* The mutation error is displayed below. */
    }
  }
  async function disconnectOrRevoke() {
    try {
      if (confirm === 'disconnect') {
        await remove.mutateAsync();
        setToken(null);
      } else if (confirm) {
        await revoke.mutateAsync(confirm.credentialId);
        if (token?.credentialId === confirm.credentialId) setToken(null);
      }
      setConfirm(null);
    } catch {
      /* Keep the confirmation open and show the error. */
    }
  }
  const credentials = data?.credentials.filter((c) => c.status === 'active') ?? [];
  return (
    <section aria-labelledby="scim-heading" className="flex flex-col gap-4">
      <div>
        <h3 id="scim-heading" className="text-base font-semibold">
          Provisioning (SCIM)
        </h3>
        {verified && (
          <p className="mt-1 text-fine text-muted">
            {label} adds and removes members for you. Removed people are signed out of this
            workspace.
          </p>
        )}
      </div>
      {failure && (
        <p role="alert" className="text-fine text-accent">
          {message(failure)}
        </p>
      )}
      {!verified ? (
        <p className="text-fine text-muted">Set up single sign-on first.</p>
      ) : connection.isPending ? (
        <p className="text-fine text-muted">Loading provisioning…</p>
      ) : connection.isError ? (
        <Control className="self-start" onClick={() => void connection.refetch()}>
          Try again
        </Control>
      ) : data?.state !== 'connected' ? (
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-sheet border border-rule bg-raised p-4">
          <p className="text-base text-muted">
            Connect your identity provider to add and remove members automatically.
          </p>
          <Control disabled={busy} onClick={() => void issue('create')}>
            {create.isPending ? 'Connecting…' : 'Connect SCIM'}
          </Control>
        </div>
      ) : (
        <>
          <div className="@container overflow-hidden rounded-sheet border border-rule bg-raised">
            <div className="grid items-center gap-4 p-4 @min-[640px]:grid-cols-[minmax(0,1fr)_110px_100px_auto] @min-[740px]:grid-cols-[minmax(150px,1fr)_140px_150px_220px]">
              <div className="flex min-w-0 items-center gap-3">
                <span
                  aria-hidden="true"
                  className="flex size-7 shrink-0 items-center justify-center rounded-control bg-wash"
                >
                  <svg
                    aria-hidden="true"
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                  >
                    <path d="M4 8a8 8 0 0 1 13-3l3 3M20 3v5h-5M20 16a8 8 0 0 1-13 3l-3-3M4 21v-5h5" />
                  </svg>
                </span>
                <div className="min-w-0">
                  <p className="truncate text-row font-medium">{label}</p>
                  <p className="mt-1 text-fine text-muted">
                    SCIM 2.0 · {data.activeUsers} people provisioned
                  </p>
                </div>
              </div>
              <SsoStatus on={Boolean(data.lastRequestAt)}>
                {data.lastRequestAt ? 'Connected' : `Waiting for ${label}`}
              </SsoStatus>
              <p className="text-fine text-muted">
                {data.lastRequestAt ? `Last sync ${ago(data.lastRequestAt)}` : 'No requests yet'}
              </p>
              <div className="flex items-center gap-2 @min-[640px]:justify-end">
                <Control
                  disabled={busy || credentials.length >= 2}
                  title={
                    credentials.length >= 2
                      ? 'Revoke an existing token before rotating again.'
                      : undefined
                  }
                  onClick={() => void issue('rotate')}
                >
                  Rotate token
                </Control>
                <Control disabled={busy} onClick={() => setConfirm('disconnect')}>
                  Disconnect
                </Control>
              </div>
            </div>
            <div
              className={cx(
                'px-4 py-3.5 flex flex-col gap-3.5',
                token ? 'bg-accent-wash' : 'bg-panel',
              )}
            >
              <div className="grid gap-2 sm:grid-cols-[120px_minmax(0,1fr)_auto]">
                <span className="text-fine text-muted">SCIM base URL</span>
                <code className="break-all font-mono text-[12px]">{data.baseUrl}</code>
                <button
                  type="button"
                  className="text-fine text-muted hover:text-ink"
                  onClick={() => void copy(data.baseUrl, 'Select the URL and copy it manually.')}
                >
                  Copy
                </button>
              </div>
              {token && (
                <div className="grid gap-3 sm:grid-cols-[120px_minmax(0,1fr)]">
                  <span className="text-fine text-muted">Token</span>
                  <div className="min-w-0">
                    <div className="flex flex-wrap gap-2">
                      <input
                        aria-label="SCIM token"
                        readOnly
                        value={token.token}
                        className={cx(inputClass, 'min-w-0 grow font-mono text-[12px]')}
                      />
                      <Control
                        variant="solid"
                        onClick={() =>
                          void copy(token.token, 'Select the token and copy it manually.')
                        }
                      >
                        Copy token
                      </Control>
                    </div>
                    <p className="mt-2 text-fine text-accent-text">
                      Copy the token now. You won't see it again. It expires on{' '}
                      {dayMonthYear(token.expiresAt)}.
                    </p>
                    <button
                      type="button"
                      className="mt-2 text-fine underline underline-offset-2"
                      onClick={() => setToken(null)}
                    >
                      I've saved the token
                    </button>
                  </div>
                </div>
              )}
              {credentials
                .filter((c) => c.id !== token?.credentialId)
                .map((credential) => (
                  <div
                    key={credential.id}
                    className="grid items-start gap-2 sm:grid-cols-[120px_minmax(0,1fr)_auto]"
                  >
                    <span className="text-fine text-muted">Token</span>
                    <div>
                      <code className="font-mono text-[12px]">scim_••••••••</code>
                      <p
                        className={cx(
                          'mt-1 text-fine',
                          new Date(credential.expiresAt).getTime() - Date.now() < 30 * 86400000
                            ? 'text-accent'
                            : 'text-muted',
                        )}
                      >
                        Expires {dayMonthYear(credential.expiresAt)} ·{' '}
                        {credential.lastUsedAt
                          ? `used ${ago(credential.lastUsedAt)}`
                          : 'not used yet'}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={`Revoke token ${credential.id.slice(-4)}`}
                      className="text-fine text-muted hover:text-ink"
                      onClick={() => setConfirm({ credentialId: credential.id })}
                    >
                      Revoke
                    </button>
                  </div>
                ))}
              {!credentials.length && !token && (
                <p className="text-fine text-accent">
                  No active tokens. Rotate a token to resume provisioning.
                </p>
              )}
            </div>
          </div>
          {token ? (
            <div className="text-fine">
              <h4 className="font-semibold">Finish in {label}</h4>
              <ol className="mt-2 list-decimal space-y-1 pl-5">
                <li>
                  {provider?.preset === 'entra'
                    ? 'Open Enterprise applications → Provisioning and choose Automatic.'
                    : provider?.preset === 'okta'
                      ? 'Open the Provisioning tab.'
                      : 'Open your identity provider’s SCIM provisioning settings.'}
                </li>
                <li>
                  {provider?.preset === 'entra'
                    ? 'Paste the base URL as Tenant URL and the token as Secret Token. Test the connection.'
                    : 'Paste the URL and token, with HTTP Header auth.'}
                </li>
                <li>
                  {provider?.preset === 'entra'
                    ? 'Save, assign the people and groups to provision, then start provisioning.'
                    : provider?.preset === 'okta'
                      ? 'Turn on Create Users, Update User Attributes and Deactivate Users.'
                      : 'Enable user provisioning and deprovisioning, then assign the people to provision.'}
                </li>
              </ol>
              <p className="mt-3 text-muted">
                People {label} adds join as {defaultRole === 'viewer' ? 'Viewers' : 'Members'}. Only{' '}
                {provider?.domain} addresses are accepted.
              </p>
            </div>
          ) : (
            data.events.length > 0 && (
              <div>
                <h4 className="text-fine font-semibold">Recent changes</h4>
                <ul className="mt-2 space-y-2">
                  {data.events.slice(0, 5).map((event) => (
                    <li
                      key={event.id}
                      className={cx(
                        'grid grid-cols-[96px_minmax(0,1fr)] gap-3 text-fine',
                        event.type === 'scim.deprovision.refused' && 'text-accent',
                      )}
                    >
                      <time className="text-muted" dateTime={event.createdAt}>
                        {ago(event.createdAt)}
                      </time>
                      <span>{changeText(event)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )
          )}
        </>
      )}
      {confirm && (
        <Confirm
          title={confirm === 'disconnect' ? 'Disconnect provisioning?' : 'Revoke this token?'}
          action={confirm === 'disconnect' ? 'Disconnect' : 'Revoke token'}
          subject={
            confirm === 'disconnect'
              ? connectionSubject('provisioning', label, 'SCIM 2.0')
              : undefined
          }
          busy={busy}
          onClose={() => setConfirm(null)}
          onConfirm={() => void disconnectOrRevoke()}
        >
          {confirm === 'disconnect' ? (
            <>
              {label} stops adding and removing members.
              <br />
              Current members keep their access.
            </>
          ) : (
            'Your identity provider cannot use this token again. People already added stay members.'
          )}
          {(revoke.error ?? remove.error) && (
            <span role="alert" className="mt-2 block text-accent">
              {message(revoke.error ?? remove.error)}
            </span>
          )}
        </Confirm>
      )}
    </section>
  );
}
