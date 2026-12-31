import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Navigate, useSearch } from '@tanstack/react-router';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import { retryDelivery, useEventTopics } from '../api/destinations.js';
import {
  subscriptionAgent,
  subscriptionConnector,
  useEventSubscriptions,
  useSubscriptionKeyName,
} from '../api/event-subscriptions.js';
import { useDeliveryEvents } from '../api/queries/delivery-screen.js';
import { useDestinations, useSinks } from '../api/queries.js';
import type { operations } from '../api/schema.js';
import { API_KEYS_KEY, activeWorkspace, useConnectors, useSession } from '../api/session.js';
import claudeLogo from '../assets/agents/claude.svg';
import openaiLogo from '../assets/agents/openai.svg';
import { routineLabel, routinePage } from '../lib/claude-routine.js';
import { agentSessionHref, zapHistory } from '../lib/href.js';
import { usePageTitle } from '../lib/page-title.js';
import { byDay, clock, localFormatter, zoneName } from '../lib/since.js';
import { sinkDestination, sinkSourceKind, vendorOf } from '../lib/sink-mappings.js';
import { wording } from '../lib/workflow-labels.js';
import { Confirm } from '../ui/Confirm.js';
import { CopyButton } from '../ui/Copy.js';
import { Disclosure } from '../ui/Disclosure.js';
import { FactList, FactRow } from '../ui/Facts.js';
import { SearchInput, Select } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { HeldOption } from '../ui/HeldOption.js';
import { LoadError } from '../ui/LoadError.js';
import { Segmented } from '../ui/LogTable.js';
import { Overlay } from '../ui/Overlay.js';
import {
  Control,
  CrossIcon,
  controlClass,
  cx,
  DestinationsIcon,
  FilterChip,
  FilterIcon,
  IconButton,
  RefreshIcon,
  textLink,
} from '../ui/primitives.js';
import { SectionHeading } from '../ui/SectionHeading.js';
import { PageHeader, ScrollPage, usePhone } from '../ui/Shell.js';
import { SourceIcon } from '../ui/SourceIcon.js';
import type { DotTone } from '../ui/StatusDot.js';
import { ResultDot } from '../ui/StatusDot.js';
import {
  CellAnchor,
  GroupHead,
  PhoneTableHead,
  phoneGutter,
  Table,
  TableBody,
  TableFooter,
  TableHead,
  TableLoadError,
  TableMessage,
  TableRow,
  Td,
  Th,
} from '../ui/Table.js';
import { Toolbar } from '../ui/Toolbar.js';
import { usePages, useShownPage } from '../ui/usePages.js';
import { useRowLinks } from '../ui/useRowLinks.js';
import { useWidth } from '../ui/useWidth.js';
import { OutboxEmpty } from './empty-states.js';
import {
  attemptOutcome,
  destinationEnabled,
  EVENT_STATUS,
  eventSummary,
  SkippedDeliveries,
  sinkAcceptsRetry,
} from './OutboxHistory.js';
import { RunLink, runsKey } from './run-link.js';
import { useWorkflowRun } from './Workflow.js';

type Delivery = Json200<'list_outbox_deliveries'>['deliveries'][number];
type Query = NonNullable<operations['list_outbox_deliveries']['parameters']['query']>;
type Target = {
  name: string;
  purpose?: string | null | undefined;
  /** Where the destination lives in its own app. */
  page?: { href: string; label: string } | undefined;
  /** What to call a link to the exact run, for an app whose runs can carry one. */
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
const reasons: Record<NonNullable<Query['attention']>, string> = {
  any: 'Needs attention',
  delivery: 'Delivery issue',
  workflow: 'Workflow issue',
  input: 'Needs input',
};
const channels: Record<NonNullable<Query['channel']>, string> = {
  agent: 'Agents',
  routine: 'Automation destinations',
  destination: 'Webhooks and queues',
  sink: 'Record syncs',
  hold: 'Paused destinations',
};
const rangeLabel = (days: number) => (days === 1 ? '24 hours' : `${days} days`);
/** The mark beside each status. The words stay ink (DESIGN.md, the colour rule). */
const tones: Record<Delivery['status'], DotTone> = {
  received: 'healthy',
  saved: 'healthy',
  held: 'waiting',
  waiting: 'waiting',
  skipped: 'quiet',
  failed: 'attention',
  rejected: 'attention',
  uncertain: 'attention',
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
  'sink.activity.redact': 'Activity erased',
};
function eventName(topic: string | null) {
  if (!topic) return 'Direct send';
  const words = topic
    .replace(/^sink\./, '')
    .replaceAll(/[._]/g, ' ')
    .replace('organisation', 'organization')
    .replace('commonroom', 'Common Room');
  return topics[topic] ?? words.charAt(0).toUpperCase() + words.slice(1);
}
const date = localFormatter('en-GB', { day: 'numeric', month: 'short' });
const stamp = (iso: string) => `${date(new Date(iso))} ${clock(iso)}`;

function isPending(row: Delivery | undefined | null) {
  return (
    !!row &&
    (row.status === 'waiting' || ['running', 'waiting', 'no_update'].includes(row.workflow ?? ''))
  );
}

const outcomes: Record<string, [string, DotTone]> = {
  check_outcome: ['Check outcome', 'attention'],
  blocked: ['Blocked', 'attention'],
  workflow_failed: ['Workflow failed', 'attention'],
  needs_input: ['Needs input', 'attention'],
};
/** What the row says happened: the workflow's result when it has one, else the receipt. */
function outcome(d: Delivery): [string, DotTone] {
  if (d.result && d.workflow)
    return (
      outcomes[d.result] ??
      (d.result === d.status
        ? [labels[d.status], tones[d.status]]
        : [wording(d.result), d.result === 'completed' ? 'healthy' : 'waiting'])
    );
  if (!['failed', 'rejected', 'uncertain', 'held'].includes(d.status)) {
    if (d.issueKind === 'issue' || d.workflow === 'failed') return ['Workflow failed', 'attention'];
    if (d.issueKind === 'request') return ['Needs input', 'attention'];
    if (d.workflow)
      return [wording(d.workflow), d.workflow === 'completed' ? 'healthy' : 'waiting'];
  }
  return [labels[d.status], tones[d.status]];
}
function Outcome({ d }: { d: Delivery }) {
  const [text, tone] = outcome(d);
  return (
    <ResultDot tone={tone}>
      {text}
      {d.result && d.workflow && <span className="sr-only"> · Receipt {labels[d.status]}</span>}
    </ResultDot>
  );
}

/** What is loaded and the way to newer and older pages, under a list. */
function PageFooter({
  colSpan,
  older,
  next,
  shown,
}: {
  colSpan: number;
  older: string;
  next: string | null | undefined;
  shown: { pages: string[]; go: (pages: string[]) => void };
}) {
  const { pages, go } = shown;
  return (
    <TableFooter
      colSpan={colSpan}
      action={
        (pages.length > 0 || next) && (
          <span className="flex items-center gap-2">
            {pages.length > 0 && <Control onClick={() => go(pages.slice(0, -1))}>Newer</Control>}
            {next && <Control onClick={() => go([...pages, next])}>{older}</Control>}
          </span>
        )
      }
    >
      Times shown in {zoneName()}
    </TableFooter>
  );
}
export function Outbox() {
  const search = useSearch({ from: '/outbox' });
  const phone = usePhone();
  const owner = activeWorkspace(useSession().data)?.role === 'owner';
  const [filters, setFilters] = useState(false);
  const record = search.view === 'outcomes';
  const found = useQuery({
    queryKey: ['community-action', useSession().data?.activeWorkspaceId, search.item],
    enabled: record && !!search.item,
    retry: false,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/community-actions/{id}', {
          params: { path: { id: search.item ?? '' } },
        }),
      ),
  });
  const outcomeTitle = search.item ? 'Record unavailable' : 'Community outcomes';
  const unavailable =
    !found.isPending && (!found.data || found.data.record_type === 'intervention');
  usePageTitle(record && (!search.item || unavailable) ? outcomeTitle : null);
  if (record) {
    if (search.item && found.isPending)
      return <p className="p-6 text-base text-muted">Finding the original record…</p>;
    if (found.data?.record_type === 'provider_execution')
      return <Navigate replace to="/automations" search={{ item: found.data.id }} />;
    if (found.data?.record_type === 'member_event')
      return (
        <Navigate replace to="/activity" search={{ view: 'milestones', item: found.data.id }} />
      );
    return (
      <div className="flex flex-col items-start gap-4 p-6">
        <SectionHeading title={outcomeTitle} />
        <Link className={textLink} to="/automations">
          Automation runs →
        </Link>
        <Link className={textLink} to="/activity" search={{ view: 'milestones' }}>
          Milestones and events →
        </Link>
      </div>
    );
  }
  const history = search.view === 'events';
  const skipped = search.view === 'skipped';

  const back =
    skipped && search.destination ? (
      <Link
        className={controlClass('ghost')}
        to="/outbox"
        search={{ destination: search.destination }}
      >
        ← Deliveries
      </Link>
    ) : (
      <Link className={controlClass('ghost')} to="/outbox">
        All deliveries
      </Link>
    );
  const actions = (
    <>
      {history || skipped ? (
        back
      ) : (
        <>
          {owner && (
            <Link className={controlClass('ghost')} to="/outbox/webhooks">
              Webhook deliveries
            </Link>
          )}
          <Link className={controlClass('ghost')} to="/outbox" search={{ view: 'events' }}>
            Trigger history
          </Link>
        </>
      )}
      <Link to="/destinations" className={controlClass()}>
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
        actions={actions}
        phoneActions={
          history || skipped ? (
            back
          ) : (
            <Control
              aria-label="Filter deliveries"
              aria-expanded={filters}
              onClick={() => setFilters(!filters)}
            >
              <FilterIcon /> Filter
            </Control>
          )
        }
      />
      {history ? (
        <History phone={phone} />
      ) : skipped && search.destination ? (
        <div className="grow overflow-auto p-4 md:p-6">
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
  const cache = useQueryClient();

  const session = useSession().data;
  const enabled = session?.workflows;

  const [comfortable, setComfortable] = useState(false);
  const [more, setMore] = useState(false);
  const rowLinks = useRowLinks();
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
  const pages = usePages(JSON.stringify([session?.activeWorkspaceId, query, range]));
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
  const keyNameOf = useSubscriptionKeyName(subscriptions.data?.subscriptions);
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
          : d.type === 'n8n' || d.type === 'zapier' || d.type === 'discourse_workflows'
            ? {
                name: d.type === 'n8n' ? 'n8n' : d.type === 'zapier' ? 'Zapier' : 'Discourse',
                purpose: d.config.workflow,
                // Zapier publishes no address for a single run, so its history is the closest page.
                // An n8n or Discourse execution opens at the address an admin gave the destination, the
                // same link as "Open original run". A reporting run cannot change that address.
                ...(d.type === 'n8n'
                  ? { runLabel: 'Open this execution in n8n ↗' }
                  : d.type === 'discourse_workflows'
                    ? { runLabel: 'Open this execution in Discourse ↗' }
                    : { page: { href: zapHistory, label: 'Open Zap history in Zapier ↗' } }),
                icon: <DestinationsIcon />,
              }
            : { name: d.target ?? d.type, icon: <DestinationsIcon /> },
    );
  for (const s of subscriptions.data?.subscriptions ?? []) {
    const connector = subscriptionConnector(s, connectors.data?.connectors ?? []);
    const keyName = keyNameOf(s);
    const name =
      !connector && /chatgpt|openai/i.test(s.clientId ?? '')
        ? 'ChatGPT'
        : !connector && /claude/i.test(s.clientId ?? '')
          ? 'Claude'
          : subscriptionAgent(s, connector, keyName);
    // A key can be called anything, so its name never picks a logo.
    const brand = keyName ? '' : name;
    targets.set(s.id, {
      name,
      purpose: s.purpose || s.triggerLabel,
      runLabel: 'Open original run ↗',
      icon: /chatgpt|openai/i.test(brand) ? (
        logo(openaiLogo)
      ) : /claude/i.test(brand) ? (
        logo(claudeLogo)
      ) : (
        <DestinationsIcon />
      ),
    });
  }
  const target = (row: Delivery): Target =>
    targets.get(row.destinationId) ?? {
      name: row.destinationId,
      runLabel: 'Open original run ↗',
      icon: <DestinationsIcon />,
    };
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
  const page = useShownPage(pages, list);
  // Pin the list while reading. A new delivery or a change to the active
  // filter (e.g. a request being answered) must not evict an open receipt.
  const original = page.data?.deliveries.find((d) => d.id === selected);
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
  const rows = (page.data?.deliveries ?? []).map((d) =>
    active && d.id === active.id ? active : d,
  );
  // The columns that go first when an open receipt or a small window narrows the list.
  const [listBox, width] = useWidth();
  const wide = width > 950,
    medium = width > 690;
  const columns = phone ? 2 : 4 + Number(medium) + Number(wide);
  function closeReceipt() {
    setSelected(undefined);
    if (receipt.data !== undefined) void list.refetch();
  }
  const attention = query.attention === 'delivery';
  const through = page.data?.remoteThrough;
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
  // Destination workflow results are owner-only even when a demo shares its runs.
  // A webhook can report too, so explain it once someone filters by workflow.
  // Agent subscriptions have their own visibility rules.
  const ownerOnlyResults =
    enabled &&
    !owner &&
    destination &&
    (!!query.workflow ||
      [
        'claude_routine',
        'chatgpt_workspace_agent',
        'n8n',
        'zapier',
        'discourse_workflows',
      ].includes(destination.type));
  const detail = active && (
    <Receipt
      key={active.id}
      row={active}
      target={target(active)}
      canRetry={
        owner &&
        !active.retryExpired &&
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
      phone={phone}
      close={closeReceipt}
    />
  );
  const reason = enabled && (
    <Select
      label="Reason for attention"
      className="w-[140px]"
      value={query.attention ?? ''}
      onChange={(e) => filter({ attention: (e.target.value || undefined) as Query['attention'] })}
    >
      <option value="">All results</option>
      {Object.entries(reasons).map(([key, text]) => (
        <option key={key} value={key}>
          {text}
        </option>
      ))}
    </Select>
  );
  const workflow = enabled && (
    <Select
      label="Workflow"
      className="w-[120px]"
      value={query.workflow ?? ''}
      onChange={(e) => filter({ workflow: (e.target.value || undefined) as Query['workflow'] })}
    >
      <option value="">Workflow</option>
      {['running', 'waiting', 'failed', 'completed', 'skipped', 'no_update'].map((s) => (
        <option value={s} key={s}>
          {wording(s)}
        </option>
      ))}
    </Select>
  );
  const destinationFilter = (
    <Select
      label="Destination"
      className="w-[140px]"
      value={query.destinationId ?? ''}
      onChange={(e) => filter({ destinationId: e.target.value || undefined })}
    >
      <option value="">Destination</option>
      <HeldOption
        value={query.destinationId ?? ''}
        choices={[...targets.keys()]}
        loaded={destinations.isSuccess && sinks.isSuccess && subscriptions.isSuccess}
      />
      {[...targets].map(([key, t]) => (
        <option key={key} value={key}>
          {t.name}
          {t.purpose ? ` · ${t.purpose}` : ''}
        </option>
      ))}
    </Select>
  );
  const expanded = phone ? filters : more;
  const filtered =
    query.channel ||
    query.eventId ||
    query.topic ||
    (query.status && !attention) ||
    (phone && (query.destinationId || query.attention || query.workflow));
  /*
   * A phone folds every filter away behind one button, so each one that is on
   * stays in view as a chip. "Delivery problems" and the destination already
   * have their own place on the page.
   */
  const chips = [
    ...(query.attention && !attention
      ? [{ label: reasons[query.attention], clear: () => filter({ attention: undefined }) }]
      : []),
    ...(query.workflow
      ? [
          {
            label: `Workflow: ${wording(query.workflow)}`,
            clear: () => filter({ workflow: undefined }),
          },
        ]
      : []),
    ...(days !== 7
      ? [
          {
            label: `Last ${rangeLabel(days)}`,
            clear: () => {
              setDays(7);
              filter({});
            },
          },
        ]
      : []),
    ...(query.id ? [{ label: 'One delivery', clear: () => filter({ id: undefined }) }] : []),
    ...(query.eventId
      ? [
          {
            label: `Event ID: ${query.eventId}`,
            clear: () => {
              setFind('');
              filter({ eventId: undefined });
            },
          },
        ]
      : []),
    ...(query.topic
      ? [{ label: eventName(query.topic), clear: () => filter({ topic: undefined }) }]
      : []),
    ...(query.channel
      ? [{ label: channels[query.channel], clear: () => filter({ channel: undefined }) }]
      : []),
    ...(query.status
      ? [
          {
            label: `Result: ${query.status === 'failed' ? 'Failed' : (labels[query.status as Delivery['status']] ?? 'Needs attention')}`,
            clear: () => filter({ status: undefined }),
          },
        ]
      : []),
  ];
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
    !expanded &&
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
  const rangeFilter = (
    <Select
      label="Time range"
      className="w-[104px]"
      value={days}
      onChange={(e) => {
        setDays(Number(e.target.value));
        filter({});
      }}
    >
      {(days === 31 ? [1, 7, 14, 31] : [1, 7, 14]).map((d) => (
        <option key={d} value={d}>
          {rangeLabel(d)}
        </option>
      ))}
    </Select>
  );
  return (
    <div className="flex min-h-0 grow flex-col">
      <Toolbar label="Delivery filters" className={cx(expanded && 'border-b-0 pb-0')}>
        <Segmented
          label="Deliveries shown"
          options={[
            { value: 'all', label: 'All deliveries' },
            { value: 'problems', label: 'Delivery problems' },
          ]}
          value={attention ? 'problems' : 'all'}
          onChange={(shown) =>
            filter({
              attention: shown === 'problems' ? 'delivery' : undefined,
              status: undefined,
              workflow: undefined,
            })
          }
        />
        {!phone && (
          <>
            {reason}
            {workflow}
          </>
        )}
        {!phone && rangeFilter}
        {!phone && (
          <>
            {destinationFilter}
            <Control aria-expanded={more} onClick={() => setMore(!more)}>
              <FilterIcon />
              Filter
              {filtered ? ' •' : ''}
            </Control>
          </>
        )}
        <IconButton
          variant="ghost"
          label="Refresh deliveries"
          icon={<RefreshIcon />}
          onClick={() => {
            // An agent, or its key, can be newer than the names this page loaded.
            void subscriptions.refetch();
            void connectors.refetch();
            void cache.invalidateQueries({ queryKey: API_KEYS_KEY });
            if (active) {
              void receipt.refetch();
              return;
            }
            setNow(Date.now());
            filter({});
          }}
        />
      </Toolbar>
      {expanded && (
        <Toolbar label="More delivery filters">
          {phone && (
            <>
              {reason}
              {workflow}
              {rangeFilter}
              {destinationFilter}
            </>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              filter({ eventId: find.trim() || undefined });
            }}
          >
            <SearchInput
              label="Find by event ID"
              placeholder="Find by event ID"
              className="w-[170px]"
              value={find}
              onChange={(e) => {
                setFind(e.target.value);
                if (!e.target.value) filter({ eventId: undefined });
              }}
            />
          </form>
          <Select
            label="Event"
            className="w-[150px]"
            value={query.topic ?? ''}
            onChange={(e) => filter({ topic: e.target.value || undefined })}
          >
            <option value="">All events</option>
            {[...allTopics].map((t) => (
              <option value={t} key={t}>
                {eventName(t)}
              </option>
            ))}
          </Select>
          <Select
            label="Channel"
            className="w-[140px]"
            value={query.channel ?? ''}
            onChange={(e) => filter({ channel: (e.target.value as Query['channel']) || undefined })}
          >
            <option value="">All channels</option>
            {Object.entries(channels).map(([key, text]) => (
              <option key={key} value={key}>
                {text}
              </option>
            ))}
          </Select>
          <Select
            label="Result"
            className="w-[140px]"
            value={query.status ?? ''}
            onChange={(e) => filter({ status: (e.target.value as Query['status']) || undefined })}
          >
            <option value="">All receipts</option>
            {!enabled && <option value="attention">Needs attention</option>}
            {Object.entries(labels).map(([key, v]) => (
              <option key={key} value={key}>
                {key === 'failed' ? 'Failed' : v}
              </option>
            ))}
          </Select>
          {!phone && (
            <Select
              label="Row spacing"
              className="w-[126px]"
              value={comfortable ? 'Comfortable' : 'Compact'}
              onChange={(e) => setComfortable(e.target.value === 'Comfortable')}
            >
              <option>Compact</option>
              <option>Comfortable</option>
            </Select>
          )}
          <Control
            variant="ghost"
            onClick={() => {
              setFind('');
              setQuery({});
              pages.reset();
              setSelected(undefined);
              setDays(7);
            }}
          >
            Clear filters
          </Control>
          {phone && actions}
        </Toolbar>
      )}
      {phone && !filters && chips.length > 0 && (
        <section
          aria-label="Active filters"
          className="flex flex-wrap gap-2 border-b border-rule px-4 py-2 wrap-anywhere"
        >
          {chips.map(({ label, clear }) => (
            <FilterChip key={label} label={label} onRemove={clear} />
          ))}
        </section>
      )}
      {query.destinationId && (
        <div className="flex items-center justify-between gap-3 border-b border-rule px-4 py-1.5 text-cell md:px-6">
          <div className="flex items-center gap-2 min-w-0">
            <span className="min-w-0 truncate">
              {sink?.name ??
                targets.get(query.destinationId)?.purpose ??
                destination?.target ??
                targets.get(query.destinationId)?.name ??
                query.destinationId}
            </span>
            <IconButton
              variant="ghost"
              label="Clear destination filter"
              icon={<CrossIcon />}
              onClick={() => filter({ destinationId: undefined })}
            />
          </div>
          {sink && (
            <Link
              className={cx(textLink, 'shrink-0')}
              to="/outbox"
              search={{ destination: query.destinationId, view: 'skipped' }}
            >
              Skipped deliveries →
            </Link>
          )}
        </div>
      )}
      {ownerOnlyResults && (
        <p className="border-b border-rule px-4 py-2 text-fine text-muted md:px-6">
          Only owners can see workflow results for this destination in Outbox. Runs shared with you
          appear in{' '}
          <Link className={textLink} to="/automations">
            Automations
          </Link>
          .
        </p>
      )}
      {lagging && (
        <p role="status" className="border-b border-rule px-4 py-2 text-fine text-muted md:px-6">
          {through
            ? `Remote history is up to date through ${stamp(through)}.`
            : 'Remote delivery history has not finished syncing.'}{' '}
          Some receipts may be missing.
        </p>
      )}
      <div className="relative flex min-h-0 grow">
        <div
          ref={listBox}
          className="contain-inline-size min-w-0 grow overflow-y-auto overscroll-contain"
          // A new page starts at the top. One that failed leaves the reader where they were.
          key={JSON.stringify([query, range, page.pages])}
          aria-busy={page.waiting}
        >
          <Table
            label="Deliveries"
            ref={rowLinks}
            className={cx(phoneGutter, page.waiting && 'opacity-55')}
          >
            {phone ? (
              <PhoneTableHead first="Event and destination" second="Result and time" />
            ) : (
              <TableHead sticky>
                <Th width={medium ? 'w-[132px]' : 'w-[108px]'} sorted="descending">
                  Time{medium && ' (local)'}
                </Th>
                <Th width="w-[150px]">Result</Th>
                <Th>Event</Th>
                {medium && <Th>Subject</Th>}
                <Th width={medium ? 'w-[34%]' : 'w-[28%]'}>Destination</Th>
                {wide && <Th width="w-[110px]">{enabled ? 'Workflow' : 'Attempts'}</Th>}
              </TableHead>
            )}
            {list.isError && !!rows.length && page.failed !== 'older' && (
              <TableLoadError
                colSpan={columns}
                what={page.failed ? 'newer deliveries' : 'the latest deliveries'}
                onRetry={() => void list.refetch()}
              />
            )}
            {!rows.length ? (
              <TableMessage colSpan={columns}>
                {list.isError ? (
                  <LoadError what="deliveries" onRetry={() => void list.refetch()} />
                ) : list.isPending ? (
                  <span role="status">Loading deliveries…</span>
                ) : ownerOnlyResults && query.workflow ? (
                  <Control onClick={() => filter({ workflow: undefined })}>
                    Clear workflow filter
                  </Control>
                ) : (
                  'No deliveries in this view. Try another time range or clear the filters.'
                )}
              </TableMessage>
            ) : (
              byDay(rows, (d) => d.createdAt).map(([day, group]) => (
                <TableBody key={day}>
                  <GroupHead label={day} colSpan={columns} />
                  {group.map((d) => {
                    const t = target(d);
                    const open = (
                      <button
                        type="button"
                        data-row-link
                        aria-pressed={selected === d.id}
                        className="max-w-full cursor-pointer truncate"
                        onClick={() => (d.id === selected ? closeReceipt() : setSelected(d.id))}
                      >
                        {eventName(d.topic)}
                      </button>
                    );
                    const app = (
                      <span className="flex min-w-0 items-center gap-2">
                        {!phone && t.icon}
                        <span className="truncate">{t.name}</span>
                        {t.purpose && wide && (
                          <span className="min-w-0 flex-1 truncate text-muted" title={t.purpose}>
                            · {t.purpose}
                          </span>
                        )}
                      </span>
                    );
                    return (
                      <TableRow
                        key={d.id}
                        density={phone || comfortable ? 'row' : 'compact'}
                        selected={selected === d.id}
                        className="cursor-pointer"
                      >
                        {phone ? (
                          <>
                            <Td kind="anchor" className="py-2.5">
                              <CellAnchor
                                lead={t.icon}
                                secondary={
                                  <>
                                    {app}
                                    {d.subject && (
                                      <span className="block truncate">{d.subject}</span>
                                    )}
                                  </>
                                }
                              >
                                {open}
                              </CellAnchor>
                            </Td>
                            <Td align="right">
                              <span className="flex justify-end">
                                <Outcome d={d} />
                              </span>
                              <time
                                className="block whitespace-normal text-fine tabular-nums text-muted"
                                dateTime={d.createdAt}
                              >
                                {clock(d.createdAt)}
                              </time>
                            </Td>
                          </>
                        ) : (
                          <>
                            <Td kind="meta">
                              <time
                                className="whitespace-normal"
                                dateTime={d.createdAt}
                                title={stamp(d.createdAt)}
                              >
                                {clock(d.createdAt)}
                              </time>
                            </Td>
                            <Td>
                              <span className="flex">
                                <Outcome d={d} />
                              </span>
                            </Td>
                            <Td kind="anchor">{open}</Td>
                            {medium && (
                              <Td kind="meta" title={d.subject ?? undefined}>
                                {d.subject ?? '—'}
                              </Td>
                            )}
                            <Td>{app}</Td>
                            {wide && (
                              <Td kind="meta">
                                {enabled
                                  ? d.workflow
                                    ? wording(d.workflow)
                                    : '—'
                                  : (d.attempts ?? '—')}
                              </Td>
                            )}
                          </>
                        )}
                      </TableRow>
                    );
                  })}
                </TableBody>
              ))
            )}
            {page.failed === 'older' && !!rows.length && (
              <TableLoadError
                colSpan={columns}
                what="older deliveries"
                onRetry={() => void list.refetch()}
              />
            )}
            <PageFooter
              colSpan={columns}
              older="Older deliveries"
              next={page.data?.nextCursor}
              shown={page}
            />
          </Table>
        </div>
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
  phone,
  close,
}: {
  row: Delivery;
  target: Target;
  canRetry: boolean;
  phone: boolean;
  close: () => void;
}) {
  const cache = useQueryClient();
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
  // A refreshed receipt can be ahead of the run kept for its details page, or of
  // one that was still loading when the receipt moved on. Ask once for each
  // receipt state: after that the run's own polling keeps it up to date.
  const workspace = useSession().data?.activeWorkspaceId;
  const loaded = run.data?.state;
  const asked = useRef('');
  useEffect(() => {
    if (!row.runId || !row.workflow) return;
    const queryKey = [...runsKey(workspace), row.runId];
    const kept = loaded ?? cache.getQueryData<{ state: string }>(queryKey)?.state;
    const ask = [workspace, row.runId, row.workflow].join(':');
    if (!kept || kept === row.workflow || asked.current === ask) return;
    asked.current = ask;
    void cache.invalidateQueries({ queryKey });
  }, [cache, workspace, row.runId, row.workflow, loaded]);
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
    <aside
      aria-label="Receipt"
      className={cx(
        'flex flex-col gap-5 overflow-y-auto wrap-anywhere text-base',
        'md:w-[min(42%,480px)] md:shrink-0 md:border-l md:border-rule md:bg-ground md:p-6',
        // Beside a list this narrow it would leave no room, so it lies over it.
        'md:max-[1120px]:absolute md:max-[1120px]:inset-y-0 md:max-[1120px]:right-0 md:max-[1120px]:z-[3] md:max-[1120px]:w-[min(85%,430px)] md:max-[1120px]:[box-shadow:var(--shadow-float)]',
      )}
    >
      {!phone && (
        <SectionHeading
          title="Delivery receipt"
          as="h3"
          level="card"
          action={
            <IconButton
              variant="ghost"
              label="Close receipt"
              icon={<CrossIcon />}
              onClick={close}
            />
          }
        />
      )}
      <div className="flex flex-col gap-3">
        <SectionHeading
          title={
            <span className="flex items-center gap-2">
              {target.icon}
              {target.name}
            </span>
          }
        />
        {/* One line each, 8px apart, whichever of them this receipt has. */}
        <div className="flex flex-col items-start gap-2">
          <ResultDot tone={tones[row.status]}>{labels[row.status]}</ResultDot>
          {row.issueId && (
            <Link className={textLink} to="/attention" search={{ item: row.issueId }}>
              {row.issueKind === 'issue' ? 'View workflow issue' : 'Review request'} →
            </Link>
          )}
          {row.runId ? (
            <Link className={textLink} to="/automations" search={{ run: row.runId }}>
              View run · {wording(row.workflow ?? 'running')} →
            </Link>
          ) : row.workflow === 'no_update' ? (
            <p className="text-muted">
              No update from the agent yet. The receipt only confirms delivery.
            </p>
          ) : null}
          {session ? (
            <a className={textLink} target="_blank" rel="noopener noreferrer" href={session}>
              {session.startsWith('https://chatgpt.com/')
                ? 'Open conversation in ChatGPT ↗'
                : 'Open this session in Claude ↗'}
            </a>
          ) : row.sessionUrl ? (
            <p className="text-muted">Session link unavailable.</p>
          ) : null}
          {target.runLabel && run.data && <RunLink run={run.data} label={target.runLabel} />}
        </div>
        <p className="text-muted">
          {row.retryExpired ? 'The retry window has closed. Check the workflow for a run.' : note}
        </p>
      </div>
      <FactList className="border-y border-rule py-4">
        <FactRow label="Event">{eventName(row.topic)}</FactRow>
        <FactRow label="Subject">{row.subject}</FactRow>
        {target.purpose && (
          <FactRow label="Destination">
            {target.purpose}
            {target.page && (
              <a
                className={cx(textLink, 'mt-1 block w-fit')}
                target="_blank"
                rel="noopener noreferrer"
                href={target.page.href}
              >
                {target.page.label}
              </a>
            )}
          </FactRow>
        )}
        <FactRow label="Confirmed">
          {row.providerReceipt &&
            {
              crm: 'CRM contact saved',
              s3: 'Export object stored in S3',
              postgres: 'One row written in PostgreSQL',
              snowflake: 'One row written in Snowflake',
              bigquery: 'One row written in BigQuery',
              'google-sheets': 'One row written in Google Sheets',
            }[row.providerReceipt]}
        </FactRow>
        <FactRow label="First recorded">{stamp(row.createdAt)}</FactRow>
        <FactRow label="Last update">{stamp(row.updatedAt)}</FactRow>
        <FactRow label="Attempts">{row.attempts}</FactRow>
        <FactRow label="Next attempt">{row.nextAttemptAt && stamp(row.nextAttemptAt)}</FactRow>
        <FactRow label="Response code">{row.code}</FactRow>
      </FactList>
      <div className="flex flex-col gap-2">
        <Disclosure
          title="Delivery attempts"
          {...(row.attempts != null ? { meta: row.attempts } : {})}
          onToggle={setOpen}
        >
          {!row.transportId ? (
            <p className="text-muted">
              Only the latest result and available attempt count are retained.
            </p>
          ) : attempts.isError ? (
            <LoadError what="attempts" onRetry={() => void attempts.refetch()} />
          ) : attempts.isPending ? (
            <p className="text-muted">Checking attempts…</p>
          ) : !attempts.data.attempts.length ? (
            <p className="text-muted">Attempt details have expired or are still syncing.</p>
          ) : (
            attempts.data.attempts.map((a) => (
              <div key={a.id} className="flex flex-col gap-1">
                <p>
                  {a.time ? stamp(a.time) : 'Pending'} · {attemptLabel(a)} {a.code}
                </p>
                {a.reason && <p className="text-muted">{a.reason}</p>}
                {a.memberId && (
                  <p className="text-muted">
                    Sent by hand ·{' '}
                    <Link className={textLink} to="/members/$id" params={{ id: a.memberId }}>
                      View member
                    </Link>
                  </p>
                )}
                {a.organisationId && (
                  <p className="text-muted">
                    Sent by hand ·{' '}
                    <Link
                      className={textLink}
                      to="/organisations/$key"
                      params={{ key: a.organisationId }}
                    >
                      View organization
                    </Link>
                  </p>
                )}
              </div>
            ))
          )}
        </Disclosure>
        <Disclosure title="Technical details">
          <FactList>
            <FactRow label="Event ID">{row.eventId}</FactRow>
            <FactRow label="Destination ID">{row.destinationId}</FactRow>
            <FactRow label="Delivery ID">{row.id}</FactRow>
            <FactRow label="Attempt ID">{row.attemptId}</FactRow>
          </FactList>
        </Disclosure>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <CopyButton value={text}>Copy receipt</CopyButton>
        {canRetry && !retry.isSuccess && (
          <Control onClick={() => setConfirm(true)}>Retry delivery</Control>
        )}
        <Link
          className={textLink}
          to="/destinations"
          search={
            row.channel === 'agent'
              ? { subscription: row.destinationId }
              : {
                  destination:
                    row.channel === 'sink' ? sinkDestination(row.destinationId) : row.destinationId,
                }
          }
        >
          Destination settings
        </Link>
      </div>
      <ErrorLine>{retry.error?.message}</ErrorLine>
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

function History({ phone }: { phone: boolean }) {
  const rowLinks = useRowLinks();
  const workspace = useSession().data?.activeWorkspaceId;
  const [topic, setTopic] = useState('');
  const pages = usePages(JSON.stringify([workspace, topic]));
  const catalogue = useEventTopics();
  const log = useDeliveryEvents({
    deliveries: true,
    limit: 50,
    ...(pages.cursor ? { cursor: pages.cursor } : {}),
    ...(topic
      ? { topic: topic as NonNullable<Parameters<typeof useDeliveryEvents>[0]['topic']> }
      : {}),
  });
  const page = useShownPage(pages, log);
  const rows = page.data?.events ?? [];
  const columns = phone ? 2 : 4;
  const receipts = (e: (typeof rows)[number]) =>
    e.deliverySummary?.count
      ? `${e.deliverySummary.count} visible`
      : e.status === 'published'
        ? 'No receipt yet'
        : (EVENT_STATUS[e.status] ?? e.status);
  return (
    <>
      <Toolbar label="Trigger history filters">
        <Select
          label="Filter trigger history"
          className="w-[180px]"
          value={topic}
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
        </Select>
        <span className="text-base text-muted">
          Published means ready for delivery. Open an event to check individual receipts.
        </span>
      </Toolbar>
      <ScrollPage>
        <Table
          label="Trigger history"
          ref={rowLinks}
          aria-busy={page.waiting}
          className={cx(phoneGutter, page.waiting && 'opacity-55')}
        >
          {phone ? (
            <PhoneTableHead first="Event" second="Receipts and time" />
          ) : (
            <TableHead sticky>
              <Th width="w-[132px]" sorted="descending">
                Time (local)
              </Th>
              <Th width="w-[26%]">Event</Th>
              <Th>What happened</Th>
              <Th width="w-[140px]">Receipts</Th>
            </TableHead>
          )}
          {log.isError && !!rows.length && page.failed !== 'older' && (
            <TableLoadError
              colSpan={columns}
              what={page.failed ? 'newer events' : 'the latest events'}
              onRetry={() => void log.refetch()}
            />
          )}
          {!rows.length ? (
            <TableMessage colSpan={columns}>
              {log.isError ? (
                <LoadError what="events" onRetry={() => void log.refetch()} />
              ) : log.isPending ? (
                'Loading events…'
              ) : (
                'No events recorded yet.'
              )}
            </TableMessage>
          ) : (
            byDay(rows, (e) => e.occurredAt).map(([day, group]) => (
              <TableBody key={day}>
                <GroupHead label={day} colSpan={columns} />
                {group.map((e) => {
                  const summary = eventSummary(e.topic, e.payload);
                  const time = (
                    <time className="whitespace-normal" dateTime={e.occurredAt}>
                      {clock(e.occurredAt)}
                    </time>
                  );
                  return (
                    <TableRow
                      key={e.id}
                      density={phone ? 'row' : 'compact'}
                      className="cursor-pointer"
                    >
                      {!phone && <Td kind="meta">{time}</Td>}
                      <Td kind="anchor">
                        <CellAnchor secondary={phone ? summary : undefined}>
                          <Link to="/outbox" search={{ event: e.id }} data-row-link>
                            {eventName(e.topic)}
                          </Link>
                        </CellAnchor>
                      </Td>
                      {phone ? (
                        <Td align="right">
                          {receipts(e)}
                          <span className="block text-fine tabular-nums text-muted">{time}</span>
                        </Td>
                      ) : (
                        <>
                          <Td title={summary}>{summary ?? '—'}</Td>
                          <Td kind="meta">{receipts(e)}</Td>
                        </>
                      )}
                    </TableRow>
                  );
                })}
              </TableBody>
            ))
          )}
          {page.failed === 'older' && !!rows.length && (
            <TableLoadError
              colSpan={columns}
              what="older events"
              onRetry={() => void log.refetch()}
            />
          )}
          <PageFooter
            colSpan={columns}
            older="Older events"
            next={page.data?.nextCursor}
            shown={page}
          />
        </Table>
      </ScrollPage>
    </>
  );
}
