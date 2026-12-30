import { useEffect, useRef, useState } from 'react';
import {
  type GatewayClient,
  useGatewayClients,
  useRemoveGatewayClient,
  useUpdateGatewayClient,
} from '../../api/gateway-clients.js';
import { useAgentConnections } from '../../api/trusted-issuers.js';
import { localDayMonth } from '../../lib/since.js';
import type { MenuAction } from '../../ui/ActionMenu.js';
import { useCopy } from '../../ui/Copy.js';
import { TextInput } from '../../ui/Field.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { LoadError } from '../../ui/LoadError.js';
import { Control } from '../../ui/primitives.js';
import { SettingsSection } from '../../ui/SettingsSection.js';
import { AgentAccessTable } from './agent-access-table.js';
import { AgentAccessConfirm } from './connection-confirm.js';
import { GatewayClientSheet } from './gateway-client-sheet.js';
import { message } from './shared.js';

/** How the client proves itself, and when its secret last changed. */
function authText(client: GatewayClient): string {
  if (client.authMethod === 'private_key_jwt') return 'private key, keys pinned';
  if (!client.secretRotatedAt) return 'secret';
  return `secret, rotated ${localDayMonth(new Date(client.secretRotatedAt))}`;
}

export function GatewayClients() {
  const copy = useCopy();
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
  const actions = (client: GatewayClient): MenuAction[] => {
    const ask = (action: 'Disable' | 'Remove') => {
      update.reset();
      remove.reset();
      setConfirm({ client, action });
    };
    return [
      {
        label: 'Copy client ID',
        onSelect: () =>
          void copy(client.clientId, {
            what: 'Client ID',
            failed: 'Clipboard unavailable. Copy the selected client ID manually.',
          }).then((copied) => {
            if (!copied) setManualCopyId(client.id);
          }),
      },
      client.enabled
        ? { label: 'Disable', onSelect: () => ask('Disable') }
        : {
            label: 'Enable',
            onSelect: () => update.mutate({ id: client.id, enabled: true }),
          },
      { label: 'Edit', onSelect: () => setSheet({ client }) },
      ...(client.authMethod === 'private_key_jwt'
        ? []
        : [{ label: 'Rotate secret', onSelect: () => setSheet({ client, rotate: true }) }]),
      { label: 'Remove', onSelect: () => ask('Remove') },
    ].map((action) => ({ ...action, disabled: busy }));
  };
  return (
    <SettingsSection
      wide
      title="Gateway clients"
      description="Gateways that sign in with their own secret or key, such as Kong."
      action={<Control onClick={() => setSheet({})}>Add client</Control>}
    >
      {!confirm && (
        <ErrorLine>
          {(update.error ?? remove.error) && message(update.error ?? remove.error)}
        </ErrorLine>
      )}
      {clients.isError && (
        <LoadError
          what={rows.length ? 'the latest gateway clients' : 'gateway clients'}
          reason={message(clients.error)}
          onRetry={() => void clients.refetch()}
        />
      )}
      {agents.isError && (
        <LoadError
          what="agent counts"
          reason={message(agents.error)}
          onRetry={() => void agents.refetch()}
        />
      )}
      {clients.isPending ? (
        <p className="text-base text-muted">Loading gateway clients…</p>
      ) : (
        clients.data && (
          <AgentAccessTable
            label="Gateway clients"
            first="Client"
            countsFailed={agents.isError}
            empty="No gateway clients yet."
            rows={rows.map((client) => ({
              id: client.id,
              name: client.name,
              grants: client.allowedGrants,
              enabled: client.enabled,
              actions: actions(client),
              agents: agents.data?.connections.filter(
                (agent) =>
                  agent.clientId === client.clientId &&
                  agent.enterprise &&
                  !agent.enterprise.disconnectedAt &&
                  !agent.enterprise.revokedAt,
              ).length,
              meta:
                manualCopyId === client.id ? (
                  <TextInput
                    ref={manualCopyField}
                    mono
                    aria-label={`Client ID for ${client.name}`}
                    className="w-full"
                    value={client.clientId}
                    readOnly
                    onBlur={() => setManualCopyId(null)}
                  />
                ) : (
                  `${client.clientId} · ${authText(client)}`
                ),
            }))}
          />
        )
      )}
      <p className="text-fine text-muted">
        The secret is shown once. Disabling a client ends every agent it signed in.
      </p>
      {sheet && (
        <GatewayClientSheet
          initial={rows.find((row) => row.id === sheet.client?.id) ?? sheet.client}
          rotate={sheet.rotate ?? false}
          onClose={() => setSheet(null)}
        />
      )}
      {confirm && (
        <AgentAccessConfirm
          kind="client"
          name={confirm.client.name}
          identifier={confirm.client.clientId}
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
