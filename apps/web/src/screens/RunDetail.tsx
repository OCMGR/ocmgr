import { useQuery } from '@tanstack/react-query';
import { Link, useSearch } from '@tanstack/react-router';
import { ApiError, api, unwrap } from '../api/client.js';
import { useSession } from '../api/session.js';
import claude from '../assets/agents/claude.svg';
import openai from '../assets/agents/openai.svg';
import { agentSessionHref, originalRunHref, webHref, zapHistory } from '../lib/href.js';
import { Callout } from '../ui/Callout.js';
import { Card, PropertyRow } from '../ui/Card.js';
import { DetailHero } from '../ui/DetailHero.js';
import { LoadError } from '../ui/LoadError.js';
import { ResultDot, type ResultTone } from '../ui/LogTable.js';
import { Control, CrossIcon, controlClass, cx, TickIcon } from '../ui/primitives.js';
import { SectionHeading } from '../ui/SectionHeading.js';
import { MobileActionBar, PageHeader, ScrollPage, usePhone } from '../ui/Shell.js';
import { SourceIcon } from '../ui/SourceIcon.js';
import { wording } from './Attention.js';
import type { Run } from './Automations.js';
import { RunLink } from './run-link.js';

export const textLink = 'text-base font-medium text-accent-text hover:underline';
export const clock = (s: string) =>
  new Date(s).toLocaleTimeString(undefined, {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
export function ExecutorIcon({ name, size = 16 }: { name: string; size?: number }) {
  const app = name.toLowerCase();
  if (app === 'chatgpt' || app === 'claude')
    return (
      <img
        alt=""
        className="shrink-0 dark:invert"
        width={size}
        height={size}
        src={app === 'claude' ? claude : openai}
      />
    );
  if (app === 'zapier')
    return (
      <svg
        aria-hidden="true"
        className="shrink-0"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        stroke="#ff4f00"
        strokeWidth="4.5"
        strokeLinecap="round"
      >
        <path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4" />
      </svg>
    );
  if (app === 'n8n')
    return (
      <svg
        aria-hidden="true"
        className="shrink-0"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        stroke="#e34569"
        strokeWidth="1.8"
        fill="none"
      >
        <path d="M5 12h4m4 0h1q2 0 3-4h2m-6 4h1q2 0 3 4h2" />
        <circle cx="3" cy="12" r="2" />
        <circle cx="11" cy="12" r="2" />
        <circle cx="21" cy="8" r="2" />
        <circle cx="21" cy="16" r="2" />
      </svg>
    );
  return <SourceIcon decorative kind={app} size={size} monochrome={false} />;
}
export function Executor({ name }: { name: string }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <ExecutorIcon name={name} />
      <span className="truncate">{name}</span>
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
  const tone: ResultTone =
    state === 'completed'
      ? 'healthy'
      : state === 'failed' || needs
        ? 'attention'
        : state === 'waiting' || state === 'running'
          ? 'waiting'
          : 'quiet';
  return <ResultDot tone={tone}>{title}</ResultDot>;
}
const startedBy = (topic: string) =>
  ['member.sent', 'organisation.sent'].includes(topic)
    ? 'Sent by hand'
    : wording(topic.replaceAll('.', '_'))
        .replace('rganisation', 'rganization')
        .replace('Commonroom', 'Common Room');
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
    search = useSearch({ from: '/automations' }),
    phone = usePhone();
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
    // Under the key that a run link decision refreshes.
    queryKey: ['attention', session?.activeWorkspaceId, 'run', id, session?.user?.id],
    enabled: !pending,
    queryFn: async ({ signal }) =>
      unwrap(await api.GET('/v1/workflow-runs/{id}', { signal, params: { path: { id } } })),
    refetchInterval: (q) =>
      ['waiting', 'running'].includes(q.state.data?.state ?? '') ? 30000 : false,
  });
  const row = meta.data?.type === (pending ? 'pending_dispatch' : 'run') ? meta.data : undefined,
    r = q.data;
  const refresh = () => {
    void meta.refetch();
    if (!pending) void q.refetch();
  };
  const name = r?.name ?? row?.name;
  const header = (
    <PageHeader
      title={name ?? 'Run details'}
      parent={{
        label: 'Automations',
        to: '/automations',
        search: Object.fromEntries(
          Object.entries(filters).filter((entry): entry is [string, string] => !!entry[1]),
        ),
      }}
      phoneBarTitle="Run details"
      phoneActions={null}
    />
  );
  const missing = !pending && q.error instanceof ApiError && q.error.code === 'NOT_FOUND';
  if (pending ? !row : !r)
    return (
      <>
        {header}
        <div className="px-4 py-6 md:px-6">
          {(pending ? meta.isPending : q.isPending) ? (
            <p className="text-base text-muted">Checking workflow…</p>
          ) : (pending ? meta.isError : q.isError && !missing) ? (
            <LoadError what="this run" onRetry={refresh} />
          ) : (
            <p className="text-base text-muted">
              This run is unavailable or a newer report has arrived.
            </p>
          )}
        </div>
      </>
    );
  const executor = row?.executor ?? 'Workflow',
    state = r?.state ?? 'no_update';
  const received = row?.delivery === 'received' || row?.delivery === 'success';
  const receipt = r?.receipt_id ?? row?.receipt;
  // Stored addresses become links only through the checks in lib/href.
  const conversation = agentSessionHref(r?.session_url) ?? agentSessionHref(row?.session_url);
  const link = originalRunHref(r?.link) ?? webHref(r?.link);
  const url = conversation ?? link ?? (executor === 'Zapier' ? zapHistory : undefined);
  const refused = [
    !conversation && (r?.session_url || row?.session_url) ? 'Session link unavailable.' : null,
    !link && r?.link ? r.link : null,
  ].filter((text) => text !== null);
  const provider =
    row?.evidence === 'provider' || (!row && r?.updates.some((u) => u.source === 'provider'));
  const needs =
    state === 'waiting' &&
    (row?.attention?.kind === 'request' ||
      row?.reason === 'approval_required' ||
      row?.reason === 'input_required');
  // The step's own reason decides: an answer is not an approval.
  const input = needs && row?.reason === 'input_required';
  const message = pending
    ? `${executor} received the event. No progress has been reported yet.`
    : input
      ? 'The workflow needs more information before it can continue.'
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
    <a className={controlClass('accent')} href={url} target="_blank" rel="noopener noreferrer">
      {url === zapHistory
        ? 'Open Zap History'
        : conversation
          ? `Open in ${conversation.startsWith('https://chatgpt.com/') ? 'ChatGPT' : 'Claude'}`
          : row
            ? `Open in ${executor}`
            : 'Open original run'}{' '}
      ↗
    </a>
  );
  const attention = row?.attention && (
    <Link className={textLink} to="/attention" search={{ item: row.attention.id }}>
      {row.attention.kind === 'request' ? 'View request' : 'Open issue'} →
    </Link>
  );
  const setup = (
    <Link className={textLink} to="/destinations" hash="agent-subscriptions">
      {pending ? 'Review setup' : 'Edit reporting'} →
    </Link>
  );
  const action = attention ?? (pending || provider ? setup : null);
  const failed = state === 'failed';
  const guidance = pending
    ? 'Check for an existing action before trying again.'
    : input
      ? 'Check for updates after you answer.'
      : needs
        ? 'Wait for a reported decision.'
        : failed
          ? 'Check the failed step first.'
          : null;
  const notice = (pending || needs || provider || failed || attention) && (
    <div className="flex flex-col gap-2">
      <Callout
        tone={failed ? 'attention' : needs ? 'accent' : 'neutral'}
        title={
          pending
            ? `Check ${executor === 'Zapier' ? 'Zap History' : executor} before sending again`
            : input
              ? `Answer in ${executor}`
              : needs
                ? `Review in ${executor}`
                : failed
                  ? row?.reason === 'connection'
                    ? `Check the connection in ${executor}`
                    : 'Review the failure'
                  : 'Check the individual actions'
        }
        detail={
          pending
            ? 'A filter may have stopped it, or it may still run.'
            : input
              ? 'The run continues once it has the information it asked for.'
              : needs
                ? 'Opening a session does not approve a request.'
                : failed
                  ? 'Starting again could repeat work already done.'
                  : 'Turn on step reporting to follow each action.'
        }
        action={action && <span className="max-md:hidden">{action}</span>}
      />
      {guidance && <p className="text-base text-muted">{guidance}</p>}
    </div>
  );
  const facts = [
    ['Subject', row?.subject],
    ['Started by', row?.trigger && startedBy(row.trigger)],
    ['Delivery', row?.delivery && wording(row.delivery)],
    ['Evidence', pending ? 'Delivery only' : provider ? 'Provider run status' : 'Workflow reports'],
    ['Started', row && new Date(row.at).toLocaleString()],
  ] as const;
  const original = conversation && link !== conversation ? link : undefined;
  // A new address is a question, so it leads. A decided one is a setting beside the facts.
  const asking = r?.link_address?.state === 'undecided';
  return (
    <>
      {header}
      <ScrollPage>
        <article aria-label="Automation run">
          <DetailHero
            as={phone ? 'h1' : 'h2'}
            lead={
              <span className="flex size-14 items-center justify-center rounded-sheet border border-rule">
                <ExecutorIcon name={executor} size={26} />
              </span>
            }
            name={name}
            status={<RunState state={state} row={row} />}
            meta={
              phone && row
                ? [row.subject, new Date(row.at).toLocaleString()].filter(Boolean).join(' · ')
                : message
            }
            {...(external ? { end: <span className="max-md:hidden">{external}</span> } : {})}
          />
          {(q.isError || meta.isError) && (
            <LoadError what="some run details" onRetry={refresh} className="px-4 pb-4 md:px-6" />
          )}
          {r?.executions && r.executions.length > 1 && (
            <nav aria-label="Executions" className="flex flex-wrap gap-2 px-4 pb-4 md:px-6">
              {r.executions.map((e) => (
                <Link
                  key={e.id}
                  aria-current={e.id === id ? 'page' : undefined}
                  className={cx(controlClass(), e.id === id && 'bg-wash font-semibold')}
                  to="/automations"
                  search={{ ...search, run: e.id }}
                >
                  {e.latest ? 'Latest · ' : ''}
                  {new Date(e.at).toLocaleString()} · {wording(e.state)}
                </Link>
              ))}
            </nav>
          )}
          <div className="grid items-start gap-8 px-4 pt-2 pb-8 md:px-6 xl:grid-cols-[minmax(0,1fr)_340px]">
            <section className="flex min-w-0 flex-col gap-5">
              {r && asking && <RunLink run={r} />}
              {notice}
              <SectionHeading
                title="What happened"
                count={`${Intl.DateTimeFormat().resolvedOptions().timeZone} time`}
                action={<Control onClick={refresh}>Check for updates</Control>}
              />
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
                          (s.reason ? ` · ${wording(s.reason)}` : '')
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
                    (p) =>
                      !provider && !r.updates.some((u) => u.steps.some((s) => s.key === p.key)),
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
              {!!r?.actions?.length && (
                <>
                  <SectionHeading title="Member actions" />
                  <ul className="flex flex-col gap-2 text-base">
                    {r.actions.map((a) => (
                      <li key={a.id}>
                        {wording(a.kind)} · {wording(a.state)} · {wording(a.evidence)}{' '}
                        <span className="text-muted">
                          · {new Date(a.at).toLocaleString()} {a.receipts.map(wording).join(' · ')}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {r.more_actions && (
                    <p className="text-fine text-muted">Showing the latest 20 actions.</p>
                  )}
                </>
              )}
            </section>
            <aside>
              <Card
                heading={
                  <SectionHeading level="card" as="h2" title={<Executor name={executor} />} />
                }
                {...(receipt || original
                  ? {
                      footer: (
                        <>
                          {receipt && (
                            <Link className={textLink} to="/outbox" search={{ delivery: receipt }}>
                              View Outbox receipt →
                            </Link>
                          )}
                          {original && (
                            <a
                              className={textLink}
                              href={original}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              Open original run ↗
                            </a>
                          )}
                        </>
                      ),
                    }
                  : {})}
              >
                {facts.map(([label, value]) => (
                  <PropertyRow key={label} label={label}>
                    {value}
                  </PropertyRow>
                ))}
                {r?.link_address && !asking && (
                  <div className="pt-2">
                    <RunLink run={r} manage showLink={false} />
                  </div>
                )}
                {refused.map((text) => (
                  <p key={text} className="pt-2 text-base break-all text-muted">
                    {text}
                  </p>
                ))}
              </Card>
            </aside>
          </div>
        </article>
      </ScrollPage>
      {(external || action) && (
        <MobileActionBar>
          {external}
          {action}
        </MobileActionBar>
      )}
    </>
  );
}
/** One report in the run's timeline. The mark says how it went; the words stay ink. */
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
    <li className="group/step relative flex gap-3 pb-5 last:pb-0">
      <span
        aria-hidden="true"
        className="absolute top-6 bottom-0 left-[11px] w-px bg-rule group-last/step:hidden"
      />
      <span
        aria-hidden="true"
        className={cx(
          'flex size-6 shrink-0 items-center justify-center rounded-full bg-wash',
          status === 'completed'
            ? 'text-healthy'
            : status === 'failed' || status === 'waiting'
              ? 'text-ink'
              : 'text-muted',
        )}
      >
        {status === 'completed' ? (
          <TickIcon />
        ) : status === 'failed' ? (
          <CrossIcon />
        ) : status === 'waiting' ? (
          'Ⅱ'
        ) : (
          '–'
        )}
      </span>
      <div className="flex min-w-0 grow flex-col gap-0.5 pt-0.5">
        <b className="text-row font-medium text-ink">{title}</b>
        <p className="text-fine text-muted">{note}</p>
      </div>
      <time
        className="shrink-0 pt-0.5 text-fine tabular-nums text-muted"
        dateTime={at ?? undefined}
        title={at ? new Date(at).toLocaleString() : undefined}
      >
        {at ? clock(at) : '—'}
      </time>
    </li>
  );
}
