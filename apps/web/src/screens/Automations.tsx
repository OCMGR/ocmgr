import { useInfiniteQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import type { operations } from '../api/schema.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { localDate, localMidnight } from '../lib/since.js';
import { Control } from '../ui/primitives.js';
import { PageHeader, usePhone } from '../ui/Shell.js';
import { ActionDrawer, Actions } from './Actions.js';
import { wording } from './Attention.js';
import { AutomationsEmpty } from './empty-states.js';
import { clock, Executor, RunDetail, RunState } from './RunDetail.js';
import './outbox.css';
import './automations.css';

type Filter = NonNullable<operations['list_automations']['parameters']['query']>;
type Page = Json200<'list_automations'>;
export type Run = Page['runs'][number];

const status = (s: string) =>
  s === 'no_update' ? 'No update yet' : s === 'unknown' ? 'No final result' : wording(s);
function Row({ row: r }: { row: Run }) {
  const search = useSearch({ from: '/automations' });
  const detail =
    r.type === 'pending_dispatch'
      ? { dispatch: r.id }
      : r.type === 'run'
        ? { run: r.id }
        : { item: r.id };
  const at = new Date(r.at);
  const note =
    r.reason === 'connection'
      ? (r.step ? wording(r.step) + ' · ' : '') + 'Connection problem'
      : r.reason === 'approval_required'
        ? 'Review request'
        : r.step
          ? wording(r.step)
          : r.type === 'pending_dispatch'
            ? r.executor === 'Zapier'
              ? 'Check Zap History'
              : 'Awaiting report'
            : r.type === 'provider_execution'
              ? 'Independent run'
              : 'No step reports';
  return (
    <Link className="automation-row" to="/automations" search={{ ...search, ...detail }}>
      <time dateTime={r.at} title={at.toLocaleString()}>
        {clock(r.at)}
      </time>
      <strong>{r.name}</strong>
      <Executor name={r.executor} />
      <span className="auto-subject">
        {r.subject ?? (r.origin === 'slack' ? 'Slack' : '—')}
        <small>{r.origin === 'slack' ? ' · No linked delivery' : ' · Triggered by Datum'}</small>
      </span>
      <RunState state={r.state} row={r} />
      <span className={r.attention ? 'auto-cta' : 'auto-note'}>
        {note}
        {r.attention ? ' →' : ''}
      </span>
      <span className="auto-arrow">›</span>
    </Link>
  );
}
export function Automations() {
  const session = useSession().data;
  const search = useSearch({ from: '/automations' });
  const navigate = useNavigate();
  const { item, run, dispatch, view, ...filters } = search;
  const phone = usePhone();
  const [expanded, expand] = useState(false);
  const more = expanded;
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
  const apply = (name: string, value: string) =>
    void navigate({
      to: '/automations',
      search: { ...filters, [name]: value || undefined },
      replace: true,
    });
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
  return (
    <>
      <PageHeader
        title="Automations"
        summary="Follow work across tools"
        phoneSummary={null}
        inlinePhoneActions
        phoneActions={
          !actions && !firstRun ? (
            <button type="button" onClick={() => expand(!expanded)} aria-expanded={expanded}>
              Filters{Object.keys(params).length ? ' •' : ''}
            </button>
          ) : null
        }
        actions={
          <Link className="auto-settings" to="/destinations" hash="agent-subscriptions">
            Reporting settings
          </Link>
        }
      />
      <div className="ob auto">
        <div className="ob-tools">
          <div className="ob-tabs">
            <button
              type="button"
              aria-pressed={!actions}
              onClick={() => void navigate({ to: '/automations' })}
            >
              Runs
            </button>
            <button
              type="button"
              aria-pressed={actions}
              onClick={() => void navigate({ to: '/automations', search: { view: 'actions' } })}
            >
              Agent actions
            </button>
          </div>
          {!actions && !firstRun && (
            <select
              aria-label="Run period"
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
                void navigate({
                  to: '/automations',
                  search: next,
                  replace: true,
                });
              }}
            >
              <option value="">All dates</option>
              {presets.map((p) => (
                <option key={p.days} value={p.since}>
                  Last {p.days} days
                </option>
              ))}
              <option value="custom">Custom dates…</option>
            </select>
          )}
          {!actions && !firstRun && (!phone || expanded) && (
            <>
              <input
                list="auto-workflows"
                className="ob-find"
                key={`workflow${filters.workflow}`}
                aria-label="Workflow"
                defaultValue={filters.workflow}
                placeholder="Workflow"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                }}
                onBlur={(e) => apply('workflow', e.target.value.trim())}
              />
              <datalist id="auto-workflows">
                {Array.from(new Set(rows.map((r) => r.name))).map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
              <select
                aria-label="Origin"
                value={filters.origin ?? ''}
                onChange={(e) => apply('origin', e.target.value)}
              >
                <option value="">All origins</option>
                <option value="datum">Triggered by Datum</option>
                <option value="slack">Independent Slack runs</option>
              </select>
              <select
                aria-label="Run status"
                value={filters.state ?? ''}
                onChange={(e) => apply('state', e.target.value)}
              >
                <option value="">All statuses</option>
                {[
                  'running',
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
              </select>
              {!phone && (
                <button type="button" aria-expanded={more} onClick={() => expand(!expanded)}>
                  More filters{filters.executor || range === 'custom' ? ' •' : ''}
                </button>
              )}
              {more && (
                <>
                  <input
                    className="ob-find"
                    key={`executor${filters.executor}`}
                    aria-label="Executor"
                    defaultValue={filters.executor}
                    placeholder="Executor"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') e.currentTarget.blur();
                    }}
                    onBlur={(e) => apply('executor', e.target.value.trim())}
                  />
                  {(['since', 'until'] as const).map((k) => (
                    <label key={k}>
                      {k === 'since' ? 'From' : 'To'}{' '}
                      <input
                        type="date"
                        value={filters[k] ?? ''}
                        onChange={(e) => apply(k, e.target.value)}
                      />
                    </label>
                  ))}
                </>
              )}
              {Object.keys(params).length > 0 && <Link to="/automations">Clear filters</Link>}
            </>
          )}
        </div>
        {actions ? (
          <div className="overflow-auto p-5">
            <Actions initial={item} />
          </div>
        ) : firstRun ? (
          <div className="grow overflow-y-auto">
            <AutomationsEmpty />
          </div>
        ) : (
          <>
            <div className="automation-row automation-head">
              {[
                'Time (' +
                  (new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' })
                    .formatToParts(new Date())
                    .find((p) => p.type === 'timeZoneName')?.value ?? 'local') +
                  ') ↓',
                'Workflow',
                'Runs in',
                'Subject',
                'Status',
                'Latest update',
              ].map((s) => (
                <span key={s}>{s}</span>
              ))}
            </div>
            <div className="ob-scroll">
              {results.isError ? (
                <Control onClick={() => void results.refetch()}>Couldn’t load runs. Retry</Control>
              ) : results.isPending ? (
                <p className="p-5">Checking for runs…</p>
              ) : !rows.length ? (
                <p className="p-5">
                  No matching runs. Enable reporting on a workflow to follow it here.
                </p>
              ) : (
                rows.map((r, i) => {
                  const day = new Date(r.at).toDateString(),
                    prior = rows[i - 1];
                  return (
                    <div key={r.type + r.id}>
                      {(!prior || new Date(prior.at).toDateString() !== day) && (
                        <div
                          className={
                            'auto-date ' +
                            (!i && day === new Date().toDateString() ? 'auto-today' : '')
                          }
                        >
                          {day}
                        </div>
                      )}
                      <Row row={r} />
                    </div>
                  );
                })
              )}
              {results.hasNextPage && (
                <Control
                  disabled={results.isFetchingNextPage}
                  onClick={() => void results.fetchNextPage()}
                >
                  Older runs
                </Control>
              )}
            </div>
            <footer>
              <span>Times shown in {Intl.DateTimeFormat().resolvedOptions().timeZone}</span>
              <Link to="/outcomes">Outcomes</Link>
              <Link to="/outbox">View deliveries →</Link>
            </footer>
            {item && !run && <ActionDrawer id={item} setId={close} />}
          </>
        )}
      </div>
    </>
  );
}
