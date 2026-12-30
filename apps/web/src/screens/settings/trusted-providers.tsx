import { useState } from 'react';
import type { SsoProvider } from '../../api/sso.js';
import {
  type TrustedIssuer,
  useAgentConnections,
  useRemoveTrustedIssuer,
  useTrustedIssuers,
  useUpdateTrustedIssuer,
} from '../../api/trusted-issuers.js';
import type { MenuAction } from '../../ui/ActionMenu.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { LoadError } from '../../ui/LoadError.js';
import { Control } from '../../ui/primitives.js';
import { SettingsSection } from '../../ui/SettingsSection.js';
import { AgentAccessTable } from './agent-access-table.js';
import { AgentAccessConfirm } from './connection-confirm.js';
import { idpLabel } from './idp-label.js';
import { message } from './shared.js';
import { TrustedProviderSheet } from './trusted-provider-sheet.js';

function OwnerTrustedProviders({
  isOwner,
  sso = null,
}: {
  isOwner: boolean;
  sso?: SsoProvider | null;
}) {
  const providers = useTrustedIssuers();
  const agents = useAgentConnections();
  const update = useUpdateTrustedIssuer();
  const remove = useRemoveTrustedIssuer();
  const [sheet, setSheet] = useState<TrustedIssuer | 'new' | null>(null);
  const [confirm, setConfirm] = useState<{
    provider: TrustedIssuer;
    action: 'Disable' | 'Remove';
  } | null>(null);
  const rows = providers.data?.issuers ?? [];
  const busy = update.isPending || remove.isPending;
  async function applyConfirmation() {
    if (!confirm) return;
    try {
      if (confirm.action === 'Remove') await remove.mutateAsync(confirm.provider.id);
      else await update.mutateAsync({ id: confirm.provider.id, enabled: false });
      setConfirm(null);
    } catch {
      // The confirmation retains the API refusal so the owner can retry.
    }
  }
  function requestConfirmation(provider: TrustedIssuer, action: 'Disable' | 'Remove') {
    update.reset();
    remove.reset();
    setConfirm({ provider, action });
  }
  const actions = (provider: TrustedIssuer): MenuAction[] =>
    [
      provider.enabled
        ? { label: 'Disable', onSelect: () => requestConfirmation(provider, 'Disable') }
        : { label: 'Enable', onSelect: () => update.mutate({ id: provider.id, enabled: true }) },
      { label: 'Edit', onSelect: () => setSheet(provider) },
      { label: 'Remove', onSelect: () => requestConfirmation(provider, 'Remove') },
    ].map((action) => ({ ...action, disabled: busy }));
  return (
    <SettingsSection
      wide
      title="Trusted identity providers"
      description="Agents your IdP signs in act as an existing member, with no consent page."
      action={isOwner ? <Control onClick={() => setSheet('new')}>Add provider</Control> : undefined}
    >
      {!confirm && (
        <ErrorLine>
          {(update.error ?? remove.error) && message(update.error ?? remove.error)}
        </ErrorLine>
      )}
      {providers.isError && (
        <LoadError
          what={rows.length ? 'the latest trusted providers' : 'trusted providers'}
          reason={message(providers.error)}
          onRetry={() => void providers.refetch()}
        />
      )}
      {agents.isError && (
        <LoadError
          what="agent counts"
          reason={message(agents.error)}
          onRetry={() => void agents.refetch()}
        />
      )}
      {providers.isPending ? (
        <p className="text-base text-muted">Loading trusted providers…</p>
      ) : (
        providers.data && (
          <AgentAccessTable
            label="Trusted identity providers"
            first="Provider"
            countsFailed={agents.isError}
            empty="No trusted identity providers yet."
            rows={rows.map((provider) => ({
              id: provider.id,
              name: idpLabel(provider.issuer),
              meta: `${provider.issuer}${sso?.protocol === 'oidc' && sso.issuer === provider.issuer ? ' · same as SSO' : ''}`,
              grants: provider.allowedGrants,
              enabled: provider.enabled,
              actions: isOwner ? actions(provider) : [],
              agents: agents.data?.connections.filter(
                ({ enterprise }) =>
                  enterprise?.issuerId === provider.id &&
                  !enterprise.disconnectedAt &&
                  !enterprise.revokedAt,
              ).length,
            }))}
          />
        )
      )}
      {rows.length > 0 && (
        <p className="text-fine text-muted">
          Agents with a metadata document, such as Claude and VS Code, need no client here.
          Disabling a provider ends every agent it signed in.
        </p>
      )}
      {isOwner && sheet && (
        <TrustedProviderSheet
          initial={sheet === 'new' ? undefined : (rows.find((row) => row.id === sheet.id) ?? sheet)}
          sso={sso}
          onClose={() => setSheet(null)}
        />
      )}
      {isOwner && confirm && (
        <AgentAccessConfirm
          kind="provider"
          name={idpLabel(confirm.provider.issuer)}
          identifier={confirm.provider.issuer}
          action={confirm.action}
          error={update.error ?? remove.error}
          busy={busy}
          onClose={() => setConfirm(null)}
          onConfirm={() => void applyConfirmation()}
        />
      )}
    </SettingsSection>
  );
}

export function TrustedProviders(props: Parameters<typeof OwnerTrustedProviders>[0]) {
  if (!props.isOwner)
    return (
      <p className="text-fine text-muted">
        Only a workspace owner can manage trusted identity providers and gateway clients.
      </p>
    );
  return <OwnerTrustedProviders {...props} />;
}
