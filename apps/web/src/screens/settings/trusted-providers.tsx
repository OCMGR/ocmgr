import { useState } from 'react';
import type { SsoProvider } from '../../api/sso.js';
import {
  type TrustedIssuer,
  useAgentConnections,
  useRemoveTrustedIssuer,
  useTrustedIssuers,
  useUpdateTrustedIssuer,
} from '../../api/trusted-issuers.js';
import { Confirm } from '../../ui/Confirm.js';
import { Control, cx, MoreMenu } from '../../ui/primitives.js';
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
  const failure = providers.error ?? agents.error ?? update.error ?? remove.error;
  const addAction = isOwner && <Control onClick={() => setSheet('new')}>Add provider</Control>;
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
  return (
    <section aria-labelledby="trusted-providers-heading" className="flex min-w-0 flex-col gap-4">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <h3 id="trusted-providers-heading" className="text-base font-semibold">
            Trusted identity providers
          </h3>
          <p
            className="mt-1 truncate text-fine text-muted"
            title="Agents your IdP signs in act as an existing member, with no consent page."
          >
            Agents your IdP signs in act as an existing member, with no consent page.
          </p>
        </div>
        {addAction}
      </div>
      {failure && !confirm && (
        <p role="alert" className="text-fine text-ink">
          {message(failure)}
        </p>
      )}
      {providers.isPending ? (
        <p className="text-fine text-muted">Loading trusted providers…</p>
      ) : providers.isError ? (
        <Control className="self-start" onClick={() => void providers.refetch()}>
          Try again
        </Control>
      ) : rows.length === 0 ? (
        <p className="rounded-sheet border border-rule p-4 text-fine text-muted">
          No trusted identity providers yet.
        </p>
      ) : (
        <div className="overflow-x-auto rounded-sheet border border-rule">
          <table
            className="settings-phone-table w-full min-w-0 table-fixed text-left md:min-w-[680px]"
            aria-label="Trusted identity providers"
          >
            <colgroup>
              <col />
              <col className="w-[250px]" />
              <col className="w-[64px]" />
              <col className="w-[100px]" />
              <col className="w-12" />
            </colgroup>
            <thead className="h-thead bg-panel text-fine text-muted">
              <tr>
                <th className="rounded-tl-sheet px-4 font-normal">Provider</th>
                <th className="pr-4 font-normal">Agents may use</th>
                <th className="pr-4 font-normal">Agents</th>
                <th className="pr-4 font-normal">Status</th>
                <th className="rounded-tr-sheet">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((provider) => {
                const label = idpLabel(provider.issuer);
                const meta = `${provider.issuer}${sso?.protocol === 'oidc' && sso.issuer === provider.issuer ? ' · same as SSO' : ''}`;
                const count = agents.data?.connections.filter(
                  ({ enterprise }) =>
                    enterprise?.issuerId === provider.id &&
                    !enterprise.disconnectedAt &&
                    !enterprise.revokedAt,
                ).length;
                return (
                  <tr key={provider.id} className="group h-row border-t border-rule hover:bg-wash">
                    <td className="px-4">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span
                          aria-hidden="true"
                          className="flex size-7 shrink-0 items-center justify-center rounded-control bg-wash text-base font-semibold"
                        >
                          {label[0]?.toUpperCase()}
                        </span>
                        <div className="min-w-0">
                          <p className="truncate text-row font-medium" title={label}>
                            {label}
                          </p>
                          <p
                            className="mt-0.5 h-[18px] truncate font-mono text-fine text-muted"
                            title={meta}
                          >
                            {meta}
                          </p>
                        </div>
                      </div>
                    </td>
                    <td className="pr-4">
                      <div className="flex min-w-0 gap-1.5 text-fine text-muted">
                        {provider.allowedGrants.includes('jwt_bearer') && (
                          <span
                            className="truncate rounded-chip bg-wash px-1.5 py-0.5"
                            title="Agent sign-in"
                          >
                            Agent sign-in
                          </span>
                        )}
                        {provider.allowedGrants.includes('token_exchange') && (
                          <span
                            className="truncate rounded-chip bg-wash px-1.5 py-0.5"
                            title="Gateway exchange"
                          >
                            Gateway exchange
                          </span>
                        )}
                      </div>
                    </td>
                    <td
                      data-phone-label="Agents"
                      className={cx(
                        'pr-4 text-row font-semibold tabular-nums',
                        !count && 'text-muted',
                      )}
                    >
                      {count === undefined ? (
                        <span
                          className="text-fine font-normal"
                          title={
                            agents.isError ? 'Agent counts unavailable' : 'Loading agent counts'
                          }
                        >
                          …
                        </span>
                      ) : (
                        count
                      )}
                    </td>
                    <td className="pr-4">
                      <span className="inline-flex items-center gap-2 whitespace-nowrap text-base text-ink">
                        <span
                          aria-hidden="true"
                          className={cx(
                            'size-1.5 shrink-0 rounded-full',
                            provider.enabled ? 'bg-healthy' : 'bg-faint',
                          )}
                        />
                        {provider.enabled ? 'Enabled' : 'Disabled'}
                      </span>
                    </td>
                    <td className="pr-3">
                      {isOwner && (
                        <MoreMenu
                          label={`Actions for ${label}`}
                          triggerClassName={cx(
                            'text-muted',
                            rows.length > 1 &&
                              'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 [@media(hover:none)]:opacity-100',
                          )}
                        >
                          {(close) => (
                            <>
                              <button
                                type="button"
                                role="menuitem"
                                disabled={busy}
                                className="px-3 py-2 text-left text-base hover:bg-wash"
                                onClick={() => {
                                  close();
                                  if (provider.enabled) requestConfirmation(provider, 'Disable');
                                  else update.mutate({ id: provider.id, enabled: true });
                                }}
                              >
                                {provider.enabled ? 'Disable' : 'Enable'}
                              </button>
                              <button
                                type="button"
                                role="menuitem"
                                disabled={busy}
                                className="px-3 py-2 text-left text-base hover:bg-wash"
                                onClick={() => {
                                  close();
                                  setSheet(provider);
                                }}
                              >
                                Edit
                              </button>
                              <button
                                type="button"
                                role="menuitem"
                                disabled={busy}
                                className="px-3 py-2 text-left text-base hover:bg-wash"
                                onClick={() => {
                                  close();
                                  requestConfirmation(provider, 'Remove');
                                }}
                              >
                                Remove
                              </button>
                            </>
                          )}
                        </MoreMenu>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {rows.length > 0 && (
        <p
          className="min-w-0 truncate text-fine text-muted"
          title="Agents with a metadata document, such as Claude and VS Code, need no client here. Disabling a provider ends every agent it signed in."
        >
          Agents with a metadata document, such as Claude and VS Code, need no client here.
          Disabling a provider ends every agent it signed in.
        </p>
      )}
      {isOwner && sheet && (
        <TrustedProviderSheet
          initial={sheet === 'new' ? undefined : sheet}
          sso={sso}
          onClose={() => setSheet(null)}
        />
      )}
      {isOwner && confirm && (
        <Confirm
          title={`${confirm.action} ${idpLabel(confirm.provider.issuer)}?`}
          action={`${confirm.action} provider`}
          busy={busy}
          onClose={() => setConfirm(null)}
          onConfirm={() => void applyConfirmation()}
        >
          Every agent {idpLabel(confirm.provider.issuer)} signed in stops on its next request.
          Re-enabling does not bring old tokens back.
          {(update.error ?? remove.error) && (
            <span role="alert" className="mt-2 block text-ink">
              {message(update.error ?? remove.error)}
            </span>
          )}
        </Confirm>
      )}
    </section>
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
