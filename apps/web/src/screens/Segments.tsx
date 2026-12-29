import { counted, people } from '../lib/counted.js';
import { compareFieldEdit } from '../lib/field-edit.js';
import { isMessagingConnection, messagingLabel, provider } from '../lib/messaging.js';
/**
 * Segment screens: saved audiences, movement and a live filter editor.
 * Headlines describe the community. Previews and the Members tab follow the selected audience.
 */

import { hashKey, useInfiniteQuery, useIsMutating } from '@tanstack/react-query';
import { Link, useBlocker, useNavigate, useSearch } from '@tanstack/react-router';
import {
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ApiError, api, unwrap } from '../api/client.js';
import { useCanWrite } from '../api/permissions.js';
import { useStaffCount } from '../api/queries/member-views.js';
import {
  membersExportHref,
  useAllTags,
  useConnections,
  useCreateRoutingRule,
  useCreateSink,
  useDiscoveredTargets,
  useMember,
  useStats,
  useUpdateSink,
  useVerifySink,
} from '../api/queries.js';
import {
  type SegmentHistoryOptions,
  type SegmentStatus,
  type SegmentStatusDef,
  type SegmentTransition,
  type SegmentView,
  useAppendSegmentStatus,
  usePinSegment,
  useRefreshSegment,
  useSaveSegment,
  useSegmentFields,
  useSegmentHistory,
  useSegmentPages,
  useSegmentPresence,
  useSegmentPreview,
  useSegmentStatus,
} from '../api/segments.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { importRouteChunk } from '../lib/chunk-reload.js';
import { docsUrl } from '../lib/docs.js';
import { isNetworkError, NETWORK_ERROR_MESSAGE } from '../lib/error-copy.js';
import { decodeFilter, encodeFilter } from '../lib/filter-url.js';
import { memberTotalLabel } from '../lib/member-total.js';
import { GONE_QUIET_FILTER } from '../lib/member-views.js';
import {
  type BuilderNode,
  conditionsOf,
  describeDefinition,
  describeFilter,
  filterIsReady,
  hasLegacy,
  isAll,
  isAny,
  isCondition,
  legacyRows,
  legacyToFilter,
  type SegmentDefinition,
  type SegmentFieldDescriptor,
  type SegmentFilter,
  toBuilderRoot,
  toFilter,
} from '../lib/segment-filter.js';
import { localFormatter, localHourMinute, shortAgo } from '../lib/since.js';
import { Field, Select, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { Overlay } from '../ui/Overlay.js';
import {
  Avatar,
  Control,
  controlClass,
  cx,
  Menu,
  MenuItem,
  More,
  MoreMenu,
  menuRow,
  Tag,
} from '../ui/primitives.js';
import { Scope, scopeFromSearch, scopeSearch } from '../ui/Scope.js';
import {
  DETAIL_TABS,
  grouped,
  MobileActionBar,
  Page,
  PageHeader,
  ScrollPage,
  usePhone,
} from '../ui/Shell.js';
import { Skeleton } from '../ui/Skeleton.js';
import { DestinationSummary } from '../ui/SlackTargetPicker.js';
import { Sparkline } from '../ui/Sparkline.js';
import { STATUS_TONES, StatusChip } from '../ui/StatusChip.js';
import { Table, TableHead, Th } from '../ui/Table.js';
import { TabCount, tabClass } from '../ui/Tabs.js';
import { useToast } from '../ui/Toast.js';
import { Tooltip } from '../ui/Tooltip.js';
import { useRowLinks } from '../ui/useRowLinks.js';
import { ViewChips } from '../ui/ViewChips.js';
import { WriteAccess } from '../ui/WriteAccess.js';
import { SegmentsEmpty } from './empty-states.js';
import {
  FilterBuilder,
  problemsOffTheRows,
  problemsOnTheRows,
  useFilterReferenceLabels,
} from './FilterBuilder.js';
import { Notes } from './Notes.js';
import {
  DEFAULT_MEMBERS_VIEW,
  SegmentMembers,
  type SegmentMembersView,
  segmentMembersFilter,
  useSegmentCount,
} from './SegmentMembers.js';

/**
 * Departures use a minus sign only for non-zero counts. Both departures and
 * arrivals fall back to a plain zero, so neither "−0" nor "+0" suggests a
 * measured change.
 */
const arrivals = (n: number): string => (n === 0 ? '0' : `+${grouped(n)}`);
const departures = (n: number): string => (n === 0 ? '0' : `−${grouped(n)}`);

type SegmentTab = 'filter' | 'members' | 'activity' | 'history' | 'notes';

// Members can distribute the Team only chip across a deep OR tree.
// An OR requires staff only when every alternative requires them.
function requiresTeam(filter: SegmentFilter | null | undefined): boolean {
  if (!filter) return false;
  if (isAll(filter)) return filter.all.some(requiresTeam);
  if (isAny(filter)) return filter.any.length > 0 && filter.any.every(requiresTeam);
  return (
    isCondition(filter) &&
    filter.field === 'contact.is_team' &&
    filter.op === 'is' &&
    filter.value === true
  );
}

function teamParam(team: 'only' | true | undefined) {
  return team === undefined ? {} : { team };
}

const SegmentActivity = lazy(async () => ({
  default: (await importRouteChunk(() => import('./Activity.js'))).SegmentActivity,
}));

export function Segments() {
  const canWrite = useCanWrite();
  const search = useSearch({ from: '/segments' });
  if (search.open !== undefined && (search.open !== 'new' || canWrite)) {
    return (
      <Detail
        // A second create link is a different draft, even though both use
        // open=new. Reset the editor and its preview only after navigation.
        key={search.open === 'new' ? `new:${search.filter ?? ''}` : search.open}
        id={search.open}
        // An existing segment opens on who is in it; a new one is only the editor.
        tab={
          !canWrite && search.tab === 'filter'
            ? 'members'
            : (search.tab ?? (search.open === 'new' ? 'filter' : 'members'))
        }
        seed={search.filter}
      />
    );
  }
  return <SegmentList />;
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

const SKELETON_ROWS = ['a', 'b', 'c', 'd', 'e'] as const;

const TEMPLATES: { name: string; filter: SegmentFilter }[] = [
  {
    name: 'Champions',
    filter: { all: [{ field: 'contact.tags', op: 'any_of', value: ['champion'] }] },
  },
  {
    name: 'Newcomers (first seen 30d)',
    filter: { all: [{ field: 'contact.first_seen', op: 'within_last', value: { days: 30 } }] },
  },
  // The Members chip's definition, so a saved "Gone quiet" counts what Home's card counts.
  { name: 'Gone quiet', filter: GONE_QUIET_FILTER },
  {
    name: 'Lurkers',
    filter: {
      all: [
        { field: 'contact.last_visited', op: 'within_last', value: { days: 30 } },
        { field: 'activity.count', op: 'eq', value: 0, where: { within_last_days: 90 } },
      ],
    },
  },
];

function SegmentList() {
  const phone = usePhone();
  const body = useRowLinks();
  const query = useSegmentPages();
  const fields = useSegmentFields();
  const staffCount = useStaffCount();
  const presenceQuery = useSegmentPresence();
  const segments = query.data?.pages.flatMap((page) => page.segments) ?? [];
  const total = query.data?.pages[0]?.total ?? segments.length;
  const moved = segments.filter((s) => s.enteredLast7d > 0 || s.leftLast7d > 0);
  const still = segments.filter((s) => !moved.includes(s));
  const shown = phone ? [...moved, ...still] : segments;
  const excluded = staffCount.data;
  const presence = (presenceQuery.data?.sources ?? []).some((c) => c.enabled);
  // A template that names a tag this workspace does not have opens straight
  // into "unknown tag"; it is offered once the tag exists.
  const tagNames = new Set((useAllTags().data ?? []).map((t) => t.name.toLowerCase()));
  const offered = TEMPLATES.filter(
    (t) =>
      (t.name !== 'Lurkers' || presence) &&
      conditionsOf(t.filter).every(
        (c) =>
          c.field !== 'contact.tags' ||
          (Array.isArray(c.value) &&
            c.value.every((v) => typeof v === 'string' && tagNames.has(v.toLowerCase()))),
      ),
  );
  // First run: no segment saved yet. The page explains segments and offers templates.
  const firstRun =
    query.isSuccess &&
    query.fetchStatus === 'idle' &&
    !query.hasNextPage &&
    total === 0 &&
    segments.length === 0;
  const canWrite = useCanWrite();
  return (
    <>
      <PageHeader
        title="Segments"
        inlinePhoneActions
        summary={
          firstRun
            ? undefined
            : phone && query.data
              ? `${grouped(total)} saved groups, kept up to date`
              : query.data
                ? `${grouped(total)} saved ${total === 1 ? 'audience' : 'audiences'}${excluded && excluded.total > 0 ? ` · excludes ${memberTotalLabel(excluded)} team` : ''}`
                : undefined
        }
        actions={
          <WriteAccess>
            <Link
              to="/segments"
              search={{ open: 'new', tab: 'filter' }}
              className={controlClass(firstRun ? 'outline' : 'accent')}
            >
              {phone && !firstRun ? '+ New' : 'New segment'}
            </Link>
          </WriteAccess>
        }
      />
      {firstRun ? (
        <div className="grow overflow-y-auto">
          <SegmentsEmpty
            canWrite={canWrite}
            templates={offered.map((t) => ({
              name: t.name.replace(/ \(.*\)$/, ''),
              filter: encodeFilter(t.filter),
            }))}
          />
        </div>
      ) : (
        <>
          <details open={!phone} className="md:contents">
            <summary className="px-4 pb-3 text-base text-muted md:hidden">
              Start from a template
            </summary>
            <div className="flex min-h-toolbar shrink-0 flex-wrap items-center gap-2 border-b border-rule px-4 md:px-6 py-2.5 text-base">
              <WriteAccess>
                <span className="text-muted">Templates:</span>
                {offered.map((template, index) => (
                  <span key={template.name} className="inline-flex items-center gap-2">
                    {index > 0 && <span className="text-faint">·</span>}
                    <Tooltip
                      content="Opens New segment with this filter filled in."
                      docsHref={docsUrl('segments')}
                    >
                      <Link
                        to="/segments"
                        search={{
                          open: 'new',
                          tab: 'filter',
                          filter: encodeFilter(template.filter),
                        }}
                        className="text-accent-text hover:underline"
                      >
                        {template.name}
                      </Link>
                    </Tooltip>
                  </span>
                ))}
              </WriteAccess>
            </div>
          </details>
          <div className="grow overflow-visible md:overflow-auto">
            {query.isError && (
              <ErrorLine onRetry={() => void query.refetch()} className="px-6 py-6">
                {query.error instanceof ApiError && query.error.isAuth
                  ? query.error.message
                  : "Segments can't be read right now."}
              </ErrorLine>
            )}
            <Table label="Saved segments, community size, movement, usage, freshness and owner">
              <TableHead className="hidden md:table-header-group">
                <Th width="w-[33%]">Segment</Th>
                <Th align="right" width="w-[184px]">
                  <Tooltip
                    content="Community members in the segment now, with your team left out. The line shows the last 12 weeks."
                    docsHref={docsUrl('segments', 'read-a-segment')}
                  >
                    Size · 12 weeks
                  </Tooltip>
                </Th>
                <Th align="right" width="w-[112px]">
                  <Tooltip
                    content="People who entered / left in the last 7 days. Click a number to see who moved."
                    docsHref={docsUrl('segments', 'membership-history')}
                  >
                    This week
                  </Tooltip>
                </Th>
                <Th width="w-[25%]" className="pl-4">
                  <Tooltip
                    content="Routing rules, sinks and reports that read this segment. Editing its filter changes what they get."
                    docsHref={docsUrl('segments')}
                  >
                    Used by
                  </Tooltip>
                </Th>
                <Th width="w-[110px]">
                  <Tooltip
                    content="When membership was last checked against the filter. Time-based filters are re-checked hourly."
                    docsHref={docsUrl('segments', 'refresh')}
                  >
                    Freshness
                  </Tooltip>
                </Th>
                <Th width="w-[130px]">Owner</Th>
              </TableHead>
              <tbody ref={body}>
                {query.isPending &&
                  SKELETON_ROWS.map((row) => (
                    <tr
                      key={row}
                      className="h-row border-b border-rule"
                      data-testid="segment-skeleton"
                    >
                      <td colSpan={6} className="pl-6">
                        <Skeleton className="h-3.5 w-64" />
                      </td>
                    </tr>
                  ))}
                {shown.map((segment, index) => (
                  <Fragment key={segment.id}>
                    {phone && (index === 0 || index === moved.length) && (
                      <tr className="bg-panel">
                        <td colSpan={2} className="px-4 py-2 text-base">
                          <span>
                            {index < moved.length
                              ? `Moved this week · ${moved.length}`
                              : `No change · ${still.length}`}
                          </span>
                          {index < moved.length && (
                            <span className="float-right text-fine text-muted">Joined / left</span>
                          )}
                        </td>
                      </tr>
                    )}
                    <Row segment={segment} fields={fields.data?.fields ?? []} />
                  </Fragment>
                ))}
              </tbody>
            </Table>
            {query.hasNextPage && (
              <div className="px-6 py-3">
                <Control
                  disabled={query.isFetchingNextPage}
                  onClick={() => void query.fetchNextPage()}
                >
                  {query.isFetchingNextPage ? 'Loading…' : 'Load more'}
                </Control>
              </div>
            )}
          </div>
        </>
      )}
    </>
  );
}

function Row({
  segment,
  fields,
}: {
  segment: SegmentView;
  fields: readonly SegmentFieldDescriptor[];
}) {
  const phone = usePhone();
  const session = useSession();
  const refresh = useRefreshSegment();
  const toast = useToast();
  const owner = segment.owner;
  const you = owner?.kind === 'user' && owner.id === session.data?.user?.id;
  const used = segment.usedBy;
  const chip =
    'min-w-0 truncate rounded-chip bg-wash px-1.5 py-0.5 text-fine text-ink hover:underline';
  const uses: {
    label: string;
    to: '/settings' | '/reports' | '/destinations';
    section?: 'routing';
  }[] = [
    ...(used?.routingRules
      ? [
          {
            label: `${used.routingRules} routing ${used.routingRules === 1 ? 'rule' : 'rules'}`,
            to: '/settings' as const,
            section: 'routing' as const,
          },
        ]
      : []),
    ...(used?.sinks ?? []).map((sink) => ({
      label: `${sink.count} ${sink.count === 1 ? 'sink' : 'sinks'} · ${sink.label}`,
      to: '/destinations' as const,
    })),
    ...(used?.reports
      ? [
          {
            label: `${used.reports} ${used.reports === 1 ? 'report' : 'reports'}`,
            to: '/reports' as const,
          },
        ]
      : []),
  ];
  const rowScope = teamParam(requiresTeam(segment.definition.filter) ? 'only' : undefined);
  const empty =
    segment.memberCount === 0 &&
    !segment.teamExcluded &&
    segment.evaluatedAt != null &&
    !segment.broken;
  const values = (segment.sizeHistory ?? []).slice(-12).map((p) => p.memberCount);
  const peak = Math.max(1, ...values);
  const points = values
    .map((v, i) => `${1 + ((12 - values.length + i) / 11) * 78},${21 - (v / peak) * 20}`)
    .join(' ');
  return (
    <tr className="h-16 md:h-row cursor-pointer border-b border-rule hover:bg-wash">
      <td className="py-3 pr-3 pl-4 md:py-2 md:pr-6 md:pl-6 align-middle">
        <Link
          to="/segments"
          search={{ open: segment.id, ...rowScope }}
          data-row-link
          className="flex flex-col gap-0.5 text-left"
        >
          <span className="truncate text-title md:text-row font-medium text-ink">
            {segment.name}
          </span>
        </Link>
        {/* One line under the name: what the filter is, then what it is for. */}
        <div
          className="hidden md:flex min-w-0 items-center gap-1.5 text-fine text-muted"
          title={segment.description ?? undefined}
        >
          {hasLegacy(segment.definition) && <Tag>saved search</Tag>}
          <span className="shrink truncate">
            {segment.sentence ??
              (!segment.definition.filter && !hasLegacy(segment.definition)
                ? 'Added by hand'
                : describeDefinition(segment.definition, fields, segment.referenceLabels ?? {}))}
          </span>
          {segment.description && (
            <span className="min-w-0 flex-1 truncate">· {segment.description}</span>
          )}
        </div>
        {phone && (
          <p className="truncate text-fine text-muted">
            {uses.length ? `Used by ${uses.map((use) => use.label).join(' · ')}` : 'Not used'}
            {segment.broken ? ' · filter broken' : !segment.evaluatedAt ? ' · not checked yet' : ''}
          </p>
        )}
        {segment.memberCount === 0 && segment.teamExcluded > 0 && (
          <p className="text-fine text-muted">
            {grouped(segment.teamExcluded)} team {segment.teamExcluded === 1 ? 'member' : 'members'}{' '}
            excluded from community size
          </p>
        )}
        {empty && (
          <div className="flex gap-2.5 pt-1.5 text-fine">
            <span>0 people</span>
            <WriteAccess>
              <Tooltip
                content="Nobody matches this filter right now. It may be too narrow; open the editor to widen it."
                docsHref={docsUrl('segments/filters')}
              >
                <Link
                  to="/segments"
                  search={{
                    open: segment.id,
                    tab: 'filter',
                    ...rowScope,
                  }}
                  className="text-accent-text"
                >
                  Edit filter
                </Link>
              </Tooltip>
            </WriteAccess>
          </div>
        )}
      </td>
      <td className="w-28 md:w-auto pr-4 align-middle">
        <div className="flex items-center justify-end gap-3">
          <svg
            width="80"
            height="22"
            viewBox="0 0 80 22"
            role="img"
            aria-label={`Size by week: ${values.length ? values.join(', ') : 'unavailable'}`}
            className="hidden min-w-0 shrink md:block text-muted"
          >
            <title>Size over 12 weeks</title>
            {empty || segment.broken ? (
              <path d="M 0 20 H 80" stroke="var(--color-faint)" strokeDasharray="3 3" />
            ) : values.length > 1 ? (
              <polyline
                points={points}
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinejoin="round"
              />
            ) : null}
          </svg>
          <span
            className={cx(
              'min-w-12 shrink-0 text-right text-row font-semibold tabular-nums',
              empty || !segment.evaluatedAt ? 'text-muted' : 'text-ink',
            )}
          >
            {grouped(segment.memberCount)}
          </span>
        </div>
        {phone && (segment.enteredLast7d > 0 || segment.leftLast7d > 0) && (
          <Link
            to="/segments"
            search={{ open: segment.id, tab: 'history', ...rowScope }}
            className="block text-right text-fine tabular-nums"
          >
            <span className="text-healthy">{arrivals(segment.enteredLast7d)}</span>
            <span className="text-muted"> / {departures(segment.leftLast7d)}</span>
          </Link>
        )}
      </td>
      <td className="hidden md:table-cell py-1 pr-4 text-right text-cell [&>a]:whitespace-nowrap">
        <Link
          to="/segments"
          search={{ open: segment.id, tab: 'history', ...rowScope }}
          className={segment.enteredLast7d > 0 ? 'text-healthy' : 'text-muted'}
        >
          {arrivals(segment.enteredLast7d)}
        </Link>
        <span className="text-muted"> / </span>
        <Link
          to="/segments"
          search={{ open: segment.id, tab: 'history', ...rowScope }}
          className={segment.leftLast7d > 0 ? 'text-ink' : 'text-muted'}
        >
          {departures(segment.leftLast7d)}
        </Link>
      </td>
      <td className="hidden md:table-cell px-4">
        {/* DESIGN.md, "Overflow": two chips, then +N with the rest in its tooltip. */}
        <div className="flex items-center gap-1 overflow-hidden">
          {uses.slice(0, 2).map((use) => (
            <Link
              key={use.label}
              to={use.to}
              {...(use.section ? { search: { section: use.section } } : {})}
              className={chip}
            >
              {use.label}
            </Link>
          ))}
          <More count={uses.length - 2} names={uses.slice(2).map((use) => use.label)} />
          {uses.length === 0 && <span className="text-muted">—</span>}
        </div>
      </td>
      <td className="hidden md:table-cell pr-2 text-cell text-muted">
        {segment.broken ? (
          <Tooltip
            content="The saved filter no longer compiles, so membership is not being kept. Open it to fix."
            docsHref={docsUrl('segments', 'when-a-filter-breaks')}
          >
            <span className="text-danger">filter broken</span>
          </Tooltip>
        ) : segment.evaluatedAt ? (
          `updated ${shortAgo(segment.evaluatedAt)}`
        ) : (
          <>
            <Tooltip
              content="This segment has not been walked yet, so its count may be incomplete. Refresh now."
              docsHref={docsUrl('segments', 'refresh')}
            >
              not checked yet
            </Tooltip>
            <WriteAccess>
              <button
                type="button"
                className="mt-1 block text-fine text-accent-text"
                disabled={refresh.isPending}
                onClick={() =>
                  refresh.mutate(segment.id, { onError: (e) => toast({ message: e.message }) })
                }
              >
                {refresh.isPending ? 'Refreshing…' : 'Refresh now'}
              </button>
            </WriteAccess>
          </>
        )}
      </td>
      <td className="hidden md:table-cell pr-6 text-cell text-ink">
        {owner ? (
          <span className="flex items-center gap-2">
            <span
              className={cx(
                'flex h-5 w-5 shrink-0 items-center justify-center rounded-pill text-cap font-semibold',
                you ? 'bg-solid text-solid-ink' : 'bg-clay text-ink',
              )}
            >
              {owner.name
                .split(' ')
                .map((n) => n[0])
                .slice(0, 2)
                .join('')}
            </span>
            <span className="truncate">{you ? 'You' : owner.name}</span>
          </span>
        ) : (
          <span className="text-muted">—</span>
        )}
      </td>
    </tr>
  );
}

// ---------------------------------------------------------------------------
// One segment
// ---------------------------------------------------------------------------

/**
 * One segment: who is in it, first.
 *
 * An existing segment opens on its Members tab under a hero that says what it
 * is — the name, what it is for, the saved filter as one chip per top-level
 * condition — and how many are in it. The filter editor is a state of the
 * page (`tab=filter`), reached by "Edit filter", with its own Save and Cancel:
 * the save sits where the editing happens. A new segment (`open=new`) is
 * nothing but the editor.
 */
function Detail({
  id,
  tab,
  seed,
}: {
  id: string;
  tab: SegmentTab;
  /** A tree from Members' "Save as segment", base64url JSON; read only when creating. */
  seed?: string | undefined;
}) {
  const phone = usePhone();
  const fetchedReferenceLabels = useFilterReferenceLabels();
  const creating = id === 'new';
  const seedFilter = useMemo(
    () => (creating ? decodeFilter(seed, 'member') : undefined),
    [creating, seed],
  );
  const navigate = useNavigate();
  const toast = useToast();
  const status = useSegmentStatus(creating ? undefined : id, tab === 'filter' ? 5_000 : 10_000);
  const stats = useStats();
  const search = useSearch({ from: '/segments' });
  const scope = scopeFromSearch(search.team);
  const [window, setWindow] = useState<MovementWindow>('7');
  const since = useMemo(
    () =>
      window === 'all' ? undefined : new Date(Date.now() - Number(window) * 86400000).toISOString(),
    [window],
  );
  /*
   * What the Movement tab counted in its window, and the walk it counted after.
   * A later walk makes the number old, so the tab's badge drops it unless the
   * tab is open to count again.
   */
  const evaluatedAt = status.data?.evaluatedAt;
  const [movement, setMovement] = useState<{ total: number; evaluatedAt: typeof evaluatedAt }>();
  const setMovementTotal = useCallback(
    (total: number) => setMovement({ total, evaluatedAt }),
    [evaluatedAt],
  );
  const [baseline, setBaseline] = useState<{
    name: string;
    description: string;
    statuses: string;
    definition: string;
    filter: string;
  }>();
  const [showStatuses, setShowStatuses] = useState(false);
  const referenceLabels = { ...status.data?.referenceLabels, ...fetchedReferenceLabels };
  const fieldsQuery = useSegmentFields();
  const fields = fieldsQuery.data?.fields ?? [];
  const save = useSaveSegment();
  const nameErrorId = useId();
  // The server names no field, so its words say which one it is about.
  const nameError =
    save.error && /already exists|name/i.test(save.error.message) ? save.error.message : undefined;
  // A phone folds the name away. An error opens it, and it stays open while the
  // person types the correction, which clears the error.
  const [nameOpen, setNameOpen] = useState(creating);
  useEffect(() => {
    if (nameError) setNameOpen(true);
  }, [nameError]);
  const saveStatus = useAppendSegmentStatus();

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [statuses, setStatuses] = useState<SegmentStatusDef[]>([]);
  const [root, setRoot] = useState<BuilderNode>(() => toBuilderRoot(null));
  /** The definition as loaded, so the legacy keys survive a save untouched. */
  const [definition, setDefinition] = useState<SegmentDefinition>({});
  const [viewState, setView] = useState<SegmentMembersView>(DEFAULT_MEMBERS_VIEW);
  const view = useMemo(
    () => ({
      ...viewState,
      withTeam: scope === 'everyone',
      onlyTeam: scope === 'team',
    }),
    [viewState, scope],
  );

  /**
   * Which segment the controls above are holding.
   *
   * Seed once per segment, guarded by its id: a refetch of counts or
   * `evaluatedAt` must not replace an unsaved filter. Opening a different
   * segment or navigating from `new` to its saved id seeds again. Saving an
   * existing segment keeps the form, including anything typed while the
   * `PATCH` is in flight. Cancel clears the guard to restore the saved filter.
   */
  const [seeded, setSeeded] = useState<string | null>(null);
  /** Set by a save, whose own navigation must not ask about unsaved changes. */
  const leaving = useRef(false);
  useEffect(() => {
    if (seeded === id) return;
    const data = creating ? undefined : status.data;
    if (!creating && data === undefined) return;
    // "Save as segment" and template links supply the initial filter for a
    // draft. Existing segments also carry saved settings outside the builder.
    const initialDefinition: SegmentDefinition =
      data?.definition ?? (seedFilter ? { filter: seedFilter } : {});
    const initialName =
      data?.name ??
      TEMPLATES.find((t) => JSON.stringify(t.filter) === JSON.stringify(seedFilter))?.name ??
      '';
    const initialDescription = data?.description ?? '';
    const initialStatuses = (data?.statuses ?? []) as SegmentStatusDef[];
    const initialRoot = toBuilderRoot(initialDefinition.filter);
    setName(initialName);
    setDescription(initialDescription);
    setStatuses(initialStatuses);
    setDefinition(initialDefinition);
    setRoot(initialRoot);
    // The editor wraps a lone condition in an all-group. Compare against
    // the same representation so that opening a link isn't itself an edit.
    setBaseline({
      name: initialName,
      description: initialDescription,
      statuses: hashKey(initialStatuses),
      definition: hashKey([initialDefinition]),
      filter: hashKey([toFilter(initialRoot)]),
    });
    // A new round of edits: warn again, even after an earlier save here.
    leaving.current = false;
    setSeeded(id);
  }, [creating, id, seeded, status.data, seedFilter]);

  const previousTab = useRef(tab);
  useEffect(() => {
    if (previousTab.current !== tab && tab === 'filter' && !creating) setSeeded(null);
    previousTab.current = tab;
  }, [tab, creating]);
  const loaded = creating || seeded === id;
  const editing = creating || tab === 'filter';
  const filter = useMemo(() => toFilter(root), [root]);
  const debounced = useDebounced(filter, 300);
  /*
   * A row that is still being filled in is not a question. Multi-value
   * operators start with no values, but the filter language refuses an empty
   * list. Wait for a complete condition so the preview does not report a 400
   * while somebody is still typing.
   */
  const ready = filterIsReady(filter);
  const settled = JSON.stringify(filter) === JSON.stringify(debounced);
  // The preview API's team flag includes staff. The saved filter itself
  // restricts matches to staff when Team only was selected in Members.
  const staffOnly = requiresTeam(filter);
  const includeTeam = staffOnly || scope !== 'community';
  const previewTeam = scopeSearch(staffOnly ? 'team' : includeTeam ? 'everyone' : 'community');
  // Drop both data and errors for the previous filter during the debounce.
  const preview = useSegmentPreview(
    ready && settled ? filter : null,
    editing && loaded,
    includeTeam,
  );

  const legacy = legacyRows(definition, referenceLabels);
  const membersFilter = segmentMembersFilter(id, view);
  // Reuse the table's All query. A narrower search or status chip should
  // not change the tab total.
  const scopedCount = useSegmentCount(
    segmentMembersFilter(id, { ...view, query: '', onlyStatus: undefined }),
    !editing && scope !== 'community',
  );
  const latest = status.data;
  const nameEdit = compareFieldEdit(baseline?.name, name.trim(), latest?.name);
  const descriptionEdit = compareFieldEdit(
    baseline?.description,
    description,
    latest?.description ?? '',
  );
  const statusesEdit = compareFieldEdit(
    baseline?.statuses,
    hashKey(statuses),
    hashKey(latest?.statuses ?? []),
  );
  // Preserve a bare condition when the builder only wrapped it for display.
  const nextDefinition = useMemo(() => {
    if (hashKey([filter]) === baseline?.filter) return definition;
    const next = { ...definition };
    if (filter === null) delete next.filter;
    else next.filter = filter;
    return next;
  }, [definition, filter, baseline]);
  const definitionEdit = compareFieldEdit(
    baseline?.definition,
    hashKey([nextDefinition]),
    hashKey([latest?.definition]),
  );
  const edits = [nameEdit, descriptionEdit, statusesEdit, definitionEdit];
  const dirty = editing && loaded && !!baseline && edits.some((edit) => edit.changed);
  const blocker = useBlocker({
    disabled: !dirty,
    enableBeforeUnload: dirty,
    withResolver: true,
    shouldBlockFn: ({ current, next }) =>
      !leaving.current &&
      (current.pathname !== next.pathname ||
        JSON.stringify(current.search) !== JSON.stringify(next.search)),
  });
  /*
   * The server has refused this filter. Its last good count belongs to a
   * different filter, so hide that list and block Save until the filter changes.
   */
  const filterRefused =
    (preview.error instanceof ApiError && preview.error.code === 'USAGE') ||
    (save.error instanceof ApiError &&
      save.error.code === 'USAGE' &&
      problemsOnTheRows(save.error.message, root));
  const shownPreview = filterRefused ? undefined : preview.data;
  const stalePreview = preview.isPending || preview.isFetching || preview.isError;
  function previewStatus() {
    if (filter === null) return 'Added by hand';
    if (!ready) return 'Complete every condition';
    if (filterRefused || preview.isError) return 'Preview unavailable';
    if (stalePreview) return 'Updating preview…';
    return shownPreview ? `${grouped(shownPreview.count)} match now` : 'Preview unavailable';
  }
  const community = stats.data?.members.community;
  const share =
    !includeTeam && shownPreview && community !== undefined
      ? community
        ? (shownPreview.count / community) * 100
        : 0
      : undefined;
  const inWords =
    filter === null
      ? 'Only people added by hand'
      : !stalePreview && shownPreview?.sentence
        ? shownPreview.sentence
        : describeFilter(filter, fields, 0, referenceLabels);

  const toMembers = () =>
    void navigate({ to: '/segments', search: { open: id, ...teamParam(search.team) } });

  const submit = () => {
    if (!loaded || !baseline) return;
    if (!creating && latest && edits.some((edit) => edit.conflict)) {
      toast({
        message:
          'This segment changed while you were editing. Copy your edits, then reopen it to review the latest changes.',
      });
      return;
    }
    save.mutate(
      creating
        ? { name: name.trim(), description, definition: nextDefinition, statuses }
        : {
            id,
            ...(nameEdit.changed ? { name: name.trim() } : {}),
            ...(descriptionEdit.changed ? { description } : {}),
            ...(definitionEdit.changed ? { definition: nextDefinition } : {}),
            ...(statusesEdit.changed ? { statuses } : {}),
          },
      {
        onSuccess: (segment) => {
          setBaseline(undefined);
          toast({ message: creating ? 'Segment created' : 'Saved' });
          // New and edited segments return to Members, as Cancel does.
          leaving.current = true;
          void navigate({
            to: '/segments',
            search: { open: segment.id, tab: 'members', ...teamParam(previewTeam) },
          });
        },
      },
    );
  };

  const cancel = () => {
    if (creating) {
      void navigate({ to: '/segments', search: {} });
      return;
    }
    save.reset();
    toMembers();
  };

  /**
   * "+ Status" on the Members tab: one more entry in the vocabulary, saved at
   * once. Built from the segment as the server has it — not from the editor's
   * unsaved state — and copied into the editor too, so a later Save there does
   * not drop it.
   */
  const addStatus = async (label: string) => {
    const data = status.data;
    if (data === undefined) return;
    const key = statusKey(label);
    const current = (data.statuses ?? []) as SegmentStatusDef[];
    if (key === '') throw new Error('A status needs a letter or a digit in it.');
    if (current.some((s) => s.key === key)) throw new Error(`“${label}” is already a status.`);
    if (current.length >= 8) throw new Error('A segment has at most eight statuses.');
    const def: SegmentStatusDef = { key, label: label.trim(), tone: 'accent' };
    await saveStatus.mutateAsync({ id, status: def });
    setStatuses((s) => (s.some((x) => x.key === key) ? s : [...s, def]));
    toast({ message: `Added “${def.label}”.` });
  };

  return (
    <>
      <PageHeader
        parent={{ label: 'Segments', to: '/segments' }}
        title={creating ? 'New segment' : (status.data?.name ?? 'Segment')}
        summary={editing ? 'Editing filter' : undefined}
        phoneBack={
          editing ? (
            <button
              type="button"
              onClick={cancel}
              disabled={save.isPending}
              className="text-title text-accent-text"
            >
              Cancel
            </button>
          ) : undefined
        }
        phoneBarTitle={editing ? `${name || 'New segment'} rules` : undefined}
        phoneActions={
          editing
            ? null
            : status.data && (
                <WriteAccess>
                  <MoreActions id={id} pinned={status.data.pinned} />
                </WriteAccess>
              )
        }
        actions={
          editing ? (
            <>
              {!creating && status.data && <MoreActions id={id} pinned={status.data.pinned} />}
              <Control onClick={cancel} disabled={save.isPending}>
                Cancel
              </Control>
              <Control
                variant="accent"
                disabled={!loaded || save.isPending || !name.trim() || !ready || filterRefused}
                onClick={submit}
              >
                {save.isPending ? 'Saving…' : 'Save'}
              </Control>
            </>
          ) : status.data ? (
            <>
              {tab !== 'activity' && (
                <Scope
                  value={scope}
                  onChange={(next) =>
                    void navigate({
                      to: '/segments',
                      search: { open: id, tab, ...teamParam(scopeSearch(next)) },
                    })
                  }
                />
              )}
              <WriteAccess>
                <MoreActions id={id} pinned={status.data.pinned} />
              </WriteAccess>
              <UseSegment status={status.data} exportHref={membersExportHref(membersFilter)} />
            </>
          ) : undefined
        }
      />
      {editing && loaded && (
        <MobileActionBar expanded>
          <div className="w-full space-y-2">
            <div className="flex justify-between gap-2 text-base">
              <span>{previewStatus()}</span>
              {!creating && status.data && (
                <span className="text-fine text-muted">
                  {grouped(status.data.memberCount)} saved
                  {includeTeam && ' in the community'}
                  {!includeTeam && !stalePreview && shownPreview && !status.data.explicitCount
                    ? ` · ${grouped(Math.abs(shownPreview.count - status.data.memberCount))} ${shownPreview.count >= status.data.memberCount ? 'more' : 'fewer'}`
                    : ''}
                </span>
              )}
            </div>
            <Control
              variant="accent"
              className="h-12 w-full justify-center rounded-sheet"
              onClick={submit}
              disabled={!loaded || save.isPending || !name.trim() || !ready || filterRefused}
            >
              {save.isPending ? 'Saving…' : creating ? 'Create segment' : 'Save rules'}
            </Control>
          </div>
        </MobileActionBar>
      )}
      {blocker.status === 'blocked' && (
        <Overlay title="Discard changes?" onClose={blocker.reset} width="max-w-[480px]">
          <div className="flex justify-end gap-2">
            <Control onClick={blocker.reset}>Keep editing</Control>
            <Control
              variant="accent"
              onClick={() => {
                setSeeded(null);
                blocker.proceed();
              }}
            >
              Discard
            </Control>
          </div>
        </Overlay>
      )}
      {editing ? (
        <>
          {!creating && status.isError && !loaded ? (
            <SegmentError error={status.error} retry={() => void status.refetch()} />
          ) : !loaded ? (
            <div
              role="status"
              aria-label="Loading editor"
              className="grid grow md:grid-cols-[minmax(0,1fr)_43%]"
            >
              <div className="space-y-7 p-6">
                {SKELETON_ROWS.map((row) => (
                  <Skeleton key={row} className="h-8" />
                ))}
              </div>
              <div className="border-l border-rule p-8">
                <Skeleton className="h-12" />
              </div>
            </div>
          ) : (
            <div className="grid min-h-0 grow md:grid-cols-[minmax(0,1fr)_43%] overflow-y-auto max-md:pb-16">
              <fieldset
                disabled={save.isPending}
                className="flex min-w-0 flex-col gap-5 px-4 pt-4 pb-6 md:gap-7 md:px-6 md:pt-7"
              >
                {creating && seed && !seedFilter && !filter && (
                  <ErrorLine>
                    Couldn’t apply the advanced filter in this link. Add conditions or use a new
                    link.
                  </ErrorLine>
                )}
                <details
                  open={!phone || nameOpen}
                  onToggle={(event) => phone && setNameOpen(event.currentTarget.open)}
                  className="order-2 md:contents"
                >
                  <summary className="text-base text-muted md:hidden">Name and description</summary>
                  <div className="flex flex-col md:flex-row items-stretch md:items-start gap-4">
                    <div className="flex flex-col gap-1.5 md:w-[38%]">
                      <Field label="Name">
                        <TextInput
                          value={name}
                          onChange={(e) => {
                            setName(e.target.value);
                            save.reset();
                          }}
                          placeholder="Champions"
                          required
                          aria-invalid={nameError !== undefined}
                          aria-describedby={nameError && nameErrorId}
                        />
                      </Field>
                      <ErrorLine as="span" id={nameErrorId}>
                        {nameError}
                      </ErrorLine>
                    </div>
                    <Field label="What it is for" className="grow">
                      <TextInput
                        value={description}
                        onChange={(e) => setDescription(e.target.value)}
                        placeholder="People we would ask to speak at the meetup"
                      />
                    </Field>
                  </div>
                </details>
                {hasLegacy(definition) && (
                  <Legacy
                    rows={legacy}
                    onConvert={() => {
                      const converted = legacyToFilter(definition);
                      setRoot(
                        toBuilderRoot(
                          definition.filter === undefined
                            ? converted
                            : converted === null
                              ? definition.filter
                              : { all: [definition.filter, converted] },
                        ),
                      );
                      setDefinition((d) => ({ ...(d.filter ? { filter: d.filter } : {}) }));
                    }}
                  />
                )}
                {fieldsQuery.isError && (
                  <ErrorLine onRetry={() => void fieldsQuery.refetch()}>
                    Couldn't load filters.
                  </ErrorLine>
                )}
                <fieldset disabled={fieldsQuery.isPending} className="min-w-0">
                  <FilterBuilder
                    audience
                    savedFilter={definition.filter}
                    referenceLabels={referenceLabels}
                    root={root}
                    fields={fields}
                    onChange={(next) => {
                      setRoot(next);
                      save.reset();
                    }}
                    error={preview.error?.message ?? save.error?.message}
                  />
                </fieldset>
                <div className="hidden md:flex flex-col gap-1.5 border-t border-rule pt-4">
                  <Tooltip
                    content="The same sentence shows on the segment page, in routing rules and in sinks that use it."
                    docsHref={docsUrl('segments')}
                  >
                    <span className="self-start text-fine text-muted">In words</span>
                  </Tooltip>
                  <p className="text-head font-semibold text-ink" data-testid="preview-sentence">
                    {inWords.charAt(0).toUpperCase() + inWords.slice(1)}
                  </p>
                </div>
                <section className="order-3 border-y border-rule py-3.5 md:order-none">
                  <button
                    type="button"
                    aria-expanded={showStatuses}
                    onClick={() => setShowStatuses(!showStatuses)}
                    className="flex w-full items-center gap-2 text-row text-ink"
                  >
                    <span aria-hidden="true" className="text-muted">
                      {showStatuses ? '⌄' : '›'}
                    </span>
                    <span>Workflow statuses</span>
                    <span className="text-base text-muted">(optional)</span>
                    <span className="grow" />
                    <span className="text-fine text-muted">
                      {statuses.length
                        ? statuses.map((s) => s.label).join(', ')
                        : 'None yet · e.g. Contacted'}
                    </span>
                  </button>
                  {showStatuses && (
                    <div className="pt-3">
                      <StatusesEditor
                        value={statuses}
                        onChange={setStatuses}
                        referenceLabels={referenceLabels}
                      />
                    </div>
                  )}
                </section>
                {save.error &&
                  nameError === undefined &&
                  (save.error instanceof ApiError && save.error.code === 'FORBIDDEN' ? (
                    <ErrorLine>You need write access to change segments.</ErrorLine>
                  ) : save.error instanceof ApiError && save.error.code === 'USAGE' ? (
                    // The rows say what they are about; only what no row owns
                    // is said here.
                    (problemsOffTheRows(save.error.message, root) ??
                      problemsOnTheRows(save.error.message, root)) && (
                      <ErrorLine>
                        {problemsOffTheRows(save.error.message, root) ??
                          'Not saved. Fix the highlighted condition.'}
                      </ErrorLine>
                    )
                  ) : (
                    <ErrorLine>
                      {isNetworkError(save.error) ? NETWORK_ERROR_MESSAGE : save.error.message}
                    </ErrorLine>
                  ))}
              </fieldset>
              <aside
                aria-label="Live preview"
                className="flex self-start flex-col gap-5 border-rule px-4 pb-6 md:sticky md:top-0 md:border-l md:pt-7 md:pr-6 md:pl-8"
              >
                <div className="hidden md:flex flex-col gap-1.5">
                  <span className="flex items-center gap-1.5 text-base font-semibold text-ink">
                    <span className="h-1.5 w-1.5 rounded-pill bg-accent" />
                    Live preview
                  </span>
                  <div
                    className={cx(
                      'flex items-baseline gap-2',
                      stalePreview ? 'text-muted' : 'text-ink',
                    )}
                  >
                    <span className="text-display font-semibold" data-testid="preview-count">
                      {filter === null ? (
                        '—'
                      ) : shownPreview ? (
                        grouped(shownPreview.count)
                      ) : preview.isPending && ready ? (
                        <span role="status" aria-label="Loading preview">
                          <Skeleton className="h-12 w-24" />
                        </span>
                      ) : (
                        '—'
                      )}
                    </span>
                    <span className="text-title">
                      {shownPreview?.count === 1 ? 'person' : 'people'}
                    </span>
                  </div>
                  <Tooltip
                    content={
                      includeTeam
                        ? 'This preview includes staff. Saved segment headlines count the community only.'
                        : 'Your team is left out of this preview.'
                    }
                    docsHref={docsUrl('admin/workspace', 'what-team-changes')}
                  >
                    <span className="self-start text-cell text-muted">
                      {share === undefined ? '' : `${Math.round(share)}% of the community · `}
                      {staffOnly ? 'team only' : includeTeam ? 'includes team' : 'excludes team'}
                    </span>
                  </Tooltip>
                  {share !== undefined && (
                    <div className="h-1 overflow-hidden rounded-kbd bg-wash">
                      <div
                        className="h-full bg-accent"
                        style={{ width: `${Math.min(100, share)}%` }}
                      />
                    </div>
                  )}
                </div>
                {filter !== null && ready && (
                  <div className={stalePreview ? 'text-muted' : 'text-ink'}>
                    <div className="flex justify-between border-b border-rule py-2 text-fine text-muted">
                      <Tooltip content="The ten most recently seen. Names and organizations only, never email addresses.">
                        {shownPreview?.count === 0
                          ? 'No matches'
                          : `${phone ? 'Preview · first' : 'First'} ${Math.min(phone ? 3 : 10, shownPreview?.sample.length ?? (phone ? 3 : 10))} of ${shownPreview ? grouped(shownPreview.count) : '—'}`}
                      </Tooltip>
                      <span>Organization</span>
                    </div>
                    {!shownPreview &&
                      preview.isPending &&
                      ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].map((i) => (
                        <div key={`preview-${i}`} className="h-8 border-b border-wash py-2">
                          <Skeleton className="h-4" />
                        </div>
                      ))}
                    {shownPreview?.sample.slice(0, phone ? 3 : 10).map((m) => (
                      <Link
                        key={m.memberId}
                        to="/members/$id"
                        params={{ id: m.memberId }}
                        className="flex h-13 md:h-8 items-center gap-2.5 border-b border-rule md:border-wash text-cell last:border-rule hover:bg-wash"
                      >
                        <Avatar name={m.name ?? m.handle} size={20} />
                        <span className="min-w-0 grow truncate">
                          {m.name ?? m.handle ?? 'Unnamed'}
                        </span>
                        <span className="truncate text-base text-muted">
                          {m.organisation?.name ?? '—'}
                        </span>
                      </Link>
                    ))}
                    {!!shownPreview?.count && (
                      <div className="pt-2 text-right">
                        <Link
                          to="/members"
                          search={{ filter: encodeFilter(filter), ...teamParam(previewTeam) }}
                          className="text-fine text-accent-text"
                        >
                          See all {grouped(shownPreview.count)}
                        </Link>
                      </div>
                    )}
                  </div>
                )}
                {filter !== null && !ready && (
                  <p className="text-base text-muted">
                    Choose a value for every condition to see who matches.
                  </p>
                )}
                {filter !== null &&
                  ready &&
                  preview.error instanceof ApiError &&
                  preview.error.code === 'USAGE' &&
                  problemsOnTheRows(preview.error.message, root) && (
                    <p className="text-base text-muted">Fix the highlighted condition.</p>
                  )}
                {preview.isError &&
                  !(
                    preview.error instanceof ApiError &&
                    preview.error.code === 'USAGE' &&
                    problemsOffTheRows(preview.error.message, root) === undefined
                  ) && (
                    <div data-testid="preview-error" role="alert" className="text-base text-ink">
                      {preview.error instanceof ApiError && preview.error.code === 'USAGE' ? (
                        problemsOffTheRows(preview.error.message, root)
                      ) : (
                        <>
                          Preview unavailable{' '}
                          <Control onClick={() => void preview.refetch()}>Retry</Control>
                        </>
                      )}
                    </div>
                  )}
                {!creating && status.isError ? (
                  <div className="text-base text-muted">
                    Saved count unavailable{' '}
                    <Control onClick={() => void status.refetch()}>Retry</Control>
                  </div>
                ) : (
                  !creating && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <span
                        className={cx(
                          'h-1.5 w-1.5 rounded-pill',
                          !status.data?.evaluatedAt && !status.data?.broken
                            ? 'bg-healthy'
                            : 'bg-faint',
                        )}
                      />
                      <Tooltip
                        content={
                          status.data?.broken
                            ? 'The saved filter no longer compiles, so membership is not being kept. Fix the condition and save.'
                            : 'Live preview counts filter matches; saved size also includes manual members. Saving re-evaluates the filter and keeps manual members.'
                        }
                        docsHref={
                          status.data?.broken
                            ? docsUrl('segments', 'when-a-filter-breaks')
                            : docsUrl('segments', 'refresh')
                        }
                      >
                        <span className="text-cell text-ink">
                          {includeTeam ? 'Saved in community' : 'Saved'}:{' '}
                          <span className="font-mono font-semibold">
                            {status.data ? grouped(status.data.memberCount) : '…'}
                          </span>{' '}
                          <span className={status.data?.broken ? 'text-danger' : 'text-muted'}>
                            ·{' '}
                            {status.data?.broken
                              ? 'filter broken'
                              : status.data?.refresh?.inProgress || !status.data?.evaluatedAt
                                ? 'evaluating…'
                                : `updated ${shortAgo(status.data.evaluatedAt)}`}
                          </span>
                        </span>
                      </Tooltip>
                      <ExplicitMembership count={status.data?.explicitCount} />
                    </div>
                  )
                )}
              </aside>
            </div>
          )}
        </>
      ) : (
        <ScrollPage>
          <Hero
            id={id}
            status={status.data}
            error={status.error}
            fields={fields}
            referenceLabels={referenceLabels}
            retry={() => void status.refetch()}
          />
          {phone && status.data && tab === 'members' && (
            <div className="px-4 pb-6 space-y-6">
              <div className="grid grid-cols-[3fr_2fr] gap-2 [&>div>button]:h-10 [&>div>button]:w-full [&>div>button]:justify-center [&>div>button]:text-title">
                <UseSegment status={status.data} exportHref={membersExportHref(membersFilter)} />
                <a
                  href="#segment-members"
                  className="pressable flex h-10 items-center justify-center rounded-control border border-input-rule px-3 text-title"
                >
                  Members
                </a>
              </div>
              <section>
                <h3 className="mb-2 text-section-m font-semibold">
                  This week{' '}
                  <span className="text-base font-normal text-muted">
                    · {status.data.enteredLast7d} joined · {status.data.leftLast7d} left
                  </span>
                </h3>
                <div className="-mx-4">
                  <History
                    id={id}
                    window="7"
                    since={since}
                    onWindow={setWindow}
                    onTotals={setMovementTotal}
                    preview
                  />
                </div>
              </section>
              {status.data.usedBy && (
                <section className="space-y-2">
                  <h3 className="text-section-m font-semibold">Used by</h3>
                  {!!status.data.usedBy.routingRules && (
                    <Link
                      to="/settings"
                      search={{ section: 'routing' }}
                      className="flex justify-between border-b border-rule py-3 text-base"
                    >
                      <span>{status.data.usedBy.routingRules} routing rules</span>
                      <span className="text-muted">Rules ›</span>
                    </Link>
                  )}
                  {status.data.usedBy.sinks.map((sink) => (
                    <Link
                      key={sink.kind}
                      to="/destinations"
                      className="flex justify-between border-b border-rule py-3 text-base"
                    >
                      <span>
                        {sink.label} · {sink.count}
                      </span>
                      <span className="text-muted">Sync ›</span>
                    </Link>
                  ))}
                  {!!status.data.usedBy.reports && (
                    <Link
                      to="/reports"
                      className="flex justify-between border-b border-rule py-3 text-base"
                    >
                      <span>{counted(status.data.usedBy.reports, 'report')}</span>
                      <span className="text-muted">Reports ›</span>
                    </Link>
                  )}
                </section>
              )}
            </div>
          )}
          <nav
            id="segment-members"
            aria-label="Segment sections"
            className={cx(DETAIL_TABS, 'max-md:overflow-x-auto max-md:px-4')}
          >
            <TabLink
              id={id}
              tab="members"
              current={tab}
              label="Members"
              count={scope === 'community' ? status.data?.memberCount : scopedCount.data}
            />
            <TabLink
              id={id}
              tab="history"
              current={tab}
              label="Movement"
              count={
                (movement && (tab === 'history' || movement.evaluatedAt === evaluatedAt)
                  ? movement.total
                  : undefined) ??
                (status.data ? status.data.enteredLast7d + status.data.leftLast7d : undefined)
              }
            />
            <TabLink id={id} tab="activity" current={tab} label="Activity" />
            <NotesTab id={id} current={tab} />
          </nav>
          {!status.isError &&
            (tab === 'activity' ? (
              <Suspense
                fallback={
                  <div role="status" className="p-6 text-muted">
                    Loading…
                  </div>
                }
              >
                <SegmentActivity id={id} />
              </Suspense>
            ) : tab === 'history' ? (
              <History
                id={id}
                window={window}
                since={since}
                onWindow={setWindow}
                onTotals={setMovementTotal}
              />
            ) : tab === 'notes' ? (
              <Page>{status.data && <Notes key={id} targetType="segment" targetId={id} />}</Page>
            ) : (
              <SegmentMembers
                id={id}
                view={view}
                onView={setView}
                onAddStatus={status.data ? addStatus : undefined}
              />
            ))}
        </ScrollPage>
      )}
    </>
  );
}

function ExplicitMembership({ count }: { count: number | undefined }) {
  if (!count) return null;
  return (
    <Tooltip
      content="Saved size includes manual members; the live preview counts only filter matches."
      docsHref={docsUrl('segments', 'add-and-remove-people-by-hand')}
    >
      <span className="text-fine text-muted">{grouped(count)} added by hand</span>
    </Tooltip>
  );
}

function Hero({
  id,
  status,
  error,
  fields,
  referenceLabels,
  retry,
}: {
  id: string;
  status: SegmentStatus | undefined;
  error: Error | null;
  fields: readonly SegmentFieldDescriptor[];
  referenceLabels: Record<string, string>;
  retry: () => void;
}) {
  const phone = usePhone();
  const stats = useStats();
  const { team } = useSearch({ from: '/segments' });
  const mutating =
    useIsMutating({
      mutationKey: ['segment-refresh'],
      predicate: (m) => m.state.variables === id,
    }) > 0;
  const refreshing =
    !status?.broken && (mutating || status?.refresh?.inProgress || status?.evaluatedAt == null);
  const preview = useSegmentPreview(
    status?.definition.filter ?? legacyToFilter(status?.definition) ?? null,
    !!status && !!refreshing,
  );
  if (error) return <SegmentError error={error} retry={retry} />;
  if (!status)
    return (
      <div role="status" aria-label="Loading segment" className="flex gap-24 px-6 pt-7 pb-5">
        <div className="space-y-3">
          <Skeleton className="h-7 w-[280px]" />
          <Skeleton className="h-[18px] w-60" />
          <Skeleton className="h-5 w-80" />
        </div>
        <Sparkline values={[]} label="Loading size history" height={40} barWidth={10} gap={3} />
      </div>
    );
  const community = stats.data?.members.community;
  const share = community ? (status.memberCount / community) * 100 : 0;
  const sizeTip = refreshing
    ? `${people(status.memberCount)} saved so far, including manual members.${preview.data ? ` The filter currently matches ${grouped(preview.data.count)}.` : ''} Refresh keeps manual members.`
    : 'Everyone in this segment now, your team left out.';
  const sentence =
    status.sentence ??
    (status.definition.filter || hasLegacy(status.definition)
      ? describeDefinition(status.definition, fields, referenceLabels)
      : status.description || 'Added by hand');
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-end gap-x-12 gap-y-4 px-4 pt-4 pb-5 md:px-6 md:pt-6">
        <div className="flex min-w-0 flex-1 basis-[420px] flex-col gap-2">
          <h2 className="truncate text-title-m md:text-hero font-semibold text-ink">
            {status.name}
          </h2>
          {phone && (
            <p className="text-base text-muted">
              {grouped(status.memberCount)} {team && 'community '}
              {status.memberCount === 1 ? 'member' : 'members'}
              {status.evaluatedAt
                ? ` · counted ${shortAgo(status.evaluatedAt)} ago`
                : ' · not checked yet'}
            </p>
          )}
          {status.description ? (
            <p className="max-w-[640px] text-base text-muted" data-testid="segment-purpose">
              {status.description}
            </p>
          ) : null}
          <div className="flex items-baseline justify-between gap-2.5 rounded-sheet bg-panel p-3 text-title md:justify-start md:rounded-none md:bg-transparent md:p-0 md:text-row text-ink">
            <span data-testid="segment-sentence">{sentence}</span>
            <WriteAccess>
              <Link
                to="/segments"
                search={{ open: id, tab: 'filter', ...teamParam(team) }}
                className="shrink-0 text-base text-accent-text"
              >
                Edit
              </Link>
            </WriteAccess>
          </div>
          <div className="hidden md:flex flex-wrap items-baseline gap-1.5 pt-1.5 text-base text-muted">
            <Tooltip
              content={sizeTip}
              docsHref={
                refreshing ? docsUrl('segments', 'refresh') : docsUrl('segments', 'read-a-segment')
              }
            >
              <span
                className="text-title font-semibold text-ink"
                data-testid="segment-member-count"
              >
                {grouped(status.memberCount)} {status.memberCount === 1 ? 'person' : 'people'}
                {team && ' in the community'}
              </span>
            </Tooltip>
            <ExplicitMembership count={status.explicitCount} />
            {refreshing && (
              <span className="inline-flex items-center gap-1.5 px-1.5 text-fine text-healthy">
                <span className="h-1.5 w-1.5 rounded-pill bg-healthy" />
                Refreshing…
              </span>
            )}
            {community !== undefined && (
              <>
                <span>·</span>
                <Tooltip content="Share of the community, with your team left out.">{`${share > 0 && share < 0.1 ? '<0.1' : share.toFixed(1)}% of the community`}</Tooltip>
              </>
            )}
            {status.evaluatedAt && <span>· updated {shortAgo(status.evaluatedAt)}</span>}
            {status.teamExcluded > 0 && (
              <Tooltip
                content="Community totals exclude your own staff (team-domain email or team tag)."
                docsHref={docsUrl('admin/workspace', 'what-team-changes')}
              >
                <span className="ml-1.5 text-fine">
                  excludes {grouped(status.teamExcluded)} team
                </span>
              </Tooltip>
            )}
          </div>
        </div>
        <div className="hidden md:flex shrink-0 flex-col gap-2">
          {status.sizeHistory && (
            <>
              <Tooltip content="Saved size at the end of each week.">
                <span className="text-fine text-muted">Size · 12 weeks</span>
              </Tooltip>
              <Sparkline
                values={status.sizeHistory.map((p) => p.memberCount)}
                label="Segment size by week"
                height={40}
                barWidth={10}
                gap={3}
                tone="quiet"
              />
            </>
          )}
          <p className="text-base text-muted" data-testid="segment-summary">
            <span className="font-semibold text-healthy">
              {arrivals(status.enteredLast7d)} entered
            </span>{' '}
            · <span className="font-semibold text-ink">{departures(status.leftLast7d)} left</span>{' '}
            this week
          </p>
        </div>
      </div>
      {status.broken && <Broken />}
    </>
  );
}

function SegmentError({ error, retry }: { error: Error; retry: () => void }) {
  const missing = error instanceof ApiError && error.code === 'NOT_FOUND';
  return (
    <div role="alert" className="flex items-center gap-3 px-6 py-6 text-base text-ink">
      <span>
        {missing ? "This segment doesn't exist in this workspace." : "Couldn't load this segment."}
      </span>
      {missing ? (
        <Link to="/segments" className="text-accent-text">
          Back to segments
        </Link>
      ) : (
        <Control onClick={retry}>Retry</Control>
      )}
    </div>
  );
}
function Broken() {
  return (
    <div className="px-6 py-2 text-base text-ink" data-testid="segment-broken">
      <Tooltip
        content="This filter no longer compiles, so membership is paused until you fix it."
        docsHref={docsUrl('segments', 'when-a-filter-breaks')}
      >
        Filter needs fixing
      </Tooltip>
    </div>
  );
}

/** The `···` menu: what is done to a segment rarely enough not to need a button. */
function MoreActions({ id, pinned }: { id: string; pinned: boolean }) {
  const { team } = useSearch({ from: '/segments' });
  const pin = usePinSegment();
  const refresh = useRefreshSegment();
  const toast = useToast();
  return (
    <MoreMenu label="More actions">
      {(close) => (
        <>
          <MenuItem
            disabled={pin.isPending}
            onClick={() => {
              close();
              pin.mutate(
                { id, pinned: !pinned },
                { onError: (e) => toast({ message: e.message }) },
              );
            }}
          >
            {pinned ? 'Unpin from Home' : 'Pin to Home'}
          </MenuItem>
          <WriteAccess>
            <MenuItem
              disabled={refresh.isPending}
              onClick={() => {
                close();
                refresh.mutate(id, {
                  onSuccess: (result) =>
                    toast({
                      message: `Updated: ${people(result.memberCount)}.`,
                    }),
                  onError: (error) => toast({ message: error.message }),
                });
              }}
            >
              {refresh.isPending ? 'Refreshing…' : 'Refresh now'}
            </MenuItem>
          </WriteAccess>
          <Link
            to="/members"
            search={{ segment: id, ...teamParam(team) }}
            role="menuitem"
            className={menuRow}
          >
            View in Members
          </Link>
        </>
      )}
    </MoreMenu>
  );
}

/**
 * The Notes tab, with how many there are. The count is the first page of the
 * same query `Notes` reads (same key), so opening the tab costs nothing more;
 * past one page it says so rather than guessing a total the route does not give.
 */
function NotesTab({ id, current }: { id: string; current: string }) {
  const notes = useInfiniteQuery({
    queryKey: ['notes', 'segment', id],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/v1/notes', {
          params: {
            query: {
              targetType: 'segment',
              targetId: id,
              limit: 25,
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor,
  });
  const count = (notes.data?.pages ?? []).reduce((n, page) => n + page.notes.length, 0);
  const label = count === 0 ? 'Notes' : `Notes · ${grouped(count)}${notes.hasNextPage ? '+' : ''}`;
  return <TabLink id={id} tab="notes" current={current} label={label} />;
}

/** The key a status write names: the label's own words, lowered. */
function statusKey(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

/**
 * The segment's status vocabulary (ADR 0036, decision 6): what its Members tab
 * can mark people with. None by default — statuses are opt-in per segment —
 * and at most eight, each a label and one of the theme's four tones. The key a
 * write names is the label's own words, lowered, so nobody has to invent one.
 */
function StatusesEditor({
  value,
  onChange,
  referenceLabels,
}: {
  value: SegmentStatusDef[];
  onChange: (next: SegmentStatusDef[]) => void;
  referenceLabels: Record<string, string>;
}) {
  const [draft, setDraft] = useState('');
  const keyOf = statusKey;
  const add = () => {
    const label = draft.trim();
    const key = keyOf(label);
    if (key === '' || value.some((s) => s.key === key) || value.length >= 8) return;
    onChange([...value, { key, label, tone: 'accent' }]);
    setDraft('');
  };
  return (
    <section
      className="flex flex-col gap-2 rounded-panel border border-rule p-3"
      aria-label="Statuses"
    >
      <div className="flex items-baseline gap-2">
        <h3 className="text-base font-semibold text-ink">Statuses</h3>
      </div>
      {value.length === 0 && <p className="text-fine text-muted">No statuses yet.</p>}
      {value.map((s, n) => (
        <div key={s.key} className="flex flex-wrap items-center gap-2">
          <StatusChip status={s.key} vocabulary={value} />
          <AutomaticStatusEditor
            status={s}
            referenceLabels={referenceLabels}
            onChange={(filter) =>
              onChange(
                value.map((v, i) => {
                  if (i !== n) return v;
                  const { filter: _old, ...rest } = v;
                  return filter === undefined ? rest : { ...rest, filter };
                }),
              )
            }
          />
          <span className="font-mono text-cap text-muted">{s.key}</span>
          <label
            htmlFor={`status-tone-${s.key}`}
            className="inline-flex items-center gap-1 text-fine text-muted"
          >
            Tone <span className="sr-only">for {s.label}</span>
            <Select
              id={`status-tone-${s.key}`}
              value={s.tone}
              onChange={(e) =>
                onChange(
                  value.map((v, i) =>
                    i === n ? { ...v, tone: e.target.value as SegmentStatusDef['tone'] } : v,
                  ),
                )
              }
            >
              {STATUS_TONES.map((tone) => (
                <option key={tone} value={tone}>
                  {tone}
                </option>
              ))}
            </Select>
          </label>
          <Control
            variant="ghost"
            aria-label={`Remove status ${s.label}`}
            onClick={() => onChange(value.filter((_, i) => i !== n))}
          >
            Remove
          </Control>
        </div>
      ))}
      {value.length < 8 && (
        <div className="flex items-center gap-2">
          <TextInput
            aria-label="New status"
            placeholder="New status, e.g. Contacted"
            value={draft}
            maxLength={40}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                add();
              }
            }}
            className="w-[240px]"
          />
          <Control onClick={add} disabled={keyOf(draft) === ''}>
            Add status
          </Control>
        </div>
      )}
    </section>
  );
}

/**
 * "Notify me" (ADR 0036, decision 9): a segment rule, in one click, that
 * direct-messages the person pressing it when somebody enters or leaves this
 * segment.
 *
 * Their address is sent rather than a Slack id, and the server resolves it to
 * a *team member's* Slack account — so this can only ever message the person's
 * own team, never the community. It needs a Slack Web API connection and the
 * admin scope, like every routing rule; without either the refusal is the
 * server's own sentence, shown as it came.
 */
const menuItem =
  'flex w-full items-center rounded-control px-2.5 py-2 text-left text-base text-ink hover:bg-accent-wash hover:text-accent-text focus:bg-accent-wash disabled:opacity-45';
function UseSegment({ status, exportHref }: { status: SegmentStatus; exportHref: string }) {
  const session = useSession();
  const connections = useConnections();
  const owner = activeWorkspace(session.data)?.role === 'owner';
  const canWrite = useCanWrite();
  const [dialog, setDialog] = useState<'slack' | 'crm' | 'notify' | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const all = connections.data?.connections ?? [];
  const slack = all.filter(isMessagingConnection);
  const crm = all.filter(
    (c) => c.connector === 'piece:hubspot' || c.connector === 'piece:salesforce',
  );
  const reason = (kind: 'slack' | 'crm' | 'notify') =>
    !owner
      ? 'Only a workspace owner can set up deliveries.'
      : !(kind === 'crm' ? crm : slack).length
        ? `Connect ${kind === 'crm' ? 'a CRM' : 'Slack or Teams'} to use this action.`
        : kind === 'notify' && !session.data?.user?.email
          ? 'Sign in with an address on your team to be notified.'
          : undefined;
  const entry = (
    kind: 'slack' | 'crm' | 'notify',
    label: string,
    tip: string,
    docs: string,
    close: () => void,
  ) => (
    <Tooltip
      content={reason(kind) ?? tip}
      docsHref={docs}
      disabledReason={!!reason(kind)}
      list={menu}
    >
      <button
        type="button"
        role="menuitem"
        className={menuItem}
        aria-label={label}
        aria-describedby={reason(kind) ? `use-segment-${kind}-reason` : undefined}
        disabled={!!reason(kind)}
        onClick={() => {
          close();
          setDialog(kind);
        }}
      >
        {label}
      </button>
    </Tooltip>
  );
  /*
   * Show the reason under the item: a disabled control may never open its
   * tooltip. Keep it outside the trigger so the item and tip retain their names.
   */
  const item = (
    kind: 'slack' | 'crm' | 'notify',
    label: string,
    tip: string,
    docs: string,
    close: () => void,
  ) => (
    <>
      {entry(kind, label, tip, docs, close)}
      {reason(kind) && (
        <span
          id={`use-segment-${kind}-reason`}
          className="block px-3 pb-1.5 text-fine whitespace-normal text-muted"
        >
          {reason(kind)}
        </span>
      )}
    </>
  );
  return (
    <>
      <Menu
        label="Use this segment"
        triggerClassName="pressable inline-flex items-center gap-1.5 rounded-control bg-accent px-3 py-1.5 text-base font-semibold text-on-accent"
      >
        {(close) => (
          <div ref={menu} className="w-[288px] p-1.5">
            {item(
              'slack',
              `Post entries to ${messagingLabel(slack)}`,
              'Creates a rule that posts a card to a Slack or Teams channel when someone enters.',
              docsUrl('routing', 'choose-what-a-rule-watches'),
              close,
            )}
            {item(
              'crm',
              'Sync to CRM',
              'Creates a sink that writes these people to your CRM. You confirm first.',
              docsUrl('sinks/crm-and-warehouse', 'connect-a-sink'),
              close,
            )}
            {canWrite && (
              <Tooltip
                content={`Downloads a CSV of the people in this view, including their email addresses.`}
                list={menu}
              >
                <a role="menuitem" href={exportHref} className={menuItem} onClick={close}>
                  Export
                </a>
              </Tooltip>
            )}
            <div className="my-1 border-t border-rule" />
            {item(
              'notify',
              'Notify me',
              'Sends you a direct message when someone enters or leaves.',
              docsUrl('routing/notify-me', 'follow-a-segment'),
              close,
            )}
          </div>
        )}
      </Menu>
      {dialog && (
        <SegmentDeliveryDialog
          status={status}
          kind={dialog}
          connections={dialog === 'crm' ? crm : slack}
          email={session.data?.user?.email}
          displayName={session.data?.user?.name}
          onClose={() => setDialog(null)}
        />
      )}
    </>
  );
}
function SegmentDeliveryDialog({
  status,
  kind,
  connections,
  email,
  displayName,
  onClose,
}: {
  status: SegmentStatus;
  kind: 'slack' | 'crm' | 'notify';
  connections: NonNullable<ReturnType<typeof useConnections>['data']>['connections'];
  email: string | undefined;
  displayName: string | undefined;
  onClose: () => void;
}) {
  const [connectionId, setConnectionId] = useState(connections[0]?.id ?? '');
  const [channel, setChannel] = useState('');
  const [sinkId, setSinkId] = useState<string>();
  const discover = useDiscoveredTargets(kind !== 'crm' ? connectionId : undefined);
  const rule = useCreateRoutingRule();
  const create = useCreateSink();
  const verify = useVerifySink();
  const update = useUpdateSink();
  const toast = useToast();
  const [error, setError] = useState<string>();
  const busy = rule.isPending || create.isPending || verify.isPending || update.isPending;
  const targets = (discover.data?.targets ?? []).filter((t) => t.kind === 'channel');
  const connection = connections.find((c) => c.id === connectionId);
  const chosen = targets.find((t) => t.selectable && t.id === channel);
  const title =
    kind === 'notify'
      ? 'Send you a direct message when someone enters or leaves?'
      : kind === 'crm'
        ? 'Sync to CRM'
        : `Post entries to ${messagingLabel(connections)}`;
  const submit = async () => {
    setError(undefined);
    try {
      if (kind === 'crm') {
        if (sinkId) {
          const result = await verify.mutateAsync(sinkId);
          if (!result.ok) throw new Error(result.message ?? 'Verification failed.');
          await update.mutateAsync({ id: sinkId, enabled: true });
          toast({ message: 'Delivery switched on.' });
          onClose();
        } else {
          const result = await create.mutateAsync({
            name: `${status.name} → ${connection?.connector === 'piece:salesforce' ? 'Salesforce' : 'HubSpot'}`,
            mapping: connection?.connector === 'piece:salesforce' ? 'salesforce' : 'hubspot',
            connectionId,
            segmentId: status.id,
            enabled: false,
          });
          setSinkId(result.id);
          toast({ message: 'Sink created, switched off. Verify to start syncing.' });
        }
      } else {
        if (kind === 'slack' && !chosen) return;
        await rule.mutateAsync({
          name:
            kind === 'notify'
              ? `${status.name} → me`
              : `${status.name} → #${chosen?.name ?? channel}`,
          eventTypes: kind === 'notify' ? ['segment.entered', 'segment.left'] : ['segment.entered'],
          filter: { segment: status.id },
          destinationConnectionId: connectionId,
          ...(kind === 'notify'
            ? {
                destinationUserEmail: email as string,
                ...(displayName ? { destinationUserName: displayName } : {}),
              }
            : { destinationChannelId: channel, destinationChannelName: chosen?.name ?? channel }),
          enabled: true,
        });
        toast({
          message:
            kind === 'notify'
              ? `You will get a ${provider(connection)} message when somebody enters or leaves “${status.name}”.`
              : `New entries to “${status.name}” will post in #${chosen?.name ?? channel}`,
        });
        onClose();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <Overlay
      title={title}
      onClose={() => {
        if (!busy) onClose();
      }}
      width="max-w-[480px]"
    >
      {!sinkId && (
        <Field
          label={kind === 'crm' ? 'CRM connection' : messagingLabel(connections) + ' connection'}
        >
          <Select
            label={kind === 'crm' ? 'CRM connection' : messagingLabel(connections) + ' connection'}
            disabled={busy}
            value={connectionId}
            onChange={(e) => {
              setConnectionId(e.target.value);
              setChannel('');
            }}
          >
            {connections.map((c) => (
              <option key={c.id} value={c.id}>
                {provider(c) === 'Teams' ? 'Teams · ' : ''}
                {c.name ?? c.connector}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {kind === 'slack' && (
        <Field label="Channel">
          <Select
            label="Channel"
            disabled={discover.isPending || busy}
            value={channel}
            onChange={(e) => setChannel(e.target.value)}
          >
            <option value="">
              {discover.isPending ? 'Loading channels…' : 'Choose a channel'}
            </option>
            {targets.map((t) => (
              <option key={t.id} value={t.id} disabled={!t.selectable}>
                #{t.name}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {kind !== 'crm' && (
        <DestinationSummary
          connection={connection}
          details={discover.data?.details}
          target={
            kind === 'notify' ? 'Your direct messages' : chosen ? `#${chosen.name}` : undefined
          }
        />
      )}
      {discover.isError && (
        <ErrorLine onRetry={() => void discover.refetch()}>{discover.error.message}</ErrorLine>
      )}
      {discover.data?.ok === false && <ErrorLine>{discover.data.message}</ErrorLine>}
      {error && <ErrorLine>{error}</ErrorLine>}
      {error?.includes('chat:write') && connectionId && (
        <Link
          to="/sources/$id"
          params={{ id: connectionId }}
          className="text-base text-accent-text"
        >
          Reinstall Slack app
        </Link>
      )}
      {sinkId && (
        <Link to="/destinations" className="text-base text-accent-text">
          View sink
        </Link>
      )}
      <div className="flex justify-end gap-2">
        <Control onClick={onClose} disabled={busy}>
          Cancel
        </Control>
        <Control
          variant="accent"
          disabled={busy || !connectionId || (kind === 'slack' && !chosen)}
          onClick={() => void submit()}
        >
          {busy
            ? 'Saving…'
            : kind === 'crm'
              ? sinkId
                ? 'Switch on delivery'
                : 'Create sink'
              : kind === 'notify'
                ? 'Notify me'
                : 'Create rule'}
        </Control>
      </div>
    </Overlay>
  );
}

function TabLink({
  id,
  tab,
  current,
  label,
  count,
}: {
  count?: number | string | undefined;
  id: string;
  tab: SegmentTab;
  current: string;
  label: string;
}) {
  const { team } = useSearch({ from: '/segments' });
  const countLabel = typeof count === 'number' ? grouped(count) : count;
  const link = (
    <Link
      to="/segments"
      search={{ open: id, ...teamParam(team), ...(tab === 'members' ? {} : { tab }) }}
      activeOptions={{ exact: true, includeSearch: true }}
      className={tabClass(current === tab)}
      aria-label={countLabel === undefined ? label : `${label} ${countLabel}`}
      aria-current={current === tab ? 'page' : undefined}
    >
      <span className={tab === 'history' ? 'tip-trigger' : undefined}>{label}</span>
      {count !== undefined && <TabCount>{countLabel}</TabCount>}
    </Link>
  );
  return tab === 'history' ? (
    <Tooltip
      content="Who entered or left, and which condition changed for them."
      docsHref={docsUrl('segments', 'membership-history')}
    >
      {link}
    </Tooltip>
  ) : (
    link
  );
}

/**
 * A legacy definition using flat filter keys.
 *
 * Read-only rows rather than controls: the flat keys remain supported but
 * cannot express what the builder can. Editing them in place would be a second
 * editor for a vocabulary that is not growing. "Edit as filter" uses the
 * engine's own mapping, so the segment selects the same people after conversion.
 */
function Legacy({
  rows,
  onConvert,
}: {
  rows: { key: string; label: string; value: string }[];
  onConvert: () => void;
}) {
  return (
    <div className="flex flex-col gap-2 rounded-panel border border-rule bg-panel p-3">
      <div className="flex items-center gap-2">
        <span className="text-base font-semibold text-ink">Saved search</span>
        <div className="grow" />
        <Control onClick={onConvert}>Edit as filter</Control>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {rows.map((row) => (
          <Tag key={row.key}>
            {row.label}: {row.value}
          </Tag>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

type MovementWindow = '7' | '30' | '90' | 'all';
function History({
  preview = false,
  id,
  window,
  onWindow,
  since,
  onTotals,
}: {
  id: string;
  window: MovementWindow;
  preview?: boolean;
  onWindow: (next: MovementWindow) => void;
  since: string | undefined;
  onTotals: (total: number) => void;
}) {
  const [direction, setDirection] = useState<'all' | 'entered' | 'left'>('all');
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const options: SegmentHistoryOptions = {
    ...(since ? { since } : {}),
    ...(direction !== 'all' ? { direction } : {}),
    include: ['title', 'organisation'],
  };
  const first = useSegmentHistory(id, undefined, {
    ...(since ? { since } : {}),
    include: ['title', 'organisation'],
  });
  const totals = first.data?.totals;
  useEffect(() => {
    if (totals) onTotals(totals.entered + totals.left);
  }, [totals, onTotals]);
  return (
    <>
      <div
        className={cx(
          'flex flex-wrap items-center justify-between gap-2 border-b border-rule px-4 md:px-6 py-2.5',
          preview && 'hidden',
        )}
      >
        <ViewChips
          outlined
          selected={direction}
          onChange={(next) => {
            setDirection(next as typeof direction);
            setCursors([undefined]);
          }}
          views={[
            { id: 'all', label: 'All', count: totals ? totals.entered + totals.left : null },
            { id: 'entered', label: 'Entered', count: totals?.entered ?? null },
            { id: 'left', label: 'Left', count: totals?.left ?? null },
          ]}
        />
        <Select
          label="Movement window"
          value={window}
          onChange={(e) => {
            onWindow(e.target.value as MovementWindow);
            setCursors([undefined]);
          }}
        >
          <option value="7">This week</option>
          <option value="30">30 days</option>
          <option value="90">90 days</option>
          <option value="all">All time</option>
        </Select>
      </div>
      <div className="overflow-x-auto">
        {/* Phones hide four of the five columns; a fixed layout would still split
            the width five ways and squeeze the name into the first fifth. */}
        <Table label="Segment movement" className="max-md:table-auto">
          <TableHead className="hidden md:table-header-group">
            <Th width="w-[144px]">When</Th>
            <Th width="w-[30%]">Person</Th>
            <Th width="w-lane">Moved</Th>
            <Th>What changed</Th>
            <Th align="right" width="w-lane">
              <Tooltip content="Segment size right after this move.">Size after</Tooltip>
            </Th>
          </TableHead>
          <tbody>
            {cursors.map((cursor, index) => (
              <HistoryPage
                preview={preview}
                key={`${direction}-${since}-${cursor ?? 'first'}`}
                id={id}
                cursor={cursor}
                options={options}
                last={index === cursors.length - 1}
                onMore={(next) => setCursors((c) => [...c, next])}
                window={window}
                onAll={() => {
                  onWindow('all');
                  setCursors([undefined]);
                }}
              />
            ))}
          </tbody>
        </Table>
      </div>
    </>
  );
}
function HistoryPage({
  preview = false,
  id,
  cursor,
  options,
  last,
  onMore,
  window,
  onAll,
}: {
  id: string;
  cursor: string | undefined;
  preview?: boolean;
  options: SegmentHistoryOptions;
  last: boolean;
  onMore: (next: string) => void;
  window: MovementWindow;
  onAll: () => void;
}) {
  const { team } = useSearch({ from: '/segments' });
  const query = useSegmentHistory(id, cursor, options);
  const transitions = (query.data?.transitions ?? []).filter((t) => t.direction !== 'status');
  return (
    <>
      {query.isPending &&
        ['a', 'b', 'c', 'd', 'e', 'f'].map((i) => (
          <tr
            key={`loading-${i}`}
            className="h-row border-b border-rule"
            data-testid="movement-skeleton"
          >
            <td colSpan={5} className="px-4 md:px-6">
              <Skeleton className="h-4 w-72" />
            </td>
          </tr>
        ))}
      {query.isError && (
        <tr>
          <td colSpan={5} className="px-4 py-5 md:px-6">
            <ErrorLine as="span">Couldn't load movement</ErrorLine>{' '}
            <Control onClick={() => void query.refetch()}>Retry</Control>
          </td>
        </tr>
      )}
      {query.isSuccess && !transitions.length && !query.data.nextCursor && cursor === undefined && (
        <tr>
          <td colSpan={5} className="px-4 py-5 md:px-6 text-base text-muted">
            {window === 'all'
              ? 'No movement yet.'
              : window === '7'
                ? 'Nobody entered or left this week.'
                : 'Nobody entered or left in this period.'}{' '}
            {window !== 'all' && (
              <button type="button" onClick={onAll} className="text-accent-text">
                Show all time
              </button>
            )}
          </td>
        </tr>
      )}
      {(preview ? transitions.slice(0, 3) : transitions).map((t) => (
        <Transition key={`${t.memberId}-${t.direction}-${t.at}`} transition={t} />
      ))}
      {preview && (transitions.length > 3 || query.data?.nextCursor) && (
        <tr>
          <td colSpan={5} className="max-md:px-4 py-3">
            <Link
              to="/segments"
              search={{ open: id, tab: 'history', ...teamParam(team) }}
              className="text-base text-accent-text"
            >
              {query.data?.totals
                ? `${Math.max(0, query.data.totals.entered + query.data.totals.left - 3)} more this week`
                : 'More this week'}
            </Link>
          </td>
        </tr>
      )}
      {!preview && last && query.data?.nextCursor && (
        <tr>
          <td colSpan={5} className="px-4 py-3 md:px-6">
            <Control onClick={() => onMore(query.data?.nextCursor as string)}>Load more</Control>
          </td>
        </tr>
      )}
    </>
  );
}
const movementDate = localFormatter('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
const movementWeekday = localFormatter('en-GB', { weekday: 'short' });

function Transition({ transition: t }: { transition: SegmentTransition }) {
  const phone = usePhone();
  // History suppresses erased profiles but does not distinguish them from unnamed
  // people. Resolve only unnamed rows before offering a profile link.
  const person = useMember(t.name ? undefined : t.memberId, []);
  const erased =
    t.name === 'Erased member' ||
    (person.error instanceof ApiError && person.error.code === 'NOT_FOUND');
  const at = new Date(t.at);
  const change = t.change;
  const detail = [
    change?.field && ('from' in change || 'to' in change)
      ? `${change.field.replace('contact.identity_count', 'accounts')} ${change.from ?? '—'} → ${change.to ?? '—'}`
      : '',
    change?.note ?? '',
  ]
    .filter(Boolean)
    .join(' · ');
  const subtitle = [t.title, t.organisation?.name].filter(Boolean).join(' at ') || 'Independent';
  return (
    <tr className="h-16 md:h-row border-b border-rule">
      <td className="hidden md:table-cell pl-6 text-cell text-ink">
        <div>{movementDate(at)}</div>
        <div className="font-mono text-cap text-muted">{localHourMinute(at)}</div>
      </td>
      <td className="max-md:w-full max-md:max-w-0 max-md:py-3 max-md:pl-4">
        <div className="flex items-center gap-2.5">
          {phone ? (
            <span
              className={cx(
                'w-5 shrink-0 text-section',
                t.direction === 'entered' ? 'text-healthy' : 'text-muted',
              )}
            >
              {t.direction === 'entered' ? '+' : '−'}
            </span>
          ) : (
            <Avatar name={t.name ?? 'Unnamed'} size={28} />
          )}
          <div className="min-w-0">
            {erased ? (
              <span className="text-row font-medium text-ink">Erased member</span>
            ) : !t.name && !person.data ? (
              <span className="text-row text-muted">Unnamed</span>
            ) : (
              <>
                <Link
                  to="/members/$id"
                  params={{ id: t.memberId }}
                  className="text-row font-medium text-ink hover:underline"
                >
                  {t.name ?? 'Unnamed'}
                </Link>
                <div className="truncate text-fine text-muted">
                  {phone ? (change?.summary ?? transitionFallback(t)) : subtitle}
                </div>
              </>
            )}
          </div>
        </div>
      </td>
      <td
        className={cx(
          'hidden md:table-cell text-cell font-semibold',
          t.direction === 'entered' ? 'text-healthy' : 'text-ink',
        )}
      >
        <span aria-hidden="true">{t.direction === 'entered' ? '▲ ' : '▼ '}</span>
        <span>{t.direction}</span>
      </td>
      <td className="hidden md:table-cell pr-4 text-cell text-ink">
        <div>{change?.summary ?? transitionFallback(t)}</div>
        {detail && <div className="font-mono text-cap text-muted">{detail}</div>}
      </td>
      <td className="w-14 whitespace-nowrap max-md:pr-4 md:w-auto md:whitespace-normal md:pr-6 text-right md:font-mono text-fine text-muted">
        {phone ? movementWeekday(at) : t.sizeAfter === undefined ? '—' : grouped(t.sizeAfter)}
      </td>
    </tr>
  );
}

/**
 * The causes that are a filter being checked again — a refresh, the sweep, or a
 * hook after a tag, field, profile, organisation or ingest write — as opposed
 * to a person's decision or an unknown legacy row.
 */
const REEVALUATIONS =
  /^(sweep|refresh|evaluate|segment\.(refresh|refresh\.requested|created)|tag\.|organisation|organisations\.|custom_field\.|profile\.|ingest|team\.|settings\.|note\.|labels\.)/;

/** Legacy reasons identify some causes; membership kind alone cannot explain a departure. */
function transitionFallback(t: SegmentTransition): string {
  const by = t.reason?.by;
  if (t.direction === 'left') {
    if (by === 'removed' || by === 'segment.removed') return 'removed by hand';
    if (by === 'promoted-to-explicit') return 'kept by hand';
    if (by === 'tag.deleted') return 'tag archived';
    if (by === 'segment.recovered') return 'filter works again, no longer matches';
  }
  if (by === 'segment.updated') return 'filter changed';
  // A refresh, the sweep, or a write somewhere re-checking the filter: the
  // cause of a filter departure is that the person stopped matching, which is
  // worth saying rather than "Reason not recorded".
  if (
    t.direction === 'left' &&
    t.kind === 'filter' &&
    typeof by === 'string' &&
    REEVALUATIONS.test(by)
  )
    return 'no longer matches the filter';
  if (by === 'merged') return 'linked accounts';
  if (t.direction === 'entered') {
    if (t.kind === 'explicit') return 'added by hand';
    if (t.kind === 'filter') return 'matched the filter';
  }
  return 'Reason not recorded';
}

// ---------------------------------------------------------------------------

/**
 * The filter, `ms` after it stops changing.
 *
 * The preview is a query over the whole community, and a keystroke is not a
 * question — typing "Acme" without this asks it four times, three of which are
 * about a company called "Acm".
 */
function useDebounced<T>(value: T, ms: number): T {
  /*
   * The latest value lives in a ref and the *timer* is keyed on its JSON.
   *
   * `toFilter` builds a new tree on every render, so a dependency on the object
   * is a dependency on nothing — the effect would re-arm on every keystroke's
   * render and on every unrelated one. The JSON is the thing that actually
   * changed, and the ref is how the timer reads the current value without
   * pretending the object is stable.
   */
  const latest = useRef(value);
  latest.current = value;
  const json = JSON.stringify(value);
  const [settled, setSettled] = useState<{ json: string; value: T }>(() => ({ json, value }));
  useEffect(() => {
    const timer = setTimeout(() => setSettled({ json, value: latest.current }), ms);
    return () => clearTimeout(timer);
  }, [json, ms]);
  return settled.value;
}

function AutomaticStatusEditor({
  status,
  onChange,
  referenceLabels: savedReferenceLabels,
}: {
  status: SegmentStatusDef;
  onChange: (filter: Record<string, unknown> | undefined) => void;
  referenceLabels: Record<string, string>;
}) {
  const referenceLabels = { ...savedReferenceLabels, ...useFilterReferenceLabels() };
  const fields = useSegmentFields();
  const [open, setOpen] = useState(false);
  const [root, setRoot] = useState<BuilderNode>(() =>
    toBuilderRoot((status.filter as SegmentFilter | undefined) ?? null),
  );
  const next = toFilter(root);
  return (
    <div className="space-y-2">
      <Control onClick={() => setOpen(!open)} aria-label={`Set ${status.label} automatically`}>
        Set automatically when…
      </Control>
      {status.filter !== undefined && (
        <p className="text-fine text-muted">
          {describeFilter(
            status.filter as SegmentFilter,
            fields.data?.fields ?? [],
            0,
            referenceLabels,
          )}
        </p>
      )}
      {open && (
        <section
          aria-label={`Automatic filter for ${status.label}`}
          className="space-y-2 rounded-panel border border-rule p-3"
        >
          <FilterBuilder root={root} fields={fields.data?.fields ?? []} onChange={setRoot} />
          <Control
            disabled={next !== null && !filterIsReady(next)}
            onClick={() => {
              onChange(next === null ? undefined : (next as unknown as Record<string, unknown>));
              setOpen(false);
            }}
          >
            Use status filter
          </Control>
          <Control
            onClick={() => {
              onChange(undefined);
              setRoot(toBuilderRoot(null));
              setOpen(false);
            }}
          >
            Clear automatic filter
          </Control>
        </section>
      )}
    </div>
  );
}
