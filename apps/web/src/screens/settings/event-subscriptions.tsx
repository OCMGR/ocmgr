import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useSearch } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { api, type Json200, unwrap } from '../../api/client.js';
import {
  subscriptionAgent,
  subscriptionConnector,
  useEventSubscriptions,
  useSubscriptionKeyName,
} from '../../api/event-subscriptions.js';
import { useDestinations } from '../../api/queries/events.js';
import { useAllTags } from '../../api/queries/tags.js';
import { useSegments } from '../../api/segments.js';
import { useConnectors } from '../../api/session.js';
import claudeLogo from '../../assets/agents/claude.svg';
import openaiLogo from '../../assets/agents/openai.svg';
import { eventVerb } from '../../lib/activity-types.js';
import { docsUrl } from '../../lib/docs.js';
import { dayMonthYear, sourceName } from '../../lib/language.js';
import { Confirm } from '../../ui/Confirm.js';
import { Disclosure } from '../../ui/Disclosure.js';
import { FactList, FactRow } from '../../ui/Facts.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { LoadError } from '../../ui/LoadError.js';
import { Control, cx } from '../../ui/primitives.js';
import { Reporting } from '../ProtectedActions.js';
import { AgentRuleHeadings, AgentRuleRow, agentTrigger } from './agent-rule-row.js';
import { domainOf } from './connectors.js';

const date = (value: string | null) => (value ? dayMonthYear(value) : 'none recorded');

export function subscriptionFilters(
  args: Record<string, string | boolean>,
  labels: Map<string, string>,
) {
  const label = (value: string | boolean) => labels.get(String(value)) ?? String(value);
  return (
    Object.entries(args)
      .flatMap(([key, value]) => {
        switch (key) {
          case 'purpose':
            return [];
          case 'source':
            return [`Source: ${sourceName(String(value))}`];
          case 'activity_type':
            return [`Activity: ${eventVerb(String(value))}`];
          case 'segment_id':
            return [`Segment: ${label(value)}`];
          case 'organisation_set_id':
            return [`Organization set: ${label(value)}`];
          case 'tag_id':
          case 'tag':
            return [`Tag: ${label(value)}`];
          case 'skip_self':
            return [value ? 'Skip the agent’s own changes' : 'Include the agent’s own changes'];
          case 'once_per_member':
            return [value ? 'Once per member' : 'Every matching event'];
          default:
            return [`${key.replaceAll('_', ' ')}: ${value}`];
        }
      })
      .join(' · ') || 'All matching events'
  );
}

/** Resolve the same saved filter names for routines and subscriptions. */
export function useEventFilterLabels(filters: Record<string, string | boolean>[]) {
  const segments = useSegments();
  const tags = useAllTags();
  const sets = useQuery({
    queryKey: ['organisation-sets', 'subscription-labels'],
    enabled: filters.some((args) => typeof args.organisation_set_id === 'string'),
    queryFn: async () => {
      const labels: { id: string; name: string }[] = [];
      let cursor: string | null = null;
      do {
        const page: Json200<'list_organisation_sets'> = unwrap(
          await api.GET('/v1/organisation-sets', {
            params: { query: { ...(cursor ? { cursor } : {}) } },
          }),
        );
        labels.push(...page.sets);
        cursor = page.nextCursor;
      } while (cursor);
      return labels;
    },
  });
  return new Map(
    [...(segments.data?.segments ?? []), ...(tags.data ?? []), ...(sets.data ?? [])].map((row) => [
      row.id,
      row.name,
    ]),
  );
}

/** The same read-only subscription and cancellation boundary on both delivery screens. */
export function EventSubscriptions({
  owner,
  view = 'routing',
  embedded = false,
}: {
  owner: boolean;
  view?: 'routing' | 'destinations';
  embedded?: boolean;
}) {
  const cache = useQueryClient();
  const search = useSearch({ strict: false });
  const hash = useLocation({ select: (location) => location.hash });
  const subscriptions = useEventSubscriptions();
  const destinations = useDestinations();
  const section = useRef<HTMLElement>(null);
  // A link here arrives before the lists above have loaded, so the browser cannot scroll to it.
  const linked = view === 'destinations' && hash === 'agent-subscriptions';
  const settled = !subscriptions.isPending && !destinations.isPending;
  useEffect(() => {
    if (linked && settled) section.current?.scrollIntoView?.({ block: 'start' });
  }, [linked, settled]);
  const connectors = useConnectors();
  const [cancelling, setCancelling] = useState<string | null>(null);
  const labels = useEventFilterLabels(
    subscriptions.data?.subscriptions.map((row) => row.arguments) ?? [],
  );
  const cancel = useMutation({
    mutationFn: async (id: string) =>
      unwrap(await api.DELETE('/v1/events/subscriptions/{id}', { params: { path: { id } } })),
    onSuccess: async () => {
      await cache.invalidateQueries({ queryKey: ['event-subscriptions'] });
      setCancelling(null);
    },
  });
  const filtered = search.agent || search.subscription || search.subscriber || search.grant;
  const rows = subscriptions.data?.subscriptions.filter((row) => {
    const connector = subscriptionConnector(row, connectors.data?.connectors ?? []);
    return (
      (!search.agent ||
        row.clientId === search.agent ||
        row.clientId === `oauth:${search.agent}`) &&
      (!search.grant || row.grantId === search.grant) &&
      (!search.subscriber ||
        row.principal === search.subscriber ||
        (connector && `user:${connector.userId}` === search.subscriber)) &&
      (!search.subscription || row.id === search.subscription)
    );
  });
  const keyNameOf = useSubscriptionKeyName(rows);
  type Row = NonNullable<typeof rows>[number];
  const describe = (subscription: Row) => {
    const connector = subscriptionConnector(subscription, connectors.data?.connectors ?? []);
    const keyName = keyNameOf(subscription);
    const client = keyName ?? connector?.name ?? subscription.clientId ?? 'Unknown client';
    const failures =
      subscriptions.data?.failedDeliveries.filter((failure) =>
        failure.subscriptionIds.includes(subscription.id),
      ) ?? [];
    return { connector, keyName, client, failures };
  };
  return (
    <section
      ref={section}
      id={view === 'destinations' ? 'agent-subscriptions' : undefined}
      aria-label={embedded || view === 'destinations' ? 'Agent subscriptions' : 'Agent rules'}
      className={embedded ? 'flex flex-col' : 'flex flex-col gap-3 border-t border-rule pt-5'}
    >
      {!embedded && (
        <h3 className="text-section font-semibold">
          {view === 'routing' ? 'Agent rules' : 'Agent subscriptions'}
        </h3>
      )}
      {!embedded && (
        <p className="text-base text-muted">
          Each agent manages its own subscriptions. Ask it to change what it watches.{' '}
          <a
            className="text-accent-text hover:underline"
            href={docsUrl('agents/mcp-events')}
            target="_blank"
            rel="noreferrer"
          >
            How triggers work ↗
          </a>
        </p>
      )}
      {filtered && (
        <Link
          to={view === 'routing' ? '/settings' : '/destinations'}
          search={view === 'routing' ? { section: 'routing', routing_view: 'agents' } : {}}
          className={cx('text-base text-accent-text hover:underline', embedded && 'px-6 py-3')}
        >
          Show all agent subscriptions
        </Link>
      )}
      {subscriptions.isPending && (
        <p className="text-base text-muted">Loading agent subscriptions…</p>
      )}
      {subscriptions.isError && (
        <LoadError
          what="agent subscriptions"
          onRetry={() => void subscriptions.refetch()}
          className={embedded ? 'px-6 py-3' : ''}
        />
      )}
      {rows?.length === 0 && (!embedded || filtered) && (
        <p className="text-base text-muted">
          {filtered
            ? 'No subscriptions match this connection.'
            : 'Ask ChatGPT to watch for something, such as when someone joins Champions.'}
        </p>
      )}
      {!embedded && !!rows?.length && <AgentRuleHeadings />}
      {rows?.map((subscription) => {
        const { connector, keyName, client, failures } = describe(subscription);
        const domain = connector && domainOf(connector);
        const label = subscriptionAgent(subscription, connector, keyName);
        const logo =
          domain === 'claude.ai' ? claudeLogo : domain === 'chatgpt.com' ? openaiLogo : undefined;
        return (
          <AgentRuleRow
            key={subscription.id}
            title={subscription.purpose || agentTrigger(subscription.eventName)}
            summary={`${agentTrigger(subscription.eventName)} · ${subscriptionFilters(subscription.arguments, labels)}`}
            agent={label}
            logo={logo}
            kind="Agent-managed subscription"
            status={
              subscription.active
                ? failures.length
                  ? 'Needs attention'
                  : 'Active'
                : 'Expired or access ended'
            }
            attention={failures.length > 0}
            lastDelivered={subscription.lastDeliveryAt}
            open={search.subscription === subscription.id}
          >
            <div className="grid gap-6 min-[1280px]:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
              <div className="min-w-0 space-y-3">
                {owner && subscription.active && (
                  <Reporting
                    id={subscription.id}
                    linked={
                      hash === 'workflow-reporting' && search.subscription === subscription.id
                    }
                  />
                )}
                <div className="text-fine text-muted">Purpose</div>
                <p className="whitespace-pre-wrap break-words">
                  {subscription.purpose || 'No description provided.'}
                </p>
                <p className="text-fine text-muted">
                  Managed by {label}. Ask it to change this subscription.
                </p>
                <p className="text-fine text-muted">
                  {subscription.eventsLast7Days} trigger events in the workspace in the last 7 days
                  {subscription.highVolume ? ' · High volume' : ''}
                </p>
                {failures.length > 0 && (
                  <p>
                    {failures.length} publishing {failures.length === 1 ? 'failure' : 'failures'} ·{' '}
                    {(() => {
                      const attempts = failures.reduce((sum, failure) => sum + failure.attempts, 0);
                      return `${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}`;
                    })()}
                  </p>
                )}
              </div>
              <FactList className="content-start">
                <FactRow label="Connected by">
                  {keyName ?? connector?.email ?? subscription.principal ?? 'Your connection'}
                </FactRow>
                <FactRow label="Client">
                  {domain
                    ? `${domain} · Verified domain`
                    : connector
                      ? `${connector.name} · Self-registered name`
                      : client}
                </FactRow>
                <FactRow label="Created">{date(subscription.createdAt)}</FactRow>
                <FactRow label="Expires">{date(subscription.expiresAt)}</FactRow>
              </FactList>
            </div>
            <Disclosure title="Trigger details">
              <div className="flex flex-col gap-2">
                <p>{subscription.triggerLabel ?? subscription.eventName}</p>
                <p className="text-fine text-muted">
                  {subscriptionFilters(subscription.arguments, labels)}
                </p>
              </div>
            </Disclosure>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-rule pt-4">
              <Link
                to="/outbox"
                search={{ destination: subscription.id }}
                className="text-accent-text"
              >
                Delivery history →
              </Link>
              {owner && (
                <Control disabled={cancel.isPending} onClick={() => setCancelling(subscription.id)}>
                  Cancel subscription
                </Control>
              )}
            </div>
          </AgentRuleRow>
        );
      })}
      {cancelling && (
        <Confirm
          title="Cancel subscription?"
          action="Cancel subscription"
          busy={cancel.isPending}
          onClose={() => setCancelling(null)}
          onConfirm={() => cancel.mutate(cancelling)}
        >
          This agent will stop receiving events for this subscription. Ask the agent to subscribe
          again if needed.
        </Confirm>
      )}
      <ErrorLine className={embedded ? 'px-6 py-3' : ''}>
        {cancel.isError && 'Could not cancel the subscription. Try again.'}
      </ErrorLine>
    </section>
  );
}
