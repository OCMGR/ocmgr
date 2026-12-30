import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearch } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';
import { api, type Destinations, unwrap } from '../../api/client.js';
import { changeDestination, useDestination } from '../../api/destinations.js';
import { transientReadFailure } from '../../api/edit.js';
import { useEventSubscriptions } from '../../api/event-subscriptions.js';
import { useDestinations } from '../../api/queries.js';
import claudeLogo from '../../assets/agents/claude.svg';
import { counted } from '../../lib/counted.js';
import { docsUrl } from '../../lib/docs.js';
import { dayMonthYear } from '../../lib/language.js';
import { ErrorLine } from '../../ui/FormMessage.js';
import { LoadError } from '../../ui/LoadError.js';
import { Control } from '../../ui/primitives.js';
import { SettingsLeaveGuard } from '../../ui/SettingsLeaveGuard.js';
import { ResultDot } from '../../ui/StatusDot.js';
import { DestinationForm } from '../DestinationForm.js';
import { AgentRuleHeadings, AgentRuleRow, agentTrigger } from './agent-rule-row.js';
import {
  EventSubscriptions,
  subscriptionFilters,
  useEventFilterLabels,
} from './event-subscriptions.js';
import { message } from './shared.js';

type Routine = Destinations['destinations'][number];

/** Rules describe the reaction. Outbox shows delivery history. */
export function AgentRules({
  owner,
  header,
}: {
  owner: boolean;
  header: (action: ReactNode) => ReactNode;
}) {
  const destinations = useDestinations();
  const search = useSearch({ from: '/settings' });
  const subscriptions = useEventSubscriptions();
  const routines = destinations.data?.destinations.filter((d) => d.type === 'claude_routine') ?? [];
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const cache = useQueryClient();
  const triggers = useQuery({
    queryKey: ['event-triggers'],
    enabled: routines.some((routine) => routine.topics.length > 0),
    queryFn: async () => unwrap(await api.GET('/v1/events/subscriptions/triggers', {})),
  });
  const labels = useEventFilterLabels(routines.flatMap((d) => Object.values(d.filters ?? {})));
  const saved = () => {
    setEditing(null);
    void cache.invalidateQueries({ queryKey: ['destinations'] });
    void cache.invalidateQueries({ queryKey: ['destination'] });
  };
  // Keep the subscription filter and its reset link even after the last result disappears.
  const filtered = search.agent || search.grant || search.subscription || search.subscriber;
  const empty =
    !filtered &&
    destinations.isSuccess &&
    subscriptions.isSuccess &&
    routines.length === 0 &&
    subscriptions.data.subscriptions.length === 0;
  const activeCount =
    destinations.isSuccess && subscriptions.isSuccess
      ? routines.filter((d) => d.disabledAt === null).length +
        subscriptions.data.subscriptions.filter((s) => s.active).length
      : undefined;
  return (
    <section aria-label="Agent rules" className="plumbing-settings-page flex flex-col gap-6">
      {header(
        owner && (
          <Control
            variant="accent"
            className="shrink-0 max-md:rounded-full"
            disabled={editing !== null}
            onClick={() => setEditing('new')}
          >
            Add Claude routine
          </Control>
        ),
      )}
      <div className="flex min-h-10 flex-wrap items-center justify-between gap-3 text-cell">
        {activeCount === undefined ? (
          <span className="text-muted">—</span>
        ) : (
          <ResultDot tone={activeCount > 0 ? 'healthy' : 'quiet'}>{activeCount} active</ResultDot>
        )}
        <Link to="/settings" search={{ section: 'access' }} className="text-accent-text">
          Manage connections →
        </Link>
      </div>
      {empty && (
        <p className="rounded-sheet border border-rule p-4 text-base text-muted">
          No agent rules yet.{' '}
          {owner ? 'Add a Claude routine, or ask' : 'Ask an owner to add a Claude routine, or ask'}{' '}
          ChatGPT to watch for something, such as when someone joins Champions.
        </p>
      )}
      {destinations.isPending && <p className="text-base text-muted">Loading Claude routines…</p>}
      {destinations.isError && (
        <LoadError what="Claude routines" onRetry={() => void destinations.refetch()} />
      )}
      {owner && editing === 'new' && (
        <DestinationForm type="claude_routine" onClose={() => setEditing(null)} onSaved={saved} />
      )}
      {(search.agent || search.grant) && (
        <p className="text-base text-muted">
          Claude routines are shared across the workspace.{' '}
          <Link
            to="/settings"
            search={{ section: 'routing', routing_view: 'agents' }}
            className="text-accent-text hover:underline"
          >
            Show all
          </Link>
        </p>
      )}
      {!empty && (
        <div className="routing-list rounded-sheet border border-rule">
          <AgentRuleHeadings />
          {!search.agent &&
            !search.grant &&
            routines.map((routine) => (
              <RoutineRule
                key={routine.id}
                routine={routine}
                owner={owner}
                labels={labels}
                triggers={triggers.data?.events ?? []}
                editing={editing === routine.id}
                editorOpen={editing !== null}
                onEdit={() => setEditing(routine.id)}
                onClose={() => setEditing(null)}
                onSaved={saved}
              />
            ))}
          <EventSubscriptions owner={owner} embedded />
        </div>
      )}
      <div className="flex flex-wrap justify-between gap-3 text-fine">
        <span className="text-muted">Add or change subscriptions in your agent.</span>
        <a
          href={docsUrl('agents/mcp-events')}
          target="_blank"
          rel="noreferrer"
          className="text-accent-text"
        >
          Setup guide ↗
        </a>
      </div>
    </section>
  );
}

function RoutineRule({
  routine: d,
  owner,
  labels,
  triggers,
  editing,
  editorOpen,
  onEdit,
  onClose,
  onSaved,
}: {
  routine: Routine;
  owner: boolean;
  labels: Map<string, string>;
  triggers: { name: string; label: string }[];
  editing: boolean;
  editorOpen: boolean;
  onEdit: () => void;
  onClose: () => void;
  onSaved: () => void;
}) {
  const cache = useQueryClient();
  const toggle = useMutation({
    mutationFn: () => changeDestination(d.id, d.disabledAt === null ? 'disable' : 'enable'),
    onSuccess: async () => {
      await Promise.all([
        cache.invalidateQueries({ queryKey: ['destinations'] }),
        cache.invalidateQueries({ queryKey: ['destination', d.id] }),
      ]);
    },
  });
  const instructions = d.config.instructions?.trim().split(/\r?\n/, 1)[0];
  const lastDelivered = d.deliveryStats?.lastDeliveredAt ?? d.lastDeliveredAt;
  // The rolling count in the expanded history includes recovered failures.
  const needsAttention =
    d.disabledAt === null &&
    (!!d.failureReason || d.lastAttemptStatus === 'failed' || (d.recentFailures ?? 0) > 0);
  const filters = Object.entries(d.filters ?? {});
  return (
    <AgentRuleRow
      title={instructions || 'Claude routine'}
      summary={d.topics.length === 0 ? 'On demand only' : d.topics.map(agentTrigger).join(' · ')}
      agent="Claude"
      logo={claudeLogo}
      kind="Workspace routine"
      status={d.disabledAt !== null ? 'Disabled' : needsAttention ? 'Needs attention' : 'Enabled'}
      attention={needsAttention}
      lastDelivered={lastDelivered}
      open={editing}
      locked={editing || toggle.isPending}
    >
      <SettingsLeaveGuard dirty={false} pending={toggle.isPending} />
      <div className="flex flex-col gap-4">
        <h4 className="text-fine text-muted">Triggers</h4>
        {d.topics.length === 0 ? (
          <p className="text-base">On demand only</p>
        ) : (
          <div className="flex flex-col gap-2">
            {d.topics.map((topic) => (
              <div key={topic}>
                <p className="text-base">
                  {topic === '*'
                    ? 'All events'
                    : (triggers.find((t) => t.name === topic)?.label ?? topic.replaceAll('.', ' '))}
                </p>
                {topic !== '*' && (
                  <p className="text-fine text-muted">
                    {subscriptionFilters(d.filters?.[topic] ?? {}, labels)}
                  </p>
                )}
              </div>
            ))}
            {d.topics.includes('*') &&
              filters.map(([topic, args]) => (
                <p key={topic} className="text-fine text-muted">
                  {triggers.find((t) => t.name === topic)?.label ?? topic.replaceAll('.', ' ')}:{' '}
                  {subscriptionFilters(args, labels)}
                </p>
              ))}
          </div>
        )}
        <p className="text-base">
          <span className="mb-2 block text-fine text-muted">Instructions</span>
          <span className="whitespace-pre-wrap">
            {d.config.instructions?.trim() || 'No instructions. Edit the routine to add them.'}
          </span>
        </p>
        <p className="text-fine text-muted">
          Last delivered: {lastDelivered ? dayMonthYear(lastDelivered) : 'none recorded'}
          {' · '}
          {d.deliveryStats
            ? `${counted(d.deliveryStats.counts.failed, 'failure')} in the last ${d.deliveryStats.windowDays} days`
            : counted(d.recentFailures ?? 0, 'recent failure')}
        </p>
        {d.failureReason && <p className="text-fine text-danger">{d.failureReason}</p>}
        <div className="flex flex-wrap items-center gap-3 border-t border-rule pt-4">
          <Link
            to="/outbox"
            search={{ destination: d.id }}
            className="text-base text-accent-text hover:underline"
          >
            Delivery history →
          </Link>
          {owner && (
            <>
              <Control disabled={editorOpen || toggle.isPending} onClick={onEdit}>
                Edit
              </Control>
              <Control disabled={editorOpen || toggle.isPending} onClick={() => toggle.mutate()}>
                {d.disabledAt === null ? 'Disable' : 'Enable'}
              </Control>
            </>
          )}
        </div>
        <ErrorLine>{toggle.isError && message(toggle.error)}</ErrorLine>
        {owner && editing && <RoutineEditor id={d.id} onClose={onClose} onSaved={onSaved} />}
      </div>
    </AgentRuleRow>
  );
}

/** Load the full current settings exactly as Destinations does before editing. */
function RoutineEditor({
  id,
  onClose,
  onSaved,
}: {
  id: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const destination = useDestination(id);
  if (destination.isError && (!destination.data || !transientReadFailure(destination.error)))
    return (
      <div className="flex flex-wrap items-center gap-2">
        <LoadError what="this routine" onRetry={() => void destination.refetch()} />
        <Control variant="ghost" onClick={onClose}>
          Cancel
        </Control>
      </div>
    );
  if (!destination.data)
    return (
      <p role="status" className="text-base text-muted">
        Loading routine editor…
      </p>
    );
  return <DestinationForm existing={destination.data} onClose={onClose} onSaved={onSaved} />;
}
