import type { Delivery, DiscoveredTargets } from '../api/client.js';

type MessagingConnection = { kind?: string; connector?: string | null };

export function isMessagingConnection(c: MessagingConnection) {
  return (
    (c.connector ?? c.kind) === 'teams' || (c.kind === 'slack' && c.connector !== 'slack-export')
  );
}

export function provider(c?: MessagingConnection) {
  return (c?.connector ?? c?.kind) === 'teams' ? 'Teams' : 'Slack';
}

export function messagingLabel(connections: readonly MessagingConnection[]) {
  const destinations = connections.filter(isMessagingConnection);
  return destinations.some((c) => provider(c) === 'Teams')
    ? destinations.some((c) => provider(c) === 'Slack')
      ? 'Slack or Teams'
      : 'Teams'
    : 'Slack';
}

/** Always use the provider response for the team, never the connection nickname. */
export function teamLabel(details?: Record<string, unknown>) {
  const team = details?.team;
  if (!team || typeof team !== 'object' || !('name' in team) || typeof team.name !== 'string')
    return;
  return team.name.trim() || undefined;
}

export function deliveryLabel(d: Delivery, discovery?: DiscoveredTargets) {
  const dm = !!d.userId || /^(?:D[A-Z0-9]+$|teams-dm:)/.test(d.channelId);
  const target =
    d.postedConnectionId && discovery?.connectionId === d.postedConnectionId
      ? discovery.targets.find(
          (t) => t.kind === (dm ? 'user' : 'channel') && t.id === (dm ? d.userId : d.channelId),
        )
      : undefined;
  const label = d.destinationName ?? d.channelName ?? target?.name;
  if (label && label !== d.userId && label !== d.channelId && label !== 'me') {
    return dm ? `DM · ${label}` : `#${label.replace(/^#/, '')}`;
  }
  if (!d.channelId) return dm ? 'Direct message' : 'Channel';
  return `${receiptProvider(d.channelId)} ${dm ? 'direct message' : 'channel'}`;
}

export function readableRuleName(name: string) {
  return /^Notify \S+ about member [0-9a-f-]{8,}$/i.test(name) ? 'Member notifications' : name;
}

/** Private conversation handles are opaque. Never construct Slack links from a Teams receipt. */
export function receiptProvider(channelId: string) {
  return channelId.startsWith('19:') || channelId.startsWith('teams-dm:') ? 'Teams' : 'Slack';
}

/** Build links on fixed provider origins from the receipt and discovery metadata. */
export function messageLink(
  { channelId, slackTs }: { channelId: string; slackTs?: string | undefined },
  details?: Record<string, unknown>,
) {
  if (!slackTs) return;
  if (receiptProvider(channelId) === 'Slack') {
    return `https://slack.com/archives/${encodeURIComponent(channelId)}/p${slackTs.replace('.', '')}`;
  }
  if (!/^\d+$/.test(slackTs)) return;
  const chat = /^teams-dm:[a-f0-9-]{36}:(19:.+)$/i.exec(channelId)?.[1];
  const url = new URL(
    `https://teams.microsoft.com/l/message/${encodeURIComponent(chat ?? channelId)}/${slackTs}`,
  );
  if (chat) {
    url.searchParams.set('context', JSON.stringify({ contextType: 'chat' }));
  } else {
    if (
      !channelId.startsWith('19:') ||
      typeof details?.tenantId !== 'string' ||
      typeof details?.teamId !== 'string'
    )
      return;
    url.searchParams.set('tenantId', details.tenantId);
    url.searchParams.set('groupId', details.teamId);
    url.searchParams.set('parentMessageId', slackTs);
  }
  return url.href;
}
