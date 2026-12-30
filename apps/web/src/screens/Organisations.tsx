import { ORGANISATION_FIELDS } from '@ocmgr/core/organisation-filter';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Organisation } from '../api/client.js';
import { useCanTag, useCanWrite } from '../api/permissions.js';
import { useStaffCount } from '../api/queries/member-views.js';
import {
  useOrganisationExclusions,
  useSendOrganisations,
} from '../api/queries/organisation-brief.js';
import {
  type OrganisationSort,
  type OrganisationsFilter,
  organisationsExportHref,
  useOrganisationAlias,
  useOrganisations,
  useSinks,
  useTagOrganisations,
  useTags,
} from '../api/queries.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { counted } from '../lib/counted.js';
import { docsUrl } from '../lib/docs.js';
import { errorCopy } from '../lib/error-copy.js';
import { decodeFilter, encodeFilter } from '../lib/filter-url.js';
import { sourceName } from '../lib/language.js';
import { memberTotalLabel } from '../lib/member-total.js';
import {
  type BuilderNode,
  describeFilter,
  filterIsReady,
  type SegmentFieldDescriptor,
  type SegmentFilter,
  toBuilderRoot,
  toFilter,
} from '../lib/segment-filter.js';
import { monthYear, shortAgo } from '../lib/since.js';
import { BulkBar } from '../ui/BulkBar.js';
import { Checkbox } from '../ui/Checkbox.js';
import { Confirm } from '../ui/Confirm.js';
import { Field, SearchInput, Select, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { HeldOption } from '../ui/HeldOption.js';
import { useForgetDeparted, useMemberSelection } from '../ui/MemberBulk.js';
import { useColumns } from '../ui/MemberTable.js';
import { OrganisationCleanup } from '../ui/OrganisationCleanup.js';
import { Overlay } from '../ui/Overlay.js';
import { Avatar, Control, cx, FilterChip, Menu, MenuItem, More, Tag } from '../ui/primitives.js';
import { Scope, ScopeStatus } from '../ui/Scope.js';
import { grouped, PageHeader, usePhone } from '../ui/Shell.js';
import { Skeleton } from '../ui/Skeleton.js';
import { SourceIcon } from '../ui/SourceIcon.js';
import { LineSparkline } from '../ui/Sparkline.js';
import { StatusWord } from '../ui/StatusWord.js';
import { SwipeActions } from '../ui/SwipeActions.js';
import { Table } from '../ui/Table.js';
import { useToast } from '../ui/Toast.js';
import { Tooltip } from '../ui/Tooltip.js';
import { useRowLinks } from '../ui/useRowLinks.js';
import { FilterBuilder, InvalidFilterNotice } from './FilterBuilder.js';
import { OrganisationSets } from './OrganisationSets.js';

const organisationFields = ORGANISATION_FIELDS.map((field) => ({
  ...field,
  group: 'organisation',
})) as readonly SegmentFieldDescriptor[];
const COLUMNS = [
  { key: 'members', label: 'Members', width: 'w-[7%]', right: true },
  {
    key: 'active90d',
    label: 'Active 90d',
    width: 'w-[8%]',
    right: true,
    tip: 'Community members at this company with at least one contribution in the last 90 days.',
  },
  {
    key: 'trend',
    label: 'Trend · 12 weeks',
    width: 'w-[11%]',
    tip: 'Active community members per week over the last 12 weeks. Your team is left out.',
  },
  {
    key: 'engagement',
    label: 'Engagement',
    width: 'w-[9%]',
    tip: 'Active: steady. Warming: more active members than before. Cooling: fewer. Quiet: almost none in 90 days.',
  },
  { key: 'sources', label: 'Sources', width: 'w-[13%]' },
  { key: 'tags', label: 'Tags', width: 'w-[13%]' },
  {
    key: 'firstSeen',
    label: 'First seen',
    width: 'w-[9%]',
    tip: "When anyone from this company first appeared. Compare it with your CRM's created date to see who found you first.",
  },
  { key: 'lastSeen', label: 'Last seen', width: 'w-[8%]', right: true },
] as const;
const SORTS: { value: OrganisationSort; label: string }[] = [
  { value: 'warming', label: 'Warming up' },
  { value: 'impact', label: 'Most impact' },
  { value: 'growth', label: 'Fastest growing' },
  { value: 'members', label: 'Most members' },
  { value: 'activity', label: 'Most active' },
  { value: 'name', label: 'Name, A–Z' },
];
const SKELETON_ROWS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
function companyCount(n: number) {
  return `${grouped(n)} ${n === 1 ? 'company' : 'companies'}`;
}

export function Organisations() {
  const phone = usePhone();
  const owner = activeWorkspace(useSession().data)?.role === 'owner';
  const body = useRowLinks();
  const search = useSearch({ from: '/organisations' });
  const teamSearch = search.team ? { team: true as const } : {};
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const [sets, setSets] = useState(false);
  const [excluded, setExcluded] = useState(false);
  const selection = useMemberSelection();
  const tree = useMemo(() => decodeFilter(search.filter, 'organisation'), [search.filter]);
  const columns = useColumns(
    'ocmgr.columns.organisations.v2',
    COLUMNS.map((c) => c.key),
  );
  const filter: OrganisationsFilter = useMemo(
    () => ({
      ...(tree ? { filter: tree } : {}),
      query: search.q,
      minMembers: search.min ?? 2,
      corporateOnly: search.corporate !== false,
      tags: search.tag ? [search.tag] : undefined,
      team: search.team,
      sort: search.sort ?? 'warming',
    }),
    [search, tree],
  );
  const { sort: _sort, ...scope } = filter;
  const scopeKey = JSON.stringify(scope);
  const clearSelection = selection.clear;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a sort retains the same selection.
  useEffect(() => clearSelection(), [scopeKey]);
  const query = useOrganisations(filter);
  const staffCount = useStaffCount();
  const pages = query.data?.pages ?? [];
  const organisations = pages.flatMap((p) => p.organisations);
  useForgetDeparted(
    selection,
    JSON.stringify(filter),
    query.data && !query.isFetching ? organisations.map((o) => o.key ?? o.id) : undefined,
  );
  const total = pages[0]?.total;
  const warming = pages[0]?.warmingCount;
  const set = (patch: Record<string, unknown>) =>
    void navigate({ to: '/organisations', search: { ...search, ...patch } });
  const span = 2 + COLUMNS.filter((c) => columns.shown(c.key)).length;
  const minimum = search.min ?? 2;
  // Narrowed by something other than the member minimum, default or not.
  const beyondMinimum = !!(search.q || search.tag || tree || search.corporate === false);
  const all =
    organisations.length > 0 && organisations.every((o) => selection.ids.has(o.key ?? o.id));
  const some = organisations.some((o) => selection.ids.has(o.key ?? o.id));
  const checkbox = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (checkbox.current) checkbox.current.indeterminate = some && !all;
  }, [some, all]);
  return (
    <div className="relative flex min-h-0 grow flex-col">
      <PageHeader
        title="Organizations"
        summary={
          phone ? (
            `Companies with ${search.min ?? 2} or more ${search.team ? 'members' : 'community members'}`
          ) : query.isPending || query.isError ? (
            '—'
          ) : (
            <>
              <Tooltip
                content="Derived from non-enrichment work-email domains and GitHub orgs. Your own team is left out by default."
                docsHref={docsUrl('members/organisations')}
              >
                <span>{companyCount(total ?? 0)}</span>
              </Tooltip>
              {!!warming && ` · ${grouped(warming)} warming up`}
              {staffCount.data !== undefined && (
                <span className="ml-3">
                  <ScopeStatus
                    compact
                    value={search.team ? 'everyone' : 'community'}
                    teamExcluded={staffCount.data.total}
                    teamExcludedLabel={memberTotalLabel(staffCount.data)}
                  />
                </span>
              )}
            </>
          )
        }
        actions={
          phone ? undefined : (
            <a
              className="pressable rounded-control border border-input-rule px-2.5 py-1.5 text-base"
              href={organisationsExportHref(filter)}
            >
              Export CSV
            </a>
          )
        }
      />
      {phone && (
        <div className="space-y-3 px-4 pb-3">
          <SearchInput
            phone
            label="Search organizations"
            placeholder="Search organizations"
            value={search.q ?? ''}
            onChange={(e) => set({ q: e.target.value || undefined })}
          />
          <fieldset
            aria-label="Organization views"
            className="flex gap-2 overflow-x-auto [scrollbar-width:none]"
          >
            {SORTS.map((sort) => (
              <button
                key={sort.value}
                type="button"
                aria-pressed={filter.sort === sort.value}
                onClick={() => set({ sort: sort.value })}
                className={cx(
                  'h-9 shrink-0 rounded-full px-3 text-base',
                  filter.sort === sort.value ? 'bg-ink text-ground' : 'bg-wash text-ink',
                )}
              >
                {sort.label}
                {sort.value === 'warming' && warming !== undefined ? ` ${grouped(warming)}` : ''}
              </button>
            ))}
          </fieldset>
        </div>
      )}
      <details open={!phone} className="md:contents">
        <summary className="px-4 pb-3 text-base text-muted md:hidden">Filters and tools</summary>
        <div className="flex min-h-toolbar shrink-0 flex-wrap items-center gap-2 border-b border-rule px-4 md:px-6 py-2.5">
          <Scope
            value={search.team ? 'everyone' : 'community'}
            options={['community', 'everyone']}
            onChange={(v) => set({ team: v === 'everyone' ? true : undefined })}
            extra={(close) => (
              <>
                <div className="my-1 border-t border-rule" />
                <MenuItem
                  onClick={() => {
                    setSets(true);
                    close();
                  }}
                >
                  Saved sets
                </MenuItem>
                <MenuItem
                  onClick={() => {
                    setExcluded(true);
                    close();
                  }}
                >
                  Excluded organizations
                </MenuItem>
              </>
            )}
          />
          <span className="mx-1 h-5 w-px bg-rule" />
          {search.corporate !== false && (
            <FilterChip label="Not freemail" onRemove={() => set({ corporate: false })} />
          )}
          {(search.min ?? 2) > 0 && (
            <FilterChip label={`${search.min ?? 2}+ members`} onRemove={() => set({ min: 0 })} />
          )}
          {search.q && (
            <FilterChip label={`“${search.q}”`} onRemove={() => set({ q: undefined })} />
          )}
          {search.tag && (
            <FilterChip label={`Tagged ${search.tag}`} onRemove={() => set({ tag: undefined })} />
          )}
          <Control variant="ghost" onClick={() => setEditing(!editing)}>
            + Filter
          </Control>
          {tree && (
            <FilterChip
              label={describeFilter(tree, organisationFields)}
              onRemove={() => set({ filter: undefined })}
            />
          )}
          <div className="grow" />
          {phone && (
            <a href={organisationsExportHref(filter)} className="text-base text-accent-text">
              Export CSV
            </a>
          )}
          <span className="text-base text-muted">Sort</span>
          <Menu label={SORTS.find((s) => s.value === filter.sort)?.label ?? 'Sort'}>
            {(close) =>
              SORTS.map((s) => (
                <MenuItem
                  key={s.value}
                  selected={filter.sort === s.value}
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
          <Menu label="Columns">
            {() =>
              COLUMNS.map((c) => (
                <MenuItem
                  key={c.key}
                  selected={columns.shown(c.key)}
                  onClick={() => columns.toggle(c.key)}
                >
                  {c.label}
                </MenuItem>
              ))
            }
          </Menu>
        </div>
      </details>
      {search.filter && !tree && (
        <InvalidFilterNotice onRemove={() => set({ filter: undefined })} />
      )}
      {editing && (
        <OrganisationFilterPanel
          initial={tree}
          error={query.error?.message}
          onCancel={() => setEditing(false)}
          onApply={(next) => {
            set({ filter: next ? encodeFilter(next) : undefined });
            setEditing(false);
          }}
        />
      )}
      <div className="grow overflow-visible md:overflow-auto">
        {query.isError && (
          <ErrorLine onRetry={() => void query.refetch()} className="px-6 py-4">
            {errorCopy(query.error).message}
          </ErrorLine>
        )}
        {phone && (
          <div className="flex justify-between bg-panel px-4 py-2 text-fine text-muted">
            <span>
              {filter.sort === 'members'
                ? 'Members'
                : filter.sort === 'growth'
                  ? 'New members, last 12 weeks'
                  : filter.sort === 'activity'
                    ? 'Activity, last 90 days'
                    : 'Active members, last 90 days'}
            </span>
            <span>Change</span>
          </div>
        )}
        <Table
          label="Organizations derived from non-enrichment corporate email domains and GitHub org memberships."
          className="md:min-w-[660px]"
        >
          <thead className="hidden md:table-header-group">
            <tr className="h-thead border-b border-rule text-left">
              <th className="w-[52px] pl-6">
                <Checkbox
                  ref={checkbox}
                  aria-label="Select loaded organizations"
                  checked={all}
                  onChange={(e) =>
                    selection.setPage(
                      organisations.map((o) => o.key ?? o.id),
                      e.target.checked,
                    )
                  }
                />
              </th>
              <th scope="col" className="pr-2 pl-1 text-fine font-normal text-muted">
                Organization
              </th>
              {COLUMNS.filter((c) => columns.shown(c.key)).map((c) => (
                <th
                  scope="col"
                  key={c.key}
                  className={cx(
                    'pr-2 text-fine [overflow-wrap:normal] font-normal text-muted last:pr-6',
                    c.width,
                    'right' in c && c.right && 'text-right',
                  )}
                >
                  {'tip' in c ? (
                    <Tooltip
                      content={c.tip}
                      docsHref={
                        c.key === 'engagement'
                          ? docsUrl('members/organisations', 'engagement')
                          : docsUrl('members/organisations', 'browse-organisations')
                      }
                    >
                      {c.label}
                    </Tooltip>
                  ) : (
                    c.label
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody ref={body}>
            {query.isPending &&
              SKELETON_ROWS.map((row) => (
                <tr key={row} className="h-row border-b border-rule">
                  <td colSpan={span} className="px-6" aria-label="Loading organizations">
                    <Skeleton className="h-4 w-48" />
                  </td>
                </tr>
              ))}
            {!query.isPending && !query.isError && organisations.length === 0 && (
              <tr>
                <td colSpan={span} className="px-6 py-8 text-base text-muted">
                  {beyondMinimum ? (
                    <>
                      No companies match these filters.{' '}
                      <Control onClick={() => void navigate({ to: '/organisations', search: {} })}>
                        Clear filters
                      </Control>
                    </>
                  ) : minimum > 1 ? (
                    // The default "2+ members" chip is a filter too: companies
                    // with one community member exist and are only hidden.
                    <>
                      No companies with {minimum} or more{' '}
                      {search.team ? 'members' : 'community members'}.{' '}
                      <Control onClick={() => set({ min: 0 })}>Show all companies</Control>
                    </>
                  ) : (
                    <>
                      No companies yet.{' '}
                      <Tooltip
                        content="Companies come from non-enrichment work emails and GitHub orgs; an export with no addresses may have none."
                        docsHref={docsUrl('members/organisations')}
                      >
                        <Link to="/sources" className="ml-2 text-accent-text">
                          Connect a source
                        </Link>
                      </Tooltip>
                    </>
                  )}
                </td>
              </tr>
            )}
            {organisations.map((o) => (
              <tr
                key={o.id}
                className={cx(
                  'h-row cursor-pointer border-b border-rule hover:bg-wash',
                  selection.ids.has(o.key ?? o.id) && 'bg-accent-wash',
                )}
              >
                <td className="hidden md:table-cell pl-6">
                  <Checkbox
                    data-row-select
                    aria-label={`Select ${o.name ?? o.id}`}
                    checked={selection.ids.has(o.key ?? o.id)}
                    onChange={() => selection.toggle(o.key ?? o.id)}
                  />
                </td>
                <td className="md:pr-2 md:pl-1">
                  <SwipeActions
                    label={o.name ?? o.id}
                    actions={
                      owner && phone
                        ? [
                            {
                              label: 'Alias',
                              onClick: () =>
                                void navigate({
                                  to: '/organisations/$key',
                                  params: { key: o.key ?? o.id },
                                  search: teamSearch,
                                  hash: 'alias',
                                }),
                            },
                            {
                              label: 'Not a company',
                              onClick: () =>
                                void navigate({
                                  to: '/organisations/$key',
                                  params: { key: o.key ?? o.id },
                                  search: teamSearch,
                                  hash: 'exclude',
                                }),
                            },
                          ]
                        : []
                    }
                  >
                    <Link
                      to="/organisations/$key"
                      params={{ key: o.key ?? o.id }}
                      search={teamSearch}
                      data-row-link
                      className="flex min-w-0 grow items-center gap-2.5 px-4 py-3 md:p-0"
                    >
                      <Avatar
                        name={o.name ?? o.id}
                        organisationId={o.id}
                        hasLogo={o.hasLogo}
                        className="max-md:size-9! max-md:rounded-panel"
                      />
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span className="truncate text-title md:text-row font-medium text-ink">
                          {o.name ?? o.id}
                        </span>
                        <span className="truncate text-fine text-muted">
                          {phone ? (
                            `${counted(o.members, 'member')}${o.growth12w ? ` · ${grouped(o.growth12w)} new in 12 weeks` : ''}${o.tags.length ? ` · ${o.tags.join(' · ')}` : ''}`
                          ) : (
                            <>
                              {o.domain ?? `github.com/${o.githubLogin ?? ''}`}
                              {o.employees !== undefined && ` · ~${grouped(o.employees)} employees`}
                            </>
                          )}
                        </span>
                      </span>
                    </Link>
                    {phone && (
                      <span className="shrink-0 py-3 pr-3 text-right text-title font-semibold tabular-nums">
                        {grouped(
                          (filter.sort === 'members'
                            ? o.members
                            : filter.sort === 'growth'
                              ? o.growth12w
                              : filter.sort === 'activity'
                                ? o.activity90d
                                : o.activeMembers90d) ?? 0,
                        )}
                        {o.activeMembers90d !== undefined &&
                          o.activeMembersPrev90d !== undefined && (
                            <span
                              className={cx(
                                'block text-fine font-normal',
                                o.activeMembers90d > o.activeMembersPrev90d
                                  ? 'text-healthy'
                                  : o.activeMembers90d < o.activeMembersPrev90d
                                    ? 'text-danger'
                                    : 'text-muted',
                              )}
                            >
                              {o.activeMembers90d > o.activeMembersPrev90d
                                ? '▲ '
                                : o.activeMembers90d < o.activeMembersPrev90d
                                  ? '▼ '
                                  : ''}
                              {Math.abs(o.activeMembers90d - o.activeMembersPrev90d)}
                            </span>
                          )}
                      </span>
                    )}
                  </SwipeActions>
                </td>
                {columns.shown('members') && (
                  <td className="hidden md:table-cell pr-4 text-right text-row font-semibold tabular-nums text-ink">
                    <Link
                      to="/members"
                      search={{
                        organisation: o.key ?? o.id,
                        ...(search.team ? { team: true as const } : {}),
                      }}
                    >
                      {grouped(o.members)}
                    </Link>
                  </td>
                )}
                {columns.shown('active90d') && (
                  <td className="hidden md:table-cell pr-4 text-right text-cell tabular-nums text-muted">
                    {o.activeMembers90d ?? '—'}
                  </td>
                )}
                {columns.shown('trend') && (
                  <td className="hidden md:table-cell pr-4 pl-2">
                    <LineSparkline
                      values={o.activeTrend12w ?? []}
                      label="Active members per week"
                      quiet={o.engagement === 'quiet' || o.activeTrend12w?.every((v) => v === 0)}
                    />
                  </td>
                )}
                {columns.shown('engagement') && (
                  <td className="hidden md:table-cell pr-4">
                    {o.engagement ? <StatusWord family="engagement" state={o.engagement} /> : '—'}
                  </td>
                )}
                {columns.shown('sources') && (
                  <td className="hidden md:table-cell pr-4">
                    <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                      {Object.entries(o.sources)
                        .sort(([, a], [, b]) => b - a)
                        .slice(0, 2)
                        .map(([kind, n]) => (
                          <Tooltip
                            key={kind}
                            content={`${counted(n, 'member')} on ${sourceName(kind)}.`}
                            mark="none"
                          >
                            <span className="inline-flex items-center gap-1 whitespace-nowrap text-fine text-muted">
                              <SourceIcon decorative kind={kind} size={12} />
                              {sourceName(kind)}
                            </span>
                          </Tooltip>
                        ))}
                      <More
                        count={Object.keys(o.sources).length - 2}
                        names={Object.entries(o.sources)
                          .sort(([, a], [, b]) => b - a)
                          .slice(2)
                          .map(([kind, n]) => `${sourceName(kind)} ${n}`)}
                      />
                    </span>
                  </td>
                )}
                {columns.shown('tags') && (
                  <td className="hidden md:table-cell pr-4">
                    <span className="flex min-w-0 flex-nowrap items-center gap-1">
                      {o.tags.slice(0, 2).map((tag) => (
                        <Tag key={tag}>{tag}</Tag>
                      ))}
                      <More count={o.tags.length - 2} names={o.tags.slice(2)} />
                    </span>
                  </td>
                )}
                {columns.shown('firstSeen') && (
                  <td className="hidden md:table-cell pr-4 text-cell whitespace-nowrap text-muted">
                    {monthYear(o.firstSeen)}
                  </td>
                )}
                {columns.shown('lastSeen') && (
                  <td className="hidden md:table-cell pr-6 text-right text-cell whitespace-nowrap text-muted">
                    {shortAgo(o.lastSeen)}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
      {phone && owner && organisations.length > 0 && (
        <p className="px-4 py-3 text-fine text-muted">
          Swipe left on a row to alias it or say it isn't a company. Both can be undone.
        </p>
      )}
      {total !== undefined && !query.isError && (
        <div className="flex h-footer shrink-0 items-center gap-3 border-t border-rule px-4 md:px-6 text-base text-muted">
          {query.hasNextPage && (
            <Control onClick={() => void query.fetchNextPage()} disabled={query.isFetching}>
              {query.isFetching ? 'Loading…' : 'Show more'}
            </Control>
          )}
          {grouped(organisations.length)} of {grouped(total)} loaded
        </div>
      )}
      <OrganisationSelectionBar
        key={scopeKey}
        selection={selection}
        organisations={organisations}
        team={filter.team}
      />
      {sets && (
        <Overlay title="Saved sets" onClose={() => setSets(false)}>
          <OrganisationSets initiallyOpen />
        </Overlay>
      )}
      {excluded && <ExcludedOrganisations onClose={() => setExcluded(false)} />}
    </div>
  );
}

function ExcludedOrganisations({ onClose }: { onClose: () => void }) {
  const query = useOrganisationExclusions(true);
  return (
    <Overlay title="Excluded organizations" onClose={onClose}>
      {query.isPending && <p className="text-muted">Loading…</p>}
      {query.isError && (
        <ErrorLine onRetry={() => void query.refetch()}>{errorCopy(query.error).message}</ErrorLine>
      )}
      {query.data?.pages[0]?.exclusions.length === 0 && (
        <p className="text-muted">No excluded organizations.</p>
      )}
      {query.data?.pages
        .flatMap((p) => p.exclusions)
        .filter((o): o is typeof o & { key: string } => o.key !== undefined)
        .map((o) => (
          <Link
            key={o.key}
            to="/organisations/$key"
            params={{ key: o.key }}
            onClick={onClose}
            className="block text-accent-text"
          >
            {o.name ?? o.key}
          </Link>
        ))}
      {query.hasNextPage && <Control onClick={() => void query.fetchNextPage()}>Show more</Control>}
    </Overlay>
  );
}
function OrganisationFilterPanel({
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
  const [root, setRoot] = useState<BuilderNode>(() => toBuilderRoot(initial ?? null));
  const next = toFilter(root);
  return (
    <section
      aria-label="Organization filter builder"
      className="surface-enter space-y-3 border-b border-rule bg-panel px-6 py-4"
    >
      <FilterBuilder root={root} fields={organisationFields} onChange={setRoot} error={error} />
      <div className="flex gap-2">
        <Control disabled={next !== null && !filterIsReady(next)} onClick={() => onApply(next)}>
          Apply filter
        </Control>
        <Control onClick={onCancel}>Cancel</Control>
      </div>
    </section>
  );
}

function OrganisationSelectionBar({
  selection,
  organisations,
  team,
}: {
  selection: ReturnType<typeof useMemberSelection>;
  organisations: Organisation[];
  team: true | undefined;
}) {
  const [mode, setMode] = useState<'tag' | 'send' | 'alias'>();
  const [tag, setTag] = useState('');
  const [sinkId, setSinkId] = useState('');
  const [canonical, setCanonical] = useState('');
  const [aliasBusy, setAliasBusy] = useState(false);
  const [aliasError, setAliasError] = useState('');
  const [undoAliases, setUndoAliases] = useState<{ canonical: string; aliases: string[] }>();
  // A lost reply may hide a successful send. Keep each unresolved confirmation
  // across intervening sends, until that destination and batch have a receipt.
  const unsettled = useRef(new Map<string, string>());
  const tagging = useTagOrganisations();
  const canTag = useCanTag();
  const alias = useOrganisationAlias();
  const sending = useSendOrganisations();
  const tags = useTags();
  const sinks = useSinks();
  const session = useSession();
  const canWrite = useCanWrite();
  const owner = activeWorkspace(session.data)?.role === 'owner';
  const toast = useToast();
  const navigate = useNavigate();
  const ids = [...selection.ids];
  const available =
    sinks.data?.sinks.filter((s) => s.subject === 'organisation' && s.enabled && s.verifiedAt) ??
    [];
  const sink = available.find((s) => s.id === sinkId);
  // Keep labels for selected keys when a different sort loads another first page.
  // Scope changes remount this bar; deselection releases the retained label.
  const selectedNames = useRef(new Map<string, string>());
  useEffect(() => {
    for (const key of selectedNames.current.keys()) {
      if (!selection.ids.has(key)) selectedNames.current.delete(key);
    }
    for (const o of organisations) {
      if (selection.ids.has(o.key ?? o.id))
        selectedNames.current.set(o.key ?? o.id, o.name ?? o.id);
    }
  }, [organisations, selection.ids]);
  const selected = ids.map((key) => ({
    key,
    name:
      organisations.find((o) => (o.key ?? o.id) === key)?.name ??
      selectedNames.current.get(key) ??
      key,
  }));
  const canonicalVisible = selected.some((o) => o.key === canonical);
  const exportHref = organisationsExportHref({
    team,
    filter: { field: 'organisation.key', op: 'any_of', value: ids },
  });
  const busy = tagging.isPending
    ? 'tag'
    : sending.isPending
      ? 'send'
      : aliasBusy
        ? 'alias'
        : undefined;
  const reset = () => {
    setMode(undefined);
    setTag('');
    sending.reset();
    tagging.reset();
    setAliasError('');
  };
  // Discard even an in-flight preview on a change of scope or destination.
  // A send already confirmed must still receive its answer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the preview inputs reset it.
  useLayoutEffect(() => {
    if (!(sending.isPending && sending.variables.confirm)) sending.reset();
  }, [selection.ids, sink?.id, sink?.name, sink?.mapping, sink?.connectionId, sink?.updatedAt]);
  const plan = sending.data?.plan;
  const stalePlan =
    plan &&
    (plan.name !== sink?.name || plan.count !== plan.ids.length || sending.data?.sink !== sinkId);
  // A dialog left with nobody to act on is closed, not kept for the next tick.
  const failure = sending.error ?? tagging.error;
  const emptied =
    mode !== undefined && busy === undefined && ids.length < (mode === 'alias' ? 2 : 1);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the emptying closes it.
  useLayoutEffect(() => {
    if (!emptied) return;
    if (failure || aliasError)
      toast({ message: failure ? errorCopy(failure).message : aliasError, tone: 'error' });
    reset();
  }, [emptied]);
  const performAlias = async () => {
    if (!canonicalVisible || ids.length < 2) return;
    setAliasBusy(true);
    const successes: string[] = [];
    const failures: string[] = [];
    for (const key of ids.filter((id) => id !== canonical)) {
      try {
        const result = await alias.mutateAsync({ canonical, alias: key });
        if (result.changed) successes.push(key);
      } catch (error) {
        failures.push(`${key}: ${errorCopy(error).message}`);
      }
    }
    setAliasBusy(false);
    if (successes.length)
      toast({
        message: `Aliased ${companyCount(successes.length)}${failures.length ? ` · ${failures.join('; ')}` : ''}`,
        action: {
          label: 'Undo',
          run: async () => {
            if (sinks.data?.sinks.some((s) => s.subject === 'organisation' && s.enabled)) {
              setUndoAliases({ canonical, aliases: successes });
              return;
            }
            try {
              for (const key of successes)
                await alias.mutateAsync({ canonical, alias: key, remove: true });
            } catch (error) {
              toast({ message: errorCopy(error).message, tone: 'error' });
            }
          },
        },
      });
    if (!successes.length && !failures.length)
      toast({ message: 'These companies were already aliased.' });
    if (failures.length) setAliasError(failures.join('; '));
    else {
      reset();
      selection.setPage(ids, false);
    }
  };
  return (
    <>
      {undoAliases && (
        <Confirm
          title="Undo organization aliases?"
          action="Undo aliases"
          busy={aliasBusy}
          onClose={() => !aliasBusy && setUndoAliases(undefined)}
          onConfirm={async () => {
            setAliasBusy(true);
            try {
              for (const key of undoAliases.aliases)
                await alias.mutateAsync({
                  canonical: undoAliases.canonical,
                  alias: key,
                  remove: true,
                });
              setUndoAliases(undefined);
              toast({ message: 'Aliases removed' });
            } catch (error) {
              setAliasError(errorCopy(error).message);
            } finally {
              setAliasBusy(false);
            }
          }}
        >
          The companies will count separately again. Their CRM records will be updated.
          {aliasError && <ErrorLine as="span">{aliasError}</ErrorLine>}
        </Confirm>
      )}
      <BulkBar
        count={ids.length}
        onClear={() => {
          selection.setPage(ids, false);
          reset();
        }}
        {...(busy ? { busy } : {})}
        actions={[
          ...(canWrite
            ? [
                {
                  id: 'tag',
                  label: 'Tag',
                  docsHref: docsUrl('members/organisations', 'tag-organisations'),
                  busyLabel: 'Tagging…',
                  onClick: () => setMode('tag'),
                  ...(ids.length > 500 ? { disabledReason: 'Tag up to 500 at a time.' } : {}),
                },
              ]
            : []),
          ...(owner
            ? [
                {
                  id: 'send',
                  label: 'Send to CRM',
                  docsHref: docsUrl('sinks'),
                  busyLabel: 'Sending…',
                  onClick: () => {
                    setSinkId(available[0]?.id ?? '');
                    sending.reset();
                    setMode('send');
                  },
                  ...(ids.length > 500
                    ? { disabledReason: 'Send up to 500 at a time.' }
                    : available.length === 0
                      ? {
                          disabledReason: sinks.isError
                            ? "Couldn't read organization sinks."
                            : sinks.isPending
                              ? 'Reading organization sinks…'
                              : 'No organization sink is set up yet.',
                        }
                      : {}),
                },
              ]
            : []),
          {
            id: 'export',
            label: 'Export CSV',
            docsHref: docsUrl('members/organisations', 'export'),
            href: exportHref,
            onClick: () => {
              window.location.href = exportHref;
            },
            ...(ids.length > 200
              ? {
                  disabledReason:
                    'Export up to 200 selected at a time; use the header Export for the whole list.',
                }
              : {}),
          },
          ...(owner
            ? [
                {
                  id: 'alias',
                  label: 'Alias…',
                  docsHref: docsUrl('members/organisations', 'merge-two-names-for-one-company'),
                  admin: true,
                  tooltip: 'Treat these as one company. Reversible; admins only.',
                  onClick: () => {
                    setCanonical(ids[0] ?? '');
                    setMode('alias');
                  },
                  ...(ids.length < 2
                    ? { disabledReason: 'Select two or more companies to alias.' }
                    : {}),
                },
              ]
            : []),
        ]}
      />
      {canWrite && mode === 'tag' && ids.length > 0 && (
        <Overlay title="Tag companies" onClose={() => !busy && reset()} width="max-w-[480px]">
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              tagging.mutate(
                { organisations: ids, tag: tag.trim() },
                {
                  onSuccess: (result) => {
                    toast({
                      message: `Tagged ${companyCount(result.changed)} ‘${tag.trim()}’`,
                      ...(result.unchanged ? { detail: `${result.unchanged} unchanged` } : {}),
                    });
                    reset();
                    selection.setPage(ids, false);
                  },
                },
              );
            }}
          >
            <TextInput
              autoFocus
              aria-label="Organization tag name"
              placeholder="Find or create a tag"
              list="organisation-tags"
              value={tag}
              disabled={!!busy}
              onChange={(e) => setTag(e.target.value)}
              className="w-full"
            />
            <datalist id="organisation-tags">
              {(tags.data?.tags ?? [])
                .filter((t) => canTag(t.name))
                .map((t) => (
                  <option key={t.id} value={t.name} />
                ))}
            </datalist>
            {tagging.error && <ErrorLine>{errorCopy(tagging.error).message}</ErrorLine>}
            <div className="flex justify-end gap-2">
              <Control onClick={reset} disabled={!!busy}>
                Cancel
              </Control>
              <Control type="submit" disabled={!tag.trim() || !!busy || ids.length > 500}>
                {busy ? 'Tagging…' : 'Apply'}
              </Control>
            </div>
          </form>
        </Overlay>
      )}
      {mode === 'send' && ids.length > 0 && (
        <Overlay title="Send to CRM" onClose={() => !busy && reset()} width="max-w-[480px]">
          <Field label="Destination">
            <Select
              value={sink?.id ?? ''}
              disabled={!!busy || !available.length}
              onChange={(e) => {
                setSinkId(e.target.value);
                sending.reset();
              }}
            >
              {!sinkId && (
                <option disabled value="">
                  Choose a destination
                </option>
              )}
              <HeldOption
                requireReselection
                unavailable="Choose a destination"
                value={sinkId}
                choices={available.map((s) => s.id)}
                loaded={sinks.isSuccess}
              />
              {available.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.mapping})
                </option>
              ))}
            </Select>
          </Field>
          {sinks.isSuccess && !sink && (
            <ErrorLine>The selected destination is no longer available.</ErrorLine>
          )}
          {stalePlan && sink && (
            <ErrorLine>
              The preview no longer matches this destination. Review the send again.
            </ErrorLine>
          )}
          {plan && !stalePlan && (
            <p className="text-base">
              Write {companyCount(plan.count)} to {plan.name} ({sink?.mapping})?
            </p>
          )}
          {sending.data?.skipped.map((s) => (
            <p key={s.id} className="text-fine text-muted">
              {s.id}: {s.reason}
            </p>
          ))}
          {sending.error && <ErrorLine>{errorCopy(sending.error).message}</ErrorLine>}
          <div className="flex justify-end gap-2">
            <Control onClick={reset} disabled={!!busy}>
              Cancel
            </Control>
            <Control
              disabled={!sink || !!busy || (!stalePlan && plan?.count === 0)}
              onClick={() => {
                if (!sink || busy) return;
                const reviewed = stalePlan ? undefined : plan;
                const confirm = !!reviewed;
                // Only the reviewed IDs may proceed, even if a skipped company
                // becomes eligible between the preview and the confirmation.
                const companies = [...(reviewed?.ids ?? ids)].sort();
                const batch = JSON.stringify([sinkId, companies]);
                const request = confirm
                  ? (unsettled.current.get(batch) ??
                    sending.variables?.requestId ??
                    crypto.randomUUID())
                  : crypto.randomUUID();
                if (confirm) unsettled.current.set(batch, request);
                sending.mutate(
                  { sink: sinkId, ids: companies, confirm, requestId: request },
                  {
                    onSuccess: (result) => {
                      if (!confirm) {
                        // Renamed since the list was read. Without the new name,
                        // every new preview would look stale too.
                        if (result.plan?.name !== sink.name) void sinks.refetch();
                        return;
                      }
                      unsettled.current.delete(batch);
                      if (result.replayed) {
                        // The answer to the earlier send, whose own was lost. Their
                        // data may have changed since, so a new one is theirs to make.
                        toast({
                          message: 'The earlier send did arrive. Nothing new was queued.',
                          detail: 'To send these companies again, review the send again.',
                        });
                        sending.reset();
                        return;
                      }
                      const skipped = (sending.data?.skipped.length ?? 0) + result.skipped.length;
                      toast({
                        message: `Queued ${result.queued} for ${sink.name}`,
                        ...(skipped ? { detail: `${skipped} skipped` } : {}),
                        action: {
                          label: 'View deliveries',
                          run: () => {
                            void navigate({ to: '/destinations' });
                          },
                        },
                      });
                      reset();
                      selection.setPage(ids, false);
                    },
                  },
                );
              }}
            >
              {busy ? 'Sending…' : plan && !stalePlan ? `Send ${plan.count}` : 'Review send'}
            </Control>
          </div>
        </Overlay>
      )}
      {mode === 'alias' && ids.length > 1 && (
        <Overlay title="Alias companies" onClose={() => !busy && reset()} width="max-w-[480px]">
          <fieldset disabled={!!busy} className="space-y-2">
            <legend className="mb-2 text-base font-semibold">Keep as the company</legend>
            {selected.map((o) => (
              <label key={o.key} className="flex items-center gap-2 text-base">
                <input
                  type="radio"
                  name="canonical"
                  checked={canonical === o.key}
                  onChange={() => setCanonical(o.key)}
                />
                {o.name}
              </label>
            ))}
          </fieldset>
          <p className="text-base text-muted">
            The other names will count as this company. Undo this from the organization page.
          </p>
          <OrganisationCleanup alias />
          {aliasError && <ErrorLine>{aliasError}</ErrorLine>}
          <div className="flex justify-end gap-2">
            <Control onClick={reset} disabled={!!busy}>
              Cancel
            </Control>
            <Control
              disabled={!canonicalVisible || !!busy || sinks.isPending || sinks.isError}
              onClick={() => void performAlias()}
            >
              Alias {companyCount(ids.length - 1)}
            </Control>
          </div>
          {sinks.isError && (
            <ErrorLine onRetry={() => void sinks.refetch()}>Couldn't check CRM records.</ErrorLine>
          )}
        </Overlay>
      )}
    </>
  );
}
