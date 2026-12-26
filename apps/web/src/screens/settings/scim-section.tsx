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
import { people } from '../../lib/counted.js';
import { dayMonthYear } from '../../lib/language.js';
import { ago } from '../../lib/since.js';
import { ssoProviderInfo } from '../../lib/sso.js';
import { Confirm } from '../../ui/Confirm.js';
import { CopyField } from '../../ui/Copy.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { LoadError } from '../../ui/LoadError.js';
import { Control } from '../../ui/primitives.js';
import { SecretOnce } from '../../ui/SecretOnce.js';
import { SectionHeading } from '../../ui/SectionHeading.js';
import { SettingsLeaveGuard } from '../../ui/SettingsLeaveGuard.js';
import { SettingsSection } from '../../ui/SettingsSection.js';
import { ResultDot, StatusDot } from '../../ui/StatusDot.js';
import { Tile } from '../../ui/Tile.js';
import { connectionSubject } from './connection-confirm.js';
import { message } from './shared.js';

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
  const [token, setToken] = useState<ScimToken | null>(null);
  const [confirm, setConfirm] = useState<'disconnect' | { credentialId: string } | null>(null);
  const label = provider ? ssoProviderInfo(provider).name : 'Your identity provider';
  const data = connection.data;
  const busy = create.isPending || rotate.isPending || revoke.isPending || remove.isPending;
  const failure = create.error ?? rotate.error ?? revoke.error ?? remove.error;
  async function issue(kind: 'create' | 'rotate') {
    try {
      setToken(await (kind === 'create' ? create : rotate).mutateAsync());
    } catch {
      /* The error is displayed below. */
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
  const revoking =
    confirm !== null && confirm !== 'disconnect'
      ? credentials.find((credential) => credential.id === confirm.credentialId)
      : undefined;
  return (
    <SettingsSection
      wide
      title="Provisioning (SCIM)"
      description={
        verified
          ? `${label} adds and removes members for you. Removed people are signed out of this workspace.`
          : undefined
      }
    >
      <SettingsLeaveGuard
        dirty={false}
        pending={create.isPending || rotate.isPending}
        secret={token !== null}
        onLeave={() => setToken(null)}
      />
      <ErrorLine>{failure && message(failure)}</ErrorLine>
      {!verified ? (
        <p className="text-base text-muted">Set up single sign-on first.</p>
      ) : connection.isPending ? (
        <p className="text-base text-muted">Loading provisioning…</p>
      ) : connection.isError ? (
        <LoadError
          what="provisioning"
          reason={message(connection.error)}
          onRetry={() => void connection.refetch()}
        />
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
                <Tile>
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
                </Tile>
                <div className="min-w-0">
                  <p className="truncate text-row font-medium">{label}</p>
                  <p className="mt-1 text-fine text-muted">
                    SCIM 2.0 · {people(data.activeUsers)} provisioned
                  </p>
                </div>
              </div>
              <ResultDot tone={data.lastRequestAt ? 'healthy' : 'empty'}>
                {data.lastRequestAt ? 'Connected' : `Waiting for ${label}`}
              </ResultDot>
              <p className="text-fine text-muted">
                {data.lastRequestAt ? `Last sync ${ago(data.lastRequestAt)}` : 'No requests yet'}
              </p>
              <div className="flex items-center gap-2 @min-[640px]:justify-end">
                <Control
                  disabled={busy || token !== null || credentials.length >= 2}
                  title={
                    token !== null
                      ? 'Save the new token first.'
                      : credentials.length >= 2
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
            <div className="flex flex-col gap-3.5 bg-panel px-4 py-3.5">
              <CopyField label="SCIM base URL" value={data.baseUrl} />
              {credentials
                .filter((c) => c.id !== token?.credentialId)
                .map((credential) => (
                  <div key={credential.id} className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 flex-col gap-1">
                      <span className="text-base">
                        Token <code className="font-mono text-fine">scim_••••••••</code>
                      </span>
                      <span className="flex items-center gap-1.5 text-fine text-muted">
                        {new Date(credential.expiresAt).getTime() - Date.now() < 30 * 86400000 && (
                          <StatusDot tone="attention" />
                        )}
                        Expires {dayMonthYear(credential.expiresAt)} ·{' '}
                        {credential.lastUsedAt
                          ? `used ${ago(credential.lastUsedAt)}`
                          : 'not used yet'}
                      </span>
                    </div>
                    <Control
                      variant="ghost"
                      disabled={busy}
                      aria-label={`Revoke token ${credential.id.slice(-4)}`}
                      onClick={() => setConfirm({ credentialId: credential.id })}
                    >
                      Revoke
                    </Control>
                  </div>
                ))}
              {!credentials.length && !token && (
                <ResultDot tone="attention">
                  No active tokens. Rotate a token to resume provisioning.
                </ResultDot>
              )}
            </div>
          </div>
          {token && (
            <SecretOnce
              title="Copy the token now. You won’t see it again."
              value={token.token}
              copy="Copy token"
              onDone={() => setToken(null)}
            >
              It expires on {dayMonthYear(token.expiresAt)}.
            </SecretOnce>
          )}
          {token ? (
            <div className="flex flex-col gap-2 text-base">
              <SectionHeading level="card" as="h4" title={`Finish in ${label}`} />
              <ol className="list-decimal space-y-1 pl-5">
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
              <p className="text-muted">
                People {label} adds join as {defaultRole === 'viewer' ? 'Viewers' : 'Members'}. Only{' '}
                {provider?.domain} addresses are accepted.
              </p>
            </div>
          ) : (
            data.events.length > 0 && (
              <div className="flex flex-col gap-2">
                <SectionHeading level="card" as="h4" title="Recent changes" />
                <ul className="flex flex-col gap-2">
                  {data.events.slice(0, 5).map((event) => (
                    <li
                      key={event.id}
                      className="grid grid-cols-[96px_minmax(0,1fr)] gap-3 text-base"
                    >
                      <time className="text-muted" dateTime={event.createdAt}>
                        {ago(event.createdAt)}
                      </time>
                      <span className="wrap-anywhere">
                        {event.type === 'scim.deprovision.refused' && (
                          <StatusDot tone="attention" className="mr-1.5 align-middle" />
                        )}
                        {changeText(event)}
                      </span>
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
            <>
              {revoking && (
                <>
                  Token ID ending {revoking.id.slice(-4)}, expires{' '}
                  {dayMonthYear(revoking.expiresAt)}.
                  <br />
                </>
              )}
              Your identity provider cannot use it again. People already added stay members.
            </>
          )}
          <ErrorLine as="span" className="mt-2 block">
            {(revoke.error ?? remove.error) && message(revoke.error ?? remove.error)}
          </ErrorLine>
        </Confirm>
      )}
    </SettingsSection>
  );
}
