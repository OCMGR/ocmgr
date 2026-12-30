import type { ChartPalette } from '@ocmgr/chart-theme';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useId, useMemo, useRef, useState } from 'react';
import type { WorkspaceMember } from '../api/auth.js';
import { expectedFor } from '../api/edit.js';
import { useCanWrite } from '../api/permissions.js';
import {
  exportReport,
  type Report,
  type ReportParams,
  useDeleteReport,
  useReportRun,
  useReports,
  useReportTags,
  useRestoreDefaults,
  useSaveReport,
} from '../api/reports.js';
import { useSessionScope } from '../api/screen-request.js';
import { activeWorkspace, useSession, useWorkspaceMembers } from '../api/session.js';
import { ago } from '../lib/since.js';
import { useEditForm } from '../lib/use-edit-form.js';
import { Card } from '../ui/Card.js';
import { useChartTheme } from '../ui/Chart.js';
import { Checkbox } from '../ui/Checkbox.js';
import { Confirm } from '../ui/Confirm.js';
import { useShareLink } from '../ui/Copy.js';
import { Disclosure } from '../ui/Disclosure.js';
import { EditConflicts } from '../ui/EditConflicts.js';
import { Field, SearchInput, Select, Textarea, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { LoadError } from '../ui/LoadError.js';
import { Segmented } from '../ui/LogTable.js';
import {
  Control,
  cx,
  Menu,
  MenuItem,
  More,
  MoreMenu,
  ReportsIcon,
  SourceChip,
  Tag,
  textLink,
} from '../ui/primitives.js';
import { rowCount, SavedReportChart } from '../ui/SavedReportChart.js';
import { SectionHeading } from '../ui/SectionHeading.js';
import { PageHeader, usePhone } from '../ui/Shell.js';
import { useToast } from '../ui/Toast.js';
import { CommunityPulse } from './CommunityPulse.js';
import { PinnedReport, ReportTable } from './PinnedReports.js';
import {
  ReportStar,
  ReportTagEditor,
  ReportTagFilter,
  reportPane,
  type TagFilter,
  type TagSelection,
} from './ReportOrganization.js';

function chartMark(report: Report) {
  return typeof report.chart?.mark === 'string'
    ? report.chart.mark
    : report.chart
      ? typeof report.chart.mark === 'object' && report.chart.mark && 'type' in report.chart.mark
        ? String(report.chart.mark.type)
        : 'chart'
      : 'table';
}
/** The chart's kind in words, not its Vega-Lite mark. */
const CHART_NAMES: Record<string, string> = {
  line: 'Line chart',
  bar: 'Bar chart',
  rect: 'Heatmap',
  area: 'Area chart',
  point: 'Scatter plot',
  circle: 'Scatter plot',
  arc: 'Pie chart',
  table: 'Table',
};
function chartType(report: Report) {
  const mark = chartMark(report);
  return CHART_NAMES[mark] ?? 'Chart';
}
/**
 * Who made a report, in words: `created_by` is `<actor type>:<id>`, so a bare
 * `system:` or `api:<key id>` would read as code. A teammate is named from the
 * workspace's people, as a note's author is.
 */
export function reportCreator(createdBy: string, people: readonly WorkspaceMember[]): string {
  const [type = '', id = ''] = createdBy.split(/:(.*)/s);
  if (type === 'operator') return `${id || 'Operator'} (terminal)`;
  if (type === 'user' && id) {
    const person = people.find((m) => m.userId === id || m.user?.id === id);
    const name = person?.user?.name?.trim() || person?.user?.email;
    if (name) return name;
  }
  return (
    { system: 'Datum default', api: 'API key', user: 'Team member', import: 'Import' }[type] ??
    'Unknown'
  );
}
const PHONE_REPORT_PAGE = 3;

export function Reports() {
  const phone = usePhone();
  const [visibleCount, setVisibleCount] = useState(PHONE_REPORT_PAGE);
  const share = useShareLink();
  const canWrite = useCanWrite();
  const list = useReports();
  const session = useSession();
  const people = useWorkspaceMembers(activeWorkspace(session.data)?.id);
  const restore = useRestoreDefaults();
  const toast = useToast();
  // The list says what was added by growing; what it cannot say is that
  // nothing was missing, or that a default arrived without its Home pin.
  const restoreDefaults = () =>
    restore.mutate(undefined, {
      onSuccess: (result) => {
        if (result.added.length === 0 && (result.updated ?? []).length > 0)
          toast({
            message: `Updated ${result.updated.length} default ${result.updated.length === 1 ? 'report' : 'reports'}.`,
            detail: 'Untouched defaults now use the current version. Nothing was missing.',
          });
        else if (result.added.length === 0)
          toast({
            message: 'Nothing was missing.',
            detail: 'Every default report is here, or was removed on purpose.',
          });
        else if (result.unpinned.length > 0)
          toast({
            message: `Added ${result.added.length} default ${result.added.length === 1 ? 'report' : 'reports'}.`,
            detail: `${result.unpinned.length} added unpinned: Home already shows six pinned reports.`,
          });
      },
    });
  const [search, setSearch] = useState('');
  const screenRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<'all' | 'starred' | 'pinned'>('all');
  const [tag, setTag] = useState<TagFilter>();
  const [byName, setByName] = useState(false);
  const [selection, setSelection] = useState<TagSelection | null>(null);
  const saveTags = useReportTags();
  const navigate = useNavigate();
  const route = useSearch({ from: '/reports' });
  const all = list.data?.reports ?? [];
  const views = [
    { value: 'all' as const, label: `All ${all.length}` },
    { value: 'starred' as const, label: `Starred ${all.filter((r) => r.starred).length}` },
    { value: 'pinned' as const, label: `Home pins ${all.filter((r) => r.pinned).length}` },
  ];
  const matching = all.filter(
    (r) =>
      (view === 'all' || r[view]) && r.name.toLowerCase().includes(search.trim().toLowerCase()),
  );
  const reports = matching.filter(
    (r) =>
      tag === undefined ||
      (tag === null ? !r.tags?.length : r.tags?.some((t) => t.toLowerCase() === tag.toLowerCase())),
  );
  if (byName) reports.sort((a, b) => a.name.localeCompare(b.name));
  // A concurrent rename or tag change can remove the open editor from the filters.
  const [editingId, setEditingId] = useState<string>();
  if (editingId && editingId !== route.open) setEditingId(undefined);
  const selected = (editingId ? all : reports).find((r) => r.id === route.open);
  const ordered =
    phone && selected ? [selected, ...reports.filter((r) => r.id !== selected.id)] : reports;
  const pageSize = phone ? PHONE_REPORT_PAGE : 40;
  const limit = Math.max(pageSize, visibleCount);
  const page = ordered.slice(0, limit);
  const filtered = !!search || view !== 'all' || tag !== undefined;
  const changeView = (v: typeof view) => {
    setView(v);
    setVisibleCount(PHONE_REPORT_PAGE);
    if (route.open) void navigate({ to: '/reports', search: {} });
  };
  // Refetches can drop reports from a filtered view (especially Untagged).
  // Never apply a retry to a row that left the view.
  const matchingIds = new Set(reports.map((report) => report.id));
  const bulk =
    selection?.kind === 'bulk' ? selection.ids.filter((id) => matchingIds.has(id)) : null;
  // Select all takes only the rows on screen, and a selected row stays on
  // screen even when a save reorders it past the page, so a batch never
  // includes a report the person cannot see.
  const chosenIds = new Set(bulk ?? []);
  const visible = bulk ? ordered.filter((r, i) => i < limit || chosenIds.has(r.id)) : page;
  const nextCount = Math.min(pageSize, reports.length - visible.length);
  const allShownSelected =
    !!bulk && visible.length > 0 && visible.every((r) => chosenIds.has(r.id));
  const cancel = () => {
    saveTags.reset();
    setSelection(null);
  };
  const edit = (report: Report) => {
    setSelection({ kind: 'edit', report });
    if (phone) screenRef.current?.scrollIntoView?.({ block: 'start' });
  };
  const editor = canWrite && selection && (
    <ReportTagEditor
      key={selection.kind === 'edit' ? `tags-${selection.report.id}` : 'bulk'}
      selection={bulk ? { kind: 'bulk', ids: bulk } : selection}
      reports={all}
      onCancel={cancel}
      clearError={saveTags.reset}
      pending={saveTags.isPending}
      error={saveTags.error}
      untagged={tag === null}
      onSave={(add, remove) => {
        const ids = selection.kind === 'edit' ? [selection.report.id] : (bulk ?? []);
        saveTags.mutate(
          {
            ids,
            add,
            remove,
          },
          {
            onSuccess: () => {
              cancel();
              toast({
                message:
                  ids.length === 1 ? 'Report tags saved.' : `Tags added to ${ids.length} reports.`,
              });
            },
          },
        );
      }}
    />
  );
  return (
    <>
      <PageHeader
        title="Reports"
        summary={
          <>
            <span className="md:hidden">
              {list.data?.reports.filter((report) => report.pinned).length ?? 0} pinned to Home ·
              tap a chart to share it
            </span>
            <span className="hidden md:inline">{list.data?.reports.length ?? 0} saved reports</span>
          </>
        }
        actions={
          canWrite &&
          (list.data?.reports.length ?? 0) > 0 && (
            <Control
              className="max-md:hidden"
              disabled={restore.isPending}
              onClick={restoreDefaults}
            >
              Restore defaults
            </Control>
          )
        }
      />
      <div
        className="flex min-h-0 flex-1 bg-ground max-md:block max-md:flex-none max-md:px-4 md:overflow-hidden"
        ref={screenRef}
      >
        <aside
          className="shrink-0 md:w-[280px] md:overflow-auto md:border-r md:border-rule min-[69rem]:w-[400px]"
          aria-label="Saved reports"
        >
          {phone ? editor : null}
          <div className="flex flex-col gap-3 bg-ground text-base wrap-anywhere max-md:pb-4 md:sticky md:top-0 md:z-[1] md:border-b md:border-rule md:px-4 md:py-4 min-[69rem]:px-6">
            <SearchInput
              phone={phone}
              label="Search reports"
              placeholder="Search reports"
              value={search}
              disabled={!!selection}
              onChange={(e) => {
                setSearch(e.target.value);
                setVisibleCount(PHONE_REPORT_PAGE);
              }}
              className="w-full"
            />
            {!selection && (
              <div className="flex flex-wrap items-center justify-between gap-1">
                <Segmented
                  label="Report view"
                  options={views}
                  value={view}
                  onChange={changeView}
                  className="max-w-full overflow-auto"
                />
                {canWrite && !phone && reports.length > 0 && (
                  <Control
                    variant="ghost"
                    className="-mx-2.5"
                    onClick={() => setSelection({ kind: 'bulk', ids: [] })}
                  >
                    Select
                  </Control>
                )}
              </div>
            )}
            {bulk ? (
              <div className="flex items-center justify-between gap-2">
                <span>{bulk.length} selected</span>
                <Control
                  variant="ghost"
                  className="-mx-2.5"
                  disabled={saveTags.isPending}
                  onClick={() =>
                    setSelection({
                      kind: 'bulk',
                      ids: allShownSelected ? [] : visible.map((r) => r.id),
                    })
                  }
                >
                  {allShownSelected ? 'Clear selection' : 'Select all'}
                </Control>
              </div>
            ) : null}
            {!selection && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <ReportTagFilter
                  reports={matching}
                  tag={tag}
                  onChange={(choice) => {
                    setTag(choice);
                    setVisibleCount(PHONE_REPORT_PAGE);
                  }}
                />
                <Menu label={byName ? 'Name' : 'Last updated'}>
                  {(close) => (
                    <>
                      <MenuItem
                        selected={!byName}
                        onClick={() => {
                          setByName(false);
                          close();
                        }}
                      >
                        Last updated
                      </MenuItem>
                      <MenuItem
                        selected={byName}
                        onClick={() => {
                          setByName(true);
                          close();
                        }}
                      >
                        Name
                      </MenuItem>
                    </>
                  )}
                </Menu>
              </div>
            )}
          </div>
          <ErrorLine className="py-3 md:px-4 min-[69rem]:px-6">{restore.error?.message}</ErrorLine>
          {list.isError && (
            <LoadError
              what="reports"
              reason={list.error.message}
              onRetry={() => void list.refetch()}
              layout="block"
            />
          )}
          {list.isPending ? (
            <p className="py-6 text-base text-muted md:px-4 min-[69rem]:px-6">Loading reports…</p>
          ) : list.isError && !list.data ? null : reports.length === 0 ? (
            <div className="flex flex-col items-start gap-3 py-6 text-base text-muted md:px-4 min-[69rem]:px-6">
              <p>
                {filtered
                  ? 'No matching reports'
                  : 'No reports yet. Restore the default set, or ask your agent to save one.'}
              </p>
              {canWrite && !filtered && (
                <Control
                  className="max-md:hidden"
                  disabled={restore.isPending}
                  onClick={restoreDefaults}
                >
                  Restore defaults
                </Control>
              )}
            </div>
          ) : (
            visible.map((report) => {
              const tags = report.tags ?? [];
              const checked = bulk?.includes(report.id);
              const active = bulk ? checked : report.id === selected?.id;
              const toggleSelection = () => {
                if (bulk)
                  setSelection({
                    kind: 'bulk',
                    ids: checked ? bulk.filter((id) => id !== report.id) : [...bulk, report.id],
                  });
              };
              return (
                <div
                  key={report.id}
                  className={cx(
                    'relative flex items-start gap-2.5 border-rule text-left text-fine text-muted',
                    'max-md:mb-3 max-md:rounded-sheet max-md:border max-md:p-4',
                    'md:border-b md:py-3 md:pr-2.5 md:pl-4 min-[69rem]:pr-4 min-[69rem]:pl-6',
                    active ? 'bg-accent-wash' : 'hover:bg-wash',
                  )}
                >
                  {bulk ? (
                    <Checkbox
                      className="mt-1"
                      aria-label={`Select ${report.name}`}
                      checked={!!checked}
                      disabled={saveTags.isPending}
                      onChange={toggleSelection}
                    />
                  ) : (
                    !phone && (
                      <span className="mt-1 shrink-0">
                        <ReportsIcon />
                      </span>
                    )
                  )}
                  <div className="min-w-0 flex-1">
                    <button
                      type="button"
                      className="flex w-full min-w-0 flex-col gap-1 text-left"
                      title={report.description ?? report.name}
                      aria-label={phone ? `Share ${report.name}` : report.name}
                      aria-current={active ? 'true' : undefined}
                      disabled={selection?.kind === 'edit' || saveTags.isPending}
                      onClick={() => {
                        if (bulk) return toggleSelection();
                        if (phone)
                          void share(
                            new URL(
                              `/reports?open=${encodeURIComponent(report.id)}`,
                              window.location.origin,
                            ).href,
                            report.name,
                          );
                        else void navigate({ to: '/reports', search: { open: report.id } });
                      }}
                    >
                      <span
                        className={cx(
                          'flex w-full items-center justify-between gap-2 text-row text-ink max-md:pr-8',
                          active ? 'font-semibold' : 'font-medium',
                        )}
                      >
                        <span className="truncate">{report.name}</span>
                        {report.pinned && <SourceChip lead>Pinned</SourceChip>}
                      </span>
                      {phone ? (
                        <PinnedReport report={report} card />
                      ) : (
                        <span className="flex w-full min-w-0 gap-1">
                          <span className="shrink-0">{chartType(report)}</span>
                          <span aria-hidden="true">·</span>
                          <span className="truncate">
                            {reportCreator(report.created_by, people.data ?? [])}
                            {report.via_agent ? ' via agent' : ''} · {ago(report.updated_at)}
                          </span>
                        </span>
                      )}
                    </button>
                    <div className="mt-1 flex items-center gap-1">
                      {tags.slice(0, 2).map((name) => (
                        <button
                          className="min-w-0"
                          type="button"
                          disabled={!!selection}
                          key={name}
                          onClick={() => {
                            setTag(name);
                            setVisibleCount(PHONE_REPORT_PAGE);
                          }}
                        >
                          <Tag>{name}</Tag>
                        </button>
                      ))}
                      <More count={tags.length - 2} names={tags.slice(2)} />
                      {!tags.length && selection && <span>Untagged</span>}
                      {!tags.length && canWrite && !selection && (
                        <button
                          type="button"
                          aria-label={`Add tag to ${report.name}`}
                          className="text-muted hover:text-accent-text"
                          onClick={() => edit(report)}
                        >
                          + Add tag
                        </button>
                      )}
                      {phone && tags.length > 0 && canWrite && !selection && (
                        <button
                          type="button"
                          className={cx(textLink, 'shrink-0')}
                          onClick={() => edit(report)}
                        >
                          Edit tags
                        </button>
                      )}
                    </div>
                  </div>
                  {canWrite && !selection && (
                    <ReportStar
                      report={report}
                      className="max-md:absolute max-md:top-1 max-md:right-1.5"
                    />
                  )}
                </div>
              );
            })
          )}
          {nextCount > 0 && (
            <div className="flex justify-center py-3">
              <Control onClick={() => setVisibleCount(limit + pageSize)}>
                {nextCount} more {nextCount === 1 ? 'report' : 'reports'}
              </Control>
            </div>
          )}
          <p className="py-4 text-cell text-muted md:hidden">
            New reports are made on a larger screen or by asking your agent.
          </p>
        </aside>
        {!phone && editor}
        {!phone && selected && (
          <ReportDetail
            key={selected.id}
            open={editingId === selected.id}
            setEditing={(open) => setEditingId(open ? selected.id : undefined)}
            hidden={!!editor}
            report={selected}
            onEditTags={() => edit(selected)}
          />
        )}
        {!phone &&
          !editor &&
          !selected &&
          (view === 'starred' ? <StarredReports reports={reports} /> : <CommunityPulse />)}
      </div>
    </>
  );
}
function StarredReports({ reports }: { reports: Report[] }) {
  const [limit, setLimit] = useState(6);
  return (
    <section className={reportPane}>
      <SectionHeading
        title="Your starred reports"
        description="Only you can see your stars. Pin a report to Home to highlight it for everyone."
      />
      {reports.length === 0 ? (
        <p className="text-base text-muted">Star a report in All to see it here.</p>
      ) : (
        <div className="grid gap-5 [grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr))]">
          {reports.slice(0, limit).map((report) => (
            <Card key={report.id} className="min-w-0">
              <PinnedReport report={report} />
            </Card>
          ))}
        </div>
      )}
      {reports.length > limit && (
        <Control className="self-start" onClick={() => setLimit(limit + 6)}>
          Show more charts
        </Control>
      )}
    </section>
  );
}
function hasColorScale(chart: unknown): boolean {
  if (!chart || typeof chart !== 'object') return false;
  const node = chart as Record<string, unknown>;
  const color = (
    node.encoding as { color?: { field?: string; scale?: { range?: unknown } } } | undefined
  )?.color;
  if (color?.field && color.field !== 'is_team' && !color.scale?.range) return true;
  return ['layer', 'hconcat', 'vconcat', 'concat'].some(
    (key) => Array.isArray(node[key]) && node[key].some(hasColorScale),
  );
}
/** Display hints only. The server uses the parsed SQL to bind blank dates.
 * Skip literals, quoted names and comments before looking for direct casts. */
/** Whether a year-month-day is on the calendar: 2026-02-30 is not. */
function isDay(value: string) {
  const [year = 0, month = 0, day = 0] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** A calendar day padded to sort as text: 2026-2-01 is accepted too. */
const sortableDay = (value: string) =>
  value
    .split('-')
    .map((part) => part.padStart(2, '0'))
    .join('-');

function reportDateKeys(sql: string) {
  const tokens =
    sql
      .toLowerCase()
      .match(/'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\n\r]*|\/\*[\s\S]*?\*\/|\$\d+|\w+|::|\S/g)
      ?.filter((token) => !token.startsWith('--') && !token.startsWith('/*')) ?? [];
  const keys = new Set<string>();
  for (const [index, token] of tokens.entries()) {
    if (!/^\$\d+$/.test(token)) continue;
    let left = index - 1;
    let right = index + 1;
    while (tokens[left] === '(' && tokens[right] === ')') {
      left--;
      right++;
    }
    // In lower($1)::date the cast belongs to the function, not its argument.
    const prefix = tokens[left] ?? '';
    if (
      left < index - 1 &&
      /^[\w"]/.test(prefix) &&
      !/^(select|all|distinct|where|when|then|else|and|or|not|by|having|between|from|on)$/.test(
        prefix,
      )
    )
      continue;
    const cast = tokens[right] === 'as' && tokens[left] === '(' && tokens[left - 1] === 'cast';
    const type = tokens[right + 1]?.replace(/^"(\w+)"$/, '$1') ?? '';
    if ((cast || tokens[right] === '::') && /^(date|timestamp|timestamptz)$/.test(type))
      keys.add(token.slice(1));
  }
  return keys;
}

function ReportDetail({
  open,
  setEditing,
  report,
  onEditTags,
  hidden,
}: {
  report: Report;
  onEditTags: () => void;
  open: boolean;
  setEditing: (open: boolean) => void;
  hidden: boolean;
}) {
  const canWrite = useCanWrite();
  const currentSession = useSessionScope();
  // Only the built-in reports promise an exclusive end date.
  const dateKeys = useMemo(() => reportDateKeys(report.sql), [report.sql]);
  function parameterLabel(key: string) {
    if (result.data?.outcome)
      return (
        ({ 1: 'Plan ID', 2: 'Version', 3: 'Rolling days' } as Record<string, string>)[key] ??
        `Parameter ${key}`
      );
    if (!dateKeys.has(key)) return `Parameter ${key}`;
    if (report.default_key && key === '1') return 'Start date';
    if (report.default_key && key === '2') return 'End date (exclusive)';
    return `Date ${key}`;
  }
  const parameters = useEditForm(report.id, report.params);
  const draft = parameters.values;
  const [params, setParams] = useState<ReportParams>(report.params);
  /*
   * Keep a number box's draft text while empty or incomplete, such as "-".
   * Writing `Number('')` (0) back would prevent clearing and retyping. Until
   * the draft is a number, retain the last valid value and refuse to run or
   * save.
   */
  const [unfinished, setUnfinished] = useState<Record<string, string>>({});
  // The query reads many date forms, so refuse only a calendar day that does not exist.
  const badDate = [...dateKeys].find((key) => {
    const value = draft[key];
    return typeof value === 'string' && /^\d{4}-\d{1,2}-\d{1,2}$/.test(value) && !isDay(value);
  });
  // The end date is excluded, so equal dates cover nothing either.
  const reversed =
    Boolean(report.default_key) &&
    ['1', '2'].every((key) => dateKeys.has(key)) &&
    [draft['1'], draft['2']].every((value) => typeof value === 'string' && isDay(value)) &&
    sortableDay(String(draft['1'])) >= sortableDay(String(draft['2']));
  const incomplete = Object.keys(unfinished).length > 0 || badDate !== undefined || reversed;
  const theme = useChartTheme();
  const colorsHint = useId();
  const [palette, setPalette] = useState<ChartPalette>('categorical');
  const result = useReportRun(report.id, params, {
    format: report.chart ? 'svg' : 'json',
    theme,
    palette,
  });
  // Show the bounds that produced these rows. The editor still starts from
  // the saved definition, so saving a title cannot freeze a run's dates.
  const caption = result.data?.caption ?? report.description;
  const definition = caption?.replace(/UTC (day|week|month)/g, '$1') ?? 'Saved community report';
  const form = useEditForm(open ? report.id : '', {
    name: report.name,
    description: report.description ?? '',
  });
  const editing = open ? form.values : undefined;
  const [deleting, setDeleting] = useState(false);
  const [exporting, setExporting] = useState<string>();
  const [error, setError] = useState<string>();
  const save = useSaveReport();
  const remove = useDeleteReport();
  const disclosure = useRef<HTMLDetailsElement>(null);
  const showSql = () => {
    if (disclosure.current) {
      disclosure.current.open = true;
      disclosure.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  };
  const download = async (format: 'png' | 'csv') => {
    setError(undefined);
    setExporting(format);
    try {
      await exportReport(report.id, params, format, theme, palette, currentSession);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Export failed');
    } finally {
      setExporting(undefined);
    }
  };
  return (
    <article className={reportPane} hidden={hidden}>
      <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex items-center gap-1.5">
            <h2 className="text-head font-semibold text-ink">{report.name}</h2>
            {canWrite && <ReportStar report={report} />}
          </div>
          <p className="text-base text-muted">{definition}</p>
          <div className="flex flex-wrap items-center gap-1.5">
            {report.tags?.map((name) => (
              <Tag key={name}>{name}</Tag>
            ))}
            {canWrite && (
              <button type="button" className={textLink} onClick={onEditTags}>
                Edit tags
              </button>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canWrite && (
            <Control
              disabled={save.isPending}
              onClick={() => save.mutate({ id: report.id, pinned: !report.pinned })}
            >
              {report.pinned ? 'Unpin from Home' : 'Pin to Home'}
            </Control>
          )}
          <Control
            disabled={!report.chart || Boolean(exporting)}
            onClick={() => void download('png')}
          >
            {exporting === 'png' ? 'Exporting…' : 'PNG'}
          </Control>
          <Control disabled={Boolean(exporting)} onClick={() => void download('csv')}>
            CSV
          </Control>
          {canWrite && (
            <MoreMenu label="Report actions">
              {(close) => (
                <>
                  <MenuItem
                    onClick={() => {
                      close();
                      setEditing(true);
                    }}
                  >
                    Edit report
                  </MenuItem>
                  <MenuItem
                    onClick={() => {
                      close();
                      setDeleting(true);
                    }}
                  >
                    Delete report
                  </MenuItem>
                </>
              )}
            </MoreMenu>
          )}
        </div>
      </header>
      {(error || save.error || remove.error) && (
        <ErrorLine>{error ?? save.error?.message ?? remove.error?.message}</ErrorLine>
      )}
      {canWrite && editing && (
        <Card heading={<SectionHeading level="card" title="Edit report" />}>
          <form
            className="flex flex-col gap-4 pt-1"
            onSubmit={(e) => {
              e.preventDefault();
              if (save.isPending) return;
              save.mutate(
                // An emptied box is no description (null), not "" — which every
                // `description ?? …` fallback would then read as a blank line.
                {
                  id: report.id,
                  ...(form.dirty || parameters.dirty
                    ? {
                        expected: {
                          ...expectedFor(form.patch, {
                            name: report.name,
                            description: report.description ?? null,
                          }).expected,
                          ...(parameters.dirty ? { params: report.params } : {}),
                        },
                      }
                    : {}),
                  ...(form.field('name').dirty ? { name: editing.name } : {}),
                  ...(form.field('description').dirty
                    ? {
                        description: editing.description.trim() === '' ? null : editing.description,
                      }
                    : {}),
                  ...(parameters.dirty ? { params: draft } : {}),
                },
                {
                  onSuccess: () => {
                    parameters.clearSubmitted();
                    setEditing(false);
                  },
                },
              );
            }}
          >
            <Field label="Name">
              <TextInput
                disabled={save.isPending}
                value={editing.name}
                maxLength={160}
                required
                onChange={(e) => form.change('name', e.target.value)}
              />
            </Field>
            <Field label="Definition">
              <Textarea
                disabled={save.isPending}
                value={editing.description}
                maxLength={1000}
                rows={3}
                onChange={(e) => form.change('description', e.target.value)}
              />
            </Field>
            <EditConflicts
              conflicts={form.conflicts}
              labels={{ name: 'Name', description: 'Description' }}
              disabled={save.isPending}
              reset={form.resetConflicts}
              overwrite
            />
            {Object.keys(draft).length > 0 && (
              <p className="text-fine text-muted">
                Saving also keeps the values below as this report’s defaults.
              </p>
            )}
            <div className="flex items-center gap-2">
              <Control type="submit" variant="solid" disabled={save.isPending || incomplete}>
                Save changes
              </Control>
              <Control variant="ghost" disabled={save.isPending} onClick={() => setEditing(false)}>
                Cancel
              </Control>
            </div>
          </form>
        </Card>
      )}
      <form
        className="flex flex-col gap-2 border-b border-rule pb-6"
        onSubmit={(e) => {
          e.preventDefault();
          if (incomplete) return;
          if (JSON.stringify(params) === JSON.stringify(draft)) void result.refetch();
          else setParams({ ...draft });
        }}
      >
        <div className="flex flex-wrap items-end gap-3">
          <EditConflicts
            conflicts={parameters.conflicts.map(String)}
            labels={{
              ...Object.fromEntries(
                parameters.conflicts.map((k) => [k, parameterLabel(String(k))]),
              ),
            }}
            disabled={save.isPending}
            reset={parameters.resetConflicts}
            overwrite
          />
          {Object.entries(draft).map(([key, value]) => (
            <Field key={key} label={parameterLabel(key)}>
              {typeof value === 'boolean' ? (
                <Select
                  disabled={save.isPending}
                  value={String(value)}
                  onChange={(e) => parameters.change(key, e.target.value === 'true')}
                  className="w-[100px]"
                >
                  <option>true</option>
                  <option>false</option>
                </Select>
              ) : typeof value === 'number' ? (
                <TextInput
                  className="w-[100px] tabular-nums"
                  disabled={save.isPending}
                  type="number"
                  step="any"
                  value={unfinished[key] ?? value}
                  onChange={(e) => {
                    const text = e.target.value;
                    const { [key]: _, ...rest } = unfinished;
                    if (text.trim() === '' || !Number.isFinite(Number(text))) {
                      setUnfinished({ ...rest, [key]: text });
                      return;
                    }
                    setUnfinished(rest);
                    parameters.change(key, Number(text));
                  }}
                />
              ) : (
                <TextInput
                  className="w-[160px]"
                  disabled={save.isPending}
                  type="text"
                  value={value ?? ''}
                  placeholder={
                    dateKeys.has(key)
                      ? 'YYYY-MM-DD'
                      : report.params[key] === null
                        ? 'Query default if empty'
                        : undefined
                  }
                  onChange={(e) => {
                    // Restore nullable defaults on clear. Empty text is a value,
                    // and the engine handles blank date casts for all clients.
                    const cleared = report.params[key] === null ? null : '';
                    parameters.change(key, e.target.value || cleared);
                  }}
                />
              )}
            </Field>
          ))}
          {hasColorScale(report.chart) && (
            <Field label="Chart colors">
              <Select
                aria-describedby={colorsHint}
                disabled={save.isPending}
                value={palette}
                onChange={(e) => setPalette(e.target.value as ChartPalette)}
                className="w-[150px]"
              >
                <option value="categorical">Distinct series</option>
                <option value="sequential">Light to dark</option>
                <option value="diverging">Two-sided scale</option>
              </Select>
            </Field>
          )}
          <Control type="submit" disabled={result.isFetching || incomplete}>
            Run report
          </Control>
        </div>
        {badDate !== undefined && (
          <ErrorLine>{parameterLabel(badDate)}: enter a real date, such as 2026-01-31.</ErrorLine>
        )}
        {reversed && <ErrorLine>The start date must be before the end date.</ErrorLine>}
        <p className="flex flex-wrap justify-between gap-x-4 text-fine text-muted">
          <span>
            {report.default_key &&
              dateKeys.has('1') &&
              dateKeys.has('2') &&
              'Leave a date empty to use the report’s default range. The end date is excluded. '}
            {hasColorScale(report.chart) && (
              <span id={colorsHint}>
                Chart colors apply to the series or to a numeric color scale.
              </span>
            )}
          </span>
          <span>
            {result.isFetching
              ? 'Running…'
              : result.data
                ? `ran in ${result.data.duration_ms} ms · ${rowCount(result.data.rows.length)}`
                : ''}
          </span>
        </p>
      </form>
      <SavedReportChart
        hasChart={report.chart !== null}
        svg={result.data?.data}
        rows={result.data?.rows.length ?? 0}
        title={report.name}
        loading={result.isFetching}
        {...(result.error ? { error: result.error.message } : {})}
        onShowSql={showSql}
      />
      {result.data?.truncated && (
        <p className="text-fine text-muted">
          Result truncated · The CSV contains only the rows in this result. Narrow the range for a
          complete result.
        </p>
      )}
      {result.data && <ReportTable result={result.data} />}
      <Disclosure
        ref={disclosure}
        title="SQL"
        meta="Read-only · edited through your agent or the CLI"
        inset={false}
        className="border-t border-rule pt-3"
      >
        <pre className="mt-2 rounded-panel bg-panel p-4 font-mono text-fine whitespace-pre-wrap wrap-anywhere text-ink">
          <code>{report.sql}</code>
        </pre>
      </Disclosure>
      {canWrite && deleting && (
        <Confirm
          title={`Delete “${report.name}”?`}
          action="Delete report"
          busy={remove.isPending}
          onClose={() => setDeleting(false)}
          onConfirm={() => remove.mutate(report.id, { onSuccess: () => setDeleting(false) })}
        >
          This removes the report from the list and from Home. Its audit history is retained.
        </Confirm>
      )}
    </article>
  );
}
