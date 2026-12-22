import type { ChartPalette } from '@ocmgr/chart-theme';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import type { WorkspaceMember } from '../api/auth.js';
import { useCanWrite } from '../api/permissions.js';
import {
  exportReport,
  type Report,
  type ReportParams,
  type ReportRun,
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
import { useChartTheme } from '../ui/Chart.js';
import { Confirm } from '../ui/Confirm.js';
import { SearchInput } from '../ui/Field.js';
import { Segmented } from '../ui/LogTable.js';
import { Control, Menu, MenuItem, More, MoreMenu, ReportsIcon, Tag } from '../ui/primitives.js';
import { rowCount, SavedReportChart } from '../ui/SavedReportChart.js';
import { PageHeader, usePhone } from '../ui/Shell.js';
import { useToast } from '../ui/Toast.js';
import { CommunityPulse } from './CommunityPulse.js';
import { useShareLink } from './Links.js';
import {
  ReportStar,
  ReportTagEditor,
  ReportTagFilter,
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
  const selected = reports.find((r) => r.id === route.open);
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
      onSave={(tags) => {
        const ids = selection.kind === 'edit' ? [selection.report.id] : (bulk ?? []);
        // An edit sends what changed since it opened, never the whole old list.
        const before = selection.kind === 'edit' ? (selection.report.tags ?? []) : [];
        const has = (list: string[], t: string) =>
          list.some((x) => x.toLowerCase() === t.toLowerCase());
        saveTags.mutate(
          {
            ids,
            add: tags.filter((t) => !has(before, t)),
            remove: before.filter((t) => !has(tags, t)),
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
      <div className="reports-screen" ref={screenRef}>
        <aside className="report-list" aria-label="Saved reports">
          {phone ? editor : null}
          <div className="report-list-controls">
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
                  <button
                    type="button"
                    className="py-1 text-base font-medium text-accent-text"
                    onClick={() => setSelection({ kind: 'bulk', ids: [] })}
                  >
                    Select
                  </button>
                )}
              </div>
            )}
            {bulk ? (
              <div className="flex items-center justify-between gap-2">
                <span>{bulk.length} selected</span>
                <button
                  className="text-accent-text"
                  type="button"
                  disabled={saveTags.isPending}
                  onClick={() =>
                    setSelection({
                      kind: 'bulk',
                      ids: allShownSelected ? [] : visible.map((r) => r.id),
                    })
                  }
                >
                  {allShownSelected ? 'Clear selection' : 'Select all'}
                </button>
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
                <Menu
                  label={byName ? 'Name' : 'Last updated'}
                  triggerClassName="inline-flex items-center gap-1 text-base text-muted"
                >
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
          {restore.isError && (
            <p role="alert" className="report-error">
              {restore.error.message}
            </p>
          )}
          {list.isError && (
            <p role="alert" className="report-error">
              {list.error.message}
            </p>
          )}
          {list.isPending ? (
            <div className="report-list-loading">Loading reports…</div>
          ) : reports.length === 0 ? (
            <div className="report-list-empty">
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
                <div key={report.id} className={`report-list-row ${active ? 'selected' : ''}`}>
                  {bulk ? (
                    <input
                      className="mt-1 size-4 shrink-0 accent-accent"
                      type="checkbox"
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
                      <span className="report-list-name">
                        <span className="truncate">{report.name}</span>
                        {report.pinned && <small>Pinned</small>}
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
                          className="hover:text-accent-text"
                          onClick={() => edit(report)}
                        >
                          + Add tag
                        </button>
                      )}
                      {phone && tags.length > 0 && canWrite && !selection && (
                        <button
                          type="button"
                          className="shrink-0 text-accent-text"
                          onClick={() => edit(report)}
                        >
                          Edit tags
                        </button>
                      )}
                    </div>
                  </div>
                  {canWrite && !selection && <ReportStar report={report} />}
                </div>
              );
            })
          )}
          {nextCount > 0 && (
            <button
              type="button"
              className="my-4 w-full text-base font-medium text-accent-text"
              onClick={() => setVisibleCount(limit + pageSize)}
            >
              {nextCount} more {nextCount === 1 ? 'report' : 'reports'}
            </button>
          )}
          <p className="py-4 text-cell text-muted md:hidden">
            New reports are made on a larger screen or by asking your agent.
          </p>
        </aside>
        {!phone && editor}
        {!phone && selected && (
          <ReportDetail
            key={selected.id}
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
    <section className="report-detail">
      <h2>Your starred reports</h2>
      <p className="mt-2 text-row text-muted">
        Only you can see your stars. Pin a report to Home to highlight it for everyone.
      </p>
      {reports.length === 0 ? (
        <p className="mt-6 text-base text-muted">Star a report in All to see it here.</p>
      ) : (
        <div className="mt-7 grid gap-5 [grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr))]">
          {reports.slice(0, limit).map((report) => (
            <div key={report.id} className="raised min-w-0 rounded-sheet bg-raised p-5">
              <PinnedReport report={report} compact />
            </div>
          ))}
        </div>
      )}
      {reports.length > limit && (
        <Control className="mt-4" onClick={() => setLimit(limit + 6)}>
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
function ReportDetail({
  report,
  onEditTags,
  hidden,
}: {
  report: Report;
  onEditTags: () => void;
  hidden: boolean;
}) {
  const canWrite = useCanWrite();
  const currentSession = useSessionScope();
  // Match the date casts handled by savedParams in analytics-reports.
  // Only the built-in reports promise an exclusive end date.
  const dateKeys = new Set(
    Array.from(
      report.sql.matchAll(/\$(\d+)\s*::\s*(?:timestamptz|timestamp|date)\b/gi),
      (match) => match[1],
    ),
  );
  function parameterLabel(key: string) {
    if (!dateKeys.has(key)) return `Parameter ${key}`;
    if (report.default_key && key === '1') return 'Start date';
    if (report.default_key && key === '2') return 'End date (exclusive)';
    return `Date ${key}`;
  }
  const [draft, setDraft] = useState<ReportParams>(report.params);
  const [params, setParams] = useState<ReportParams>(report.params);
  /*
   * Keep a number box's draft text while empty or incomplete, such as "-".
   * Writing `Number('')` (0) back would prevent clearing and retyping. Until
   * the draft is a number, retain the last valid value and refuse to run or
   * save.
   */
  const [unfinished, setUnfinished] = useState<Record<string, string>>({});
  const incomplete = Object.keys(unfinished).length > 0;
  const theme = useChartTheme();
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
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(report.name);
  const [description, setDescription] = useState(report.description ?? '');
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
    <article className="report-detail" hidden={hidden}>
      <header className="report-detail-header">
        <div>
          <div className="flex items-center gap-2">
            <h2>{report.name}</h2>
            {canWrite && <ReportStar report={report} />}
          </div>
          <p>{definition}</p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {report.tags?.map((name) => (
              <Tag key={name}>{name}</Tag>
            ))}
            {canWrite && (
              <button
                type="button"
                className="text-base font-medium text-accent-text"
                onClick={onEditTags}
              >
                Edit tags
              </button>
            )}
          </div>
        </div>
        <div className="report-actions">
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
                  <button
                    type="button"
                    role="menuitem"
                    disabled={save.isPending}
                    className="px-3 py-2 text-left text-base hover:bg-wash"
                    onClick={() => {
                      close();
                      setEditing(true);
                    }}
                  >
                    Edit report
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="px-3 py-2 text-left text-base hover:bg-wash"
                    onClick={() => {
                      close();
                      setDeleting(true);
                    }}
                  >
                    Delete report
                  </button>
                </>
              )}
            </MoreMenu>
          )}
        </div>
      </header>
      {(error || save.error || remove.error) && (
        <p className="report-error" role="alert">
          {error ?? save.error?.message ?? remove.error?.message}
        </p>
      )}
      {canWrite && editing && (
        <form
          className="report-edit"
          onSubmit={(e) => {
            e.preventDefault();
            if (save.isPending) return;
            save.mutate(
              // An emptied box is no description (null), not "" — which every
              // `description ?? …` fallback would then read as a blank line.
              {
                id: report.id,
                name,
                description: description.trim() === '' ? null : description,
                params: draft,
              },
              { onSuccess: () => setEditing(false) },
            );
          }}
        >
          <label>
            Name
            <input
              disabled={save.isPending}
              value={name}
              maxLength={160}
              required
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label>
            Definition
            <textarea
              disabled={save.isPending}
              value={description}
              maxLength={1000}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>
          <p>Parameter values below become this report’s defaults when saved.</p>
          <Control type="submit" disabled={save.isPending || incomplete}>
            Save changes
          </Control>
          <Control disabled={save.isPending} onClick={() => setEditing(false)}>
            Cancel
          </Control>
        </form>
      )}
      <form
        className="report-parameters"
        onSubmit={(e) => {
          e.preventDefault();
          if (incomplete) return;
          if (JSON.stringify(params) === JSON.stringify(draft)) void result.refetch();
          else setParams({ ...draft });
        }}
      >
        {Object.entries(draft).map(([key, value]) => (
          <label className="report-param" key={key} htmlFor={`report-param-${key}`}>
            <span>{parameterLabel(key)}</span>
            {typeof value === 'boolean' ? (
              <select
                disabled={save.isPending}
                id={`report-param-${key}`}
                aria-label={parameterLabel(key)}
                value={String(value)}
                onChange={(e) => setDraft({ ...draft, [key]: e.target.value === 'true' })}
              >
                <option>true</option>
                <option>false</option>
              </select>
            ) : typeof value === 'number' ? (
              <input
                disabled={save.isPending}
                id={`report-param-${key}`}
                aria-label={parameterLabel(key)}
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
                  setDraft({ ...draft, [key]: Number(text) });
                }}
              />
            ) : (
              <input
                disabled={save.isPending}
                id={`report-param-${key}`}
                aria-label={parameterLabel(key)}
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
                  setDraft({ ...draft, [key]: e.target.value || cleared });
                }}
              />
            )}
          </label>
        ))}
        <Control type="submit" disabled={result.isFetching || incomplete}>
          Run report
        </Control>
        {hasColorScale(report.chart) && (
          <label
            className="report-palette"
            title="Changes the colors used for chart series or a numeric color scale."
          >
            Chart colors{' '}
            <select
              disabled={save.isPending}
              aria-label="Chart palette"
              value={palette}
              onChange={(e) => setPalette(e.target.value as ChartPalette)}
            >
              <option value="categorical">Distinct series</option>
              <option value="sequential">Light to dark</option>
              <option value="diverging">Two-sided scale</option>
            </select>
          </label>
        )}
        <span className="report-timing">
          {result.isFetching
            ? 'Running…'
            : result.data
              ? `ran in ${result.data.duration_ms} ms · ${rowCount(result.data.rows.length)}`
              : ''}
        </span>
      </form>
      {report.default_key && dateKeys.has('1') && dateKeys.has('2') && (
        <p className="text-fine text-muted">
          Leave a date empty to use the report’s default range. The end date is excluded.
        </p>
      )}
      <SavedReportChart
        hasChart={report.chart !== null}
        svg={result.data?.data}
        rows={result.data?.rows.length ?? 0}
        title={report.name}
        definition={definition}
        loading={result.isFetching}
        {...(result.error ? { error: result.error.message } : {})}
        onShowSql={showSql}
      />
      {result.data?.truncated && (
        <p className="report-truncated">
          Truncated at 10,000 rows · CSV exports these rows. Narrow the range for a complete result.
        </p>
      )}
      {result.data && <ReportTable result={result.data} />}
      <details ref={disclosure} className="report-sql">
        <summary>
          SQL <span>read-only · edited through your agent or the CLI</span>
        </summary>
        <pre>
          <code>{report.sql}</code>
        </pre>
      </details>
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
export function ReportTable({ result }: { result: ReportRun }) {
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(result.rows.length / 100));
  const current = Math.min(page, pages - 1);
  const occurrences = new Map<string, number>();
  const rows = result.rows.map((row) => {
    const signature = JSON.stringify(row);
    const occurrence = occurrences.get(signature) ?? 0;
    occurrences.set(signature, occurrence + 1);
    return { row, key: `${signature}:${occurrence}` };
  });
  return (
    <section className="report-table-wrap" aria-label="Report rows">
      <table className="report-table">
        <thead>
          <tr>
            {result.columns.map((c) => (
              <th key={c.name}>{c.name}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice(current * 100, (current + 1) * 100).map(({ row, key }) => (
            <tr key={key}>
              {result.columns.map((c) => {
                const v = row[c.name];
                const numeric =
                  typeof v === 'number' ||
                  ['20', '21', '23', '700', '701', '1700'].includes(c.type);
                return (
                  <td
                    key={c.name}
                    className={`${numeric ? 'numeric' : ''} ${numeric && Number(v) < 0 ? 'negative' : ''}`}
                  >
                    {v === null ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v ?? '')}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {pages > 1 && (
        <div className="report-pagination">
          <Control disabled={current === 0} onClick={() => setPage(current - 1)}>
            Previous
          </Control>
          <span>
            Page {current + 1} of {pages}
          </span>
          <Control disabled={current === pages - 1} onClick={() => setPage(current + 1)}>
            Next
          </Control>
        </div>
      )}
    </section>
  );
}
/**
 * A Home pin's exact numbers, a click away. The image has no hover labels or
 * result table, so this lets a reader see a bar's value without opening the
 * report.
 */
function PinnedValues({ result }: { result: ReportRun }) {
  return (
    <details className="report-values">
      <summary>
        Values <span>{rowCount(result.rows.length)}</span>
      </summary>
      <ReportTable result={result} />
    </details>
  );
}
export function PinnedReports({ compact = false }: { compact?: boolean }) {
  const query = useReports();
  const pinned = (query.data?.reports ?? []).filter((r) => r.pinned);
  if (compact && query.isPending)
    return (
      <div
        role="status"
        aria-label="Loading pinned reports"
        className="h-24 animate-pulse bg-wash"
      />
    );
  if (compact && query.isError)
    return (
      <div role="alert" className="text-base text-ink">
        {query.error.message} <Control onClick={() => void query.refetch()}>Retry reports</Control>
      </div>
    );
  if (pinned.length === 0) return null;
  if (compact)
    return (
      <section aria-label="Pinned reports" className="flex flex-col gap-3">
        <div className="flex items-baseline justify-between">
          <h2 className="text-section-m font-semibold md:text-section">
            <span className="md:hidden">What changed</span>
            <span className="hidden md:inline">Pinned reports</span>
          </h2>
          <Link to="/reports" className="text-base text-accent-text hover:underline">
            All reports →
          </Link>
        </div>
        <div className="grid grid-cols-1 gap-8 md:grid-cols-2">
          {pinned.map((report) => (
            <PinnedReport key={`${report.id}:${report.updated_at}`} report={report} compact />
          ))}
        </div>
      </section>
    );
  return (
    <section className="pinned-reports">
      <h2>Pinned reports</h2>
      <div>
        {pinned.map((report) => (
          <PinnedReport key={`${report.id}:${report.updated_at}`} report={report} />
        ))}
      </div>
    </section>
  );
}
function PinnedReport({
  report,
  compact = false,
  card = false,
}: {
  report: Report;
  compact?: boolean;
  card?: boolean;
}) {
  const theme = useChartTheme();
  const run = useReportRun(report.id, report.params, {
    format: report.chart ? 'svg' : 'json',
    theme,
    palette: 'categorical',
    ...(compact || card ? { compact: true } : {}),
  });
  const description = run.data?.caption ?? report.description;
  // Reports uses the same per-report query and inert renderer as Home, inside its row.
  if (card)
    return (
      <>
        <span className="text-base text-muted">
          {description?.replace(/UTC (day|week|month)/g, '$1') ?? 'Saved report'}
        </span>
        <SavedReportChart
          compact
          card
          hasChart={report.chart !== null}
          svg={run.data?.data}
          rows={run.data?.rows.length ?? 0}
          title={report.name}
          definition={description ?? ''}
          loading={run.isFetching}
          {...(run.error ? { error: run.error.message } : {})}
        />
      </>
    );
  if (compact)
    return (
      <article className="min-w-0">
        <Link
          to="/reports"
          search={{ open: report.id }}
          className="mb-2 block text-base font-semibold hover:text-accent-text"
        >
          {report.name}
        </Link>
        <SavedReportChart
          compact
          hasChart={report.chart !== null}
          svg={run.data?.data}
          rows={run.data?.rows.length ?? 0}
          title={report.name}
          definition=""
          loading={run.isFetching}
          {...(run.error ? { error: run.error.message } : {})}
        />
        {/*
         * Show a chart tile's numbers here; a table tile already says to open
         * the report.
         */}
        {report.chart !== null && run.data && run.data.rows.length > 0 && (
          <PinnedValues result={run.data} />
        )}
      </article>
    );
  return (
    <article>
      <Link to="/reports" search={{ open: report.id }}>
        Open report →
      </Link>

      <SavedReportChart
        hasChart={report.chart !== null}
        svg={run.data?.data}
        rows={run.data?.rows.length ?? 0}
        title={report.name}
        definition={description?.replace(/UTC (day|week|month)/g, '$1') ?? 'Saved community report'}
        loading={run.isFetching}
        {...(run.error ? { error: run.error.message } : {})}
      />
      {!report.chart && run.data && <ReportTable result={run.data} />}
      {report.chart && run.data && run.data.rows.length > 0 && !run.isFetching && (
        <PinnedValues result={run.data} />
      )}
    </article>
  );
}
