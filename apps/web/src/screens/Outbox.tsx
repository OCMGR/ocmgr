import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Navigate, useSearch } from '@tanstack/react-router';
import { type ReactNode, useState } from 'react';

import { api, type Json200, unwrap } from '../api/client.js';
import { retryDelivery, useEventTopics } from '../api/destinations.js';
import { subscriptionConnector, useEventSubscriptions } from '../api/event-subscriptions.js';
import { useDeliveryEvents } from '../api/queries/delivery-screen.js';
import { useDestinations, useSinks } from '../api/queries.js';
import type { operations } from '../api/schema.js';
import { activeWorkspace, useConnectors, useSession } from '../api/session.js';
import claudeLogo from '../assets/agents/claude.svg';
import openaiLogo from '../assets/agents/openai.svg';
import { routineLabel, routinePage } from '../lib/claude-routine.js';
import { useCopyText } from '../lib/clipboard.js';
import { agentSessionHref, webHref, zapHistory } from '../lib/href.js';
import { Confirm } from '../ui/Confirm.js';
import { Overlay } from '../ui/Overlay.js';
import {
  Control,
  CrossIcon,
  cx,
  DestinationsIcon,
  FilterIcon,
  SearchIcon,
} from '../ui/primitives.js';
import { PageHeader, usePhone } from '../ui/Shell.js';
import { SourceIcon } from '../ui/SourceIcon.js';

import { useWorkflowRun, wording } from './Attention.js';
import { OutboxEmpty } from './empty-states.js';
import {
  attemptOutcome,
  destinationEnabled,
  EVENT_STATUS,
  eventSummary,
  SkippedDeliveries,
  sinkAcceptsRetry,
} from './OutboxHistory.js';
import { sinkDestination, sinkSourceKind, vendorOf } from './Sinks.js';
import './attention.css';
import './outbox.css';

type Delivery = Json200<'list_outbox_deliveries'>['deliveries'][number];
type Query = NonNullable<operations['list_outbox_deliveries']['parameters']['query']>;
type Target = {
  name: string;
  purpose?: string | null | undefined;
  /** Where the destination lives in its own app. */
  page?: { href: string; label: string } | undefined;
  /** What to call a link to the exact run, for an app whose runs carry one. */
  runLabel?: string | undefined;
  icon: ReactNode;
};
const labels: Record<Delivery['status'], string> = {
  received: 'Received',
  saved: 'Saved',
  held: 'On hold',
  waiting: 'Waiting',
  skipped: 'Skipped',
  failed: 'Needs attention',
  rejected: 'Rejected',
  uncertain: 'Check outcome',
};
const topics: Record<string, string> = {
  'member.created': 'New member',
  'member.updated': 'Member updated',
  'activity.created': 'Activity recorded',
  'organisation.created': 'New organization',
  'organisation.updated': 'Organization updated',
  'segment.member_entered': 'Joined a segment',
  'segment.member_left': 'Left a segment',
  'sink.member.upsert': 'Contact updated',
  'sink.organisation.upsert': 'Organization updated',
  'sink.activity.upsert': 'Activity recorded',
};
function eventName(topic: string | null) {
  if (!topic) return 'Direct send';
  const words = topic
    .replace(/^sink\./, '')
    .replaceAll(/[._]/g, ' ')
    .replace('organisation', 'organization');
  return topics[topic] ?? words.charAt(0).toUpperCase() + words.slice(1);
}
function time(iso: string, seconds = true) {
  return new Date(iso).toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    ...(seconds ? { second: '2-digit' } : {}),
  });
}
const date = (iso: string) =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const stamp = (iso: string) => `${date(iso)} ${time(iso)}`;

function isPending(row: Delivery | undefined | null) {
  return (
    !!row &&
    (row.status === 'waiting' || ['running', 'waiting', 'no_update'].includes(row.workflow ?? ''))
  );
}

function Outcome({ d }: { d: Delivery }) {
  if (d.result && d.workflow) {
    const display =
      d.result === 'check_outcome'
        ? 'Check outcome'
        : d.result === 'blocked'
          ? 'Blocked'
          : d.result === 'workflow_failed'
            ? 'Workflow failed'
            : d.result === 'needs_input'
              ? 'Needs input'
              : d.result === d.status
                ? labels[d.status]
                : wording(d.result);
    const color = ['check_outcome', 'blocked', 'workflow_failed'].includes(d.result)
      ? 'failed'
      : d.result === 'needs_input'
        ? 'held'
        : d.result === d.status
          ? d.status
          : d.result === 'completed'
            ? 'received'
            : 'waiting';
    return (
      <span className="ob-result" data-result={color}>
        {display}
        <span className="sr-only"> · Receipt {labels[d.status]}</span>
      </span>
    );
  }
  if (!['failed', 'rejected', 'uncertain', 'held'].includes(d.status)) {
    if (d.issueKind === 'issue' || d.workflow === 'failed')
      return (
        <span className="ob-result" data-result="failed">
          Workflow failed
        </span>
      );
    if (d.issueKind === 'request')
      return (
        <span className="ob-result" data-result="held">
          Needs input
        </span>
      );
    if (d.workflow)
      return (
        <span
          className="ob-result"
          data-result={d.workflow === 'completed' ? 'received' : 'waiting'}
        >
          {wording(d.workflow)}
        </span>
      );
  }
  return <Result status={d.status} />;
}
function Result({ status }: { status: Delivery['status'] }) {
  return (
    <span className="ob-result" data-result={status}>
      {labels[status]}
    </span>
  );
}

function usePages() {
  const [pages, setPages] = useState<string[]>([]);
  return {
    cursor: pages.at(-1),
    reset: () => setPages([]),
    controls: (next?: string) => (
      <footer className="ob-footer">
        <span>{Intl.DateTimeFormat().resolvedOptions().timeZone.replaceAll('_', ' ')}</span>
        {pages.length > 0 && (
          <button type="button" onClick={() => setPages(pages.slice(0, -1))}>
            ‹ Newer
          </button>
        )}
        {next && (
          <button type="button" onClick={() => setPages([...pages, next])}>
            Older deliveries ›
          </button>
        )}
      </footer>
    ),
  };
}
export function Outbox() {
  const search = useSearch({ from: '/outbox' });
  const phone = usePhone();
  const owner = activeWorkspace(useSession().data)?.role === 'owner';
  const [filters, setFilters] = useState(false);
  const outcomes = search.view === 'outcomes';
  const outcome = useQuery({
    queryKey: ['community-action', useSession().data?.activeWorkspaceId, search.item],
    enabled: outcomes && !!search.item,
    retry: false,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/community-actions/{id}', {
          params: { path: { id: search.item ?? '' } },
        }),
      ),
  });
  if (outcomes) {
    if (search.item && outcome.isPending)
      return <p className="p-6">Finding the original record…</p>;
    if (outcome.data?.record_type === 'provider_execution')
      return <Navigate replace to="/automations" search={{ item: outcome.data.id }} />;
    if (outcome.data?.record_type === 'member_event')
      return (
        <Navigate replace to="/activity" search={{ view: 'milestones', item: outcome.data.id }} />
      );
    return (
      <div className="work-panel p-6">
        <h2>{search.item ? 'Record unavailable' : 'Community outcomes'}</h2>
        <Link to="/automations">Automation runs →</Link>
        <Link to="/activity" search={{ view: 'milestones' }}>
          Milestones and events →
        </Link>
      </div>
    );
  }
  const history = search.view === 'events';
  const skipped = search.view === 'skipped';

  const back =
    skipped && search.destination ? (
      <Link to="/outbox" search={{ destination: search.destination }}>
        ← Deliveries
      </Link>
    ) : (
      <Link to="/outbox">All deliveries</Link>
    );
  const actions = (
    <>
      {history || skipped ? (
        back
      ) : (
        <Link to="/outbox" search={{ view: 'events' }}>
          Trigger history
        </Link>
      )}
      <Link
        to="/destinations"
        className="pressable rounded-control border border-rule px-2.5 py-1.5"
      >
        Manage destinations
      </Link>
    </>
  );
  return (
    <>
      <PageHeader
        inlinePhoneActions
        phoneSummary={null}
        title={history ? 'Trigger history' : skipped ? 'Skipped deliveries' : 'Outbox'}
        summary={
          history
            ? 'Changes recorded by Datum and the deliveries we can see'
            : 'What Datum sends to your connected apps'
        }
        actions={<div className="flex items-center gap-4 text-cell">{actions}</div>}
        phoneActions={
          history || skipped ? (
            back
          ) : (
            <button
              type="button"
              className="flex h-9 items-center gap-1.5 px-2 text-cell"
              aria-label="Filter deliveries"
              aria-expanded={filters}
              onClick={() => setFilters(!filters)}
            >
              <FilterIcon /> Filter
            </button>
          )
        }
      />
      {owner && !history && !skipped && (
        <Link className="mx-6 my-2 text-cell text-accent" to="/outbox/webhooks">
          Webhook deliveries →
        </Link>
      )}
      {history ? (
        <History />
      ) : skipped && search.destination ? (
        <div className="overflow-auto p-4 md:p-6">
          <SkippedDeliveries sinkId={search.destination} />
        </div>
      ) : (
        <Deliveries
          key={JSON.stringify(search)}
          phone={phone}
          owner={owner}
          filters={filters}
          actions={actions}
        />
      )}
    </>
  );
}
function Deliveries({
  phone,
  owner,
  filters,
  actions,
}: {
  phone: boolean;
  owner: boolean;
  filters: boolean;
  actions: ReactNode;
}) {
  const search = useSearch({ from: '/outbox' });
  const pages = usePages();

  const enabled = useSession().data?.workflows;

  const [comfortable, setComfortable] = useState(false);
  const [more, setMore] = useState(false);
  const [selected, setSelected] = useState<string | undefined>(search.delivery);
  const [days, setDays] = useState(search.delivery ? 31 : search.event ? 14 : 7);
  const [now, setNow] = useState(Date.now);
  const since = new Date(now - days * 86400000).toISOString();
  // Receipt links use the API's full 31-day window. Without an explicit end,
  // even the trip to the server makes that range exceed the allowed maximum.
  const range = { since, ...(days === 31 ? { until: new Date(now).toISOString() } : {}) };
  const [query, setQuery] = useState<Query>(() => ({
    ...(search.destination ? { destinationId: search.destination } : {}),
    ...(search.delivery ? { id: search.delivery } : {}),
    ...(search.event ? { eventId: search.event } : {}),
  }));
  const [find, setFind] = useState(search.event ?? '');
  function filter(change: { [K in keyof Query]?: Query[K] | undefined }) {
    setQuery(
      Object.fromEntries(
        Object.entries({ ...query, ...change }).filter(([, v]) => v !== undefined),
      ),
    );
    pages.reset();
    setSelected(undefined);
  }
  const destinations = useDestinations();
  const subscriptions = useEventSubscriptions();
  const connectors = useConnectors();
  const sinks = useSinks(true);
  const catalogue = useEventTopics();
  const targets = new Map<string, Target>();
  const logo = (src: string) => (
    <img alt="" src={src} width={15} height={15} className="shrink-0 dark:invert" />
  );
  for (const s of sinks.data?.sinks ?? [])
    targets.set(s.id, {
      name: vendorOf(s.mapping),
      purpose: s.name,
      icon: <SourceIcon decorative kind={sinkSourceKind(s.mapping)} size={15} />,
    });
  for (const d of destinations.data?.destinations ?? [])
    targets.set(
      d.id,
      d.type === 'claude_routine'
        ? {
            name: 'Claude',
            purpose: routineLabel(d),
            page: routinePage(d),
            icon: logo(claudeLogo),
          }
        : d.type === 'chatgpt_workspace_agent'
          ? { name: 'ChatGPT', purpose: d.config.workflow, icon: logo(openaiLogo) }
          : d.type === 'n8n' || d.type === 'zapier'
            ? {
                name: d.type === 'n8n' ? 'n8n' : 'Zapier',
                purpose: d.config.workflow,
                // Zapier publishes no address for a single run, so its history is the closest page.
                // An n8n execution opens at the address an admin gave the destination, the
                // same link as "Open original run". A reporting run cannot change that address.
                ...(d.type === 'n8n'
                  ? { runLabel: 'Open this execution in n8n ↗' }
                  : { page: { href: zapHistory, label: 'Open Zap history in Zapier ↗' } }),
                icon: <DestinationsIcon />,
              }
            : { name: d.target ?? d.type, icon: <DestinationsIcon /> },
    );
  for (const s of subscriptions.data?.subscriptions ?? []) {
    const name =
      subscriptionConnector(s, connectors.data?.connectors ?? [])?.name ??
      (/chatgpt|openai/i.test(s.clientId ?? '')
        ? 'ChatGPT'
        : /claude/i.test(s.clientId ?? '')
          ? 'Claude'
          : (s.clientId ?? 'Agent'));
    targets.set(s.id, {
      name,
      purpose: s.purpose || s.triggerLabel,
      icon: /chatgpt|openai/i.test(name) ? (
        logo(openaiLogo)
      ) : /claude/i.test(name) ? (
        logo(claudeLogo)
      ) : (
        <DestinationsIcon />
      ),
    });
  }
  const target = (row: Delivery): Target =>
    targets.get(row.destinationId) ?? { name: row.destinationId, icon: <DestinationsIcon /> };
  const params = {
    ...query,
    ...range,
    limit: 50,
    ...(pages.cursor ? { cursor: pages.cursor } : {}),
  };
  const list = useQuery({
    queryKey: ['outbox', params],
    refetchOnWindowFocus: !selected,
    refetchOnReconnect: !selected,
    refetchInterval: ({ state }) =>
      pages.cursor || state.data?.deliveries.some((row) => row.id === selected) ? false : 60000,
    retry: false,
    queryFn: async () => unwrap(await api.GET('/v1/events/outbox', { params: { query: params } })),
  });
  // Pin the list while reading. A new delivery or a change to the active
  // filter (e.g. a request being answered) must not evict an open receipt.
  const original = list.data?.deliveries.find((d) => d.id === selected);
  const receipt = useQuery({
    queryKey: ['outbox', 'receipt', selected, since],
    enabled: isPending(original),
    retry: false,
    gcTime: 0,
    queryFn: async () => {
      if (!selected) return null;
      const page = unwrap(
        await api.GET('/v1/events/outbox', {
          params: { query: { id: selected, ...range, limit: 1 } },
        }),
      );
      return page.deliveries.find((d) => d.id === selected) ?? null;
    },
    refetchInterval: ({ state }) =>
      isPending(state.data === undefined ? original : state.data) ? 10000 : false,
  });
  const active = original && receipt.data !== undefined ? receipt.data : original;
  const rows = (list.data?.deliveries ?? []).map((d) =>
    active && d.id === active.id ? active : d,
  );
  function closeReceipt() {
    setSelected(undefined);
    if (receipt.data !== undefined) void list.refetch();
  }
  const attention = query.attention === 'delivery';
  const through = list.data?.remoteThrough;
  const lagging =
    (destinations.data?.configured ||
      !!subscriptions.data?.subscriptions.length ||
      destinations.isError ||
      subscriptions.isError) &&
    (!through || Date.now() - Date.parse(through) > 180000);
  const allTopics = new Set([
    ...Object.keys(topics),
    ...(catalogue.data?.topics.map((t) => t.topic) ?? []),
    ...rows.flatMap((d) => (d.topic ? [d.topic] : [])),
    ...(query.topic ? [query.topic] : []),
  ]);
  const sink = sinks.data?.sinks.find((s) => s.id === query.destinationId);

  const destination = destinations.data?.destinations.find((d) => d.id === query.destinationId);
  const detail = active && (
    <Receipt
      key={active.id}
      row={active}
      target={target(active)}
      canRetry={
        owner &&
        (active.status === 'failed' ||
          (active.channel === 'routine' && active.status === 'uncertain')) &&
        (active.channel === 'sink'
          ? sinkAcceptsRetry(
              sinks.data?.sinks.find((s) => s.id === active.destinationId),
              active.topic?.split('.').at(-1),
            )
          : (active.channel === 'destination' || active.channel === 'routine') &&
            destinationEnabled(
              destinations.data?.destinations.find((d) => d.id === active.destinationId),
            ) &&
            !(active.channel === 'routine' && /^(member|organisation)_/.test(active.eventId)))
      }
      close={closeReceipt}
    />
  );
  const controls = (
    <>
      <form
        className="ob-find"
        onSubmit={(e) => {
          e.preventDefault();
          filter({ eventId: find.trim() || undefined });
        }}
      >
        <SearchIcon />
        <input
          type="search"
          aria-label="Find by event ID"
          placeholder="Find by event ID"
          value={find}
          onChange={(e) => {
            setFind(e.target.value);
            if (!e.target.value) filter({ eventId: undefined });
          }}
        />
      </form>
      <select
        aria-label="Destination"
        value={query.destinationId ?? ''}
        onChange={(e) => filter({ destinationId: e.target.value || undefined })}
      >
        <option value="">Destination</option>
        {query.destinationId && !targets.has(query.destinationId) && (
          <option>{query.destinationId}</option>
        )}
        {[...targets].map(([key, t]) => (
          <option key={key} value={key}>
            {t.name}
            {t.purpose ? ` · ${t.purpose}` : ''}
          </option>
        ))}
      </select>
      <select
        aria-label="Event"
        value={query.topic ?? ''}
        onChange={(e) => filter({ topic: e.target.value || undefined })}
      >
        <option value="">Event</option>
        {[...allTopics].map((t) => (
          <option value={t} key={t}>
            {eventName(t)}
          </option>
        ))}
      </select>
    </>
  );
  // A removed destination can still have receipts in the time picker's
  // second week. Check for one only if the default view looks unused.
  const checkHistory =
    !lagging &&
    !Object.keys(query).length &&
    !find &&
    days === 7 &&
    !pages.cursor &&
    list.isSuccess &&
    !rows.length &&
    !list.data.nextCursor &&
    destinations.isSuccess &&
    !destinations.data.destinations.length &&
    sinks.isSuccess &&
    !sinks.data.sinks.length &&
    subscriptions.isSuccess &&
    !subscriptions.data.subscriptions.length;
  const olderParams = {
    since: new Date(now - 14 * 86400000).toISOString(),
    until: since,
    limit: 1,
  };
  const older = useQuery({
    queryKey: ['outbox', olderParams],
    enabled: checkHistory,
    retry: false,
    queryFn: async ({ signal }) =>
      unwrap(await api.GET('/v1/events/outbox', { signal, params: { query: olderParams } })),
  });
  if (
    checkHistory &&
    !(phone ? filters : more) &&
    older.isSuccess &&
    !older.data.deliveries.length &&
    !older.data.nextCursor &&
    // Keep focus in a confirmed empty view during the minute poll.
    (list.fetchStatus === 'idle' || list.isFetchedAfterMount) &&
    [destinations, sinks, subscriptions, older].every((q) => q.fetchStatus === 'idle')
  )
    return (
      <div className="grow overflow-y-auto">
        <OutboxEmpty owner={owner} />
      </div>
    );
  return (
    <div className="ob">
      <div className="ob-tools" data-expanded={more}>
        <div className="ob-tabs">
          <button
            type="button"
            aria-pressed={!attention}
            onClick={() => filter({ status: undefined, attention: undefined, workflow: undefined })}
          >
            All deliveries
          </button>
          <button
            type="button"
            aria-pressed={attention}
            onClick={() =>
              filter({ attention: 'delivery', status: undefined, workflow: undefined })
            }
          >
            Delivery problems
          </button>
        </div>
        {enabled && (
          <select
            aria-label="Workflow"
            value={query.workflow ?? ''}
            onChange={(e) =>
              filter({ workflow: (e.target.value || undefined) as Query['workflow'] })
            }
          >
            <option value="">Workflow</option>
            {['running', 'waiting', 'failed', 'completed', 'skipped', 'no_update'].map((s) => (
              <option value={s} key={s}>
                {wording(s)}
              </option>
            ))}
          </select>
        )}
        {enabled && (
          <select
            aria-label="Reason for attention"
            value={query.attention ?? ''}
            onChange={(e) =>
              filter({ attention: (e.target.value || undefined) as Query['attention'] })
            }
          >
            <option value="">All results</option>
            <option value="any">Needs attention</option>
            <option value="delivery">Delivery issue</option>
            <option value="workflow">Workflow issue</option>
            <option value="input">Needs input</option>
          </select>
        )}
        <select
          aria-label="Time range"
          value={days}
          onChange={(e) => {
            setDays(Number(e.target.value));
            filter({});
          }}
        >
          {(days === 31 ? [1, 7, 14, 31] : [1, 7, 14]).map((d) => (
            <option key={d} value={d}>
              {d === 1 ? '24 hours' : `${d} days`}
            </option>
          ))}
        </select>
        {!phone && (
          <>
            {controls}
            <button
              type="button"
              className="ob-btn"
              aria-expanded={more}
              onClick={() => setMore(!more)}
            >
              <FilterIcon />
              Filter
              {query.channel ||
              query.destinationId ||
              query.eventId ||
              query.topic ||
              query.attention ||
              query.workflow ||
              (query.status && !attention)
                ? ' •'
                : ''}
            </button>
            <select
              aria-label="Row spacing"
              value={comfortable ? 'Comfortable' : 'Compact'}
              onChange={(e) => setComfortable(e.target.value === 'Comfortable')}
            >
              <option>Compact</option>
              <option>Comfortable</option>
            </select>
          </>
        )}
        <button
          type="button"
          className="ob-refresh"
          aria-label="Refresh deliveries"
          onClick={() => {
            if (active) {
              void receipt.refetch();
              return;
            }
            setNow(Date.now());
            filter({});
          }}
        >
          ↻
        </button>
      </div>
      {(phone ? filters : more) && (
        <div className="ob-tools ob-more">
          {phone && controls}
          <select
            aria-label="Channel"
            value={query.channel ?? ''}
            onChange={(e) => filter({ channel: (e.target.value as Query['channel']) || undefined })}
          >
            <option value="">All channels</option>
            <option value="agent">Agents</option>
            <option value="routine">Automation destinations</option>
            <option value="destination">Webhooks and queues</option>
            <option value="sink">Record syncs</option>
            <option value="hold">Paused destinations</option>
          </select>
          <select
            aria-label="Result"
            value={query.status ?? ''}
            onChange={(e) => filter({ status: (e.target.value as Query['status']) || undefined })}
          >
            <option value="">All results</option>
            {!enabled && <option value="attention">Needs attention</option>}
            {Object.entries(labels).map(([key, v]) => (
              <option key={key} value={key}>
                {key === 'failed' ? 'Failed' : v}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => {
              setFind('');
              setQuery({});
              pages.reset();
              setSelected(undefined);
              setDays(7);
            }}
          >
            Clear filters
          </button>
          {phone && actions}
        </div>
      )}
      {query.destinationId && (
        <div className="flex items-center justify-between gap-3 px-4 py-2 text-cell">
          <div className="flex items-center gap-2 min-w-0">
            <span className="min-w-0 truncate">
              {sink?.name ??
                targets.get(query.destinationId)?.purpose ??
                destination?.target ??
                targets.get(query.destinationId)?.name ??
                query.destinationId}
            </span>
            <button
              type="button"
              aria-label="Clear destination filter"
              className="shrink-0 text-muted hover:text-ink"
              onClick={() => filter({ destinationId: undefined })}
            >
              <CrossIcon />
            </button>
          </div>
          {sink && (
            <Link
              className="shrink-0 text-accent-text hover:underline"
              to="/outbox"
              search={{ destination: query.destinationId, view: 'skipped' }}
            >
              Skipped deliveries →
            </Link>
          )}
        </div>
      )}
      {lagging && (
        <p role="status" className="px-5 pb-2 text-fine text-muted">
          {through
            ? `Remote history is up to date through ${stamp(through)}.`
            : 'Remote delivery history has not finished syncing.'}{' '}
          Some receipts may be missing.
        </p>
      )}
      <div className={cx('ob-main', active && 'ob-split')}>
        <section
          className={cx('ob-list', enabled && 'ob-tracked', comfortable && 'ob-roomy')}
          aria-label="Deliveries"
        >
          <div className="ob-scroll" key={JSON.stringify(params)}>
            {!phone && (
              <div className="ob-grid ob-head">
                <span>Time ↓</span>
                <span>Result</span>
                <span>Event</span>
                <span>Subject</span>
                <span>Destination</span>
                <span className="ob-count">{enabled ? 'Workflow' : 'Attempts'}</span>
              </div>
            )}
            {list.isError ? (
              <div className="p-5">
                Couldn’t load deliveries.{' '}
                <Control onClick={() => void list.refetch()}>Try again</Control>
              </div>
            ) : list.isPending ? (
              <p className="p-5" role="status">
                Loading deliveries…
              </p>
            ) : !rows.length ? (
              <p className="p-5">
                No deliveries in this view. Try another time range or clear the filters.
              </p>
            ) : (
              rows.map((d, i) => {
                const t = target(d);
                const app = (
                  <span className="ob-app">
                    {t.icon}
                    <span>{t.name}</span>
                    {t.purpose && <span className="ob-purpose">· {t.purpose}</span>}
                  </span>
                );
                const event = <strong>{eventName(d.topic)}</strong>;
                const subject = <span className="text-muted">{d.subject ?? '—'}</span>;
                return (
                  <div key={d.id}>
                    {phone &&
                      date(rows[i - 1]?.createdAt ?? new Date(0).toISOString()) !==
                        date(d.createdAt) && <div className="ob-day">{date(d.createdAt)}</div>}
                    <button
                      type="button"
                      className="ob-grid ob-row"
                      aria-pressed={selected === d.id}
                      onClick={() => (d.id === selected ? closeReceipt() : setSelected(d.id))}
                    >
                      {phone ? (
                        <>
                          {app}
                          <span className="text-muted">{time(d.createdAt, false)}</span>
                          {event}
                          <Outcome d={d} />
                          {subject}
                        </>
                      ) : (
                        <>
                          <span className="ob-time">{stamp(d.createdAt)}</span>
                          <Outcome d={d} />
                          {event}
                          {subject}
                          {app}
                          <span className="ob-count">
                            {enabled
                              ? d.workflow
                                ? wording(d.workflow)
                                : '—'
                              : (d.attempts ?? '—')}
                          </span>
                          <span aria-hidden="true">›</span>
                        </>
                      )}
                    </button>
                  </div>
                );
              })
            )}
          </div>
          {pages.controls(list.data?.nextCursor)}
        </section>
        {detail &&
          (phone ? (
            <Overlay title="Delivery receipt" onClose={closeReceipt}>
              {detail}
            </Overlay>
          ) : (
            detail
          ))}
      </div>
    </div>
  );
}

function attemptLabel(a: Parameters<typeof attemptOutcome>[0]) {
  const status = attemptOutcome(a);
  return status === 'success' ? 'Received' : status.charAt(0).toUpperCase() + status.slice(1);
}
function Receipt({
  row,
  target,
  canRetry,
  close,
}: {
  row: Delivery;
  target: Target;
  canRetry: boolean;
  close: () => void;
}) {
  const cache = useQueryClient();
  const copy = useCopyText();
  const [confirm, setConfirm] = useState(false);
  const [open, setOpen] = useState(false);
  const attempts = useQuery({
    queryKey: ['outbox-attempts', row.destinationId, row.transportId],
    enabled: open && !!row.transportId,
    retry: false,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/events/attempts', {
          params: {
            query: { destinationId: row.destinationId, eventId: row.transportId ?? row.eventId },
          },
        }),
      ),
  });
  const retry = useMutation({
    mutationFn: async () => {
      if (row.channel === 'sink')
        unwrap(
          await api.POST('/v1/sink-deliveries/{id}/retry', {
            params: { path: { id: row.id } },
            body: {},
          }),
        );
      else await retryDelivery(row.transportId ?? row.eventId, row.destinationId);
    },
    onSuccess: () => {
      setConfirm(false);
      void cache.invalidateQueries({ queryKey: ['outbox'] });
    },
    onError: () => setConfirm(false),
  });
  const session = agentSessionHref(row.sessionUrl);
  const run = useWorkflowRun(target.runLabel && row.runId ? row.runId : null);
  const execution = webHref(run.data?.link);
  const received = row.status === 'received';
  const note = received
    ? row.runId
      ? 'The destination received this event. Open the linked automation for the reported result.'
      : row.channel === 'agent'
        ? `${target.name} confirmed receipt. It may group several events into a single task. Datum can’t see whether a task ran or the chat updated.`
        : 'The destination confirmed receipt. Processing can continue there.'
    : row.status === 'saved'
      ? 'The destination confirmed the write.'
      : row.status === 'held'
        ? row.channel === 'sink'
          ? 'Review the destination to see why this sync is on hold.'
          : 'Delivery is paused. Review this destination in Settings.'
        : row.status === 'rejected'
          ? row.code === '410'
            ? 'This subscription is no longer active. Create a new subscription in the app.'
            : 'The receiving app rejected the size of the event.'
          : row.status === 'failed'
            ? row.runId
              ? 'The destination received this event. Open the linked automation for the reported result.'
              : row.channel === 'agent'
                ? 'No receipt was confirmed. Check the agent subscription before requesting a replay.'
                : 'The last attempt failed. Check the connection before trying again.'
            : row.status === 'uncertain'
              ? 'Check the destination before sending again. Datum could not verify delivery.'
              : row.status === 'waiting'
                ? 'Datum is waiting for delivery confirmation.'
                : 'This delivery was skipped.';
  const text = [
    target.name,
    eventName(row.topic),
    labels[row.status],
    row.updatedAt,
    `Event ${row.eventId}`,
    `Destination ${row.destinationId}`,
    row.attemptId && `Attempt ${row.attemptId}`,
    row.code && `Code ${row.code}`,
  ]
    .filter(Boolean)
    .join('\n');
  return (
    <aside className="ob-receipt" aria-label="Receipt">
      <header className="hidden md:flex items-center justify-between">
        <strong>Delivery receipt</strong>
        <button type="button" aria-label="Close receipt" onClick={close}>
          <CrossIcon />
        </button>
      </header>
      <h2 className="flex gap-2 items-center">
        {target.icon}
        {target.name}
      </h2>
      <div className="ob-links">
        {row.issueId && (
          <Link className="text-accent-text" to="/attention" search={{ item: row.issueId }}>
            {row.issueKind === 'issue' ? 'View workflow issue' : 'Review request'} →
          </Link>
        )}
        {row.runId ? (
          <Link className="text-accent-text" to="/automations" search={{ run: row.runId }}>
            View run · {wording(row.workflow ?? 'running')} →
          </Link>
        ) : row.workflow === 'no_update' ? (
          <p>No update from the agent yet. The receipt only confirms delivery.</p>
        ) : null}
        {session ? (
          <a
            className="block w-fit text-accent-text"
            target="_blank"
            rel="noopener noreferrer"
            href={session}
          >
            {session.startsWith('https://chatgpt.com/')
              ? 'Open conversation in ChatGPT ↗'
              : 'Open this session in Claude ↗'}
          </a>
        ) : row.sessionUrl ? (
          <p>Session link unavailable.</p>
        ) : null}
        {target.runLabel && execution ? (
          <a
            className="block w-fit text-accent-text"
            target="_blank"
            rel="noopener noreferrer"
            href={execution}
          >
            {target.runLabel}
          </a>
        ) : target.runLabel && run.data?.link ? (
          <p>{run.data.link}</p>
        ) : null}
        <Result status={row.status} />
      </div>
      <p>{note}</p>
      <dl>
        <dt>Event</dt>
        <dd>{eventName(row.topic)}</dd>
        {row.subject && (
          <>
            <dt>Subject</dt>
            <dd>{row.subject}</dd>
          </>
        )}
        {target.purpose && (
          <>
            <dt>Destination</dt>
            <dd>
              {target.purpose}
              {target.page && (
                <a
                  className="mt-1 block w-fit text-accent-text"
                  target="_blank"
                  rel="noopener noreferrer"
                  href={target.page.href}
                >
                  {target.page.label}
                </a>
              )}
            </dd>
          </>
        )}
        {row.providerReceipt && (
          <>
            <dt>Provider confirmed</dt>
            <dd>
              {
                {
                  crm: 'CRM contact saved',
                  s3: 'Export object stored in S3',
                  postgres: 'One row written in PostgreSQL',
                  snowflake: 'One row written in Snowflake',
                  bigquery: 'One row written in BigQuery',
                  'google-sheets': 'One row written in Google Sheets',
                }[row.providerReceipt]
              }
            </dd>
          </>
        )}
        <dt>First recorded</dt>
        <dd>{stamp(row.createdAt)}</dd>
        <dt>Last update</dt>
        <dd>{stamp(row.updatedAt)}</dd>
        {row.attempts !== null && (
          <>
            <dt>Attempts</dt>
            <dd>{row.attempts}</dd>
          </>
        )}
        {row.nextAttemptAt && (
          <>
            <dt>Next attempt</dt>
            <dd>{stamp(row.nextAttemptAt)}</dd>
          </>
        )}
        {row.code && (
          <>
            <dt>Response code</dt>
            <dd>{row.code}</dd>
          </>
        )}
      </dl>
      <details onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary>Delivery attempts{row.attempts != null ? ` · ${row.attempts}` : ''}</summary>
        {!row.transportId && (
          <p>Only the latest result and available attempt count are retained.</p>
        )}
        {row.transportId && attempts.data && !attempts.data.attempts.length && (
          <p>Attempt details have expired or are still syncing.</p>
        )}
        {row.transportId &&
          (attempts.isError ? (
            <p>Attempt history unavailable.</p>
          ) : attempts.isPending ? (
            <p>Checking attempts…</p>
          ) : (
            attempts.data.attempts.map((a) => (
              <div key={a.id}>
                <p>
                  {a.time ? stamp(a.time) : 'Pending'} · {attemptLabel(a)} {a.code}
                </p>
                {a.reason && <p>{a.reason}</p>}
                {a.memberId && (
                  <p>
                    Sent by hand ·{' '}
                    <Link
                      className="text-accent-text"
                      to="/members/$id"
                      params={{ id: a.memberId }}
                    >
                      View member
                    </Link>
                  </p>
                )}
                {a.organisationId && (
                  <p>
                    Sent by hand ·{' '}
                    <Link
                      className="text-accent-text"
                      to="/organisations/$key"
                      params={{ key: a.organisationId }}
                    >
                      View organization
                    </Link>
                  </p>
                )}
              </div>
            ))
          ))}
      </details>
      <details>
        <summary>Technical details</summary>
        <dl>
          <dt>Event ID</dt>
          <dd>{row.eventId}</dd>
          <dt>Destination ID</dt>
          <dd>{row.destinationId}</dd>
          <dt>Delivery ID</dt>
          <dd>{row.id}</dd>
          {row.attemptId && (
            <>
              <dt>Attempt ID</dt>
              <dd>{row.attemptId}</dd>
            </>
          )}
        </dl>
      </details>
      <div className="flex flex-wrap gap-3 items-center">
        <Control onClick={() => copy(text, 'Could not copy receipt.')}>Copy receipt</Control>
        {canRetry && !retry.isSuccess && (
          <Control onClick={() => setConfirm(true)}>Retry delivery</Control>
        )}
        <Link
          className="text-accent-text"
          to="/destinations"
          search={{
            ...(row.channel === 'agent'
              ? { subscription: row.destinationId }
              : {
                  destination:
                    row.channel === 'sink' ? sinkDestination(row.destinationId) : row.destinationId,
                }),
          }}
        >
          Destination settings
        </Link>
      </div>
      {retry.isError && <p role="alert">{retry.error.message}</p>}
      {retry.isSuccess && <p role="status">Retry requested. Refresh to check for a new receipt.</p>}
      {canRetry && confirm && (
        <Confirm
          title={`Send ${eventName(row.topic)} to ${target.name} again?`}
          action="Retry delivery"
          busy={retry.isPending}
          onClose={() => setConfirm(false)}
          onConfirm={() => retry.mutate()}
        >
          This sends one delivery again. If the first attempt went through, the destination may
          process it twice.
        </Confirm>
      )}
    </aside>
  );
}

function History() {
  const pages = usePages();
  const [topic, setTopic] = useState('');
  const catalogue = useEventTopics();
  const log = useDeliveryEvents({
    deliveries: true,
    limit: 50,
    ...(pages.cursor ? { cursor: pages.cursor } : {}),
    ...(topic
      ? { topic: topic as NonNullable<Parameters<typeof useDeliveryEvents>[0]['topic']> }
      : {}),
  });
  return (
    <section className="ob" aria-label="Trigger history">
      <div className="ob-tools">
        <select
          value={topic}
          aria-label="Filter trigger history"
          onChange={(e) => {
            pages.reset();
            setTopic(e.target.value);
          }}
        >
          <option value="">All events</option>
          {catalogue.data?.topics.map((t) => (
            <option key={t.topic} value={t.topic}>
              {eventName(t.topic)}
            </option>
          ))}
        </select>
        <span className="text-muted">
          Published means ready for delivery. Open an event to check individual receipts.
        </span>
      </div>
      <div className="ob-scroll">
        {log.isError ? (
          <Control onClick={() => void log.refetch()}>Try again</Control>
        ) : log.isPending ? (
          <p className="p-5">Loading events…</p>
        ) : !log.data.events.length ? (
          <p className="p-5">No events recorded yet.</p>
        ) : (
          log.data.events.map((e) => (
            <Link to="/outbox" key={e.id} search={{ event: e.id }} className="ob-event">
              <span className="ob-time">{stamp(e.occurredAt)}</span>
              <strong>{eventName(e.topic)}</strong>
              <span className="truncate">{eventSummary(e.topic, e.payload)}</span>
              <span>
                {e.deliverySummary?.count
                  ? `${e.deliverySummary.count} visible`
                  : e.status === 'published'
                    ? 'No receipt yet'
                    : (EVENT_STATUS[e.status] ?? e.status)}{' '}
                ›
              </span>
            </Link>
          ))
        )}
      </div>
      {pages.controls(log.data?.nextCursor)}
    </section>
  );
}
