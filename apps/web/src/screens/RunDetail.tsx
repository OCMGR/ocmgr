import { useQuery } from '@tanstack/react-query';
import { Link, useSearch } from '@tanstack/react-router';
import { api, unwrap } from '../api/client.js';
import { useSession } from '../api/session.js';
import claude from '../assets/agents/claude.svg';
import openai from '../assets/agents/openai.svg';
import { MobileActionBar, PageHeader } from '../ui/Shell.js';
import { SourceIcon } from '../ui/SourceIcon.js';
import { wording } from './Attention.js';
import type { Run } from './Automations.js';
export const clock = (s: string) =>
  new Date(s).toLocaleTimeString(undefined, {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
export function Executor({ name }: { name: string }) {
  const app = name.toLowerCase();
  return (
    <span className="auto-app">
      {app === 'chatgpt' || app === 'claude' ? (
        <img alt="" width={17} height={17} src={app === 'claude' ? claude : openai} />
      ) : app === 'zapier' ? (
        <b aria-hidden="true" className="auto-zap">
          ✱
        </b>
      ) : app === 'n8n' ? (
        <svg
          aria-hidden="true"
          width={19}
          height={18}
          viewBox="0 0 24 18"
          stroke="#e34569"
          strokeWidth="1.6"
          fill="none"
        >
          <path d="M5 9h4m4 0h1q2 0 3-4h2m-6 4h1q2 0 3 4h2" />
          <circle cx="3" cy="9" r="2" />
          <circle cx="11" cy="9" r="2" />
          <circle cx="21" cy="5" r="2" />
          <circle cx="21" cy="13" r="2" />
        </svg>
      ) : (
        <SourceIcon decorative kind={app} size={16} monochrome={false} />
      )}
      {name}
    </span>
  );
}
export function RunState({ state, row }: { state: string; row: Run | undefined }) {
  const needs =
    state === 'waiting' &&
    (row?.attention?.kind === 'request' ||
      row?.reason === 'approval_required' ||
      row?.reason === 'input_required');
  const title = needs
    ? 'Needs input'
    : state === 'completed' && row?.evidence === 'provider' && row.origin === 'datum'
      ? 'Run completed'
      : state === 'no_update'
        ? 'No update yet'
        : state === 'unknown'
          ? 'No final result'
          : state === 'running'
            ? 'In progress'
            : wording(state);
  return (
    <span className="auto-state" data-state={needs ? 'input' : state}>
      {title}
    </span>
  );
}
export function RunDetail({
  id,
  pending,
  filters,
}: {
  id: string;
  pending: boolean;
  filters: Record<string, string | undefined>;
}) {
  const session = useSession().data,
    search = useSearch({ from: '/automations' });
  const key = [session?.activeWorkspaceId, session?.user?.id, id];
  const meta = useQuery({
    queryKey: ['run-info', ...key],
    queryFn: async ({ signal }) =>
      unwrap(
        await api.GET('/v1/automations', { signal, params: { query: { id, limit: 1 } } }),
      ).runs.find((r) => r.id === id) ?? null,
    refetchInterval: (q) =>
      ['waiting', 'running', 'no_update'].includes(q.state.data?.state ?? '') ? 30000 : false,
  });
  const q = useQuery({
    queryKey: ['automation-run', ...key],
    enabled: !pending,
    queryFn: async ({ signal }) =>
      unwrap(await api.GET('/v1/workflow-runs/{id}', { signal, params: { path: { id } } })),
    refetchInterval: (q) =>
      ['waiting', 'running'].includes(q.state.data?.state ?? '') ? 30000 : false,
  });
  const row = meta.data?.type === (pending ? 'pending_dispatch' : 'run') ? meta.data : undefined,
    r = q.data;
  const back = (
    <Link to="/automations" search={filters}>
      ‹ Runs
    </Link>
  );
  const header = (
    <PageHeader
      title="Automations"
      summary="Run details"
      actions={
        <Link className="auto-settings" to="/automations">
          All runs
        </Link>
      }
      phoneBack={back}
      phoneBarTitle="Run details"
      phoneActions={null}
    />
  );
  if (pending ? !row : !r)
    return (
      <>
        {header}
        <div className="p-6">
          {(pending ? meta.isPending : q.isPending) ? (
            'Checking workflow…'
          ) : (
            <>This run is unavailable or a newer report has arrived. {back}</>
          )}
        </div>
      </>
    );
  const executor = row?.executor ?? 'Workflow',
    state = r?.state ?? 'no_update',
    name = r?.name ?? row?.name;
  const received = row?.delivery === 'received' || row?.delivery === 'success';
  const receipt = r?.receipt_id ?? row?.receipt;
  const url =
    r?.session_url ??
    r?.link ??
    row?.session_url ??
    (executor === 'Zapier' ? 'https://zapier.com/app/history' : null);
  const provider =
    row?.evidence === 'provider' || (!row && r?.updates.some((u) => u.source === 'provider'));
  const needs =
    state === 'waiting' &&
    (row?.attention?.kind === 'request' ||
      row?.reason === 'approval_required' ||
      row?.reason === 'input_required');
  const message = pending
    ? `${executor} received the event. No progress has been reported yet.`
    : needs
      ? 'Someone needs to review this run before it can continue.'
      : state === 'failed'
        ? 'The workflow reported a failure. Check the last successful step before retrying.'
        : state === 'completed'
          ? provider
            ? `${executor} finished the run. Individual actions need separate confirmation.`
            : 'The workflow reported that it finished.'
          : state === 'waiting'
            ? 'The workflow is waiting for an update.'
            : 'Review the latest reported progress.';
  const external = url && (
    <a className="auto-settings auto-primary" href={url} target="_blank" rel="noreferrer">
      {url === 'https://zapier.com/app/history' ? 'Open Zap History' : `Open in ${executor}`} ↗
    </a>
  );
  const attention = row?.attention && (
    <Link to="/attention" search={{ item: row.attention.id }}>
      {row.attention.kind === 'request' ? 'View request' : 'Open issue'} →
    </Link>
  );
  const setup = (
    <Link to="/destinations" hash="agent-subscriptions">
      {pending ? 'Review setup' : 'Edit reporting'} →
    </Link>
  );
  const action = attention ?? (pending || provider ? setup : null);
  const receiptLink = receipt && (
    <Link to="/outbox" search={{ delivery: receipt }}>
      View Outbox receipt →
    </Link>
  );
  const notice = (pending || needs || provider || state === 'failed' || attention) && (
    <div className="auto-notice" data-state={state}>
      <b>
        {pending
          ? `Check ${executor === 'Zapier' ? 'Zap History' : executor} before sending again`
          : needs
            ? `Review in ${executor}`
            : state === 'failed'
              ? row?.reason === 'connection'
                ? `Check the connection in ${executor}`
                : 'Review the failure'
              : 'Check the individual actions'}
      </b>
      <p>
        {pending
          ? 'A filter may have stopped this run, or it may still be running. Check for an existing action before trying again.'
          : needs
            ? 'Opening a session does not approve a request. Wait for a reported decision.'
            : state === 'failed'
              ? 'Starting again could repeat work that already succeeded. Check the failed step first.'
              : 'A provider can confirm run status. To follow individual actions, enable step reporting.'}
      </p>
      <div className="auto-desktop">{action}</div>
    </div>
  );
  return (
    <>
      {header}
      <article className="auto-detail" aria-label="Automation run">
        {(q.isError || meta.isError) && (
          <p role="alert">Some details are unavailable. Check for updates to try again.</p>
        )}
        <div className="auto-desktop">
          {back}　 /　{executor}
        </div>
        <header>
          <div>
            <div className="auto-mobile">
              <Executor name={executor} />
              <RunState state={state} row={row} />
            </div>
            <h1>
              {name}
              <span className="auto-desktop">
                <RunState state={state} row={row} />
              </span>
            </h1>
            <p>
              {row && (
                <span className="auto-mobile">
                  {row.subject ? row.subject + ' · ' : ''}
                  {new Date(row.at).toLocaleString()}
                </span>
              )}
              <span className="auto-desktop">{message}</span>
            </p>
          </div>
          <div className="auto-desktop">{external}</div>
        </header>
        {r?.executions && r.executions.length > 1 && (
          <nav>
            Executions{' '}
            {r.executions.map((e) => (
              <Link
                key={e.id}
                aria-current={e.id === id ? 'page' : undefined}
                to="/automations"
                search={{ ...search, run: e.id }}
              >
                {e.latest ? 'Latest · ' : ''}
                {new Date(e.at).toLocaleString()} · {wording(e.state)}
              </Link>
            ))}
          </nav>
        )}
        <div className="auto-columns">
          <section>
            <div className="auto-mobile">{notice}</div>
            <h2>
              What happened <small>{Intl.DateTimeFormat().resolvedOptions().timeZone} time</small>
            </h2>
            <ol>
              {row?.delivery && (
                <Step
                  at={row.received_at}
                  status={received ? 'completed' : row.delivery}
                  title={
                    received
                      ? `Event received by ${executor}`
                      : `Delivery · ${wording(row.delivery)}`
                  }
                  note="Datum delivery record"
                />
              )}
              {pending && (
                <Step
                  at={null}
                  status="unknown"
                  title="Outcome unknown"
                  note="No report has arrived for this delivery."
                />
              )}
              {r?.updates.map((u) => {
                const note =
                  (u.source === 'provider' ? `Run status from ${executor}` : wording(u.source)) +
                  (u.tool ? ` · ${u.tool}` : '') +
                  (u.duration !== undefined ? ` · ${u.duration} ms` : '');
                return u.steps.length ? (
                  u.steps.map((s) => (
                    <Step
                      key={[u.at, u.source, u.sequence, s.key, s.attempt].join(':')}
                      at={u.at}
                      title={
                        (r.plan.find((p) => p.key === s.key)?.label ?? wording(s.key)) +
                        ' · ' +
                        wording(s.state) +
                        (s.reason ? ` ${wording(s.reason)}` : '')
                      }
                      status={s.state}
                      note={note}
                    />
                  ))
                ) : (
                  <Step
                    key={u.source + u.sequence + u.at}
                    status={u.state}
                    at={u.at}
                    title={wording(u.state)}
                    note={note}
                  />
                );
              })}
              {r?.plan
                ?.filter(
                  (p) => !provider && !r.updates.some((u) => u.steps.some((s) => s.key === p.key)),
                )
                .map((s) => (
                  <Step
                    key={s.key}
                    title={s.label}
                    at={null}
                    status="unknown"
                    note="No step report"
                  />
                ))}
            </ol>
            <div className="auto-desktop">{notice}</div>
            {!!r?.actions?.length && (
              <>
                <h2>Member actions</h2>
                {r.actions.map((a) => (
                  <p key={a.id}>
                    {wording(a.kind)} · {wording(a.state)} · {wording(a.evidence)} ·{' '}
                    {new Date(a.at).toLocaleString()} {a.receipts.map(wording).join(' · ')}
                  </p>
                ))}
                {r.more_actions && <small>Showing the latest 20 actions.</small>}
              </>
            )}
            <button
              type="button"
              onClick={() => {
                void meta.refetch();
                if (!pending) void q.refetch();
              }}
            >
              Check for updates
            </button>
          </section>
          <aside>
            <h2>
              <Executor name={executor} />
            </h2>
            <dl>
              {[
                ['Subject', row?.subject],
                ['Started by', row?.trigger?.replaceAll('.', ' ')],
                ['Delivery', row?.delivery && wording(row.delivery)],
                [
                  'Evidence',
                  pending ? 'Delivery only' : provider ? 'Provider run status' : 'Workflow reports',
                ],
                ['Started', row && new Date(row.at).toLocaleString()],
              ].map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd>{v || '—'}</dd>
                </div>
              ))}
            </dl>
            {receiptLink}
            {r?.link && r.session_url && r.link !== r.session_url && (
              <p>
                <a href={r.link} target="_blank" rel="noreferrer">
                  Open original run ↗
                </a>
              </p>
            )}
          </aside>
        </div>
      </article>
      {(external || action) && (
        <MobileActionBar>
          <div className="auto-actions">
            {external}
            {action}
          </div>
        </MobileActionBar>
      )}
    </>
  );
}
function Step({
  title,
  note,
  status,
  at,
}: {
  title: string;
  note: string;
  status: string;
  at: string | null;
}) {
  return (
    <li data-state={status}>
      <i aria-hidden="true">
        {status === 'completed'
          ? '✓'
          : status === 'failed'
            ? '×'
            : status === 'waiting'
              ? 'Ⅱ'
              : '–'}
      </i>
      <div>
        <b>{title}</b>
        <p>{note}</p>
      </div>
      <time dateTime={at ?? undefined} title={at ? new Date(at).toLocaleString() : undefined}>
        {at ? clock(at) : '—'}
      </time>
    </li>
  );
}
