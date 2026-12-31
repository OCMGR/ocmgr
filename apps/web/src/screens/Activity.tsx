import { type ShownTone, shownTone, toneIsSure } from '@ocmgr/core/tone-confidence';
import { useMutation } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import {
  Fragment,
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type ActivityEvent,
  ApiError,
  api,
  type Delivery,
  type Json200,
  unwrap,
} from '../api/client.js';
import { useCanTag, useCanWrite } from '../api/permissions.js';
import { useActivityCount, useActivityDaily } from '../api/queries/activity.js';
import { useStaffCount } from '../api/queries/member-views.js';
import {
  activityExportHref,
  type FeedFilter,
  useActivityFeed,
  useActivityTag,
  useAllTags,
  useBusyThreads,
  useConnections,
  useDeliveriesFor,
  useSendMemberToAgent,
  useStats,
  useTags,
  useWorkspaceSettings,
} from '../api/queries.js';
import { useSegments } from '../api/segments.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { eventVerb, typeOptions, workspaceSources } from '../lib/activity-types.js';
import { importRouteChunk } from '../lib/chunk-reload.js';
import { counted } from '../lib/counted.js';
import { docsUrl } from '../lib/docs.js';
import { isEnter } from '../lib/enter.js';
import { activityHref } from '../lib/href.js';
import { sourceName } from '../lib/language.js';
import { memberTotalLabel } from '../lib/member-total.js';
import { deliveryLabel, messageLink, messagingLabel, receiptProvider } from '../lib/messaging.js';
import { activityRoutingDraft } from '../lib/routing-draft.js';
import { uniformSource } from '../lib/routing-sources.js';
import { ago, dayKey, localDate, localMidnight } from '../lib/since.js';
import { uiErrorText } from '../lib/ui-error-text.js';
import { Checkbox } from '../ui/Checkbox.js';
import { Disclosure } from '../ui/Disclosure.js';
import { SearchInput, Select, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { ReportedTag, ViaTag } from '../ui/LinkVia.js';
import { LoadError } from '../ui/LoadError.js';
import { Overlay } from '../ui/Overlay.js';
import {
  Avatar,
  Control,
  cx,
  FilterChip,
  FilterIcon,
  FilterToggle,
  Menu,
  MenuItem,
  More,
  Tag,
} from '../ui/primitives.js';
import { RangeDays } from '../ui/RangeDay.js';
import { Scope, ScopeStatus, type ScopeValue, scopeFromSearch, scopeSearch } from '../ui/Scope.js';
import { grouped, PageHeader, ScrollPage, usePhone } from '../ui/Shell.js';
import { Skeleton } from '../ui/Skeleton.js';
import { SlackTargetPicker } from '../ui/SlackTargetPicker.js';
import { SourceIcon } from '../ui/SourceIcon.js';
import { VolumeStrip } from '../ui/Sparkline.js';
import { useToast } from '../ui/Toast.js';
import { ToneSummary } from '../ui/ToneSummary.js';
import { Tooltip } from '../ui/Tooltip.js';
import { WriteAccess } from '../ui/WriteAccess.js';
import type { ActionChoices } from './Actions.js';
import { CardNote } from './member/card-note.js';
import {
  AgentPane,
  agentSendToast,
  SendTargetTabs,
  useAgentDraft,
  useCanSendToAgent,
} from './member/send-card.js';
import { useSendCard } from './member/use-send-card.js';
import { Presence } from './Presence.js';

/**
 * Named placeholder rows, so the skeleton's keys are values rather than array
 * indices — React's list rules do not care that the list is throwaway, and
 * neither does the linter.
 */
const SKELETON_ROWS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] as const;

const VIEWS = [
  ['reply', 'Needs a reply'],
  ['first', 'First contributions'],
  ['all', 'All'],
  ['milestones', 'Milestones & events'],
  ['threads', 'Busiest threads'],
  ['presence', 'Presence'],
] as const;
type View = (typeof VIEWS)[number][0];
const VIEW_HELP = {
  milestones:
    'See journeys, awards, event registrations and attendance, courses and certificates recorded by connected sources.',
  reply: 'A question from outside the team, unanswered past your reply window.',
  first: 'Someone outside the team contributing for the first time.',
  threads: 'Threads with the most replies and people in the range shown, team left out.',
  presence:
    'Who was seen in your sources, even without posting. Only days a source reported count.',
};
const VIEW_DOCS = {
  milestones: docsUrl('activity'),
  reply: docsUrl('activity', 'read-the-status-on-a-row'),
  first: docsUrl('activity', 'first-contributions'),
  threads: docsUrl('activity'),
  presence: docsUrl('activity/presence'),
};

function ViewTabs({
  view,
  onChange,
  inSegment = false,
  counts,
}: {
  view: View;
  onChange: (next: View) => void;
  inSegment?: boolean;
  counts: { reply: number | undefined; first: number | undefined };
}) {
  const phone = usePhone();
  const enabled = useSession().data?.workflows;
  const tabs = useRef<HTMLFieldSetElement>(null);
  // A profile opens the last tab directly, often beyond the visible strip.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `enabled` and `inSegment` add tabs to observe.
  useLayoutEffect(() => {
    const row = tabs.current;
    if (!row) return;
    const reveal = () => {
      const active = row.querySelector(`button[data-view="${view}"]`);
      if (!active) return;
      const bounds = row.getBoundingClientRect();
      const tab = active.getBoundingClientRect();
      if (tab.right > bounds.right) row.scrollLeft += tab.right - bounds.right + 16;
      else if (tab.left < bounds.left) row.scrollLeft -= bounds.left - tab.left + 16;
    };
    reveal();
    // The tabs widen when their counts load, which leaves the strip's own size alone.
    const observer = new ResizeObserver(reveal);
    observer.observe(row);
    for (const tab of row.querySelectorAll('button')) observer.observe(tab);
    return () => observer.disconnect();
  }, [view, enabled, inSegment]);
  return (
    <fieldset
      ref={tabs}
      className="m-0 flex h-14 w-full max-w-full min-w-0 shrink-0 items-center gap-2 overflow-x-auto border-0 px-4 py-2 max-md:[scrollbar-width:none] md:h-[42px] md:w-auto md:items-stretch md:gap-6 md:px-6 md:py-0"
    >
      <legend className="sr-only">Activity view</legend>
      {VIEWS.filter(([value]) => {
        if (inSegment && (value === 'presence' || value === 'milestones')) return false;
        return value !== 'milestones' || enabled;
      }).map(([value, label]) => {
        const displayLabel =
          enabled && value === 'all'
            ? 'Contributions'
            : phone
              ? value === 'reply'
                ? 'Needs reply'
                : value === 'first'
                  ? 'First posts'
                  : value === 'all'
                    ? 'Everything'
                    : label
              : label;
        const button = (
          <button
            key={value}
            type="button"
            aria-label={`${displayLabel}${value === 'reply' || value === 'first' ? ` ${counts[value] === undefined ? '–' : grouped(counts[value])}` : ''}`}
            data-view={value}
            aria-pressed={view === value}
            onClick={() => onChange(value)}
            className={cx(
              'h-9 shrink-0 rounded-full border-b-0 px-3.5 text-base whitespace-nowrap md:h-full md:rounded-none md:border-b-2 md:px-0',
              view === value
                ? 'border-ink bg-ink font-semibold text-ground md:bg-transparent md:text-ink'
                : 'border-transparent bg-wash text-ink md:bg-transparent md:text-muted hover:text-ink',
            )}
          >
            <span
              className={cx(
                (value === 'reply' || value === 'first') &&
                  'md:border-b md:border-dotted md:border-faint',
              )}
            >
              {displayLabel}
            </span>
            {(value === 'reply' || value === 'first') && (
              <span className="ml-2 font-mono text-cap">
                {counts[value] === undefined ? '–' : grouped(counts[value])}
              </span>
            )}
          </button>
        );
        return value === 'all' ? (
          <Fragment key={value}>{button}</Fragment>
        ) : (
          <Tooltip key={value} content={VIEW_HELP[value]} docsHref={VIEW_DOCS[value]} mark="none">
            {button}
          </Tooltip>
        );
      })}
    </fieldset>
  );
}

const Actions = lazy(async () => ({
  default: (await importRouteChunk(() => import('./Actions.js'))).Actions,
}));

export function Activity() {
  const search = useSearch({ from: '/activity' });
  const workflows = useSession().data?.workflows;
  if (workflows && search.view === 'milestones') return <Milestones search={search} />;
  return <ActivityList search={search} />;
}

/** The feed's filters that say nothing about a milestone, as a reader knows them. */
function feedOnlyFilters(search: ActivitySearch): string[] {
  const named: [unknown, string][] = [
    [search.type, 'type'],
    [search.tone, 'tone'],
    [search.tag ?? search.exclude_activity_tag, 'activity tag'],
    [search.title, 'title'],
    [search.started, 'who started it'],
    [search.is_contribution !== undefined, 'contribution status'],
    [search.first, 'first contributions'],
  ];
  return named.filter(([value]) => value).map(([, name]) => name);
}

/** The feed the URL describes, and the two narrower ones its tabs count. */
function feedFilters(search: ActivitySearch) {
  // Threads supports Community and Team only. Keep the requested scope in
  // the URL so returning to a feed restores Everyone.
  const team = search.view === 'threads' && search.team === true ? undefined : search.team;
  const initiatedByMember = search.started ?? (search.view === 'threads' ? true : undefined);
  const base: FeedFilter = {
    memberId: search.member,
    organisation: search.organisation,
    tone: search.tone ? [search.tone] : undefined,
    segment: search.segment,
    actorTags: search.actor_tag ? [search.actor_tag] : undefined,
    tags: search.tag ? [search.tag] : undefined,
    team: team === true ? undefined : team === 'only',
    initiatedByMember,
    isContribution: search.is_contribution,
    source: search.source as FeedFilter['source'],
    type: search.type,
    title: search.title,
    excludeActivityTags: search.exclude_activity_tag ? [search.exclude_activity_tag] : undefined,
  };
  const range = {
    since: search.since ? localMidnight(search.since) : undefined,
    until: search.until ? localMidnight(search.until, true) : undefined,
  };
  const replyFilter: FeedFilter = {
    ...base,
    ...range,
    needsReply: true,
    excludeActivityTags: [...new Set([...(base.excludeActivityTags ?? []), 'handled'])],
  };
  const firstFilter: FeedFilter = {
    ...base,
    ...range,
    firstContribution: true,
  };
  return { team, initiatedByMember, base, range, replyFilter, firstFilter };
}

function Milestones({ search }: { search: ActivitySearch & { item?: string | undefined } }) {
  const navigate = useNavigate();
  const [phoneFilters, setPhoneFilters] = useState(false);
  const [choices, setChoices] = useState<ActionChoices>({});
  const go = (patch: Partial<typeof search>, replace = false) =>
    void navigate({
      to: '/activity',
      search: Object.fromEntries(
        Object.entries({ ...search, ...patch }).filter(([, value]) => value !== undefined),
      ),
      replace,
    });
  const set = (patch: Partial<ActivitySearch>) => go({ ...patch, item: undefined });
  const ignored = feedOnlyFilters(search);
  // The other tabs keep their counts here, for the feeds they would open.
  const { replyFilter, firstFilter } = feedFilters(search);
  const counts = {
    reply: useActivityCount(replyFilter).data?.total,
    first: useActivityCount(firstFilter).data?.total,
  };
  const chosen = [
    search.team,
    search.member,
    search.organisation,
    search.source,
    search.segment,
    search.actor_tag,
    search.since,
    search.until,
    choices.kind,
    choices.state,
  ].filter(Boolean).length;
  return (
    <>
      <PageHeader title="Activity" />
      <div className="flex min-h-toolbar shrink-0 flex-wrap items-center justify-between border-b border-rule">
        <ViewTabs
          view="milestones"
          counts={counts}
          onChange={(view) => set({ view, reply: undefined, first: undefined })}
        />
        <button
          type="button"
          className="px-4 pb-2 text-fine text-muted md:hidden"
          aria-expanded={phoneFilters}
          onClick={() => setPhoneFilters(!phoneFilters)}
        >
          {/* They are folded away here, so the button says how many are on. */}
          Filters{chosen > 0 && ` · ${chosen}`}
        </button>
      </div>
      <ScrollPage>
        <Suspense
          fallback={
            <div role="status" className="p-6 text-muted">
              Loading…
            </div>
          }
        >
          <Actions
            initial={search.item}
            milestones={{
              filter: {
                ...(search.team === true ? {} : { team: search.team === 'only' }),
                ...(search.source
                  ? { source: search.source as NonNullable<FeedFilter['source']> }
                  : {}),
                ...(search.segment ? { segment: search.segment } : {}),
                ...(search.organisation ? { organisation: search.organisation } : {}),
                ...(search.actor_tag ? { actor_tags: [search.actor_tag] } : {}),
              },
              controls: (
                <>
                  <MemberFilters search={search} set={set} />
                  <TagMenu
                    label="Actor tag"
                    value={search.actor_tag}
                    onChange={(actor_tag) => set({ actor_tag })}
                  />
                  <RangeDays range={search} onChange={set} />
                </>
              ),
              hideControlsOnPhone: !phoneFilters,
              since: search.since ?? '',
              until: search.until ?? '',
              choices,
              onChoicesChange: setChoices,
              member: search.member ?? '',
              onMemberChange: (member) => set({ member: member || undefined }),
              onItemChange: (item) => go({ item: item || undefined }, !item),
              note:
                ignored.length > 0
                  ? `Your ${ignored.length === 1 ? 'filter' : 'filters'} on ${new Intl.ListFormat('en-GB').format(ignored)} only ${ignored.length === 1 ? 'applies' : 'apply'} to contributions.`
                  : undefined,
            }}
          />
        </Suspense>
      </ScrollPage>
    </>
  );
}

export function SegmentActivity({ id }: { id: string }) {
  const [search, setSearch] = useState<ActivitySearch>({ segment: id });
  return (
    <>
      <ToneSummary segment={id} />
      <ActivityList search={{ ...search, segment: id }} onChange={setSearch} />
    </>
  );
}
type ActivitySearch = {
  member?: string | undefined;
  organisation?: string | undefined;
  tone?: ShownTone | undefined;
  segment?: string | undefined;
  actor_tag?: string | undefined;
  tag?: string | undefined;
  source?: string | undefined;
  type?: string | undefined;
  since?: string | undefined;
  until?: string | undefined;
  title?: string | undefined;
  reply?: true | undefined;
  first?: true | undefined;
  exclude_activity_tag?: string | undefined;
  sort?: 'oldest' | 'newest' | undefined;
  started?: boolean | undefined;
  is_contribution?: boolean | undefined;
  team?: true | 'only' | undefined;
  view?: View | undefined;
  /** Presence's range, source connection and Everyone (`team`), when it is the view. */
  days?: 7 | 30 | 90 | undefined;
  from?: string | undefined;
  to?: string | undefined;
  connection?: string | undefined;
};
function ActivityList({
  search,
  onChange,
}: {
  search: ActivitySearch;
  onChange?: (search: ActivitySearch) => void;
}) {
  const navigate = useNavigate();
  const scoped = onChange !== undefined;
  const [windowStart] = useState(() => {
    const at = new Date();
    at.setDate(at.getDate() - 29);
    return localDate(at);
  });
  const [olderThan] = useState(() => new Date(Date.now() - 48 * 3600000).toISOString());
  const { team, initiatedByMember, base, range, replyFilter, firstFilter } = feedFilters(search);
  const reply = useActivityCount(replyFilter);
  const first = useActivityCount(firstFilter);
  const [defaultView, setDefaultView] = useState<View>();
  useEffect(() => {
    if (defaultView === undefined && reply.isSuccess)
      setDefaultView((reply.data.total ?? 0) > 0 ? 'reply' : 'all');
  }, [defaultView, reply.isSuccess, reply.data]);
  const view: View =
    search.view === 'milestones' || (scoped && search.view === 'presence')
      ? 'all'
      : (search.view ??
        (search.reply
          ? 'reply'
          : search.first
            ? 'first'
            : (defaultView ?? ((reply.data?.total ?? 0) > 0 ? 'reply' : 'all'))));
  const filter: FeedFilter =
    view === 'reply'
      ? { ...replyFilter, sort: 'oldest' }
      : view === 'first'
        ? firstFilter
        : {
            ...base,
            ...range,
            // An older "up to" link ends before the default strip even starts.
            since:
              range.since ??
              (search.until && search.until < windowStart ? undefined : localMidnight(windowStart)),
            sort: search.sort,
            firstContribution: search.first,
          };
  const query = useActivityFeed(filter, view !== 'presence' && view !== 'threads');
  // A chosen type may not be a contribution, so its own events are counted.
  const isContribution = search.is_contribution ?? (search.type ? undefined : true);
  const volume = { ...base, isContribution };
  const unit =
    isContribution === undefined ? 'event' : isContribution ? 'contribution' : 'other event';
  const older = useActivityCount(
    { ...replyFilter, until: range.until && range.until < olderThan ? range.until : olderThan },
    view === 'reply' && (!range.since || range.since < olderThan),
  );
  const daily = useActivityDaily(volume, view !== 'presence');
  // The strip deliberately ignores excluded tags. Only that filter needs
  // a separate count for the header, bounded at fetch time.
  const excluded = useActivityCount(
    { ...volume, since: localMidnight(windowStart) },
    view !== 'presence' && !!volume.excludeActivityTags,
    { throughNow: true },
  );
  const settings = useWorkspaceSettings();
  const hours = settings.data?.replySlaHours ?? 4;
  const session = useSession();
  const isOwner = activeWorkspace(session.data)?.role === 'owner';
  const stats = useStats();
  const events = query.data?.pages.flatMap((p) => p.events) ?? [];
  const deliveries = useDeliveriesFor(events.map((e) => e.id));
  const byActivity = new Map<string, Delivery[]>();
  for (const delivery of deliveries.data.deliveries)
    if (delivery.activityId)
      byActivity.set(delivery.activityId, [
        ...(byActivity.get(delivery.activityId) ?? []),
        delivery,
      ]);
  const set = (patch: Partial<ActivitySearch>) =>
    onChange
      ? onChange({ ...search, ...patch })
      : void navigate({
          to: '/activity',
          search: Object.fromEntries(
            // A default tab depends on the live unanswered count. Bookmark the
            // tab the reader actually filtered, even if that count later changes.
            Object.entries({ ...search, view, ...patch }).filter(
              ([, value]) => value !== undefined,
            ),
          ),
        });
  const [filtersCleared, setFiltersCleared] = useState(0);
  const [phoneFilters, setPhoneFilters] = useState(false);
  const [presenceSummary, setPresenceSummary] = useState<string>();
  const [presenceExport, setPresenceExport] = useState<string>();
  const [presenceControls, setPresenceControls] = useState<HTMLDivElement | null>(null);
  const staffSize = useStaffCount().data;
  const messaging = messagingLabel(useConnections().data?.connections ?? []);
  const teamExcluded = staffSize?.total ?? 0;
  const draft = activityRoutingDraft({
    ...search,
    team,
    started: initiatedByMember,
    // Not filtered by source: hand over the one source every event in view
    // came from, so a rule copied from a tag on Push API activity watches the
    // Push API rather than the form's default. A member or a
    // segment hand-off stays on any source: that person's next post may be
    // somewhere else.
    source: search.source ?? (search.member || search.segment ? undefined : uniformSource(events)),
    reply: view === 'reply' ? true : undefined,
    first: view === 'first' ? true : search.first,
  });
  const actions = (
    <div className="flex items-center gap-2">
      {isOwner && (view !== 'presence' || (!search.member && presenceExport)) && (
        <Tooltip
          content="Every row matching these filters, as CSV. Titles and metadata only, never message text."
          docsHref={docsUrl(view === 'presence' ? 'activity/presence' : 'activity')}
        >
          <a
            href={view === 'presence' ? presenceExport : activityExportHref(filter)}
            className="pressable rounded-control border border-input-rule px-3 py-1.5 text-base hover:bg-wash"
          >
            Export CSV
          </a>
        </Tooltip>
      )}
      {view !== 'presence' && (
        <Tooltip
          content={
            isOwner
              ? "Starts a routing rule with this view's filters. Nothing posts until you save it."
              : 'Sending a card needs an owner.'
          }
          docsHref={docsUrl('routing')}
          disabledReason={!isOwner}
        >
          <Control
            disabled={!isOwner}
            onClick={() => void navigate({ to: '/settings', search: draft.search })}
          >
            Send these to {messaging}…
          </Control>
        </Tooltip>
      )}
    </div>
  );
  const days = daily.data?.daily ?? [];
  const totalWindow = volume.excludeActivityTags
    ? excluded.data?.total
    : daily.data?.daily?.reduce((sum, day) => sum + day.count, 0);
  const extraCount = [
    search.tone,
    search.actor_tag,
    search.tag,
    search.title,
    search.view === 'threads' ? search.started === false : search.started,
  ].filter(Boolean).length;
  return (
    <>
      {!scoped && (
        <PageHeader
          title="Activity"
          inlinePhoneActions
          phoneActions={
            view !== 'presence' && (
              <Select
                label="Activity source"
                value={search.source ?? ''}
                onChange={(e) => set({ source: e.target.value || undefined })}
                className="w-28"
              >
                <option value="">All sources</option>
                {Object.keys(stats.data?.identities.bySource ?? {})
                  .sort()
                  .map((kind) => (
                    <option key={kind} value={kind}>
                      {sourceName(kind)}
                    </option>
                  ))}
              </Select>
            )
          }
          summary={
            view === 'presence' ? (
              search.member ? undefined : (
                presenceSummary
              )
            ) : (
              <>
                {view === 'reply' && (
                  <span className="block md:hidden">Questions past your {hours} h window</span>
                )}
                <span className={view === 'reply' ? 'hidden md:inline' : undefined}>
                  {totalWindow === undefined ? '–' : grouped(totalWindow)} {unit}
                  {totalWindow === 1 ? '' : 's'} in the last 30 days
                  {teamExcluded > 0 && (
                    <>
                      {' '}
                      ·{' '}
                      <ScopeStatus
                        value={scopeFromSearch(team)}
                        teamExcluded={teamExcluded}
                        {...(staffSize ? { teamExcludedLabel: memberTotalLabel(staffSize) } : {})}
                      />
                    </>
                  )}
                </span>
              </>
            )
          }
          actions={<div className="hidden md:block">{actions}</div>}
        />
      )}
      {scoped && <div className="flex justify-end px-6 py-2">{actions}</div>}
      <div className="flex min-h-toolbar shrink-0 flex-wrap items-center justify-between border-b border-rule">
        <ViewTabs
          view={view}
          inSegment={scoped}
          counts={{ reply: reply.data?.total, first: first.data?.total }}
          onChange={(view) => set({ view, reply: undefined, first: undefined })}
        />
        {view !== 'presence' && (
          <button
            type="button"
            className="px-4 pb-2 text-fine text-muted md:hidden"
            aria-expanded={phoneFilters}
            onClick={() => setPhoneFilters(!phoneFilters)}
          >
            {/* The chip is folded away with the filters here, so the button names it. */}
            Filters & actions{search.member && ' · Member'}
          </button>
        )}
        {view === 'presence' && <div ref={setPresenceControls} className="ml-auto pr-6" />}
      </div>
      {!scoped && search.organisation && view !== 'presence' && (
        <ToneSummary organisation={search.organisation} />
      )}
      {view !== 'presence' && (
        <>
          <div
            className={cx(
              'flex min-h-toolbar shrink-0 flex-wrap items-center gap-2 px-4 py-2.5 md:px-6',
              !phoneFilters && 'max-md:hidden',
            )}
          >
            <MemberFilters
              search={{ ...search, team }}
              set={set}
              scopes={view === 'threads' ? ['community', 'team'] : undefined}
              scoped={scoped}
            >
              {search.member && (
                <FilterChip label="Member" onRemove={() => set({ member: undefined })} />
              )}
            </MemberFilters>
            {search.is_contribution !== undefined && (
              <FilterChip
                label={search.is_contribution ? 'Contributions only' : 'Other events only'}
                onRemove={() => set({ is_contribution: undefined })}
              />
            )}
            <ChoiceMenu
              label="Type"
              value={search.type}
              display={search.type ? eventVerb(search.type) : undefined}
              options={typeOptions(search.source ? [search.source] : workspaceSources(stats.data))}
              onChange={(type) => set({ type })}
            />
            <FilterMenu
              key={filtersCleared}
              count={extraCount}
              title={search.title}
              onTitle={(title) => set({ title })}
            >
              {(titleBox) => (
                <div className="flex w-64 flex-col gap-3 p-3">
                  <ChoiceMenu
                    label="Tone"
                    value={search.tone}
                    display={search.tone}
                    options={['positive', 'neutral', 'negative', 'mixed', 'unclear'].map(
                      (value) => ({ value, label: value }),
                    )}
                    onChange={(tone) => set({ tone: tone as ShownTone | undefined })}
                  />
                  <TagMenu
                    label="Actor tag"
                    value={search.actor_tag}
                    onChange={(actor_tag) => set({ actor_tag })}
                  />
                  <TagMenu
                    label="Activity tag"
                    value={search.tag}
                    onChange={(tag) => set({ tag })}
                  />
                  {titleBox}
                  <FilterToggle
                    label="Started by the member"
                    on={initiatedByMember === true}
                    onChange={(on) => set({ started: view === 'threads' ? on : on || undefined })}
                  />
                </div>
              )}
            </FilterMenu>
            <div className="grow" />
            <span className="text-fine text-muted">
              {view === 'reply' ? (
                <>
                  Oldest waiting first ·{' '}
                  <Tooltip
                    content="How long a question waits before it counts as unanswered. Change it in Settings → General."
                    docsHref={docsUrl('activity', 'read-the-status-on-a-row')}
                  >{`reply window ${hours} h`}</Tooltip>
                </>
              ) : view === 'threads' ? (
                'Most replies'
              ) : filter.sort === 'oldest' ? (
                'Oldest first'
              ) : (
                'Newest first'
              )}
            </span>
          </div>
          {phoneFilters && <div className="px-4 pb-3 md:hidden">{actions}</div>}
          {!daily.isError && (
            <section
              aria-label="Activity volume"
              aria-busy={daily.isPending}
              className={cx('shrink-0 px-4 pb-4 md:px-6', !phoneFilters && 'max-md:hidden')}
            >
              {daily.isPending ? (
                <div className="flex h-[85px] items-end justify-between">
                  {Array.from({ length: 30 }, (_, i) => `day-${i}`).map((key) => (
                    <Skeleton key={key} className="h-8 w-4" />
                  ))}
                </div>
              ) : (
                days.length > 0 && (
                  <VolumeStrip
                    days={days}
                    formatDate={(date) =>
                      new Date(`${date}T00:00:00`).toLocaleDateString('en-GB', {
                        day: 'numeric',
                        month: 'short',
                      })
                    }
                    {...stripRange(days, search.since, search.until)}
                    label={
                      days.every((d) => d.count === 0)
                        ? `No ${unit}s in the last 30 days`
                        : `LAST 30 DAYS · ${unit.toUpperCase()}S PER DAY`
                    }
                    onCommit={([a, b]) => set({ since: days[a]?.date, until: days[b]?.date })}
                  />
                )
              )}
            </section>
          )}
        </>
      )}
      {view === 'presence' ? (
        <Presence
          memberId={search.member}
          onClearMember={() => set({ member: undefined })}
          onSummary={setPresenceSummary}
          onExport={setPresenceExport}
          controlsContainer={presenceControls}
          scope={{
            days: search.days,
            from: search.from,
            to: search.to,
            connection: search.connection,
            team: search.team === true,
          }}
          onScopeChange={(patch) => {
            // Presence has Community and Everyone; Everyone is the feed's `team=true`.
            const { team, ...rest } = patch;
            set('team' in patch ? { ...rest, team: team ? true : undefined } : rest);
          }}
        />
      ) : view === 'threads' ? (
        <BusiestThreads filter={filter} />
      ) : (
        <ContributionsFeed
          key={JSON.stringify(filter)}
          query={query}
          days={groupByDay(events)}
          events={events}
          deliveriesByActivity={byActivity}
          view={view}
          replyHours={hours}
          olderTotal={range.since && range.since >= olderThan ? 0 : older.data?.total}
          noSources={stats.isSuccess && Object.keys(stats.data.identities.bySource).length === 0}
          clear={() => {
            // A new menu drops a title search still waiting to apply.
            setFiltersCleared((n) => n + 1);
            set({
              source: undefined,
              type: undefined,
              tone: undefined,
              tag: undefined,
              actor_tag: undefined,
              title: undefined,
              since: undefined,
              until: undefined,
              started: undefined,
              is_contribution: undefined,
              member: undefined,
              organisation: undefined,
              exclude_activity_tag: undefined,
              first: undefined,
              reply: undefined,
              team: undefined,
              ...(!scoped ? { segment: undefined } : {}),
            });
          }}
        />
      )}
    </>
  );
}

/**
 * The feed for a filter, on its own: the query, the deliveries behind the
 * routing chips, and the day grouping — what the organisation page's Activity
 * tab draws (ADR 0036), with the same rows as this screen.
 */
export function FeedFor({ filter }: { filter: FeedFilter }) {
  const query = useActivityFeed(filter);
  const events = useMemo(() => (query.data?.pages ?? []).flatMap((p) => p.events), [query.data]);
  const deliveryQuery = useDeliveriesFor(useMemo(() => events.map((e) => e.id), [events]));
  const deliveriesByActivity = useMemo(() => {
    const out = new Map<string, Delivery[]>();
    for (const d of deliveryQuery.data?.deliveries ?? []) {
      // A segment rule's card is about a person, not an activity (ADR 0036).
      if (d.activityId === undefined) continue;
      const list = out.get(d.activityId);
      if (list === undefined) out.set(d.activityId, [d]);
      else list.push(d);
    }
    return out;
  }, [deliveryQuery.data]);
  const days = useMemo(() => groupByDay(events), [events]);
  return (
    <ContributionsFeed
      key={JSON.stringify(filter)}
      query={query}
      days={days}
      events={events}
      deliveriesByActivity={deliveriesByActivity}
    />
  );
}

/** Group by the reader's local day, preserving the requested order across pages. */
function groupByDay(events: ActivityEvent[]): { day: string; events: ActivityEvent[] }[] {
  const out: { day: string; events: ActivityEvent[] }[] = [];
  for (const event of events) {
    const day = dayKey(event.occurredAt);
    const last = out[out.length - 1];
    if (last !== undefined && last.day === day) last.events.push(event);
    else out.push({ day, events: [event] });
  }
  return out;
}

/**
 * Who, and from where: the filters the contribution views and the milestones
 * share. `children` follow the scope.
 */
function MemberFilters({
  search,
  set,
  scopes,
  scoped = false,
  children,
}: {
  search: ActivitySearch;
  set: (patch: Partial<ActivitySearch>) => void;
  scopes?: readonly ScopeValue[] | undefined;
  /** On a segment's own page, where the segment is not a choice. */
  scoped?: boolean;
  children?: ReactNode;
}) {
  const stats = useStats();
  const segments = useSegments();
  return (
    <>
      <Scope
        value={scopeFromSearch(search.team)}
        options={scopes}
        onChange={(value) => set({ team: scopeSearch(value) })}
      />
      {children}
      {/* An organisation's "All" link narrows the feed; say so. */}
      {search.organisation && (
        <FilterChip
          label={`Organization: ${search.organisation.replace(/^[a-z]+:/, '')}`}
          onRemove={() => set({ organisation: undefined })}
        />
      )}
      <ChoiceMenu
        sourceIcons
        label="Source"
        value={search.source}
        display={search.source ? sourceName(search.source) : undefined}
        options={Object.keys(stats.data?.identities.bySource ?? {})
          .sort()
          .map((value) => ({ value, label: sourceName(value) }))}
        onChange={(source) => set({ source })}
      />
      {!scoped && (
        <ChoiceMenu
          label="Segment"
          value={search.segment}
          display={segments.data?.segments.find((s) => s.id === search.segment)?.name}
          options={(segments.data?.segments ?? []).map((s) => ({ value: s.id, label: s.name }))}
          onChange={(segment) => set({ segment })}
        />
      )}
    </>
  );
}

function TagMenu({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string | undefined;
  onChange: (value: string | undefined) => void;
}) {
  const tags = useAllTags();
  return (
    <ChoiceMenu
      label={label}
      value={value}
      display={undefined}
      options={(tags.data ?? []).map((t) => ({ value: t.name, label: t.name }))}
      onChange={onChange}
    />
  );
}

/** A picker that is a chip once something is chosen, as on Members. */
function ChoiceMenu({
  label,
  sourceIcons = false,
  value,
  display,
  options,
  onChange,
}: {
  label: string;
  sourceIcons?: boolean;
  value: string | undefined;
  display: string | undefined;
  options: { value: string; label: string }[];
  onChange: (value: string | undefined) => void;
}) {
  if (value !== undefined) {
    return (
      <FilterChip
        label={display ?? value}
        sourceKind={sourceIcons ? value : undefined}
        onRemove={() => onChange(undefined)}
      />
    );
  }
  return (
    <Menu label={label} align="left">
      {(close) =>
        options.map((o) => (
          <MenuItem
            key={o.value}
            onClick={() => {
              onChange(o.value);
              close();
            }}
          >
            <span className="inline-flex items-center gap-1">
              {sourceIcons && <SourceIcon decorative kind={o.value} size={12} />}
              {o.label}
            </span>
          </MenuItem>
        ))
      }
    </Menu>
  );
}

/**
 * The popover's contents unmount when it closes, so the title being typed is
 * kept here: the last keystroke still applies, with any filter chosen since.
 * Not in the list above it, which would redraw every row on every keystroke.
 */
function FilterMenu({
  count,
  title,
  onTitle,
  children,
}: {
  count: number;
  title: string | undefined;
  onTitle: (title: string | undefined) => void;
  children: (titleBox: ReactNode) => ReactNode;
}) {
  const [draft, setDraft] = useState(title ?? '');
  useEffect(() => setDraft(title ?? ''), [title]);
  const next = draft.trim() || undefined;
  function apply() {
    if (next !== title) onTitle(next);
  }
  const afterPause = useEffectEvent(apply);
  useEffect(() => {
    if (next === title) return;
    const timer = setTimeout(() => afterPause(), 350);
    return () => clearTimeout(timer);
  }, [next, title]);
  return (
    <Menu
      label={
        <span className="flex items-center gap-2">
          <FilterIcon />
          Filter{count ? ` · ${count}` : ''}
        </span>
      }
      align="left"
    >
      {() =>
        children(
          <SearchInput
            label="Title contains"
            placeholder="Search titles"
            title="Searches thread titles only, not message text."
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (isEnter(e)) apply();
            }}
            className="w-[220px]"
          />,
        )
      }
    </Menu>
  );
}

/** Only adjacent events with matching provenance and local date form a run. */
export function collapseActivity(events: ActivityEvent[]): ActivityEvent[][] {
  const runs: ActivityEvent[][] = [];
  for (const event of events) {
    const run = runs.at(-1);
    const previous = run?.at(-1);
    if (
      previous &&
      previous.memberId === event.memberId &&
      previous.source === event.source &&
      previous.type === event.type &&
      previous.ref === event.ref &&
      dayKey(previous.occurredAt) === dayKey(event.occurredAt)
    )
      run?.push(event);
    else runs.push([event]);
  }
  return runs;
}
function ContributionsFeed({
  query,
  days,
  events,
  deliveriesByActivity,
  view = 'all',
  replyHours = 4,
  olderTotal,
  noSources = false,
  clear,
}: {
  query: ReturnType<typeof useActivityFeed>;
  days: { day: string; events: ActivityEvent[] }[];
  events: ActivityEvent[];
  deliveriesByActivity: Map<string, Delivery[]>;
  view?: View;
  replyHours?: number;
  olderTotal?: number | undefined;
  noSources?: boolean;
  clear?: () => void;
}) {
  const [ticked, setSelected] = useState<string[]>([]);
  const [hidden, setHidden] = useState<string[]>([]);
  // A row can leave the list under its tick, once handled here or by somebody else.
  const selected = ticked.filter(
    (id) => !hidden.includes(id) && events.some((event) => event.id === id),
  );
  const groups =
    view === 'reply'
      ? [
          {
            day: 'Waiting 2+ days',
            events: events.filter((e) => Date.now() - Date.parse(e.occurredAt) >= 48 * 3600000),
            count: olderTotal,
          },
          {
            day: `Waiting ${replyHours === 24 ? '1' : `${replyHours} h`}–2 days`,
            events: events.filter((e) => Date.now() - Date.parse(e.occurredAt) < 48 * 3600000),
            count:
              olderTotal === undefined || query.data?.pages[0]?.total === undefined
                ? undefined
                : Math.max(0, query.data.pages[0].total - olderTotal),
          },
        ]
      : days.map((g) => ({ ...g, count: g.events.length }));
  return (
    <>
      {selected.length > 0 && (
        <section
          aria-label="Bulk actions"
          data-bulk-bar=""
          className="floating fixed inset-x-0 bottom-6 max-md:bottom-[calc(var(--mobile-bottom-bar-h,0px)+12px)] z-30 mx-auto flex w-fit items-center gap-2 rounded-panel border border-rule bg-ground px-4 py-2.5"
        >
          <span>{selected.length} selected</span>
          <ActivityTagEditor
            ids={selected}
            after={(submitted) => setSelected((ids) => ids.filter((id) => !submitted.includes(id)))}
          />
          <Control onClick={() => setSelected([])}>Clear</Control>
        </section>
      )}
      <div className="grow overflow-y-auto" aria-busy={query.isPending}>
        {query.isError && (
          <div className="flex flex-col items-center gap-3 px-6 py-10">
            <LoadError what="activity" onRetry={() => void query.refetch()} />
            <Disclosure title="Details" className="max-w-full break-words text-fine text-muted">
              {query.error.message}
            </Disclosure>
          </div>
        )}
        {query.isPending &&
          SKELETON_ROWS.slice(0, 6).map((row) => (
            <div key={row} className="flex gap-4 border-b border-rule px-6 py-3.5">
              <Skeleton round className="size-7" />
              <span className="flex grow flex-col gap-2">
                <Skeleton className="h-3.5 w-52" />
                <Skeleton className="h-3 w-80" />
              </span>
            </div>
          ))}
        {query.isSuccess && events.filter((e) => !hidden.includes(e.id)).length === 0 && (
          <div className="flex flex-col items-center gap-3 px-6 py-8 text-base text-muted">
            {noSources ? (
              <>
                No activity yet
                <Link to="/sources" className="text-accent-text">
                  Connect a source
                </Link>
              </>
            ) : view === 'reply' ? (
              'Nothing is waiting.'
            ) : view === 'first' ? (
              'No first contributions in this range.'
            ) : (
              <>
                No activity matches these filters.
                {clear && (
                  <Control variant="ghost" onClick={clear}>
                    Clear filters
                  </Control>
                )}
              </>
            )}
          </div>
        )}
        {groups
          .filter((g) => g.events.some((e) => !hidden.includes(e.id)))
          .map(({ day, events: rows, count }) => (
            <Fragment key={day}>
              {/* A group head with its count (DESIGN.md rule 4), sentence case. */}
              <h2 className="flex items-baseline gap-2 border-b border-rule bg-panel px-6 py-2">
                <span className="text-base font-semibold text-ink">{day}</span>{' '}
                <span className="text-fine text-muted">
                  ·{' '}
                  {count === undefined
                    ? '–'
                    : grouped(
                        Math.max(0, count - rows.filter((e) => hidden.includes(e.id)).length),
                      )}
                </span>
              </h2>
              {collapseActivity(rows.filter((e) => !hidden.includes(e.id))).map((run) => (
                <ActivityRun
                  key={run[0]?.id}
                  events={run}
                  deliveries={deliveriesByActivity}
                  selected={selected}
                  toggle={(id) =>
                    setSelected((ids) =>
                      ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id],
                    )
                  }
                  waiting={view === 'reply'}
                  onHidden={(ids, hide) =>
                    setHidden((current) =>
                      hide
                        ? [...new Set([...current, ...ids])]
                        : current.filter((id) => !ids.includes(id)),
                    )
                  }
                />
              ))}
            </Fragment>
          ))}
      </div>
      {query.isSuccess && events.length > 0 && (
        <div className="flex h-footer shrink-0 items-center gap-3 border-t border-rule px-6">
          {query.hasNextPage && (
            <Control onClick={() => void query.fetchNextPage()} disabled={query.isFetching}>
              {query.isFetching ? 'Loading…' : 'Show more'}
            </Control>
          )}
          <span className="text-fine text-muted">
            {grouped(events.filter((e) => !hidden.includes(e.id)).length)} of{' '}
            {query.data.pages[0]?.total === undefined ? '–' : grouped(query.data.pages[0].total)}
            {view === 'reply' ? ' waiting' : ''}
          </span>
        </div>
      )}
    </>
  );
}
function ActivityRun({
  events,
  deliveries,
  selected,
  toggle,
  waiting,
  onHidden,
}: {
  events: ActivityEvent[];
  deliveries: Map<string, Delivery[]>;
  selected: string[];
  toggle: (id: string) => void;
  waiting: boolean;
  onHidden: (ids: string[], hide: boolean) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const event = events[0];
  if (!event) return null;
  return (
    <>
      <Row
        event={event}
        run={events}
        deliveries={events.flatMap((e) => deliveries.get(e.id) ?? [])}
        selected={events.every((e) => selected.includes(e.id))}
        toggle={() =>
          events
            .filter(
              (e) => events.every((row) => selected.includes(row.id)) || !selected.includes(e.id),
            )
            .forEach((e) => {
              toggle(e.id);
            })
        }
        waiting={waiting}
        onHidden={onHidden}
        expanded={expanded}
        expand={() => setExpanded((v) => !v)}
      />
      {expanded && (
        <div className="pl-[38px]">
          {events.map((e) => (
            <Row
              key={e.id}
              event={e}
              run={[e]}
              deliveries={deliveries.get(e.id) ?? []}
              selected={selected.includes(e.id)}
              toggle={() => toggle(e.id)}
              waiting={waiting}
              onHidden={onHidden}
            />
          ))}
        </div>
      )}
    </>
  );
}
function Row({
  event,
  run,
  deliveries,
  selected,
  toggle,
  waiting,
  onHidden,
  expanded,
  expand,
}: {
  event: ActivityEvent;
  run: ActivityEvent[];
  deliveries: readonly Delivery[];
  selected: boolean;
  toggle: () => void;
  waiting: boolean;
  onHidden: (ids: string[], hide: boolean) => void;
  expanded?: boolean;
  expand?: () => void;
}) {
  const phone = usePhone();
  const name = event.actorName ?? event.actor;
  const href = activityHref(event);
  const ref = event.ref?.replace(/^https?:\/\//i, '') || event.ref;
  // A channel or a repository says where. A full address is what Open ↗ is
  // for, unless the row has no title and the address is all that tells two
  // stars apart.
  const place = ref && (!event.title || !/^https?:\/\//i.test(event.ref ?? '')) ? ref : '';
  const role = [event.actorTitle, event.actorOrganisation].filter(Boolean).join(', ');
  const actorTags = event.actorTags ?? [];
  const session = useSession();
  const owner = activeWorkspace(session.data)?.role === 'owner';
  const canWrite = useCanWrite();
  const tag = useActivityTag();
  const toast = useToast();
  const navigate = useNavigate();
  const [routing, setRouting] = useState(false);
  const [sent, setSent] = useState<string>();
  const handled = run.every((activity) => activity.tags?.includes('handled'));
  const ids = run.map((e) => e.id);
  const review = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.GET('/v1/members/{id}/review', { params: { path: { id: event.memberId } } }),
      ),
    onSuccess: (result) => {
      const item = result.items[0];
      void navigate({ to: '/review', search: item ? { item: item.id } : {} });
      if (!item) toast({ message: 'Already decided' });
    },
    onError: (e) => toast({ message: e.message, tone: 'error' }),
  });
  const mark = async () => {
    if (waiting) onHidden(ids, true);
    try {
      await tag.mutateAsync({ ids, tag: 'handled' });
      toast({
        message: 'Marked handled',
        action: {
          label: 'Undo',
          run: async () => {
            try {
              await tag.mutateAsync({ ids, tag: 'handled', remove: true });
              onHidden(ids, false);
            } catch (error) {
              toast({
                message: error instanceof Error ? error.message : String(error),
                tone: 'error',
              });
            }
          },
        },
      });
    } catch (error) {
      const code = error instanceof ApiError ? error.code : undefined;
      if (code !== 'NOT_FOUND') onHidden(ids, false);
      toast({
        message:
          code === 'NOT_FOUND'
            ? 'This conversation is no longer in the workspace'
            : code === 'FORBIDDEN'
              ? 'You need write access to mark handled.'
              : error instanceof Error
                ? error.message
                : String(error),
        tone: 'error',
      });
    }
  };

  return (
    <>
      {/*
        DESIGN.md, "Rows": two lines on each side and no more. Who on the left
        (name, then role and one tag), what in the middle (the title, then one
        muted line of where and what kind), when on the right. Every first
        line is 14/18 and every second line is 18px tall, so the columns line
        up across the row and from row to row. On a touch phone the checkbox
        is always shown, so the row leaves room for it.
      */}
      <article className="group relative grid min-h-row grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 border-b border-rule px-4 py-3.5 hover:bg-wash focus-within:bg-wash max-md:[@media(hover:none)]:pl-11 md:grid-cols-[minmax(6rem,22%)_minmax(0,1fr)_auto] md:gap-x-4 md:gap-y-1 md:px-6 md:py-2">
        {canWrite && (
          <Checkbox
            aria-label={
              run.length > 1
                ? `Select ${run.length} activities starting ${event.id}`
                : `Select activity ${event.id}`
            }
            checked={selected}
            onChange={toggle}
            className="absolute left-1 opacity-0 group-hover:opacity-100 focus:opacity-100 checked:opacity-100 [@media(hover:none)]:opacity-100 max-md:[@media(hover:none)]:left-4"
          />
        )}
        <div className="flex min-w-0 items-center gap-2.5">
          <Avatar name={name} size={28} className="max-md:!size-6" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <Link
              to="/members/$id"
              params={{ id: event.memberId }}
              className="truncate text-base font-medium text-ink hover:underline md:text-row"
            >
              {name}
            </Link>
            {phone && (
              <span className="truncate text-fine text-muted md:hidden">
                {[sourceName(event.source), place].filter(Boolean).join(' · ')}
              </span>
            )}
            {(role || actorTags.length > 0) && (
              <span className="hidden h-[18px] min-w-0 items-center gap-1.5 text-fine text-muted md:flex">
                {role && <span className="truncate">{role}</span>}
                {actorTags[0] && (
                  <span className="min-w-0 max-w-[96px] shrink-0">
                    <Tag>{actorTags[0]}</Tag>
                  </span>
                )}
                <More count={actorTags.length - 1} names={actorTags.slice(1)} />
              </span>
            )}
          </div>
        </div>
        <div className="col-span-full row-start-2 flex min-w-0 grow flex-col gap-0.5 md:col-span-1 md:row-auto">
          <div className="flex min-w-0 items-baseline gap-2">
            {run.length > 1 ? (
              <>
                <span className="truncate text-row font-medium text-ink">
                  {run.length}{' '}
                  {event.type === 'pr' || event.type === 'pull_request'
                    ? 'pull requests'
                    : `${event.type.replaceAll('_', ' ')} events`}
                  {ref ? ` in ${ref}` : ''}
                </span>
                <button
                  type="button"
                  className="shrink-0 text-base text-accent-text"
                  aria-expanded={expanded}
                  onClick={expand}
                >
                  {expanded ? 'hide' : `show ${run.length}`}
                </button>
              </>
            ) : (
              <span
                className={cx(
                  'line-clamp-2 text-title font-medium md:block md:truncate md:text-row',
                  event.title ? 'text-ink' : 'text-muted',
                )}
                title={event.title ?? undefined}
              >
                {event.title || eventVerb(event.type)}
              </span>
            )}
          </div>
          <div className="hidden h-[18px] min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap text-fine text-muted md:flex">
            <SourceIcon decorative kind={event.source} size={12} />
            <span className="truncate">
              {[
                run.length === 1 && event.title ? eventVerb(event.type) : '',
                sourceName(event.source),
                place,
              ]
                .filter(Boolean)
                .join(' · ')}
              {run.length > 1 &&
                ` · ${run
                  .slice(0, 2)
                  .map((e) => e.title)
                  .filter(Boolean)
                  .join(', ')}${run.length > 2 ? `, +${run.length - 2}` : ''}`}
            </span>
            <Status deliveries={deliveries} />
            {sent && <span className="shrink-0 text-ink">· Sent → {sent}</span>}
            {!waiting && run.some((activity) => activity.needsReply) && (
              <Tooltip content={VIEW_HELP.reply} docsHref={VIEW_DOCS.reply} mark="none">
                <span className="shrink-0 text-ink">Needs a reply</span>
              </Tooltip>
            )}
            {event.firstContribution && (
              <Tooltip content={VIEW_HELP.first} docsHref={VIEW_DOCS.first} mark="none">
                <span className="shrink-0 text-accent-text">first contribution</span>
              </Tooltip>
            )}
            {(event.pendingReview ?? 0) > 0 && (
              <Tooltip
                content="The matcher thinks this may be someone already in the community. Click to review the pair."
                docsHref={docsUrl('members/matching')}
                mark="none"
              >
                <button
                  type="button"
                  onClick={() => review.mutate()}
                  disabled={review.isPending}
                  className="shrink-0 text-muted hover:text-ink hover:underline"
                >
                  possible duplicate
                </button>
              </Tooltip>
            )}
            {run.length === 1 && event.attribution && <ViaTag via={event.attribution} />}
            {run.length === 1 && event.reportedSource && (
              <ReportedTag from={event.reportedSource} on={event.source} />
            )}
            {event.tone && (
              <span
                className="shrink-0"
                title={
                  toneIsSure(event.tone.confidence)
                    ? `Confidence ${Math.round(event.tone.confidence * 100)}%`
                    : `Leaning ${event.tone.label}, confidence ${Math.round(event.tone.confidence * 100)}%`
                }
              >
                Tone: {shownTone(event.tone)}
                {!event.toneCalibrated && ' · uncalibrated'}
              </span>
            )}
          </div>
        </div>
        {/* The row's second anchor (rule 5): how long it has waited, or when. */}
        <span
          title={event.occurredAt}
          className={cx(
            'col-start-2 row-start-1 text-right text-base tabular-nums md:col-start-3 md:group-hover:hidden md:group-focus-within:hidden md:[@media(hover:none)]:hidden',
            waiting ? 'font-medium text-danger md:text-ink' : 'text-muted',
          )}
        >
          {waiting
            ? `${run.length > 1 ? 'oldest ' : ''}open ${waitingAge(run)}`
            : ago(event.occurredAt)}
        </span>
        {/* Row actions appear on hover or focus (DESIGN.md rule 5), so a page
            of 25 rows is not 50 buttons. A checked row keeps them. */}
        <div className="col-span-full row-start-3 flex items-center justify-start gap-2 md:col-span-1 md:col-start-3 md:row-start-1 md:sr-only md:justify-end md:gap-1.5 group-hover:not-sr-only group-hover:flex group-focus-within:not-sr-only group-focus-within:flex [@media(hover:none)]:not-sr-only [@media(hover:none)]:flex">
          {run.length > 1 && run.some((e) => activityHref(e)) ? (
            <button
              type="button"
              className={cx(
                'flex h-9 items-center rounded-control bg-accent-wash px-3 text-base text-accent-text md:h-auto md:bg-transparent md:px-1.5 md:py-1 md:text-fine',
                phone && 'pressable',
              )}
              onClick={() => {
                for (const activity of run) {
                  const url = activityHref(activity);
                  if (url) window.open(url, '_blank', 'noopener,noreferrer');
                }
              }}
            >
              Open ↗
            </button>
          ) : (
            href && (
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className={cx(
                  'flex h-9 items-center rounded-control bg-accent-wash px-3 text-base text-accent-text md:h-auto md:bg-transparent md:px-1.5 md:py-1 md:text-fine',
                  phone && 'pressable',
                )}
              >
                {phone ? `Reply in ${sourceName(event.source)} ↗` : 'Open ↗'}
              </a>
            )
          )}
          <Tooltip
            content={
              owner
                ? "Send this person's card, with this thread, to a Slack or Teams channel or a teammate, or send them and this activity to an agent."
                : 'Sending a card needs an owner.'
            }
            docsHref={docsUrl('routing/member-card')}
            disabledReason={!owner}
          >
            <Control
              disabled={!owner}
              className="h-9 px-3 text-base md:h-auto md:px-2 md:py-1 md:text-fine"
              aria-label="Route…"
              onClick={() => setRouting(true)}
            >
              <span className="md:hidden">Route</span>
              <span className="hidden md:inline">Route…</span>
            </Control>
          </Tooltip>
          <WriteAccess>
            <Tooltip
              content={
                'Tags the thread “handled” so it leaves Needs a reply. Undo from the toast, or remove the tag later.'
              }
              docsHref={docsUrl('activity', 'tag-a-conversation')}
            >
              <Control
                className="h-9 px-3 text-base md:h-auto md:px-2 md:py-1 md:text-fine"
                disabled={tag.isPending || handled}
                aria-label={tag.isPending ? 'Handling…' : 'Mark handled'}
                onClick={mark}
              >
                {tag.isPending ? (
                  'Handling…'
                ) : (
                  <>
                    <span className="md:hidden">Handled</span>
                    <span className="hidden md:inline">Mark handled</span>
                  </>
                )}
              </Control>
            </Tooltip>
          </WriteAccess>
          <div className="hidden md:block">
            <ActivityTagEditor ids={ids} align="right" />
          </div>
        </div>
        {!!event.tags?.length && (
          <div className="col-start-2 col-end-[-1] flex flex-wrap gap-1.5">
            {event.tags.map((tag) => (
              <ActivityTagRemove key={tag} id={event.id} tag={tag} />
            ))}
          </div>
        )}
      </article>
      {routing && (
        <RouteActivity
          events={run}
          name={name ?? run[0]?.memberId ?? 'Member'}
          onClose={() => setRouting(false)}
          onSent={(destination) => {
            setSent(destination);
            setRouting(false);
          }}
        />
      )}
    </>
  );
}

function waitingAge(events: ActivityEvent[]) {
  const hours = Math.max(
    1,
    Math.floor((Date.now() - Math.min(...events.map((e) => Date.parse(e.occurredAt)))) / 3600000),
  );
  const value = hours < 24 ? hours : Math.floor(hours / 24);
  const unit = hours < 24 ? 'hour' : 'day';
  return counted(value, unit);
}

function RouteActivity({
  events,
  name,
  onClose,
  onSent,
}: {
  events: ActivityEvent[];
  name: string;
  onClose: () => void;
  onSent: (destination: string) => void;
}) {
  const phone = usePhone();
  const [targetSearch, setTargetSearch] = useState('');
  const picker = useSendCard();
  const agentDraft = useAgentDraft();
  const connections = useConnections();
  const toast = useToast();
  // Slack, or (owners only, as on the server) an agent: the member and one
  // activity of this run, sent once — an agent run is not a channel card per
  // message. The one sent is the question: the run's opening message. A run is
  // one member's messages in one thread, so when they started the thread its
  // root is their earliest message here (a Slack root's ts names the thread and
  // precedes every reply; elsewhere the root is the thread's earliest event);
  // when somebody else started it, their earliest message is the closest thing.
  const canSendToAgent = useCanSendToAgent();
  const [target, setTarget] = useState<'slack' | 'agent'>('slack');
  const sendToAgent = useSendMemberToAgent();
  const lead = events.reduce((earliest, event) =>
    Date.parse(event.occurredAt) < Date.parse(earliest.occurredAt) ? event : earliest,
  );
  const [keys] = useState(() => new Map<string, string>());
  const [completed] = useState(() => new Set<string>());
  const [progress, setProgress] = useState(0);
  const [resumeAt, setResumeAt] = useState<number>();
  const [lifecycle] = useState(() => ({ controller: new AbortController() }));
  useEffect(() => {
    lifecycle.controller = new AbortController();
    return () => lifecycle.controller.abort();
  }, [lifecycle]);
  const pause = async (seconds: number, signal: AbortSignal) => {
    signal.throwIfAborted();
    setResumeAt(Date.now() + seconds * 1000);
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', cancel);
        resolve();
      }, seconds * 1000);
      signal.addEventListener('abort', cancel, { once: true });
    });
    setResumeAt(undefined);
  };
  const destination = picker.options.find((t) => t.id === picker.destination);
  const label = destination ? `${picker.kind === 'channel' ? '#' : ''}${destination.name}` : '';
  const send = useMutation({
    mutationFn: async () => {
      if (!picker.chosen || !destination) throw new Error('Choose a destination.');
      const signal = lifecycle.controller.signal;
      let result: Json200<'send_member_card'> | undefined;
      let sentNow = false;
      let count = 0;
      setProgress(0);
      for (const event of events) {
        const requestKey = JSON.stringify([
          event.id,
          picker.chosen,
          picker.kind,
          picker.destination,
          picker.note.trim(),
        ]);
        if (completed.has(requestKey)) {
          setProgress(++count);
          continue;
        }
        // The server's guard is per member, even for activity-specific cards.
        if (sentNow) await pause(60, signal);
        signal.throwIfAborted();
        if (!keys.has(requestKey)) keys.set(requestKey, crypto.randomUUID());
        while (true) {
          signal.throwIfAborted();
          const response = await api.POST('/v1/members/{id}/send-card', {
            signal,
            params: { path: { id: event.memberId } },
            body: {
              connection_id: picker.chosen,
              activity_id: event.id,
              idempotency_key: keys.get(requestKey) as string,
              ...(picker.kind === 'channel'
                ? { channel_id: picker.destination }
                : { user_id: picker.destination }),
              ...(picker.note.trim() ? { note: picker.note.trim() } : {}),
            },
          });
          if (response.response.status === 429) {
            const header = response.response.headers.get('Retry-After');
            const seconds = header === null ? NaN : Number(header);
            const delay = Number.isFinite(seconds)
              ? seconds
              : (Date.parse(header ?? '') - Date.now()) / 1000;
            await pause(Number.isFinite(delay) && delay > 0 ? delay : 60, signal);
            continue;
          }
          result = unwrap(response);
          break;
        }
        if (!result.sent) throw new Error(result.reason ?? 'Could not send.');
        completed.add(requestKey);
        sentNow = true;
        setProgress(++count);
      }
      return result;
    },
    onSuccess: (result) => {
      const link = result && messageLink(result, picker.targets.data?.details);
      toast({
        message: `Sent to ${label}`,
        ...(result && link
          ? {
              action: {
                label: `View in ${receiptProvider(result.channelId)}`,
                run: () => {
                  window.open(link, '_blank', 'noopener,noreferrer');
                },
              },
            }
          : {}),
      });
      if (!lifecycle.controller.signal.aborted) onSent(label);
    },
  });
  return (
    <Overlay
      title={
        target === 'agent'
          ? `Send ${name}’s activity to an agent`
          : phone
            ? 'Send to a colleague'
            : `Route ${name}’s ${events.length === 1 ? 'card' : `${events.length} cards`}`
      }
      onClose={() => {
        if (!send.isPending && !sendToAgent.isPending) onClose();
      }}
      width="max-w-[560px]"
    >
      <div className="md:hidden">
        <p className="mt-2 line-clamp-2 text-base text-muted">
          {name} · {lead.title || eventVerb(lead.type)}
        </p>
      </div>
      {canSendToAgent && (
        <SendTargetTabs
          service={messagingLabel(picker.postable)}
          target={target}
          disabled={send.isPending || sendToAgent.isPending}
          onChange={setTarget}
        />
      )}
      {target === 'agent' ? (
        <AgentPane
          draft={agentDraft}
          subject="activity"
          busy={sendToAgent.isPending}
          onClose={onClose}
          onSend={async (destination) => {
            const result = await sendToAgent.mutateAsync({
              memberId: lead.memberId,
              activityId: lead.id,
              ...destination,
            });
            toast(agentSendToast(`${name}’s activity`, destination.destinationId, result));
            onClose();
          }}
        />
      ) : (
        <>
          {connections.isPending ? (
            <div role="status" aria-label="Loading messaging connections">
              <Skeleton className="h-8" />
            </div>
          ) : connections.isError ? (
            <ErrorLine onRetry={() => void connections.refetch()}>
              Could not read messaging connections.
            </ErrorLine>
          ) : picker.postable.length === 0 ? (
            <>
              <p>Connect Slack or Teams to send cards.</p>
              <Link
                to="/sources/connect/$kind"
                params={{ kind: 'slack' }}
                className="text-accent-text"
              >
                Connect Slack
              </Link>
              {' · '}
              <Link
                to="/sources/connect/$kind"
                params={{ kind: 'teams' }}
                className="text-accent-text"
              >
                Connect Microsoft Teams
              </Link>
            </>
          ) : (
            <>
              <div className="md:hidden">
                <SearchInput
                  phone
                  label="Find channel or teammate"
                  placeholder="Another channel or teammate"
                  value={targetSearch}
                  onChange={(event) => setTargetSearch(event.target.value)}
                />
              </div>
              <SlackTargetPicker
                connections={picker.postable}
                connectionsLoaded={picker.connectionsLoaded}
                connectionId={picker.chosen}
                onConnectionChange={(id) => {
                  picker.setConnectionId(id);
                  picker.setDestination('');
                }}
                kind={picker.kind}
                onKindChange={(k) => {
                  picker.setKind(k);
                  picker.setDestination('');
                }}
                value={picker.destination}
                onChange={picker.setDestination}
                targets={picker.targets}
                search={targetSearch}
                disabled={send.isPending}
                help="Cards can go to a channel or your own team; never to community members."
                docsHref={docsUrl('routing/member-card', 'who-you-can-send-to')}
              />
              <CardNote
                label="Note (optional)"
                disabled={send.isPending}
                value={picker.note}
                problem={picker.noteProblem}
                onChange={picker.setNote}
              />
            </>
          )}
          {(send.isPending || progress > 0) && (
            <p role="status" className="text-fine text-muted">
              {progress} of {events.length} cards sent
              {send.isPending &&
                resumeAt &&
                ` · Resuming at ${new Date(resumeAt).toLocaleTimeString()}`}
            </p>
          )}
          {send.isError && (
            <ErrorLine>
              {send.error instanceof ApiError && send.error.code === 'FORBIDDEN'
                ? 'Sending a card needs an owner.'
                : send.error.message}
            </ErrorLine>
          )}
          <div className="flex flex-col-reverse justify-end gap-2 md:flex-row">
            <Control onClick={onClose} disabled={send.isPending}>
              Cancel
            </Control>
            <Control
              className="max-md:w-full max-md:bg-accent max-md:text-on-accent"
              disabled={send.isPending || !!picker.noteProblem || !destination}
              onClick={() => send.mutate()}
            >
              {send.isPending
                ? 'Sending…'
                : `Send${events.length > 1 ? ` ${events.length} cards` : ''} to ${label || messagingLabel(picker.postable)}`}
            </Control>
          </div>
        </>
      )}
    </Overlay>
  );
}

/**
 * The thread's name, linked when the connector gave a URL we would follow.
 *
 * `event.url` is `ref` when `ref` happens to be a link, and `ref` is whatever a
 * connector wrote — a GitHub API URL, a Discourse permalink, a CSV cell, a
 * string a caller pushed to `/community/v1`. So it goes through `safeHref` like
 * every other stored URL in this app. A scheme we will not follow leaves the
 * title as plain text rather than dropping it: the title is the useful part and
 * the link was only ever a convenience.
 */
function Title({ title, url }: { title: string; url?: string | undefined }) {
  const href = activityHref({ ...(url ? { url } : {}) });
  if (href === undefined) return <p className="text-nav text-ink">{title}</p>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="w-max text-nav text-ink hover:underline"
    >
      {title}
    </a>
  );
}

function Status({ deliveries }: { deliveries: readonly Delivery[] }) {
  const sent = deliveries.filter((d) => d.status === 'sent');
  const first = sent[0];
  if (first) {
    const channel = deliveryLabel(first);
    return (
      <Tooltip content={`Posted to ${channel} by the routing rule.`} docsHref={docsUrl('routing')}>
        <span className="shrink-0 text-ink">
          · Routed → {channel}
          {sent.length > 1 ? ` +${sent.length - 1}` : ''}
        </span>
      </Tooltip>
    );
  }
  const stuck = deliveries.find((d) => d.status === 'skipped' || d.status === 'failed');
  if (stuck)
    return (
      <Tooltip
        content={stuck.error ? uiErrorText(stuck.error) : 'No reason was recorded.'}
        docsHref={docsUrl('routing')}
      >
        <span className="shrink-0 text-ink">· Could not send</span>
      </Tooltip>
    );
  return deliveries.length > 0 ? <span className="shrink-0">· Sending…</span> : null;
}

/** A thread's reference is a key, never a name: say where it is instead. */
function untitledThread({ source, ref }: { source: string; ref?: string | undefined }) {
  const href = activityHref(ref ? { ref } : {});
  if (href) {
    const { host, pathname } = new URL(href);
    return /@|%40/.test(pathname) ? host : host + pathname;
  }
  // Slack's webhooks give a bare channel ID, and a group DM's name lists its members.
  return ref && /^#(?!mpdm-)[\p{L}\p{N}_.-]+$/iu.test(ref)
    ? `Thread in ${ref}`
    : `Untitled ${sourceName(source)} thread`;
}

function BusiestThreads({ filter }: { filter: FeedFilter }) {
  const query = useBusyThreads(filter);
  const threads = query.data?.pages.flatMap((page) => page.threads) ?? [];
  return (
    <div className="grow overflow-y-auto px-6 py-4">
      {query.isPending && <p className="text-base text-muted">Loading threads…</p>}
      <ErrorLine>{query.error?.message}</ErrorLine>
      {!query.isPending && !query.isError && !threads.length && (
        <p className="text-base text-muted">No threads match these filters.</p>
      )}
      {threads.map((thread) => (
        <article
          key={`${thread.connectionId}:${thread.threadRef}`}
          className="flex flex-col gap-1 border-b border-rule py-3 md:flex-row md:items-center md:justify-between md:gap-6"
        >
          <div className="min-w-0">
            <div className="truncate">
              <Title title={thread.title ?? untitledThread(thread)} url={thread.ref} />
            </div>
            <p className="text-fine text-muted">
              {sourceName(thread.source)} · {ago(thread.lastActivityAt)}
              {thread.answered ? ' · answered' : ''}
            </p>
          </div>
          <p className="shrink-0 text-base text-ink">
            {/* Nothing to say about tone until a judgment provider has read the thread. */}
            {thread.tone && `Tone: ${thread.tone} · ${thread.negative} negative · `}
            {counted(thread.replies, 'reply', 'replies')} ·{' '}
            {counted(thread.participants, 'participant')}
          </p>
        </article>
      ))}
      {query.hasNextPage && (
        <Control
          className="mt-4"
          disabled={query.isFetching}
          onClick={() => void query.fetchNextPage()}
        >
          Show more
        </Control>
      )}
    </div>
  );
}

/** Its own component, so only an open menu asks for the tags. */
function TagSuggestions({ id }: { id: string }) {
  const tags = useTags();
  const canTag = useCanTag();
  return (
    <datalist id={id}>
      {tags.data?.tags
        .filter((tag) => canTag(tag.name))
        .map((tag) => (
          <option key={tag.id} value={tag.name} />
        ))}
    </datalist>
  );
}

function ActivityTagEditor({
  ids,
  after,
  align = 'left',
}: {
  ids: string[];
  after?: (submitted: string[]) => void;
  align?: 'left' | 'right';
}) {
  const mutation = useActivityTag();
  const canWrite = useCanWrite();
  const [tag, setTag] = useState('');
  const suggestions = useId();
  if (!canWrite) return null;
  return (
    <Menu label="Tag" align={align}>
      {(close) => (
        <form
          className="p-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (mutation.isPending) return;
            mutation.mutate(
              { ids, tag: tag.trim() },
              {
                onSuccess: () => {
                  after?.(ids);
                  close();
                },
              },
            );
          }}
        >
          <TextInput
            autoFocus
            aria-label="Activity tag name"
            placeholder="Find or create a tag"
            list={suggestions}
            disabled={mutation.isPending}
            value={tag}
            onChange={(e) => setTag(e.target.value)}
          />
          <TagSuggestions id={suggestions} />
          <Control type="submit" disabled={!tag.trim() || mutation.isPending}>
            Apply tag
          </Control>
          <ErrorLine>{mutation.error?.message}</ErrorLine>
        </form>
      )}
    </Menu>
  );
}
function ActivityTagRemove({ id, tag }: { id: string; tag: string }) {
  const canWrite = useCanWrite();
  const mutation = useActivityTag();
  const toast = useToast();
  return (
    <span className={cx('shrink-0', mutation.isPending && 'opacity-45')}>
      <Tag
        {...(canWrite && {
          removeLabel: `Remove activity tag ${tag}`,
          onRemove: () =>
            mutation.mutate(
              { ids: [id], tag, remove: true },
              { onError: (e) => toast({ message: e.message, tone: 'error' }) },
            ),
        })}
      >
        {tag}
      </Tag>
    </span>
  );
}

const stripDate = (date: string) =>
  new Date(`${date}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

/**
 * Where `since`/`until` fall on the thirty-day strip. A range that starts or
 * ends off the strip is still said in its own dates, and one that misses it
 * entirely selects no bars, rather than pretending to be the strip's first day.
 */
export function stripRange(
  days: readonly { date: string }[],
  since: string | undefined,
  until: string | undefined,
): { range: readonly [number, number]; rangeLabel?: string; outside?: boolean } {
  const last = days.length - 1;
  const first = days[0]?.date ?? '';
  const end = days[last]?.date ?? '';
  const startIndex = since ? days.findIndex((d) => d.date >= since) : 0;
  const after = until ? days.findIndex((d) => d.date > until) : -1;
  const endIndex = !until ? last : after === -1 ? last : after - 1;
  const outside = startIndex === -1 || endIndex === -1 || startIndex > endIndex;
  const offStrip = (since !== undefined && since < first) || (until !== undefined && until > end);
  const rangeLabel =
    outside || offStrip
      ? since
        ? `Showing ${stripDate(since)} – ${until ? stripDate(until) : 'today'}`
        : `Showing up to ${stripDate(until ?? end)}`
      : undefined;
  if (outside) return { range: [0, last], outside: true, ...(rangeLabel ? { rangeLabel } : {}) };
  return { range: [startIndex, endIndex], ...(rangeLabel ? { rangeLabel } : {}) };
}
