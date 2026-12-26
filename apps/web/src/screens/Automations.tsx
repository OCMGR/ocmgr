import { useInfiniteQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import type { operations } from '../api/schema.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { usePageTitle } from '../lib/page-title.js';
import { byDay, clock, localDate, localMidnight, zone, zoneName } from '../lib/since.js';
import { wording } from '../lib/workflow-labels.js';
import { DateFilterInput, Select, TextInput } from '../ui/Field.js';
import { LoadError } from '../ui/LoadError.js';
import { Control, controlClass, textLink } from '../ui/primitives.js';
import { PageHeader, ScrollPage, usePhone } from '../ui/Shell.js';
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
import { Tab, TabBar } from '../ui/Tabs.js';
import { Toolbar } from '../ui/Toolbar.js';
import { useRowLinks } from '../ui/useRowLinks.js';
import { ActionDrawer, Actions } from './Actions.js';
import { AutomationsEmpty } from './empty-states.js';
import { Executor, ExecutorIcon, RunDetail, RunState } from './RunDetail.js';

type Filter = NonNullable<operations['list_automations']['parameters']['query']>;
type Page = Json200<'list_automations'>;
export type Run = Page['runs'][number];

const status = (s: string) =>
  s === 'no_update' ? 'No update yet' : s === 'unknown' ? 'No final result' : wording(s);
function Row({ row: r, phone }: { row: Run; phone: boolean }) {
  const search = useSearch({ from: '/automations' });
  const detail =
    r.type === 'pending_dispatch'
      ? { dispatch: r.id }
      : r.type === 'run'
        ? { run: r.id }
        : { item: r.id };
  const at = new Date(r.at);
  const note = r.progress
    ? [`${r.progress.done} of ${r.progress.total} milestones`, r.step].filter(Boolean).join(' · ')
    : r.reason === 'connection'
      ? (r.step ? wording(r.step) + ' · ' : '') + 'Connection problem'
      : r.state === 'waiting' && r.reason === 'approval_required'
        ? 'Review request'
        : r.state === 'waiting' && r.reason === 'input_required'
          ? 'Answer needed'
          : r.step
            ? wording(r.step)
            : r.type === 'pending_dispatch'
              ? r.executor === 'Zapier'
                ? 'Check Zap History'
                : 'Awaiting report'
              : r.type === 'provider_execution'
                ? 'Independent run'
                : 'No step reports';
  const subject = r.subject ?? (r.origin === 'slack' ? 'Slack' : undefined);
  const time = (
    <time dateTime={r.at} title={at.toLocaleString()}>
      {clock(r.at)}
    </time>
  );
  return (
    <TableRow density={phone ? 'row' : 'compact'} className="cursor-pointer">
      {!phone && <Td kind="meta">{time}</Td>}
      <Td kind="anchor" className="max-md:py-2.5">
        <CellAnchor
          lead={phone && <ExecutorIcon name={r.executor} size={18} />}
          secondary={
            phone ? (
              <>
                <span className="block truncate">
                  {r.executor}
                  {subject && ` · ${subject}`}
                </span>
                <span className="block truncate">
                  {r.origin === 'datum'
                    ? 'Triggered by Datum'
                    : r.progress
                      ? note
                      : 'No linked delivery'}
                </span>
              </>
            ) : undefined
          }
        >
          <Link to="/automations" search={{ ...search, ...detail }} data-row-link>
            {r.name}
          </Link>
        </CellAnchor>
      </Td>
      {phone ? (
        <Td align="right">
          <span className="flex justify-end">
            <RunState state={r.state} row={r} />
          </span>
          <span className="block text-fine tabular-nums text-muted">{time}</span>
        </Td>
      ) : (
        <>
          <Td>
            <Executor name={r.executor} />
          </Td>
          <Td title={subject}>{subject ?? '—'}</Td>
          <Td>
            <span className="flex">
              <RunState state={r.state} row={r} />
            </span>
          </Td>
          <Td kind="meta" title={note}>
            {r.attention ? (
              <Link className={textLink} to="/automations" search={{ ...search, ...detail }}>
                {note} →
              </Link>
            ) : (
              note
            )}
          </Td>
        </>
      )}
    </TableRow>
  );
}
/**
 * One end of the run range. A typed date passes through other valid dates
 * (2026 starts as year 0002), and each would reload the list and could clear
 * the other end. Hold typed dates until Enter or leaving the box; a date
 * picked from the calendar applies at once.
 */
function RangeDay({
  label,
  value,
  max,
  onCommit,
}: {
  label: string;
  value: string;
  max: string;
  onCommit: (day: string) => void;
}) {
  const [draft, setDraft] = useState<string>();
  const typing = useRef(false);
  return (
    <label className="flex items-center gap-2 text-fine text-muted">
      {label}
      <DateFilterInput
        value={draft ?? value}
        max={max}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          else if (/^(\d|Backspace|Delete|ArrowUp|ArrowDown)$/.test(e.key)) typing.current = true;
        }}
        onChange={(day) => (typing.current ? setDraft(day) : onCommit(day))}
        onBlur={() => {
          typing.current = false;
          if (draft === undefined) return;
          setDraft(undefined);
          if (draft !== value) onCommit(draft);
        }}
      />
    </label>
  );
}
export function Automations() {
  const session = useSession().data;
  const search = useSearch({ from: '/automations' });
  const navigate = useNavigate();
  const { item, run, dispatch, view, ...filters } = search;
  const phone = usePhone();
  const [expanded, expand] = useState(false);
  const rowLinks = useRowLinks();
  const today = new Date();
  const presets = [7, 14, 30, 90].map((days) => {
    const start = new Date(today);
    start.setDate(start.getDate() - days + 1);
    return { days, since: localDate(start) };
  });
  const range = filters.until
    ? 'custom'
    : (presets.find((p) => p.since === filters.since)?.since ?? (filters.since ? 'custom' : ''));

  const detail = run ?? dispatch;
  const actions = view === 'actions';
  const params: Filter = {
    ...(filters.state ? { state: filters.state as NonNullable<Filter['state']> } : {}),
    ...(filters.origin ? { origin: filters.origin as NonNullable<Filter['origin']> } : {}),
    ...(filters.workflow ? { workflow: filters.workflow } : {}),
    ...(filters.executor ? { executor: filters.executor } : {}),
    ...(filters.since ? { since: localMidnight(filters.since) } : {}),
    ...(filters.until ? { until: localMidnight(filters.until, true) } : {}),
  };
  const results = useInfiniteQuery({
    queryKey: ['automations', session?.activeWorkspaceId, session?.user?.id, params],
    enabled: !!session?.workflows && !actions && !detail,
    initialPageParam: '',
    getNextPageParam: (page: Page) => page.nextCursor,
    refetchInterval: (q) => (q.state.data?.pages.length === 1 && !run && !item ? 60000 : false),
    queryFn: async ({ pageParam, signal }) =>
      unwrap(
        await api.GET('/v1/automations', {
          signal,
          params: { query: { ...params, ...(pageParam ? { cursor: pageParam } : {}) } },
        }),
      ),
  });
  const close = () => void navigate({ to: '/automations', search: filters, replace: true });
  const rows = results.data?.pages.flatMap((p) => p.runs) ?? [];
  const apply = (name: string, value: string) => {
    const next = { ...filters, [name]: value || undefined };
    if (next.since && next.until && next.since > next.until) {
      // Keep the day just edited when it crosses the other end of the range.
      if (name === 'since') delete next.until;
      else delete next.since;
    }
    void navigate({ to: '/automations', search: next, replace: true });
  };
  usePageTitle(session && !session.workflows ? 'Automations' : null);
  if (!session?.workflows) return <p className="p-6">Workflow reporting is unavailable.</p>;
  if (detail) return <RunDetail id={detail} key={detail} pending={!run} filters={filters} />;
  // Only owners see workspace-wide runs. Actions and deep links are independent.
  const firstRun =
    activeWorkspace(session)?.role === 'owner' &&
    !actions &&
    !run &&
    !item &&
    !Object.keys(params).length &&
    results.isSuccess &&
    // A background poll must not unmount the focused link every minute.
    (results.fetchStatus === 'idle' || results.isFetchedAfterMount) &&
    !results.hasNextPage &&
    !rows.length;
  const filtered = Object.keys(params).length > 0;
  const showFilters = !actions && !firstRun;
  const columns = phone ? 2 : 6;
  return (
    <>
      <PageHeader
        title="Automations"
        summary="Follow work across tools"
        phoneSummary={null}
        inlinePhoneActions
        phoneActions={
          showFilters ? (
            <Control onClick={() => expand(!expanded)} aria-expanded={expanded}>
              Filters{filtered ? ' •' : ''}
            </Control>
          ) : null
        }
        actions={
          <Link className={controlClass()} to="/destinations" hash="agent-subscriptions">
            Reporting settings
          </Link>
        }
      />
      <TabBar label="Automation views" className="px-4 md:px-6">
        <Tab selected={!actions} onClick={() => void navigate({ to: '/automations' })}>
          Runs
        </Tab>
        <Tab
          selected={actions}
          onClick={() => void navigate({ to: '/automations', search: { view: 'actions' } })}
        >
          Agent actions
        </Tab>
      </TabBar>
      {showFilters && (
        <Toolbar label="Run filters">
          <Select
            label="Run period"
            className="w-[130px]"
            value={range}
            onChange={(e) => {
              if (e.target.value === 'custom') {
                expand(true);
                return;
              }
              const next = { ...filters };
              delete next.until;
              delete next.since;
              if (e.target.value) next.since = e.target.value;
              void navigate({ to: '/automations', search: next, replace: true });
            }}
          >
            <option value="">All dates</option>
            {presets.map((p) => (
              <option key={p.days} value={p.since}>
                Last {p.days} days
              </option>
            ))}
            <option value="custom">Custom dates…</option>
          </Select>
          {(!phone || expanded) && (
            <>
              <TextInput
                list="run-workflows"
                className="w-[150px]"
                key={`workflow${filters.workflow}`}
                aria-label="Workflow"
                defaultValue={filters.workflow}
                placeholder="Workflow"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                }}
                onBlur={(e) => apply('workflow', e.target.value.trim())}
              />
              <datalist id="run-workflows">
                {Array.from(new Set(rows.map((r) => r.name))).map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
              <Select
                label="Origin"
                className="w-[140px]"
                value={filters.origin ?? ''}
                onChange={(e) => apply('origin', e.target.value)}
              >
                <option value="">All origins</option>
                <option value="datum">Triggered by Datum</option>
                <option value="slack">Independent Slack runs</option>
                <option value="tightknit">Tightknit journeys</option>
              </Select>
              <Select
                label="Run status"
                className="w-[130px]"
                value={filters.state ?? ''}
                onChange={(e) => apply('state', e.target.value)}
              >
                <option value="">All statuses</option>
                {[
                  'running',
                  'stalled',
                  'waiting',
                  'failed',
                  'completed',
                  'skipped',
                  'unknown',
                  'no_update',
                ].map((s) => (
                  <option key={s} value={s}>
                    {status(s)}
                  </option>
                ))}
              </Select>
              {!phone && (
                <Control aria-expanded={expanded} onClick={() => expand(!expanded)}>
                  More filters{filters.executor || range === 'custom' ? ' •' : ''}
                </Control>
              )}
              {expanded && (
                <>
                  <TextInput
                    className="w-[140px]"
                    key={`executor${filters.executor}`}
                    aria-label="Runs in"
                    defaultValue={filters.executor}
                    placeholder="Runs in"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') e.currentTarget.blur();
                    }}
                    onBlur={(e) => apply('executor', e.target.value.trim())}
                  />
                  {(['since', 'until'] as const).map((k) => (
                    <RangeDay
                      key={k}
                      label={k === 'since' ? 'From' : 'To'}
                      value={filters[k] ?? ''}
                      max={k === 'until' ? '9999-12-30' : '9999-12-31'}
                      onCommit={(day) => apply(k, day)}
                    />
                  ))}
                </>
              )}
              {filtered && (
                <Link className={controlClass('ghost')} to="/automations">
                  Clear filters
                </Link>
              )}
            </>
          )}
        </Toolbar>
      )}
      <ScrollPage>
        {actions ? (
          <Actions initial={item} />
        ) : firstRun ? (
          <AutomationsEmpty />
        ) : (
          <Table label="Automation runs" ref={rowLinks} className={phoneGutter}>
            {phone ? (
              <PhoneTableHead first="Workflow" second="Status and time" />
            ) : (
              <TableHead sticky>
                <Th className="w-[124px]" sorted="descending">
                  Time ({zone()})
                </Th>
                <Th>Workflow</Th>
                <Th width="w-[12%]">Runs in</Th>
                <Th width="w-[13%]">Subject</Th>
                <Th width="w-[14%]">Status</Th>
                <Th width="w-[22%] xl:w-[25%]">Latest update</Th>
              </TableHead>
            )}
            {results.isError && !!rows.length && !results.isFetchNextPageError && (
              <TableLoadError
                colSpan={columns}
                what="the latest runs"
                onRetry={() => void results.refetch()}
              />
            )}
            {!rows.length ? (
              <TableMessage colSpan={columns}>
                {results.isError ? (
                  <LoadError what="runs" onRetry={() => void results.refetch()} />
                ) : results.isPending ? (
                  'Checking for runs…'
                ) : (
                  'No matching runs. Enable reporting on a workflow to follow it here.'
                )}
              </TableMessage>
            ) : (
              byDay(rows, (r) => r.at).map(([day, group]) => (
                <TableBody key={day}>
                  <GroupHead label={day} colSpan={columns} />
                  {group.map((r) => (
                    <Row key={r.type + r.id} row={r} phone={phone} />
                  ))}
                </TableBody>
              ))
            )}
            {results.isFetchNextPageError && (
              <TableLoadError
                colSpan={columns}
                what="older runs"
                onRetry={() => void results.fetchNextPage()}
              />
            )}
            <TableFooter
              colSpan={columns}
              action={
                <span className="flex items-center gap-4">
                  <Link className={textLink} to="/outcomes">
                    Outcomes
                  </Link>
                  <Link className={textLink} to="/outbox">
                    View deliveries →
                  </Link>
                  {results.hasNextPage && (
                    <Control
                      disabled={results.isFetchingNextPage}
                      onClick={() => void results.fetchNextPage()}
                    >
                      Older runs
                    </Control>
                  )}
                </span>
              }
            >
              Times shown in {zoneName()}
            </TableFooter>
          </Table>
        )}
      </ScrollPage>
      {item && !run && !actions && <ActionDrawer id={item} setId={close} />}
    </>
  );
}
