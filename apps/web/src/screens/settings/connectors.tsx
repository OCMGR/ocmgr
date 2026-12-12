import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { subscriptionConnector, useEventSubscriptions } from '../../api/event-subscriptions.js';
import type { Connector } from '../../api/session.js';
import claudeLogo from '../../assets/agents/claude.svg';
import cursorLogo from '../../assets/agents/cursor.svg';
import openaiLogo from '../../assets/agents/openai.svg';
import { docsUrl } from '../../lib/docs.js';
import { dayMonthYear } from '../../lib/language.js';
import { Confirm } from '../../ui/Confirm.js';
import { ChevronDown, Control, Panel } from '../../ui/primitives.js';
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
    <section className="flex flex-col gap-5 border-t border-rule pt-7">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h3 className="text-section font-semibold text-ink">Agents &amp; connectors</h3>
          <p className="text-base leading-5 text-muted">
            Agents act as the person who connected them.
          </p>
        </div>
        <Control aria-expanded={connecting} onClick={() => setConnecting(!connecting)}>
          {connecting ? 'Close' : 'Connect an agent'}
          <span className="disclosure text-muted">
            <ChevronDown />
          </span>
        </Control>
      </div>

      {rows.some((row) => row.enterprise) && (
        <p
          className="min-w-0 truncate text-fine text-muted"
          title="Agents marked “Via …” sign in through your identity provider. Manage it in Security → Trusted identity providers."
        >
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
        <p className="text-base text-muted">
          {connectors.isError
            ? 'Could not load agents and connectors. Check that sign-in is configured and try again.'
            : 'Loading…'}
        </p>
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
                  <Control
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(
                          agent === 'Claude Code'
                            ? `claude mcp add --transport http ocmgr ${url}`
                            : agent === 'Cursor'
                              ? JSON.stringify({ mcpServers: { ocmgr: { url } } }, null, 2)
                              : url,
                        );
                        toast({ message: 'Copied.' });
                      } catch {
                        toast({
                          message: 'Could not copy. Select the URL and copy it manually.',
                          tone: 'error',
                        });
                      }
                    }}
                  >
                    {agent === 'Claude Code'
                      ? 'Copy command'
                      : agent === 'Cursor'
                        ? 'Copy configuration'
                        : 'Copy URL'}
                  </Control>
                  <Control
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(
                          `Help me connect ${agent} to my Datum workspace. The MCP server URL is ${url}. Walk me through adding it to ${agent} and signing in, then confirm the connection by reading my workspace statistics.`,
                        );
                        toast({ message: 'Setup prompt copied.' });
                      } catch {
                        toast({
                          message: 'Could not copy the setup prompt. Try again.',
                          tone: 'error',
                        });
                      }
                    }}
                  >
                    Copy setup prompt
                  </Control>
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
          <Panel className="overflow-hidden">
            <div className="settings-table-row settings-table-head hidden bg-panel text-fine text-muted md:grid">
              <span>Agent</span>
              <span>Connected by</span>
              <span>Access</span>
              <span />
            </div>
            {rows.length === 0 && (
              <p className="px-4 py-3 text-base text-muted">
                Nothing yet. {workspace?.role === 'owner' ? 'Anybody' : 'You or an owner'} can
                connect one using “Connect an agent”.
              </p>
            )}
            {rows.map((connector) => {
              const count =
                subscriptions.data?.subscriptions.filter(
                  (subscription) =>
                    subscription.active && subscriptionConnector(subscription, rows) === connector,
                ).length ?? 0;
              return (
                <div
                  key={connector.grantId}
                  className="settings-table-row border-rule border-b last:border-b-0"
                >
                  {/*
                   * The domain first for a client that earned one, exactly as
                   * the consent page does. A self-registered client can call
                   * itself anything, and a list where the two look alike is a
                   * list that launders the difference.
                   */}
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-row font-medium text-ink">
                        {connector.enterprise
                          ? connector.name
                          : (domainOf(connector) ?? connector.name)}
                      </span>
                      {connector.enterprise && (
                        <span className="shrink-0 rounded-chip bg-wash px-[7px] py-[2px] text-badge whitespace-nowrap text-ink">
                          Via {idpLabel(connector.enterprise.issuer)}
                        </span>
                      )}
                    </span>
                    <span
                      className="text-fine text-muted"
                      title={
                        connector.enterprise
                          ? 'Authorized through this workspace’s trusted identity provider.'
                          : connector.kind === 'cimd'
                            ? `Identified by a metadata document served at ${connector.clientId}, so its name is one somebody had to control that domain to claim.`
                            : 'Registered itself and chose its own name. Nothing has checked that it belongs to whoever it says it does.'
                      }
                    >
                      {connector.enterprise
                        ? enterpriseMeta(connector.enterprise, connector.mine)
                        : connector.kind === 'cimd'
                          ? `verified · calls itself ${connector.name}`
                          : 'self-registered name'}
                    </span>
                    {/*
                     * Visible, not a tooltip: Claude.ai holds one grant per
                     * connector from the same client URL, and a phone cannot
                     * hover to tell them apart.
                     */}
                    <span className="text-fine text-muted">{grantReach(connector)}</span>
                    <span className="text-fine text-muted">
                      Allowed {dayMonthYear(connector.authorisedAt)}
                      {connector.lastRenewedAt === null
                        ? ''
                        : ` · renewed ${dayMonthYear(connector.lastRenewedAt)}`}
                    </span>
                  </span>
                  <span
                    className="text-fine leading-[18px] text-muted"
                    title={`Allowed ${dayMonthYear(connector.authorisedAt)}${connector.lastRenewedAt === null ? '' : ` · renewed ${dayMonthYear(connector.lastRenewedAt)}`}`}
                  >
                    {connector.enterprise?.personName || connector.email}
                  </span>
                  <span
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 text-fine"
                    title={`Can ${scopeSentence(connector.scopes)}`}
                  >
                    {connector.enterprise?.disconnectedAt || connector.enterprise?.revokedAt ? (
                      // A state is a word and a dot (DESIGN.md rule 10), not an access chip.
                      <span className="flex items-center gap-[7px] whitespace-nowrap text-cell text-ink">
                        <span aria-hidden className="size-[7px] rounded-full bg-faint" />
                        {connector.enterprise.disconnectedAt ? 'Disconnected' : 'Revoked'}
                      </span>
                    ) : (
                      <span className="rounded-chip bg-wash px-[7px] py-[2px] text-badge whitespace-nowrap">
                        {connector.scopes.includes('admin')
                          ? 'Admin'
                          : connector.scopes.includes('write')
                            ? 'Read and write'
                            : 'Read'}
                      </span>
                    )}
                    {count > 0 && (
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
                        {count} {count === 1 ? 'subscription' : 'subscriptions'} →
                      </Link>
                    )}
                  </span>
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
                            onError: (error) => toast({ message: message(error) }),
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
                        className="justify-self-end"
                        disabled={revoke.isPending}
                        onClick={() =>
                          setDisconnecting({
                            grantId: connector.grantId,
                            clientId: connector.clientId,
                            userId: connector.userId,
                            name: connector.name,
                            email: connector.email,
                            workspace: connector.workspace,
                            gateways: connector.gateways,
                          })
                        }
                      >
                        Disconnect
                      </Control>
                    )}
                </div>
              );
            })}
          </Panel>
        </>
      )}
      {disconnecting !== null && (
        <Confirm
          title={`Disconnect ${disconnecting.name}?`}
          action="Disconnect"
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
                  toast({ message: message(err) });
                },
              },
            )
          }
        >
          This disconnects {grantReach(disconnecting)} only. Connections to these exact endpoints
          stop at once — the token each holds is checked against this list on every request — and it
          stops for {disconnecting.email}, whose name it was acting in.{' '}
          {rows.find((row) => row.grantId === disconnecting.grantId)?.enterprise
            ? 'Only this person can reconnect it. New identity assertions will be refused until then.'
            : 'It will ask to be allowed again the next time somebody connects it.'}
        </Confirm>
      )}
    </section>
  );
}
