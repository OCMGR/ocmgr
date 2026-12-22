import { useInfiniteQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { api, type Json200, unwrap } from '../api/client.js';
import type { operations } from '../api/schema.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { localMidnight } from '../lib/since.js';
import { Overlay } from '../ui/Overlay.js';
import { Control } from '../ui/primitives.js';
import { PageHeader } from '../ui/Shell.js';
import { ActionDrawer, Actions } from './Actions.js';
import { Workflow, wording } from './Attention.js';
import { AutomationsEmpty } from './empty-states.js';
import './attention.css';
import './outbox.css';
import './automations.css';

type Filter = NonNullable<operations['list_automations']['parameters']['query']>;
type Page = Json200<'list_automations'>;
type Run = Page['runs'][number];
const status = (s: string) =>
  s === 'no_update' ? 'No update yet' : s === 'unknown' ? 'No final result' : wording(s);
const when = (at: string) =>
  new Date(at).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
function Row({ row }: { row: Run }) {
  const search = useSearch({ from: '/automations' });
  const content = (
    <>
      <time dateTime={row.at}>{when(row.at)}</time>
      <strong>{row.name}</strong>
      <span>{row.origin === 'datum' ? 'Datum' : 'Slack'}</span>
      <span>{row.executor}</span>
      <span>
        {row.step ? wording(row.step) : row.type === 'pending_dispatch' ? 'Awaiting report' : '—'}
      </span>
      <span
        className="work-state"
        data-state={
          row.state === 'failed'
            ? 'open'
            : row.state === 'completed'
              ? 'resolved'
              : row.state === 'waiting'
                ? 'needs_input'
                : row.state
        }
      >
        {row.evidence === 'provider' && row.origin === 'datum' && row.state === 'completed'
          ? 'Run completed'
          : status(row.state)}
      </span>
    </>
  );
  return row.type === 'pending_dispatch' ? (
    <Link className="automation-row" to="/outbox" search={{ delivery: row.receipt ?? row.id }}>
      {content}
    </Link>
  ) : (
    <Link
      className="automation-row"
      to="/automations"
      search={{ ...search, ...(row.type === 'run' ? { run: row.id } : { item: row.id }) }}
    >
      {content}
    </Link>
  );
}
export function Automations() {
  const session = useSession().data;
  const search = useSearch({ from: '/automations' });
  const navigate = useNavigate();
  const { item, run, view, ...filters } = search;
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
    enabled: !!session?.workflows && !actions,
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
        summary="Follow runs and actions across your connected tools"
        actions={
          <>
            <Link className="mr-4 text-accent-text" to="/outcomes">
              Outcomes
            </Link>
            <Link className="text-accent-text" to="/outbox">
              View deliveries →
            </Link>
          </>
        }
      />
      <div className="ob">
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
            <>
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
              {(['workflow', 'executor'] as const).map((k) => (
                <input
                  className="ob-find"
                  key={k + filters[k]}
                  aria-label={wording(k)}
                  defaultValue={filters[k]}
                  placeholder={wording(k)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.currentTarget.blur();
                  }}
                  onBlur={(e) => apply(k, e.target.value.trim())}
                />
              ))}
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
              <Link to="/automations">Clear filters</Link>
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
              {['Started', 'Workflow', 'Origin', 'Executor', 'Latest step', 'Status'].map((s) => (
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
                rows.map((r) => <Row key={r.type + r.id} row={r} />)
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
            {run && (
              <Overlay title="Automation run" mobile="fullscreen" side onClose={close}>
                <Workflow id={run} />
              </Overlay>
            )}
            {item && !run && <ActionDrawer id={item} setId={close} />}
          </>
        )}
      </div>
    </>
  );
}
