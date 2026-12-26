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
import { Field, Select } from '../../ui/Field.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { LoadError } from '../../ui/LoadError.js';
import { Control, Tag } from '../../ui/primitives.js';
import { SettingsHeading } from '../../ui/SettingsHeading.js';
import { SettingsSection } from '../../ui/SettingsSection.js';
import { ResultDot } from '../../ui/StatusDot.js';
import { Switch } from '../../ui/Switch.js';
import {
  CellAnchor,
  Table,
  TableBody,
  TableHead,
  TableMessage,
  TableRow,
  Td,
  Th,
} from '../../ui/Table.js';
import { Tile } from '../../ui/Tile.js';
import { useToast } from '../../ui/Toast.js';
import { Tooltip } from '../../ui/Tooltip.js';
import { useWidth } from '../../ui/useWidth.js';
import { GatewayClients } from './gateway-clients.js';
import { ScimSection } from './scim-section.js';
import { message } from './shared.js';
import { SsoDomainSheet } from './sso-domain-sheet.js';
import { SsoProviderSheet } from './sso-provider-sheet.js';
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
  const [box, width] = useWidth();
  const narrow = width < 660;
  useCheckPendingSsoDomains(rows);
  const verified = rows.filter((d) => d.status === 'verified');
  const current = provider.data?.provider ?? null;
  const info = current ? ssoProviderInfo(current) : null;
  const failure = settings.error ?? saveRole.error ?? verify.error ?? saveProvider.error;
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
      <ErrorLine>{failure && message(failure)}</ErrorLine>
      <SettingsSection
        wide
        title="Domains"
        description="Verify a domain you own before you use it for single sign-on."
        action={<Control onClick={() => setDomainSheet('new')}>Add domain</Control>}
      >
        {domains.isPending && <p className="text-base text-muted">Loading domains…</p>}
        {domains.isError && (
          <LoadError
            what={domains.data ? 'the latest domains' : 'domains'}
            reason={message(domains.error)}
            onRetry={() => void domains.refetch()}
          />
        )}
        {domains.data && (
          <div ref={box} className="contain-inline-size">
            <Table framed label="Domains">
              <TableHead>
                <Th>Domain</Th>
                {!narrow && (
                  <>
                    <Th width="w-[292px]">Status</Th>
                    <Th width="w-[132px]">Single sign-on</Th>
                  </>
                )}
                <Th width="w-[104px]">
                  <span className="sr-only">Actions</span>
                </Th>
              </TableHead>
              {rows.length === 0 ? (
                <TableMessage colSpan={narrow ? 2 : 4}>
                  No domains yet. Add one, then a DNS record proves you own it.
                </TableMessage>
              ) : (
                <TableBody>
                  {rows.map((row) => {
                    const status = (
                      <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <ResultDot tone={row.status === 'verified' ? 'healthy' : 'empty'}>
                          {row.status === 'verified' ? 'Verified' : 'Waiting for DNS'}
                        </ResultDot>
                        {row.status === 'pending' && (
                          <>
                            <button
                              type="button"
                              className="text-fine text-accent-text hover:underline"
                              onClick={() => setDomainSheet(row)}
                            >
                              View record
                            </button>
                            <button
                              type="button"
                              className="text-fine text-accent-text hover:underline"
                              disabled={verify.isPending}
                              onClick={() => verify.mutate(row.domain)}
                            >
                              Check now
                            </button>
                          </>
                        )}
                      </span>
                    );
                    return (
                      <TableRow key={row.domain}>
                        <Td kind="anchor" className="py-2">
                          <CellAnchor fold={narrow && [status, row.usedForSso && 'Used for SSO']}>
                            {row.domain}
                          </CellAnchor>
                        </Td>
                        {!narrow && (
                          <>
                            <Td wrap>{status}</Td>
                            <Td>{row.usedForSso && <Tag>Used for SSO</Tag>}</Td>
                          </>
                        )}
                        <Td align="right">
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
                        </Td>
                      </TableRow>
                    );
                  })}
                </TableBody>
              )}
            </Table>
          </div>
        )}
      </SettingsSection>
      <SettingsSection
        wide
        title="Single sign-on (SSO)"
        description="People from verified domains join your workspace when they first sign in."
      >
        <Field label="They join as" className="w-[180px]">
          <Select
            label="Default SSO role"
            value={settings.data?.ssoDefaultRole ?? 'member'}
            disabled={!settings.data || saveRole.isPending}
            onChange={(e) =>
              saveRole.mutate({ ssoDefaultRole: e.target.value as 'member' | 'viewer' })
            }
          >
            <option value="member">Members</option>
            <option value="viewer">Viewers</option>
          </Select>
        </Field>
        {provider.isPending ? (
          <p className="text-base text-muted">Loading single sign-on…</p>
        ) : provider.isError ? (
          <LoadError
            what="single sign-on"
            reason={message(provider.error)}
            onRetry={() => void provider.refetch()}
          />
        ) : (
          <div className="flex flex-wrap items-center gap-4 rounded-sheet border border-rule bg-raised p-4">
            {current && info ? (
              <>
                <Tile>{info.tile}</Tile>
                <div className="min-w-0 grow">
                  <p className="truncate text-row font-medium">{info.name}</p>
                  <p className="mt-1 text-fine text-muted">
                    {info.name} · {current?.protocol === 'saml' ? 'SAML' : 'OIDC'}
                  </p>
                </div>
                <ResultDot tone={current.enabled ? 'healthy' : 'empty'}>
                  {current.enabled ? 'Shown on sign-in page' : 'Hidden from sign-in page'}
                </ResultDot>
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
            <Switch
              label={`Require SSO for ${current.domain} addresses`}
              description="Owners can still use an email link."
              on={current.requireSso}
              disabled={!current.enabled || current.status !== 'verified' || saveProvider.isPending}
              onChange={(on) => (on ? setRequiring(true) : void setRequired(false))}
            />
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
      </SettingsSection>
      {/* An unanswered provider request says nothing about whether SSO is configured. */}
      {provider.data !== undefined && (
        <ScimSection
          key={current?.providerId ?? 'none'}
          provider={current}
          defaultRole={settings.data?.ssoDefaultRole ?? 'member'}
        />
      )}
      <TrustedProviders isOwner sso={current} />
      <GatewayClients />
      <SettingsSection
        wide
        title="Two-factor"
        description="A 6-digit code from an authenticator app after the email link. SSO users skip it."
      >
        <Switch
          label="Require two-factor for people who don't use SSO"
          on={settings.data?.requireTwoFactor ?? false}
          disabled={!settings.data || saveRole.isPending}
          onChange={(on) => saveRole.mutate({ requireTwoFactor: on })}
        />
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
      </SettingsSection>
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
          <ErrorLine as="span" className="mt-2 block">
            {remove.error && message(remove.error)}
          </ErrorLine>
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
