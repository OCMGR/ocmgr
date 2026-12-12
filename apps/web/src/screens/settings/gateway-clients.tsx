import { useEffect, useRef, useState } from 'react';
import {
  type GatewayClient,
  useGatewayClients,
  useRemoveGatewayClient,
  useUpdateGatewayClient,
} from '../../api/gateway-clients.js';
import { useAgentConnections } from '../../api/trusted-issuers.js';
import { Confirm } from '../../ui/Confirm.js';
import { Control, cx, MoreMenu } from '../../ui/primitives.js';
import { useToast } from '../../ui/Toast.js';
import { GatewayClientSheet } from './gateway-client-sheet.js';
import { message } from './shared.js';

export function GatewayClients() {
  const toast = useToast();
  const clients = useGatewayClients();
  const rows = clients.data?.clients ?? [];
  const agents = useAgentConnections();
  const update = useUpdateGatewayClient();
  const remove = useRemoveGatewayClient();
  const [manualCopyId, setManualCopyId] = useState<string | null>(null);
  const manualCopyField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (manualCopyId) {
      manualCopyField.current?.focus();
      manualCopyField.current?.select();
    }
  }, [manualCopyId]);
  const [sheet, setSheet] = useState<{ client?: GatewayClient; rotate?: boolean } | null>(null);
  const [confirm, setConfirm] = useState<{
    client: GatewayClient;
    action: 'Disable' | 'Remove';
  } | null>(null);
  const busy = update.isPending || remove.isPending;
  const failure = clients.error ?? agents.error ?? update.error ?? remove.error;
  async function applyConfirmation() {
    if (!confirm) return;
    try {
      if (confirm.action === 'Remove') await remove.mutateAsync(confirm.client.id);
      else await update.mutateAsync({ id: confirm.client.id, enabled: false });
      setConfirm(null);
    } catch {
      // Leave the confirmation and API refusal visible for retry.
    }
  }
  return (
    <section aria-labelledby="gateway-clients-heading" className="flex min-w-0 flex-col gap-4">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <h3 id="gateway-clients-heading" className="text-base font-semibold">
            Gateway clients
          </h3>
          <p
            className="mt-1 truncate text-fine text-muted"
            title="Gateways that sign in with their own secret or key, such as Kong."
          >
            Gateways that sign in with their own secret or key, such as Kong.
          </p>
        </div>
        <Control onClick={() => setSheet({})}>Add client</Control>
      </div>
      {failure && !confirm && (
        <p role="alert" className="text-fine text-ink">
          {message(failure)}
        </p>
      )}
      {clients.isPending ? (
        <p className="text-fine text-muted">Loading gateway clients…</p>
      ) : clients.isError ? (
        <Control className="self-start" onClick={() => void clients.refetch()}>
          Try again
        </Control>
      ) : rows.length === 0 ? (
        <p className="rounded-sheet border border-rule p-4 text-fine text-muted">
          No gateway clients yet.
        </p>
      ) : (
        <div className="overflow-x-auto rounded-sheet border border-rule">
          <table
            className="settings-phone-table w-full min-w-0 table-fixed text-left md:min-w-[680px]"
            aria-label="Gateway clients"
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
                <th className="rounded-tl-sheet px-4 font-normal">Client</th>
                <th className="pr-4 font-normal">Agents may use</th>
                <th className="pr-4 font-normal">Agents</th>
                <th className="pr-4 font-normal">Status</th>
                <th className="rounded-tr-sheet">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((client) => {
                const authMeta =
                  client.authMethod === 'private_key_jwt'
                    ? 'private key, keys pinned'
                    : client.secretRotatedAt
                      ? `secret, rotated ${new Date(client.secretRotatedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })}`
                      : 'secret';
                const meta = `${client.clientId} · ${authMeta}`;
                const count = agents.data?.connections.filter(
                  (agent) =>
                    agent.clientId === client.clientId &&
                    agent.enterprise &&
                    !agent.enterprise.disconnectedAt &&
                    !agent.enterprise.revokedAt,
                ).length;
                return (
                  <tr key={client.id} className="group h-row border-t border-rule hover:bg-wash">
                    <td className="px-4">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span
                          aria-hidden="true"
                          className="flex size-7 shrink-0 items-center justify-center rounded-control bg-wash text-base font-semibold"
                        >
                          {client.name[0]?.toUpperCase()}
                        </span>
                        <div className="min-w-0">
                          <p className="truncate text-row font-medium" title={client.name}>
                            {client.name}
                          </p>
                          {manualCopyId === client.id ? (
                            <input
                              ref={manualCopyField}
                              aria-label={`Client ID for ${client.name}`}
                              className="mt-0.5 block h-[18px] w-full min-w-0 rounded-control border border-accent bg-ground px-1 font-mono text-fine text-ink outline-none"
                              value={client.clientId}
                              readOnly
                              onBlur={() => setManualCopyId(null)}
                            />
                          ) : (
                            <p
                              className="mt-0.5 h-[18px] truncate font-mono text-fine text-muted"
                              title={meta}
                            >
                              {meta}
                            </p>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="pr-4">
                      <div className="flex min-w-0 gap-1.5 text-fine text-muted">
                        {client.allowedGrants.map((grant) => (
                          <span
                            key={grant}
                            className="truncate rounded-chip bg-wash px-1.5 py-0.5"
                            title={grant === 'jwt_bearer' ? 'Agent sign-in' : 'Gateway exchange'}
                          >
                            {grant === 'jwt_bearer' ? 'Agent sign-in' : 'Gateway exchange'}
                          </span>
                        ))}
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
                            client.enabled ? 'bg-healthy' : 'bg-faint',
                          )}
                        />
                        {client.enabled ? 'Enabled' : 'Disabled'}
                      </span>
                    </td>
                    <td className="pr-3">
                      <MoreMenu
                        label={`Actions for ${client.name}`}
                        triggerClassName={cx(
                          'text-muted',
                          rows.length > 1 &&
                            'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 [@media(hover:none)]:opacity-100',
                        )}
                      >
                        {(close) => (
                          <>
                            {(
                              [
                                'Copy client ID',
                                'toggle',
                                'Edit',
                                ...(client.authMethod !== 'private_key_jwt'
                                  ? (['Rotate secret'] as const)
                                  : []),
                                'Remove',
                              ] as const
                            ).map((action) => (
                              <button
                                key={action}
                                type="button"
                                role="menuitem"
                                disabled={busy}
                                className="px-3 py-2 text-left text-base hover:bg-wash"
                                onClick={async () => {
                                  close();
                                  if (action === 'Copy client ID') {
                                    try {
                                      await navigator.clipboard.writeText(client.clientId);
                                      toast({ message: 'Client ID copied.' });
                                    } catch {
                                      setManualCopyId(client.id);
                                      toast({
                                        message:
                                          'Clipboard unavailable. Copy the selected client ID manually.',
                                        tone: 'error',
                                      });
                                    }
                                    return;
                                  }
                                  if (action === 'Edit') setSheet({ client });
                                  else if (action === 'Rotate secret')
                                    setSheet({ client, rotate: true });
                                  else if (action === 'toggle' && !client.enabled)
                                    update.mutate({ id: client.id, enabled: true });
                                  else {
                                    update.reset();
                                    remove.reset();
                                    setConfirm({
                                      client,
                                      action: action === 'Remove' ? 'Remove' : 'Disable',
                                    });
                                  }
                                }}
                              >
                                {action === 'toggle'
                                  ? client.enabled
                                    ? 'Disable'
                                    : 'Enable'
                                  : action}
                              </button>
                            ))}
                          </>
                        )}
                      </MoreMenu>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p
        className="min-w-0 truncate text-fine text-muted"
        title="The secret is shown once. Disabling a client ends every agent it signed in."
      >
        The secret is shown once. Disabling a client ends every agent it signed in.
      </p>
      {sheet && (
        <GatewayClientSheet
          initial={sheet.client}
          rotate={sheet.rotate ?? false}
          onClose={() => setSheet(null)}
        />
      )}
      {confirm && (
        <Confirm
          title={`${confirm.action} ${confirm.client.name}?`}
          action={`${confirm.action} client`}
          busy={busy}
          onClose={() => setConfirm(null)}
          onConfirm={() => void applyConfirmation()}
        >
          Every agent {confirm.client.name} signed in stops on its next request. Re-enabling does
          not bring old tokens back.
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
