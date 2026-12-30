import { safeParseSegmentFilter } from '@ocmgr/core/segment-filter';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ApiError } from '../api/client.js';
import { useCanWrite } from '../api/permissions.js';
import { useMemberExport } from '../api/queries/member-export.js';
import { useMemberViewCounts, useStaffCount } from '../api/queries/member-views.js';
import {
  type MemberSort,
  type MembersFilter,
  membersExportHref,
  organisationKeyForId,
  useAllTags,
  useConnections,
  useCustomFields,
  useMembersTable,
  useOrganisations,
  useStats,
  useTagOptions,
} from '../api/queries.js';
import { useSegmentFields, useSegmentStatus, useSegments } from '../api/segments.js';
import { docsUrl } from '../lib/docs.js';
import { isEnter } from '../lib/enter.js';
import { decodeFilter, encodeFilter } from '../lib/filter-url.js';
import { sourceDisplayName, sourceName } from '../lib/language.js';
import { chipsToFilter, isOrganisationId } from '../lib/member-filter.js';
import { memberTotalAsOf, memberTotalInText, memberTotalLabel } from '../lib/member-total.js';
import {
  MEMBER_FILTER_KEYS,
  MEMBER_VIEWS,
  selectedView,
  type ViewSearch,
} from '../lib/member-views.js';
import {
  type BuilderNode,
  describeFilter,
  filterIsReady,
  type SegmentFilter,
  toBuilderRoot,
  toFilter,
} from '../lib/segment-filter.js';
import { isShownSource } from '../lib/source-health.js';
import { SearchInput, TextInput } from '../ui/Field.js';
import { useForgetDeparted, useMemberSelection } from '../ui/MemberBulk.js';
import {
  accountsShown,
  customFieldColumn,
  useColumns,
  useOptInColumns,
} from '../ui/MemberTable.js';
import { Control, cx, FilterChip, FilterIcon, Menu, MenuItem } from '../ui/primitives.js';
import { Scope, ScopeStatus, type ScopeValue, scopeFromSearch, scopeSearch } from '../ui/Scope.js';
import { grouped, PageHeader, usePhone } from '../ui/Shell.js';
import { SourceIcon } from '../ui/SourceIcon.js';
import { useToast } from '../ui/Toast.js';
import { Tooltip } from '../ui/Tooltip.js';
import { ViewChips } from '../ui/ViewChips.js';
import { WriteAccess } from '../ui/WriteAccess.js';
import { FilterBuilder, InvalidFilterNotice } from './FilterBuilder.js';
import { MembersBulk } from './members/bulk.js';
import { MEMBERS_COLUMNS, MembersTable, membersInclude } from './members/table.js';

/** Kept here as well: `test/screens.test.tsx` reads the rule through this screen. */
export { accountsShown };

const SORTS: { value: MemberSort; label: string }[] = [
  { value: 'impact', label: 'Most impact' },
  { value: 'most_active', label: 'Most active first' },
  { value: 'last_seen', label: 'Recently seen first' },
  { value: 'first_seen', label: 'Newest first' },
  { value: 'name', label: 'Name, A–Z' },
];

export function Members() {
  const phone = usePhone();
  const raw = useSearch({ from: '/members' });
  const navigate = useNavigate();
  const stats = useStats();
  const toast = useToast();
  const [selecting, setSelecting] = useState(false);
  const [phoneFilters, setPhoneFilters] = useState(false);
  const columns = useColumns(
    'ocmgr.columns.members',
    MEMBERS_COLUMNS.map((c) => c.key),
  );
  const tree = useMemo(() => decodeFilter(raw.filter, 'member'), [raw.filter]);
  // A discarded tree must not count as a narrowing or enable Save as segment.
  const search = useMemo<typeof raw>(() => {
    if (!raw.filter || tree) return raw;
    const { filter: _, ...rest } = raw;
    return rest;
  }, [raw, tree]);

  const filter: MembersFilter = useMemo(
    () => ({
      ...(search.q !== undefined ? { query: search.q } : {}),
      ...(search.source !== undefined ? { source: search.source as 'github' } : {}),
      ...(search.connection !== undefined ? { connection: search.connection } : {}),
      ...(search.organisation !== undefined ? { organisation: search.organisation } : {}),
      ...(search.tag !== undefined ? { tags: [search.tag] } : {}),
      // Absent means the default, and the default is the community.
      team: search.team === true ? undefined : search.team === 'only',
      ...(search.active !== undefined || search.seen !== undefined
        ? { seenWithinDays: search.active ?? search.seen }
        : {}),
      ...(search.segment !== undefined ? { segment: search.segment } : {}),
      ...(tree !== undefined ? { filter: tree } : {}),
      sort: search.sort ?? 'most_active',
    }),
    [search, tree],
  );

  // The workspace's custom fields, each an optional column, off until chosen.
  const customFields = useCustomFields();
  const customColumns = useOptInColumns('ocmgr.columns.members.custom');
  const customShown = (customFields.data?.fields ?? []).filter((f) => customColumns.shown(f.key));
  const include = [
    ...membersInclude(columns),
    ...(customShown.length > 0 ? (['custom'] as const) : []),
  ];

  const segmentList = useSegments();
  const tags = useAllTags('champion');
  const champions = tags.data?.some((tag) => tag.name.toLowerCase() === 'champion') ?? false;
  const counts = useMemberViewCounts(filter.team, champions);
  const staffCount = useStaffCount();
  const selected = selectedView(search);
  const scope = scopeFromSearch(search.team);
  const segmentIds = useMemo(
    () => new Map((segmentList.data?.segments ?? []).map((s) => [s.name.toLowerCase(), s.id])),
    [segmentList.data],
  );
  const applyView = (view: ViewSearch) =>
    void navigate({
      to: '/members',
      search: {
        ...(search.q !== undefined ? { q: search.q } : {}),
        ...(search.team !== undefined ? { team: search.team } : {}),
        ...(search.sort !== undefined ? { sort: search.sort } : {}),
        ...view,
      },
    });
  const query = useMembersTable(filter, include);
  const previousPages = useRef(query.data?.pages);
  if (query.data !== undefined) previousPages.current = query.data.pages;
  // Keep the last answer dimmed while a new filter loads; its rows are inert.
  const pages = query.data?.pages ?? (query.isPending ? previousPages.current : undefined) ?? [];
  const members = pages.flatMap((p) => p.members);
  const total = query.data?.pages[0]?.total;

  /*
   * A selection belongs to the question it was made against: a different
   * filter is a different list, and ticks that survived into it would act on
   * people the screen is no longer showing.
   */
  const selection = useMemberSelection();
  useForgetDeparted(
    selection,
    JSON.stringify([filter, include]),
    query.data && !query.isFetching ? members.map((m) => m.memberId) : undefined,
  );
  // Every bulk action and the export write or need write access.
  const canWrite = useCanWrite();
  const filterKey = JSON.stringify(filter);
  const clearSelection = selection.clear;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the filter's JSON is the trigger.
  useEffect(() => clearSelection(), [filterKey]);

  const set = (patch: Record<string, unknown>) =>
    void navigate({ to: '/members', search: { ...search, ...patch } });

  const [building, setBuilding] = useState(false);

  const hasFilters =
    search.team === 'only' ||
    MEMBER_FILTER_KEYS.some((key) => key !== 'q' && search[key] !== undefined);
  const narrowed = hasFilters || search.q !== undefined;
  const people = counts[0]?.data;
  const noun = (people?.estimatedTotal ?? people?.total) === 1 ? 'person' : 'people';
  const [picker, setPicker] = useState<'Source' | 'Tag' | 'Organization' | null>(null);
  const saveAsSegment = async (q: string) => {
    // The key, not the id, goes into what is saved.
    const organisation =
      search.organisation !== undefined && isOrganisationId(search.organisation)
        ? ((await organisationKeyForId(search.organisation).catch(() => undefined)) ??
          search.organisation)
        : search.organisation;
    const combined = chipsToFilter(
      {
        q,
        source: search.source,
        tag: search.tag,
        organisation,
        team: search.team,
        seen: search.active ?? search.seen,
        segment: search.segment,
      },
      tree,
    );
    if (combined !== null && !safeParseSegmentFilter(combined).ok) {
      toast({
        message:
          'These filters exceed the segment limits. Try fewer conditions or a shorter date range.',
      });
      return;
    }
    void navigate({
      to: '/segments',
      search: {
        open: 'new',
        tab: 'filter',
        ...(search.team !== undefined ? { team: search.team } : {}),
        ...(combined !== null ? { filter: encodeFilter(combined) } : {}),
      },
    });
  };

  return (
    <MemberSearch value={search.q} onChange={(q) => set({ q: q || undefined })}>
      <div
        className={cx(
          'daily-members relative flex min-h-0 grow flex-col',
          phoneFilters && 'daily-member-filters-open',
        )}
      >
        <PageHeader
          title="Members"
          summary={
            stats.data === undefined ||
            stats.isError ||
            staffCount.data === undefined ||
            counts[0]?.isError ||
            counts[0]?.data === undefined ? undefined : (
              <>
                <span className="md:hidden">
                  {people === undefined ? '–' : memberTotalLabel(people, true, false)}{' '}
                  {scope === 'community'
                    ? 'in the community · team left out'
                    : scope === 'team'
                      ? 'on the team'
                      : `${noun} · including team`}
                </span>
                <span className="hidden md:inline">
                  {people === undefined ? '–' : memberTotalLabel(people, true, false)} {noun} ·{' '}
                  {people !== undefined && memberTotalAsOf(people) !== undefined
                    ? `${memberTotalAsOf(people)} · `
                    : ''}
                  <ScopeStatus
                    value={scope}
                    teamExcluded={staffCount.data.total}
                    teamExcludedLabel={memberTotalLabel(staffCount.data)}
                  />
                  {' · '}
                  {grouped(stats.data.identities.accounts)} linked{' '}
                  {stats.data.identities.accounts === 1 ? 'account' : 'accounts'} in workspace
                </span>
              </>
            )
          }
          actions={
            <div className="hidden md:contents">
              <WriteAccess>
                <Control onClick={() => void navigate({ to: '/import' })}>Import CSV</Control>
                <ExportLink filter={filter} />
              </WriteAccess>
            </div>
          }
        />

        <div className="daily-member-views shrink-0 overflow-x-auto px-4 pt-3.5 pb-2 max-md:[scrollbar-width:none] md:px-6">
          <ViewChips
            phone
            views={MEMBER_VIEWS.flatMap((view, index) =>
              view.id === 'champions' && !champions
                ? []
                : [
                    {
                      ...view,
                      count: counts[index]?.isError
                        ? null
                        : counts[index]?.data
                          ? memberTotalLabel(counts[index].data)
                          : null,
                    },
                  ],
            )}
            selected={selected}
            onChange={(id) => {
              const view = MEMBER_VIEWS.find((v) => v.id === id);
              if (view) applyView(view.search);
            }}
            trailing={
              <Menu
                label={
                  segmentList.data?.segments.find((s) => s.id === search.segment)?.name ??
                  'Saved segments'
                }
                align="left"
                triggerClassName={`pressable inline-flex items-center gap-1.5 rounded-control px-2.5 py-[5px] text-base ${search.segment ? 'bg-accent-wash font-semibold text-accent-text' : 'text-ink hover:bg-wash'}`}
              >
                {(close) => (
                  <>
                    {segmentList.isPending ? (
                      <p className="px-3 py-2 text-base text-muted">Loading…</p>
                    ) : segmentList.isError ? (
                      <p className="px-3 py-2 text-base text-ink">{segmentList.error.message}</p>
                    ) : (
                      <>
                        {(segmentList.data?.segments ?? []).length === 0 && (
                          <p className="px-3 py-2 text-base text-muted">No saved segments yet.</p>
                        )}
                        {[...(segmentList.data?.segments ?? [])]
                          .sort(
                            (a, b) =>
                              Number(b.pinned) - Number(a.pinned) || a.name.localeCompare(b.name),
                          )
                          .map((s) => (
                            <MenuItem
                              key={s.id}
                              selected={search.segment === s.id}
                              onClick={() => {
                                applyView({ segment: s.id });
                                close();
                              }}
                              trailing={
                                <span className="font-mono text-cap">
                                  {s.evaluatedAt ? grouped(s.memberCount) : 'not yet counted'}
                                </span>
                              }
                            >
                              {s.name}
                            </MenuItem>
                          ))}
                        <Link
                          to="/segments"
                          role="menuitem"
                          search={{ open: 'new' }}
                          className="block px-3 py-[7px] text-base text-ink hover:bg-wash"
                          onClick={close}
                        >
                          New segment
                        </Link>
                      </>
                    )}
                  </>
                )}
              </Menu>
            }
          />
        </div>
        <div className="daily-member-filters flex min-h-toolbar shrink-0 flex-wrap items-start justify-between gap-2 border-b border-rule px-4 py-2.5 md:px-6">
          <div className="daily-member-search flex min-w-0 flex-wrap items-center gap-2">
            <SearchBox />
            <Scope value={scope} onChange={(value) => set({ team: scopeSearch(value) })} />
            <Menu
              label={
                <>
                  <FilterIcon />
                  Filter
                </>
              }
              align="left"
              triggerClassName="pressable inline-flex items-center gap-1.5 rounded-control px-2 py-1.5 text-base text-ink hover:bg-wash"
            >
              {(close) => (
                <>
                  {(['Source', 'Tag', 'Organization'] as const).map((label) => (
                    <MenuItem
                      key={label}
                      onClick={() => {
                        setPicker(label);
                        close();
                      }}
                    >
                      {label}
                    </MenuItem>
                  ))}
                  <MenuItem
                    onClick={() => {
                      setBuilding(true);
                      close();
                    }}
                  >
                    Advanced filter…
                  </MenuItem>
                </>
              )}
            </Menu>
            {(search.source !== undefined ||
              search.connection !== undefined ||
              picker === 'Source') && (
              <SourcePicker
                scope={scope}
                value={
                  search.connection !== undefined
                    ? `connection:${search.connection}`
                    : search.source
                }
                onChange={(picked) => {
                  // A kind or one connection of it, never both.
                  const connection = picked?.startsWith('connection:')
                    ? picked.slice('connection:'.length)
                    : undefined;
                  set({ source: connection === undefined ? picked : undefined, connection });
                  setPicker(null);
                }}
              />
            )}
            {(search.tag !== undefined || picker === 'Tag') && (
              <TagPicker
                value={search.tag}
                onChange={(tag) => {
                  set({ tag });
                  setPicker(null);
                }}
              />
            )}
            {(search.organisation !== undefined || picker === 'Organization') && (
              <OrganisationPicker
                value={search.organisation}
                scope={scope}
                onChange={(organisation) => {
                  set({ organisation });
                  setPicker(null);
                }}
              />
            )}
            {(search.seen !== undefined || search.active !== undefined) && (
              <FilterChip
                label={`Last seen within ${search.active ?? search.seen} days`}
                onRemove={() => set({ seen: undefined, active: undefined })}
              />
            )}
            {search.segment !== undefined && (
              <SegmentChip id={search.segment} onRemove={() => set({ segment: undefined })} />
            )}
            {tree !== undefined && !building && (
              <TreeChip
                tree={tree}
                onEdit={() => setBuilding(true)}
                onRemove={() => set({ filter: undefined })}
              />
            )}
            {/*
             * A segment's language names source kinds, not connections, so a
             * list narrowed to one connection is not one a segment can save.
             */}
            {search.connection === undefined && (
              <SaveAsSegment hasFilters={hasFilters} onSave={(q) => void saveAsSegment(q)} />
            )}
          </div>
          <div className="daily-member-sort flex shrink-0 items-center gap-3">
            <span className="font-mono text-cap text-muted">
              {query.data?.pages[0] ? memberTotalLabel(query.data.pages[0], true, false) : '–'}{' '}
              {(query.data?.pages[0]?.estimatedTotal ?? total) === 1 ? 'person' : 'people'}
            </span>
            <Menu
              label={
                <>
                  {phone && 'Sorted by '}
                  {SORTS.find((s) => s.value === (search.sort ?? 'most_active'))?.label ?? 'Sort'}
                </>
              }
            >
              {(close) =>
                SORTS.map((s) => (
                  <MenuItem
                    key={s.value}
                    selected={(search.sort ?? 'most_active') === s.value}
                    onClick={() => {
                      set({ sort: s.value });
                      close();
                    }}
                  >
                    {s.label}
                  </MenuItem>
                ))
              }
            </Menu>
            <Menu
              label={
                <>
                  <span aria-hidden="true">▥</span>
                  <span className="sr-only">Columns</span>
                </>
              }
              triggerClassName="pressable rounded-control p-1.5 text-base text-muted hover:bg-wash"
            >
              {() => (
                <>
                  {MEMBERS_COLUMNS.map((c) => (
                    <MenuItem
                      key={c.key}
                      multiple
                      selected={columns.shown(c.key)}
                      onClick={() => columns.toggle(c.key)}
                    >
                      {c.label}
                    </MenuItem>
                  ))}
                  {(customFields.data?.fields ?? []).map((f) => (
                    <MenuItem
                      key={f.key}
                      multiple
                      selected={customColumns.shown(f.key)}
                      onClick={() => customColumns.toggle(f.key)}
                    >
                      {f.name}
                    </MenuItem>
                  ))}
                </>
              )}
            </Menu>
            <button
              type="button"
              aria-label="Show member filters"
              aria-expanded={phoneFilters}
              className="text-fine text-muted md:hidden"
              onClick={() => setPhoneFilters(!phoneFilters)}
            >
              Filters
            </button>
            {canWrite && (
              <button
                type="button"
                className="ml-auto text-base text-accent-text md:hidden"
                onClick={() => {
                  selection.clear();
                  setSelecting(!(selecting || selection.ids.size > 0));
                }}
              >
                {selecting || selection.ids.size > 0 ? 'Done' : 'Select'}
              </button>
            )}
          </div>
        </div>

        {raw.filter && !tree && <InvalidFilterNotice onRemove={() => set({ filter: undefined })} />}
        {building && (
          <FilterPanel
            initial={tree}
            error={query.error?.message}
            onApply={(next) => {
              setBuilding(false);
              set({ filter: next === null ? undefined : encodeFilter(next) });
            }}
            onCancel={() => setBuilding(false)}
          />
        )}

        <MembersTable
          members={members}
          columns={columns}
          segmentIds={segmentIds}
          pending={query.isPending}
          error={building || query.isFetchNextPageError ? null : query.error}
          onRetry={() => void query.refetch()}
          onEdit={() => setBuilding(true)}
          onClear={() => applyView({})}
          notFound={
            search.segment !== undefined
              ? {
                  message: "This segment isn't in this workspace. It may have been deleted.",
                  clearLabel: 'Clear segment filter',
                  onClear: () => set({ segment: undefined }),
                }
              : undefined
          }
          caption="Members, with their organization, source accounts, tags, twelve-week activity and when they were last seen."
          sort={search.sort ?? 'most_active'}
          onSort={(sort) => set({ sort })}
          selection={canWrite ? selection : undefined}
          phoneSelecting={selecting || selection.ids.size > 0}
          extra={customShown.map(customFieldColumn)}
          empty={
            /*
             * Distinguish an empty workspace from an empty filtered list. "Take a
             * filter off" is useful when any filter is on, not just the team
             * toggle.
             */
            narrowed
              ? 'Nobody matches these filters. Take one off, or search for a name.'
              : 'No members yet. Connect a source or import a CSV.'
          }
        />

        {/* A footer that summarises (DESIGN.md rule 6): the list says how much
          of it you are looking at however long it gets. */}
        {members.length > 0 && (
          <div className="flex h-footer shrink-0 items-center gap-3 border-t border-rule bg-panel px-4 md:px-6">
            {query.hasNextPage && (
              <Control onClick={() => void query.fetchNextPage()} disabled={query.isFetching}>
                {query.isFetching ? 'Loading…' : query.isFetchNextPageError ? 'Retry' : 'Show more'}
              </Control>
            )}
            <span className="text-fine text-muted">
              {grouped(members.length)} of{' '}
              {pages[0] ? memberTotalInText(pages[0]) : grouped(members.length)} loaded
            </span>
          </div>
        )}

        <MembersBulk
          selection={selection}
          filter={filter}
          total={total}
          totalCapped={pages[0]?.totalCapped ?? false}
          pageIds={members.map((m) => m.memberId)}
        />
      </div>
    </MemberSearch>
  );
}

// ---------------------------------------------------------------------------
// The filter bar's controls
// ---------------------------------------------------------------------------

/** What the search box shows now, which `?q=` reaches a moment later. */
const SearchDraft = createContext<{
  draft: string;
  setDraft: (value: string) => void;
  commit: () => void;
}>({ draft: '', setDraft: () => {}, commit: () => {} });

/**
 * The search draft, bound to `?q=`. The box, Export and Save as segment read it
 * from context: held in `Members`, each key would redraw every row of the table.
 *
 * It writes the URL a moment after typing stops rather than on every key: a
 * keystroke is not a question, and "Priya" typed at speed would otherwise be
 * five requests about four people who do not exist. Enter commits at once.
 * When the URL changes under it — a preset, the back button — the box follows.
 */
function MemberSearch({
  value,
  onChange,
  children,
}: {
  value: string | undefined;
  onChange: (value: string) => void;
  children: ReactNode;
}) {
  const commit = useEffectEvent(onChange);
  const [draft, setDraft] = useState(value ?? '');
  // Follow the URL only when it differs from the box: copying the trimmed
  // debounced value over the draft would remove a trailing space while typing a
  // name.
  useEffect(
    () => setDraft((current) => (current.trim() === (value ?? '') ? current : (value ?? ''))),
    [value],
  );
  useEffect(() => {
    if (draft.trim() === (value ?? '')) return;
    const timer = setTimeout(() => commit(draft.trim()), 350);
    return () => clearTimeout(timer);
  }, [draft, value]);
  return (
    <SearchDraft value={{ draft, setDraft, commit: () => onChange(draft.trim()) }}>
      {children}
    </SearchDraft>
  );
}

function SearchBox() {
  const { draft, setDraft, commit } = useContext(SearchDraft);
  return (
    <SearchInput
      label="Search members"
      placeholder="Search members"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (isEnter(e)) commit();
      }}
      phone
      className="w-full md:w-[220px]"
    />
  );
}

/** Keep the download address shareable; show a refusal on this page. */
function ExportLink({ filter }: { filter: MembersFilter }) {
  const query = useContext(SearchDraft).draft.trim();
  const download = useMemberExport();
  const toast = useToast();
  return (
    <a
      href={membersExportHref({ ...filter, query })}
      aria-disabled={download.isPending}
      onClick={(event) => {
        event.preventDefault();
        if (!download.isPending)
          download.mutate(event.currentTarget.href, {
            onError: (error) => toast({ message: error.message }),
          });
      }}
      className="pressable inline-flex items-center rounded-control border border-rule px-2.5 py-[7px] text-base text-ink hover:bg-wash"
    >
      Export
    </a>
  );
}

function SaveAsSegment({
  hasFilters,
  onSave,
}: {
  hasFilters: boolean;
  onSave: (query: string) => void;
}) {
  const query = useContext(SearchDraft).draft.trim();
  if (!hasFilters && query === '') return null;
  return (
    <WriteAccess>
      <Tooltip
        content="Saves everything on screen as a segment you can preview first."
        docsHref={docsUrl('members', 'save-a-list-as-a-segment')}
      >
        <button
          type="button"
          className="px-1 text-base font-semibold text-accent-text"
          onClick={() => onSave(query)}
        >
          Save as segment
        </button>
      </Tooltip>
    </WriteAccess>
  );
}

/**
 * A chip-shaped picker: the filter's name when nothing is chosen, the choice
 * with a × when something is. The menu lists what the workspace actually has.
 */
function Picker({
  label,
  sourceIcons = false,
  chipKind,
  value,
  display,
  onChange,
  options,
  search,
  onSearch,
  nextPage,
  loadingMore,
}: {
  label: string;
  sourceIcons?: boolean;
  /** The source icon on the chosen chip, when the value is not itself a kind. */
  chipKind?: string | undefined;
  value: string | undefined;
  display?: string | undefined;
  onChange: (value: string | undefined) => void;
  options: {
    value: string;
    label: string;
    detail?: string | undefined;
    /** The icon's kind, when the value is not itself a kind. */
    kind?: string | undefined;
    /** Listed under the option before it: one connection of that kind. */
    nested?: boolean;
  }[];
  /** What the options are narrowed by, shown in the box when the menu reopens. */
  search?: string;
  onSearch?: (q: string) => void;
  nextPage?: (() => void) | undefined;
  loadingMore?: boolean;
}) {
  const [visible, setVisible] = useState(30);
  if (value !== undefined) {
    return (
      <FilterChip
        label={display ?? value}
        sourceKind={sourceIcons ? (chipKind ?? value) : undefined}
        onRemove={() => onChange(undefined)}
      />
    );
  }
  return (
    <Menu label={label} align="left">
      {(close) => (
        <>
          {onSearch !== undefined && (
            <TextInput
              type="search"
              aria-label={`Find ${label.toLowerCase()}`}
              placeholder="Type to narrow"
              value={search ?? ''}
              onChange={(e) => {
                setVisible(30);
                onSearch(e.target.value);
              }}
              className="mx-2 mb-1"
            />
          )}
          {options.length === 0 && (
            <p className="px-3 py-1.5 text-base text-muted">
              {search !== undefined && search.trim() !== '' ? 'Nothing matches.' : 'None yet.'}
            </p>
          )}
          {options.slice(0, visible).map((o) => (
            <MenuItem
              key={o.value}
              onClick={() => {
                onChange(o.value);
                close();
              }}
              trailing={o.detail !== undefined && <span className="text-fine">{o.detail}</span>}
            >
              <span className={cx('inline-flex items-center gap-1', o.nested && 'pl-4')}>
                {sourceIcons && <SourceIcon decorative kind={o.kind ?? o.value} size={12} />}
                {o.label}
              </span>
            </MenuItem>
          ))}
          {(options.length > visible || nextPage) && (
            <Control
              role="menuitem"
              // Not `disabled`, which would drop the keyboard's place in the menu.
              aria-disabled={loadingMore || undefined}
              onClick={() => {
                if (loadingMore) return;
                setVisible(visible + 30);
                if (visible >= options.length) nextPage?.();
              }}
            >
              {loadingMore ? 'Loading…' : `Show more ${label.toLowerCase()}s`}
            </Control>
          )}
        </>
      )}
    </Menu>
  );
}

/**
 * Sources the workspace has accounts on, busiest first; and, under a kind with
 * more than one connection, each connection by name, so two
 * generic webhooks can be told apart. A connection's value is
 * `connection:<id>`; the screen turns it into `?connection=`.
 */
function SourcePicker({
  scope,
  value,
  onChange,
}: {
  scope: ScopeValue;
  value: string | undefined;
  onChange: (value: string | undefined) => void;
}) {
  const stats = useStats();
  const connections = useConnections();
  /*
   * The kinds offered are the configured sources (`identities.bySource`, which
   * leaves provenance-only kinds such as enrichment out: nobody connected
   * them). The count beside each is people, counted the way the filter selects
   * them — any account of that kind, an API push included — so it is what
   * choosing the option shows. A connection's count is its
   * accounts, which is what `list_connections` knows.
   */
  const people = stats.data?.members.bySource ?? {};
  const shown = (connections.data?.connections ?? []).filter(isShownSource);
  const byKind = new Map<string, typeof shown>();
  for (const c of shown) byKind.set(c.kind, [...(byKind.get(c.kind) ?? []), c]);
  const options = Object.keys(stats.data?.identities.bySource ?? {})
    .map((kind) => [kind, people[kind] ?? 0] as const)
    .sort(([, a], [, b]) => b - a)
    .flatMap(([kind, n]) => [
      {
        value: kind,
        label: sourceName(kind),
        detail: scope === 'community' ? grouped(n) : undefined,
      },
      ...((byKind.get(kind)?.length ?? 0) > 1
        ? (byKind.get(kind) ?? []).map((c) => ({
            value: `connection:${c.id}`,
            label: sourceDisplayName(c.name),
            detail: `${grouped(c.identityCount)} ${c.identityCount === 1 ? 'account' : 'accounts'}`,
            kind,
            nested: true,
          }))
        : []),
    ]);
  const picked = value?.startsWith('connection:')
    ? shown.find((c) => c.id === value.slice('connection:'.length))
    : undefined;
  return (
    <Picker
      sourceIcons
      label="Source"
      value={value}
      chipKind={picked?.kind}
      display={
        value === undefined
          ? undefined
          : value.startsWith('connection:')
            ? `Source is ${picked === undefined ? 'one connection' : sourceDisplayName(picked.name)}`
            : `Source is ${sourceName(value)}`
      }
      onChange={onChange}
      options={options}
    />
  );
}

function TagPicker({
  value,
  onChange,
}: {
  value: string | undefined;
  onChange: (value: string | undefined) => void;
}) {
  const [q, setQ] = useState('');
  const tags = useTagOptions(q.trim());
  const options = (tags.data?.pages.flatMap((page) => page.tags) ?? []).map((t) => ({
    value: t.name,
    label: t.name,
  }));
  return (
    <Picker
      label="Tag"
      value={value}
      display={value === undefined ? undefined : `Tagged ${value}`}
      onChange={onChange}
      options={options}
      search={q}
      onSearch={setQ}
      nextPage={tags.hasNextPage ? () => void tags.fetchNextPage() : undefined}
      loadingMore={tags.isFetchingNextPage}
    />
  );
}

/** The organisations list includes staff on request but has no staff-only headcount. */
function OrganisationPicker({
  value,
  scope,
  onChange,
}: {
  value: string | undefined;
  scope: ScopeValue;
  onChange: (value: string | undefined) => void;
}) {
  const [q, setQ] = useState('');
  const orgs = useOrganisations({
    query: q,
    sort: 'members',
    team: scope === 'community' ? undefined : true,
  });
  const options = (orgs.data?.pages.flatMap((page) => page.organisations) ?? []).map((o) => ({
    value: o.key ?? o.id,
    label: o.name ?? o.id,
    detail: scope === 'team' ? undefined : grouped(o.members),
  }));
  return (
    <Picker
      label="Organization"
      value={value}
      display={value === undefined ? undefined : `In ${value.replace(/^domain:|^github:/, '')}`}
      onChange={onChange}
      options={options}
      search={q}
      onSearch={setQ}
      nextPage={orgs.hasNextPage ? () => void orgs.fetchNextPage() : undefined}
      loadingMore={orgs.isFetchingNextPage}
    />
  );
}

/** The segment the table is narrowed to, by name once its status has loaded. */
function SegmentChip({ id, onRemove }: { id: string; onRemove: () => void }) {
  const status = useSegmentStatus(id);
  const missing = status.error instanceof ApiError && status.error.code === 'NOT_FOUND';
  return (
    <FilterChip
      label={
        missing ? 'In a segment that no longer exists' : `In segment ${status.data?.name ?? '…'}`
      }
      onRemove={onRemove}
    />
  );
}

/** The applied tree, in words, with a way back into the builder. */
function TreeChip({
  tree,
  onEdit,
  onRemove,
}: {
  tree: SegmentFilter;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const fields = useSegmentFields();
  const sentence = describeFilter(tree, fields.data?.fields ?? []);
  return (
    <FilterChip
      label={
        <button
          type="button"
          onClick={onEdit}
          aria-label="Edit this filter"
          className="max-w-[320px] truncate hover:underline"
        >
          {sentence}
        </button>
      }
      onRemove={onRemove}
    />
  );
}

/**
 * The segment builder, mounted over the table.
 *
 * Applying writes the tree into the URL; the server compiles it. A condition
 * still being filled in is not applied — the builder's own rule — and a tree
 * the server refuses comes back with the path, which the builder marks on the
 * row it is about.
 */
function FilterPanel({
  initial,
  error,
  onApply,
  onCancel,
}: {
  initial: SegmentFilter | undefined;
  error: string | undefined;
  onApply: (next: SegmentFilter | null) => void;
  onCancel: () => void;
}) {
  const fields = useSegmentFields();
  const [root, setRoot] = useState<BuilderNode>(() => toBuilderRoot(initial ?? null));
  const next = toFilter(root);
  const ready = next === null || filterIsReady(next);
  return (
    <section
      aria-label="Filter builder"
      className="surface-enter flex shrink-0 flex-col gap-3 overflow-x-auto border-b border-rule bg-panel px-6 py-4"
    >
      <div className="min-w-[680px]">
        <FilterBuilder
          root={root}
          fields={fields.data?.fields ?? []}
          onChange={setRoot}
          error={error}
        />
      </div>
      <div className="flex items-center gap-2">
        <Control variant="solid" disabled={!ready} onClick={() => onApply(next)}>
          Apply filter
        </Control>
        <Control onClick={onCancel}>Cancel</Control>
      </div>
    </section>
  );
}
