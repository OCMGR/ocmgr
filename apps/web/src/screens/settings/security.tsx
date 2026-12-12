import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useSetWorkspaceSettings, useWorkspaceSettings } from '../../api/queries.js';
import {
  type SsoDomain,
  useCheckPendingSsoDomains,
  useRemoveSsoDomain,
  useSetSsoProvider,
  useSsoDomains,
  useSsoProvider,
  useVerifySsoDomain,
} from '../../api/sso.js';
import { useWorkspaceUsers } from '../../api/two-factor.js';
import { ssoProviderInfo } from '../../lib/sso.js';
import { Confirm } from '../../ui/Confirm.js';
import { inputClass } from '../../ui/Field.js';
import { Control, cx } from '../../ui/primitives.js';
import { SettingsHeading } from '../../ui/SettingsHeading.js';
import { useToast } from '../../ui/Toast.js';
import { Tooltip } from '../../ui/Tooltip.js';
import { GatewayClients } from './gateway-clients.js';
import { ScimSection } from './scim-section.js';
import { message } from './shared.js';
import { SsoDomainSheet } from './sso-domain-sheet.js';
import { SsoProviderSheet } from './sso-provider-sheet.js';
import { LetterTile, SsoStatus } from './sso-shared.js';
import { TrustedProviders } from './trusted-providers.js';

export function Security({ isOwner }: { isOwner: boolean }) {
  return (
    <>
      <SettingsHeading title="Security" description="Decide how people sign in to Datum." />
      {isOwner ? (
        <OwnerSecurity />
      ) : (
        <>
          <p className="text-base text-muted">
            Only a workspace owner can manage sign-in security.
          </p>
          <TrustedProviders isOwner={false} />
        </>
      )}
    </>
  );
}
function OwnerSecurity() {
  const users = useWorkspaceUsers();
  const saveProvider = useSetSsoProvider();
  const toast = useToast();
  const [requiring, setRequiring] = useState(false);
  const domains = useSsoDomains();
  const provider = useSsoProvider();
  const settings = useWorkspaceSettings();
  const saveRole = useSetWorkspaceSettings();
  const remove = useRemoveSsoDomain();
  const verify = useVerifySsoDomain();
  const [domainSheet, setDomainSheet] = useState<SsoDomain | 'new' | null>(null);
  const [removingDomain, setRemovingDomain] = useState<string | null>(null);
  const [providerSheet, setProviderSheet] = useState(false);
  const rows = domains.data?.domains ?? [];
  useCheckPendingSsoDomains(rows);
  const verified = rows.filter((d) => d.status === 'verified');
  const current = provider.data?.provider ?? null;
  const info = current ? ssoProviderInfo(current) : null;
  const failure =
    domains.error ??
    provider.error ??
    settings.error ??
    saveRole.error ??
    verify.error ??
    saveProvider.error;
  async function setRequired(requireSso: boolean) {
    if (!current) return;
    try {
      const result = await saveProvider.mutateAsync(
        current.protocol === 'saml'
          ? { protocol: 'saml', requireSso }
          : {
              protocol: 'oidc',
              issuer: current.issuer,
              clientId: current.clientId,
              domain: current.domain,
              requireSso,
            },
      );
      setRequiring(false);
      if (requireSso)
        toast({
          message: `${result.sessionsEnded} session${result.sessionsEnded === 1 ? '' : 's'} ended${
            result.agentConnectionsEnded > 0
              ? `, ${result.agentConnectionsEnded} agent connection${result.agentConnectionsEnded === 1 ? '' : 's'} disconnected`
              : ''
          }`,
        });
    } catch {
      /* Mutation error is rendered above. */
    }
  }
  return (
    <>
      {failure && (
        <p role="alert" className="text-fine text-ink">
          {message(failure)}
        </p>
      )}
      <section className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold">Domains</h3>
            <p className="mt-1 text-fine text-muted">
              Verify a domain you own before you use it for single sign-on.
            </p>
          </div>
          <Control onClick={() => setDomainSheet('new')}>Add domain</Control>
        </div>
        {domains.isPending ? (
          <p className="text-fine text-muted">Loading domains…</p>
        ) : domains.isError ? (
          <Control className="self-start" onClick={() => void domains.refetch()}>
            Try again
          </Control>
        ) : rows.length === 0 ? (
          <p className="rounded-sheet border border-rule p-4 text-fine text-muted">
            No domains yet. Add one, then a DNS record proves you own it.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-sheet border border-rule">
            <table className="settings-phone-table w-full text-left">
              <thead className="h-thead bg-panel text-fine text-muted">
                <tr>
                  <th className="px-4 font-normal">Domain</th>
                  <th className="pr-4 font-normal">Status</th>
                  <th className="pr-4 font-normal">Single sign-on</th>
                  <th className="w-24 text-right">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.domain} className="group h-row border-t border-rule hover:bg-wash">
                    <td
                      className="max-w-[200px] truncate px-4 text-row font-medium"
                      title={row.domain}
                    >
                      {row.domain}
                    </td>
                    <td className="pr-4">
                      <div className="flex items-center gap-1 whitespace-nowrap">
                        <SsoStatus on={row.status === 'verified'}>
                          {row.status === 'verified' ? 'Verified' : 'Waiting for DNS'}
                        </SsoStatus>
                        {row.status === 'pending' && (
                          <button
                            type="button"
                            className="text-fine text-accent-text hover:underline"
                            onClick={() => setDomainSheet(row)}
                          >
                            · View record
                          </button>
                        )}
                        {row.status === 'pending' && (
                          <button
                            type="button"
                            className="text-fine text-accent-text hover:underline"
                            disabled={verify.isPending}
                            onClick={() => verify.mutate(row.domain)}
                          >
                            · Check now
                          </button>
                        )}
                      </div>
                    </td>
                    <td className="pr-4">
                      {row.usedForSso && (
                        <span className="whitespace-nowrap rounded-chip bg-wash px-2 py-1 text-fine">
                          Used for SSO
                        </span>
                      )}
                    </td>
                    {/*
                     * The reveal sits on a wrapper: a disabled Control's own
                     * `disabled:opacity-45` would otherwise beat `opacity-0`
                     * and leave the SSO domain's Remove showing at rest.
                     */}
                    <td className="pr-3 text-right">
                      <span
                        className={cx(
                          'inline-flex',
                          rows.length > 1 &&
                            'opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100',
                        )}
                      >
                        {row.usedForSso ? (
                          <Tooltip content="Remove the SSO provider first." disabledReason>
                            <Control variant="ghost" aria-label={`Remove ${row.domain}`} disabled>
                              Remove
                            </Control>
                          </Tooltip>
                        ) : (
                          <Control
                            variant="ghost"
                            aria-label={`Remove ${row.domain}`}
                            disabled={remove.isPending}
                            onClick={() => {
                              remove.reset();
                              setRemovingDomain(row.domain);
                            }}
                          >
                            Remove
                          </Control>
                        )}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="flex flex-col gap-4">
        <div>
          <h3 className="text-base font-semibold">Single sign-on (SSO)</h3>
          <div className="mt-1 flex flex-wrap items-center gap-1 text-fine text-muted">
            People from verified domains join as{' '}
            <select
              aria-label="Default SSO role"
              value={settings.data?.ssoDefaultRole ?? 'member'}
              disabled={!settings.data || saveRole.isPending}
              className={cx(inputClass, 'w-[104px] text-fine')}
              onChange={(e) =>
                saveRole.mutate({ ssoDefaultRole: e.target.value as 'member' | 'viewer' })
              }
            >
              <option value="member">Members</option>
              <option value="viewer">Viewers</option>
            </select>
            .
          </div>
        </div>
        {provider.isPending ? (
          <p className="text-fine text-muted">Loading single sign-on…</p>
        ) : provider.isError ? (
          <Control className="self-start" onClick={() => void provider.refetch()}>
            Try again
          </Control>
        ) : (
          <div className="flex flex-wrap items-center gap-4 rounded-sheet border border-rule bg-raised p-4">
            {current && info ? (
              <>
                <LetterTile>{info.tile}</LetterTile>
                <div className="min-w-0 grow">
                  <p className="truncate text-row font-medium">{info.name}</p>
                  <p className="mt-1 text-fine text-muted">
                    {info.name} · {current?.protocol === 'saml' ? 'SAML' : 'OIDC'}
                  </p>
                </div>
                <SsoStatus on={current.enabled}>
                  {current.enabled ? 'Shown on sign-in page' : 'Hidden from sign-in page'}
                </SsoStatus>
                <Control onClick={() => setProviderSheet(true)}>Test sign-in</Control>
                <Control onClick={() => setProviderSheet(true)}>Edit</Control>
              </>
            ) : (
              <>
                <div className="min-w-0 grow">
                  <p className="text-base font-semibold">No identity provider yet</p>
                  <p className="mt-1 text-fine text-muted">
                    Okta, Auth0, Microsoft Entra ID, Google Workspace, any OIDC or SAML provider.
                    {!verified.length && ' Verify a domain first.'}
                  </p>
                </div>
                <Control disabled={!verified.length} onClick={() => setProviderSheet(true)}>
                  Set up SSO
                </Control>
              </>
            )}
          </div>
        )}
        {current && (
          <div className="flex flex-col gap-2">
            <label className="flex items-center justify-between gap-4">
              <span>
                <span className="text-base">Require SSO for {current.domain} addresses</span>
                <span className="mt-1 block text-fine text-muted">
                  Owners can still use an email link.
                </span>
              </span>
              <input
                type="checkbox"
                role="switch"
                aria-label={`Require SSO for ${current.domain} addresses`}
                className="h-5 w-9 shrink-0 cursor-pointer appearance-none rounded-full bg-rule after:m-0.5 after:block after:size-4 after:rounded-full after:bg-ground after:transition-transform checked:bg-ink checked:after:translate-x-4 disabled:opacity-50"
                checked={current.requireSso}
                aria-checked={current.requireSso}
                disabled={
                  !current.enabled || current.status !== 'verified' || saveProvider.isPending
                }
                onChange={(event) =>
                  event.target.checked ? setRequiring(true) : void setRequired(false)
                }
              />
            </label>
            {(!current.enabled || current.status !== 'verified') && (
              <p className="text-fine text-muted">
                Enable the provider and verify its domain before requiring SSO.
              </p>
            )}
          </div>
        )}
        {requiring && current && (
          <Confirm
            title="Require SSO?"
            action="Require SSO"
            busy={saveProvider.isPending}
            onClose={() => setRequiring(false)}
            onConfirm={() => void setRequired(true)}
          >
            People on {current.domain} will have to sign in with {info?.name ?? 'SSO'}. Non-owners
            signed in another way will be signed out now. All non-owners on this domain will need to
            reconnect their agents, even if they already use SSO. Owners can still use an email
            link.
          </Confirm>
        )}
      </section>
      <ScimSection
        key={current?.providerId ?? 'none'}
        provider={current}
        defaultRole={settings.data?.ssoDefaultRole ?? 'member'}
      />
      <TrustedProviders isOwner sso={current} />
      <GatewayClients />
      <section className="flex flex-col gap-4">
        <div>
          <h3 className="text-base font-semibold">Two-factor</h3>
          <p className="mt-1 text-fine text-muted">
            A 6-digit code from an authenticator app after the email link. SSO users skip it.
          </p>
        </div>
        <label className="flex items-center justify-between gap-4">
          <span className="text-base">Require two-factor for people who don't use SSO</span>
          <input
            type="checkbox"
            role="switch"
            aria-checked={settings.data?.requireTwoFactor ?? false}
            aria-label="Require two-factor for people who don't use SSO"
            checked={settings.data?.requireTwoFactor ?? false}
            disabled={!settings.data || saveRole.isPending}
            onChange={(event) => saveRole.mutate({ requireTwoFactor: event.target.checked })}
            className="h-5 w-9 shrink-0 cursor-pointer appearance-none rounded-full bg-rule after:m-0.5 after:block after:size-4 after:rounded-full after:bg-ground after:transition-transform checked:bg-ink checked:after:translate-x-4 disabled:opacity-50"
          />
        </label>
        <p className="text-fine text-muted">
          {users.data
            ? `${users.data.users.filter((user) => user.twoFactorEnabled).length} of ${users.data.users.length} members have set it up.`
            : 'Loading enrollment…'}{' '}
          <Link
            to="/settings"
            search={{ section: 'members' }}
            className="text-accent-text hover:underline"
          >
            See who →
          </Link>
        </p>
      </section>
      {removingDomain !== null && (
        <Confirm
          title={`Remove ${removingDomain}?`}
          action="Remove"
          busy={remove.isPending}
          onClose={() => setRemovingDomain(null)}
          onConfirm={() =>
            remove.mutate(removingDomain, { onSuccess: () => setRemovingDomain(null) })
          }
        >
          To use this domain for single sign-on again, you’ll need to add it and verify a new DNS
          record.
          {remove.error && (
            <span role="alert" className="mt-2 block text-ink">
              {message(remove.error)}
            </span>
          )}
        </Confirm>
      )}
      {domainSheet !== null && (
        <SsoDomainSheet
          initial={domainSheet === 'new' ? undefined : domainSheet}
          domains={rows}
          onClose={() => setDomainSheet(null)}
        />
      )}
      {providerSheet && (
        <SsoProviderSheet
          provider={current}
          domains={verified}
          onClose={() => setProviderSheet(false)}
        />
      )}
    </>
  );
}
