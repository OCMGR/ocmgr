import { Link } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import { subscriptionConnector, useEventSubscriptions } from '../../api/event-subscriptions.js';
import type { Connector } from '../../api/session.js';
import claudeLogo from '../../assets/agents/claude.svg';
import cursorLogo from '../../assets/agents/cursor.svg';
import openaiLogo from '../../assets/agents/openai.svg';
import { docsUrl } from '../../lib/docs.js';
import { dayMonthYear } from '../../lib/language.js';
import { Confirm } from '../../ui/Confirm.js';
import { CopyButton } from '../../ui/Copy.js';
import { LoadError } from '../../ui/LoadError.js';
import { ChevronDown, Control, Panel, Tag } from '../../ui/primitives.js';
import { SettingsSection } from '../../ui/SettingsSection.js';
import { ResultDot } from '../../ui/StatusDot.js';
import { Table, TableBody, TableHead, TableMessage, TableRow, Td, Th } from '../../ui/Table.js';
import { useWidth } from '../../ui/useWidth.js';
import { connectionSubject } from './connection-confirm.js';
import { idpLabel } from './idp-label.js';
import { message } from './shared.js';
import { useAgentSettings } from './use-connectors.js';

// ---------------------------------------------------------------------------
// Agents and connectors (ADR 0009)
// ---------------------------------------------------------------------------

/** What each scope lets an agent do, in the words the consent page uses. */
export const SCOPE_WORDS: Record<string, string> = {
  read: 'read your community',
  write: 'read and change your community',
  admin:
    'read and change your community, manage connections, routing, destinations, sinks and workspace settings, undo pinned merges, and erase people when confirmed',
};

/**
 * The domain a CIMD client had to control to be named what it is, from the
 * client id — which for that path *is* the metadata document's URL. Null for a
 * client that registered itself, which proved nothing.
 */
export const domainOf = (connector: Connector): string | null => {
  if (connector.kind !== 'cimd') return null;
  try {
    return new URL(connector.clientId).hostname;
  } catch {
    return null;
  }
};

export const scopeSentence = (scopes: string[]): string => {
  const widest = scopes.includes('admin') ? 'admin' : scopes.includes('write') ? 'write' : 'read';
  return SCOPE_WORDS[widest] ?? scopes.join(', ');
};

/**
 * Agents & connectors: the URL to paste into Claude.ai, and everything that has
 * been connected to this workspace with it.
 *
 * Three things this screen is careful about.
 *
 * **It shows no secret at all.** An OAuth connector has no secret to show — the
 * whole point of it, beside an API key — and the list carries client ids,
 * addresses and dates. A copy button for the MCP URL, and nothing else copyable.
 *
 * **It says which names are earned.** A CIMD client had to serve a metadata
 * document at its own https address, so its name is one somebody controlled a
 * domain to claim. A registered client typed its own name into a form. That is
 * the whole difference in trust between two rows that otherwise look identical,
 * and hiding it would make the screen prettier and useless.
 *
 * **It names the person, not the agent, for every action.** The reason to
 * connect over OAuth rather than paste a key is that a review decision made by
 * somebody's Claude carries *their* name in the history.
 */
const AGENTS = [
  { name: 'Claude', logo: claudeLogo },
  { name: 'Claude Code', logo: claudeLogo },
  { name: 'ChatGPT', logo: openaiLogo },
  { name: 'Cursor', logo: cursorLogo },
] as const;

/** Which endpoints one grant reaches: Datum's own MCP, gateways, or both. */
export function grantReach(connector: Pick<Connector, 'workspace' | 'gateways'>): string {
  const gateways = connector.gateways.length
    ? `${connector.gateways.length === 1 ? 'Gateway' : 'Gateways'}: ${connector.gateways.join(', ')}`
    : '';
  if (connector.workspace && gateways) return `Datum MCP · ${gateways}`;
  return connector.workspace ? 'Datum MCP' : gateways || 'No endpoint in this workspace';
}

/** The one muted line under an enterprise grant: where it came from, or why it stopped. */
function enterpriseMeta(enterprise: NonNullable<Connector['enterprise']>, mine: boolean): string {
  if (enterprise.disconnectedAt) {
    const when = `Disconnected ${dayMonthYear(enterprise.disconnectedAt)}`;
    return mine ? when : `${when} · only ${enterprise.personName || 'its owner'} can reconnect`;
  }
  if (enterprise.revokedAt) return `Issuer trust changed · ${dayMonthYear(enterprise.revokedAt)}`;
  try {
    return new URL(enterprise.issuer).hostname;
  } catch {
    return enterprise.issuer;
  }
}

export function Connectors() {
  const subscriptions = useEventSubscriptions();
  const [agent, setAgent] = useState<string>('Claude');
  const [box, width] = useWidth();
  const narrow = width < 640;
  const {
    workspace,
    connectors,
    revoke,
    reconnect,
    toast,
    connecting,
    setConnecting,
    disconnecting,
    setDisconnecting,
    url,
    rows,
  } = useAgentSettings();

  return (
    <SettingsSection
      wide
      title="Agents & connectors"
      description="Agents act as the person who connected them."
      action={
        <Control aria-expanded={connecting} onClick={() => setConnecting(!connecting)}>
          {connecting ? 'Close' : 'Connect an agent'}
          <span className="disclosure text-muted">
            <ChevronDown />
          </span>
        </Control>
      }
    >
      {rows.some((row) => row.enterprise) && (
        <p className="text-fine text-muted">
          Agents marked “Via …” sign in through your identity provider.{' '}
          <Link
            to="/settings"
            search={{ section: 'security' }}
            className="text-accent-text hover:underline"
          >
            Manage it in Security → Trusted identity providers.
          </Link>
        </p>
      )}
      {url === undefined ? (
        connectors.isError ? (
          <LoadError
            what="agents and connectors"
            reason="Check that sign-in is configured."
            onRetry={() => void connectors.refetch()}
          />
        ) : (
          <p className="text-base text-muted">Loading…</p>
        )
      ) : (
        <>
          {connecting && (
            <div className="surface-enter flex flex-col gap-4">
              <fieldset className="flex flex-wrap gap-2" aria-label="Choose an agent">
                {AGENTS.map((option) => (
                  <Control
                    key={option.name}
                    aria-pressed={agent === option.name}
                    onClick={() => setAgent(option.name)}
                  >
                    <img src={option.logo} alt="" className="h-5 w-5 dark:invert" />
                    {option.name}
                  </Control>
                ))}
              </fieldset>
              <Panel>
                <div className="flex flex-wrap items-center gap-2 px-4 py-3">
                  <code className="min-w-0 grow overflow-x-auto font-mono text-fine break-all text-ink">
                    {url}
                  </code>
                  <CopyButton
                    value={
                      agent === 'Claude Code'
                        ? `claude mcp add --transport http ocmgr ${url}`
                        : agent === 'Cursor'
                          ? JSON.stringify({ mcpServers: { ocmgr: { url } } }, null, 2)
                          : url
                    }
                  >
                    {agent === 'Claude Code'
                      ? 'Copy command'
                      : agent === 'Cursor'
                        ? 'Copy configuration'
                        : 'Copy URL'}
                  </CopyButton>
                  <CopyButton
                    what="Setup prompt"
                    failed="Could not copy the setup prompt. Try again."
                    value={`Help me connect ${agent} to my Datum workspace. The MCP server URL is ${url}. Walk me through adding it to ${agent} and signing in, then confirm the connection by reading my workspace statistics.`}
                  >
                    Copy setup prompt
                  </CopyButton>
                </div>
              </Panel>
              <p className="text-fine text-muted">
                {agent === 'Claude Code'
                  ? 'Run the command in your terminal, then sign in.'
                  : agent === 'Cursor'
                    ? 'Add the configuration to Cursor’s MCP settings, then sign in.'
                    : `Add the URL as a custom ${agent === 'ChatGPT' ? 'MCP server in ChatGPT' : 'connector in Claude'}, then sign in.`}{' '}
                <a
                  href={docsUrl('agents/mcp')}
                  target="_blank"
                  rel="noreferrer"
                  className="text-accent-text hover:underline"
                >
                  Connection guide ↗
                </a>
              </p>
            </div>
          )}
          <div ref={box} className="contain-inline-size">
            <Table framed label="Agents and connectors">
              <TableHead>
                <Th>Agent</Th>
                {!narrow && (
                  <>
                    <Th width="w-[188px]">Connected by</Th>
                    <Th width="w-[132px]">Access</Th>
                  </>
                )}
                <Th width="w-[132px]">
                  <span className="sr-only">Actions</span>
                </Th>
              </TableHead>
              {rows.length === 0 ? (
                <TableMessage colSpan={narrow ? 2 : 4}>
                  Nothing yet. {workspace?.role === 'owner' ? 'Anybody' : 'You or an owner'} can
                  connect one using “Connect an agent”.
                </TableMessage>
              ) : (
                <TableBody>
                  {rows.map((connector) => {
                    const count =
                      subscriptions.data?.subscriptions.filter(
                        (subscription) =>
                          subscription.active &&
                          subscriptionConnector(subscription, rows) === connector,
                      ).length ?? 0;
                    const by = connector.enterprise?.personName || connector.email;
                    const access = <Access connector={connector} subscriptions={count} />;
                    return (
                      <TableRow key={connector.grantId}>
                        <Td kind="anchor" className="py-2.5">
                          <ConnectorName connector={connector}>
                            {narrow && (
                              <>
                                <span className="block whitespace-normal wrap-anywhere">
                                  Connected by {by}
                                </span>
                                <span className="mt-1.5 block">{access}</span>
                              </>
                            )}
                          </ConnectorName>
                        </Td>
                        {!narrow && (
                          <>
                            <Td kind="meta" title={by}>
                              {by}
                            </Td>
                            <Td wrap title={`Can ${scopeSentence(connector.scopes)}`}>
                              {access}
                            </Td>
                          </>
                        )}
                        <Td align="right">
                          {connector.enterprise?.disconnectedAt && connector.mine && (
                            <Control
                              disabled={reconnect.isPending}
                              onClick={() =>
                                reconnect.mutate(
                                  { client_id: connector.clientId, grant_id: connector.grantId },
                                  {
                                    onSuccess: () =>
                                      toast({
                                        message:
                                          'Agent reconnected. A new identity assertion can mint access.',
                                      }),
                                    onError: (error) =>
                                      toast({ message: message(error), tone: 'error' }),
                                  },
                                )
                              }
                            >
                              Reconnect
                            </Control>
                          )}
                          {!connector.enterprise?.disconnectedAt &&
                            (connector.mine || workspace?.role === 'owner') && (
                              <Control
                                disabled={revoke.isPending}
                                onClick={() => setDisconnecting(connector)}
                              >
                                Disconnect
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
        </>
      )}
      {disconnecting !== null && (
        <Confirm
          title={`Disconnect ${disconnecting.name}?`}
          action="Disconnect"
          subject={connectionSubject('agent', 'Agent', disconnecting.email)}
          busy={revoke.isPending}
          onClose={() => setDisconnecting(null)}
          onConfirm={() =>
            revoke.mutate(
              {
                clientId: disconnecting.clientId,
                userId: disconnecting.userId,
                only: { grantId: disconnecting.grantId },
              },
              {
                onSuccess: () => {
                  setDisconnecting(null);
                  toast({ message: `${disconnecting.name} disconnected.` });
                },
                onError: (err) => {
                  setDisconnecting(null);
                  toast({ message: message(err), tone: 'error' });
                },
              },
            )
          }
        >
          {disconnecting.enterprise?.revokedAt
            ? `This blocks new access to ${grantReach(disconnecting)}.`
            : `Access ends immediately for ${grantReach(disconnecting)} only.`}
          <br />
          {disconnecting.enterprise
            ? `Only ${disconnecting.enterprise.personName || disconnecting.email} can reconnect ${disconnecting.name}.`
            : 'Reconnecting requires approval.'}
        </Confirm>
      )}
    </SettingsSection>
  );
}

/**
 * The agent, what vouches for its name and what it reaches. The domain comes
 * first for a client that earned one, exactly as the consent page does: a
 * self-registered client can call itself anything, and a list where the two
 * look alike launders the difference.
 */
function ConnectorName({ connector, children }: { connector: Connector; children: ReactNode }) {
  const { enterprise } = connector;
  const name = enterprise ? connector.name : (domainOf(connector) ?? connector.name);
  const trust = enterprise
    ? enterpriseMeta(enterprise, connector.mine)
    : connector.kind === 'cimd'
      ? `verified · calls itself ${connector.name}`
      : 'self-registered name';
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className="flex min-w-0 items-center gap-2">
        <span className="truncate" title={name}>
          {name}
        </span>
        {enterprise && (
          <span className="shrink-0 font-normal">
            <Tag>Via {idpLabel(enterprise.issuer)}</Tag>
          </span>
        )}
      </span>
      <span className="text-fine font-normal text-muted">
        <span
          className="block truncate"
          title={
            enterprise
              ? 'Authorized through this workspace’s trusted identity provider.'
              : connector.kind === 'cimd'
                ? `Identified by a metadata document served at ${connector.clientId}, so its name is one somebody had to control that domain to claim.`
                : 'Registered itself and chose its own name. Nothing has checked that it belongs to whoever it says it does.'
          }
        >
          {trust}
        </span>
        {/*
         * Visible, not a tooltip: Claude.ai holds one grant per connector from
         * the same client URL, and a phone cannot hover to tell them apart.
         */}
        <span className="block whitespace-normal wrap-anywhere">{grantReach(connector)}</span>
        <span className="block whitespace-normal">
          Allowed {dayMonthYear(connector.authorisedAt)}
          {connector.lastRenewedAt === null
            ? ''
            : ` · renewed ${dayMonthYear(connector.lastRenewedAt)}`}
        </span>
        {children}
      </span>
    </span>
  );
}

function Access({ connector, subscriptions }: { connector: Connector; subscriptions: number }) {
  const stopped = connector.enterprise?.disconnectedAt || connector.enterprise?.revokedAt;
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-fine">
      {stopped ? (
        // A state is a word and a dot (DESIGN.md rule 10), not an access chip.
        <ResultDot tone="quiet">
          {connector.enterprise?.disconnectedAt ? 'Disconnected' : 'Revoked'}
        </ResultDot>
      ) : (
        <Tag>
          {connector.scopes.includes('admin')
            ? 'Admin'
            : connector.scopes.includes('write')
              ? 'Read and write'
              : 'Read'}
        </Tag>
      )}
      {subscriptions > 0 && (
        <Link
          to="/settings"
          search={{
            section: 'routing',
            agent: `oauth:${connector.clientId}`,
            grant: connector.grantId,
            subscriber: `user:${connector.userId}`,
          }}
          className="whitespace-nowrap text-accent-text hover:underline"
        >
          {subscriptions.toLocaleString()} {subscriptions === 1 ? 'subscription' : 'subscriptions'}{' '}
          →
        </Link>
      )}
    </span>
  );
}
