import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { PageHeader } from '../ui/Shell.js';
import './outcomes.css';

import { Builder, Chooser } from './OutcomeBuilder.js';
import {
  audience,
  type Counts,
  duration,
  goal,
  goals,
  headline,
  label,
  measured,
  type Options,
  type Plan,
  rate,
  startText,
  success,
  type Template,
  words,
} from './outcome-model.js';

function Compare({ now, previous }: { now?: Counts | undefined; previous?: Counts | undefined }) {
  const score = rate(now),
    last = rate(previous);
  return (
    <div className="oc-comparison">
      <div className="oc-line">
        <strong>{score === null ? 'Waiting for results' : `${score}%`}</strong>
        {last !== null && score !== null && (
          <span>
            {score > last ? '+' : ''}
            {score - last} percentage points
          </span>
        )}
      </div>
      {[now, previous].map((row, i) => (
        <div className="oc-bar" key={i ? 'previous' : 'current'}>
          <span>{i ? 'Previous' : 'This period'}</span>
          <div>
            <div style={{ width: `${rate(row) ?? 0}%` }} />
          </div>
          <b>{rate(row) === null ? '—' : `${rate(row)}%`}</b>
          <span>
            {row?.met ?? 0} of {(row?.met ?? 0) + (row?.missed ?? 0)}
          </span>
        </div>
      ))}
    </div>
  );
}

export function Outcomes() {
  const session = useSession().data;
  const owner = activeWorkspace(session)?.role === 'owner';
  const search = useSearch({ from: '/outcomes' });
  const navigate = useNavigate();
  const [days, period] = useState(60),
    [filter, setFilter] = useState('active'),
    [groupId, group] = useState(''),
    [target, setTarget] = useState('');
  const [editing, edit] = useState<'choose' | Template>();
  const query = useQuery({
    queryKey: ['outcomes', session?.activeWorkspaceId, days],
    queryFn: async () => unwrap(await api.GET('/v1/outcomes', { params: { query: { days } } })),
  });
  const o = query.data;
  const selected = o?.plans.find((p) => p.id === search.plan);
  const plans =
    o?.plans.filter(
      (p) =>
        (!filter || p.state === filter) &&
        (!target || p.definition.goal === target) &&
        (!groupId || p.definition.audience.some((a) => a.id === groupId && !a.exclude)),
    ) ?? [];
  const go = (id?: string) => {
    edit(undefined);
    void navigate({ to: '/outcomes', search: { ...search, ...(id ? { plan: id } : {}) } });
  };
  if (editing && editing !== 'choose' && o && owner)
    return (
      <Builder
        key={`${session?.activeWorkspaceId}-${editing}-${selected?.id ?? 'new'}`}
        options={o}
        plan={selected}
        template={editing}
        cancel={() => edit(undefined)}
        back={() => edit('choose')}
        done={async (id) => {
          await query.refetch();
          go(id);
        }}
      />
    );
  const pickPeriod = (
    <select aria-label="Reporting period" value={days} onChange={(e) => period(+e.target.value)}>
      {[7, 30, 60, 90, 180, 365, 730].map((n) => (
        <option key={n} value={n}>
          Last {n} days
        </option>
      ))}
    </select>
  );
  return (
    <>
      <PageHeader
        title={editing ? 'Track an outcome' : (selected?.name ?? 'Outcomes')}
        summary={
          editing
            ? ''
            : selected && o
              ? `${startText(selected.definition, o)} → ${success(selected.definition, o)}`
              : 'Follow what happens in your community'
        }
        actions={
          editing ? (
            <button type="button" className="oc-outline" onClick={() => edit(undefined)}>
              Cancel
            </button>
          ) : owner ? (
            <button
              type="button"
              className={selected ? 'oc-outline' : 'oc-primary'}
              onClick={() => edit(selected ? 'edit' : 'choose')}
            >
              {selected ? 'Edit tracking' : '+ Track an outcome'}
            </button>
          ) : null
        }
      />
      <div className="oc oc-dash" key={editing ?? selected?.id ?? 'overview'}>
        <div className="oc-inner">
          {query.error && <p role="alert">{query.error.message}</p>}
          {!o && !query.error && <p>Loading outcomes…</p>}
          {o &&
            (editing === 'choose' ? (
              <Chooser choose={edit} cancel={() => edit(undefined)} />
            ) : (
              <>
                {search.member && (
                  <div className="oc-note">
                    Select a report to see this member’s entries. Totals cover everyone.{' '}
                    <Link to="/outcomes">Clear member</Link>
                  </div>
                )}
                {selected ? (
                  <Results
                    period={pickPeriod}
                    key={[
                      session?.activeWorkspaceId,
                      selected.id,
                      days,
                      selected.revision,
                      search.member,
                    ].join(':')}
                    p={selected}
                    options={o}
                    days={days}
                  />
                ) : (
                  <>
                    {search.plan && <p role="alert">This outcome is unavailable.</p>}
                    <div className="oc-line oc-toolbar">
                      <div className="oc-tabs">
                        {['active', 'paused', 'draft', 'archived']
                          .filter(
                            (state) =>
                              state === 'active' ||
                              filter === state ||
                              o.plans.some((v) => v.state === state),
                          )
                          .map((state) => (
                            <button
                              type="button"
                              key={state}
                              aria-pressed={state === filter}
                              onClick={() => setFilter(state)}
                            >
                              {state === 'active' ? 'Tracking' : state}{' '}
                              {o.plans.filter((p) => p.state === state).length}
                            </button>
                          ))}
                      </div>
                      {pickPeriod}
                      <select
                        aria-label="Audience"
                        value={groupId}
                        onChange={(e) => group(e.target.value)}
                      >
                        <option value="">Audience</option>
                        {[...o.segments, ...o.tags].map((v) => (
                          <option key={v.id} value={v.id}>
                            {v.name}
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label="Goal"
                        value={target}
                        onChange={(e) => setTarget(e.target.value)}
                      >
                        <option value="">Goal</option>
                        {Object.entries(goals).map(([v, l]) => (
                          <option key={v} value={v}>
                            {l}
                          </option>
                        ))}
                      </select>
                    </div>
                    {!plans.length && (
                      <div className="oc-hero">
                        <div>
                          <h2>
                            {o.plans.length
                              ? 'No matching outcomes'
                              : 'What changes after a welcome?'}
                          </h2>
                          <p>
                            {o.plans.length
                              ? 'Try another status or filter.'
                              : 'Track whether people contribute again, join a segment or get a reply. Tracking starts with new events.'}
                          </p>
                        </div>
                        {owner && !o.plans.length && (
                          <button type="button" onClick={() => edit('choose')}>
                            Choose a starting point →
                          </button>
                        )}
                      </div>
                    )}
                    {plans.map((p, i) => {
                      const now = o.summary.find((s) => s.plan === p.id && s.current),
                        prev = o.summary.find((s) => s.plan === p.id && !s.current);
                      const current = rate(now),
                        last = rate(prev);
                      const link = (
                        <Link to="/outcomes" search={{ ...search, plan: p.id }}>
                          {i === 0 ? 'Explore results →' : 'View →'}
                        </Link>
                      );
                      if (!i)
                        return (
                          <div className="oc-hero" key={p.id}>
                            <div>
                              <h2>{p.name}</h2>
                              <p>
                                {headline(p.definition, o, now)} within{' '}
                                {duration(p.definition.hours)} from{' '}
                                {startText(p.definition, o).toLowerCase()}.
                              </p>
                              <div className="oc-line">
                                {link}
                                <small>
                                  {now?.pending ?? 0} pending · {now?.incomplete ?? 0} incomplete
                                </small>
                              </div>
                            </div>
                            <Compare now={now} previous={prev} />
                          </div>
                        );
                      return (
                        <div key={p.id}>
                          {i === 1 && (
                            <>
                              <div className="oc-between">
                                <h2>Other outcomes</h2>
                                <small>Compared with the previous {days} days</small>
                              </div>
                              <div className="oc-grid oc-th">
                                <span>Goal</span>
                                <span>Starting audience</span>
                                <span>Measured</span>
                                <span>Success rate</span>
                                <span>Change</span>
                              </div>
                            </>
                          )}
                          <div className="oc-grid">
                            <div>
                              <b>{p.name}</b>
                              <small>{goal(p.definition, o)}</small>
                            </div>
                            <span>{audience(p.definition, o)}</span>
                            <span>
                              {now?.met ?? 0} of {measured(now)}
                            </span>
                            <b>{current === null ? '—' : `${current}%`}</b>
                            <span
                              className={
                                current !== null && last !== null && current > last ? 'oc-good' : ''
                              }
                            >
                              {current === null || last === null
                                ? '—'
                                : (current > last ? '↑ ' : current < last ? '↓ ' : '') +
                                  Math.abs(current - last) +
                                  ' points'}
                            </span>
                            {link}
                          </div>
                        </div>
                      );
                    })}
                    {owner && (
                      <div className="oc-note">
                        <div>
                          <b>Analyse results in your own tools</b>
                          <p>Send changes to a webhook, even without tracking a goal.</p>
                        </div>
                        <Link to="/destinations/webhooks">Set up a webhook →</Link>
                      </div>
                    )}
                  </>
                )}
              </>
            ))}
        </div>
      </div>
    </>
  );
}

type Report = Json200<'get_outcome_report'>;
type Entry = Report['entries'][number];
const date = (s: string) =>
  new Date(s).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
const time = (s: string) => new Date(s).toLocaleString();
function resultLabel(e: Entry, follow: boolean) {
  if (e.state !== 'met')
    return e.state === 'missed'
      ? 'Missed deadline'
      : words(e.state).replace(/^./, (v) => v.toUpperCase());
  if (!follow) return 'Met';
  return e.timing === 'before'
    ? 'Met before report'
    : e.timing === 'after'
      ? 'Met after report'
      : e.timing === 'same'
        ? 'Met at report time'
        : 'Met · no report';
}
function Results({
  p,
  days,
  options: o,
  period,
}: {
  p: Plan;
  days: number;
  options: Options;
  period: ReactNode;
}) {
  const [revision, setRevision] = useState(p.revision);
  const [filter, setFilter] = useState<
    'met' | 'pending' | 'missed' | 'incomplete' | 'excluded' | 'measured'
  >();
  const [timing, select] = useState<'before' | 'after' | 'unreported' | 'reported' | 'same'>();
  const [cursor, page] = useState<string>();
  const [rules, view] = useState(false),
    [details, show] = useState(false),
    [open, toggle] = useState<string>();
  const { member } = useSearch({ from: '/outcomes' });
  const workspace = useSession().data?.activeWorkspaceId;
  const query = {
    days,
    revision,
    ...(member ? { member } : {}),
    ...(filter === 'measured' ? { measured: 'yes' as const } : filter ? { state: filter } : {}),
    ...(timing ? { timing } : {}),
  };
  const fetchPage = async (cursor: string | undefined, signal: AbortSignal, limit = 40) =>
    unwrap(
      await api.GET('/v1/outcomes/{id}', {
        signal,
        params: { path: { id: p.id }, query: { ...query, ...(cursor ? { cursor } : {}), limit } },
      }),
    );
  const r = useQuery({
    queryKey: ['outcome', workspace, p.id, query, cursor],
    queryFn: ({ signal }) => fetchPage(cursor, signal),
  });
  const progress = useRef<AbortController | null>(null);
  const [exporting, busy] = useState(false),
    [error, fail] = useState(false);
  useEffect(() => () => progress.current?.abort(), []);
  async function download() {
    const ctrl = new AbortController();
    progress.current = ctrl;
    busy(true);
    fail(false);
    try {
      const parts = ['Member,Start,Deadline,Action,Reported,Observed,Result,Timing,Reason\r\n'];
      let next: string | undefined;
      do {
        const result = await fetchPage(next, ctrl.signal, 100);
        for (const e of result.entries)
          parts.push(
            `${[
              e.name || e.member,
              e.start,
              e.deadline,
              e.action,
              e.actionAt,
              e.observed,
              e.state,
              e.timing,
              e.reason,
            ]
              .map((v) => `"${(v ?? '').replace(/^(\s*[=+@-])/, "'$1").replaceAll('"', '""')}"`)
              .join(',')}\r\n`,
          );
        next = result.next ?? undefined;
      } while (next && !ctrl.signal.aborted);
      if (ctrl.signal.aborted) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob(parts, { type: 'text/csv;charset=utf-8' }));
      a.download = 'outcome-results.csv';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch {
      if (!ctrl.signal.aborted) fail(true);
    } finally {
      busy(false);
    }
  }
  const result = r.data,
    d = result?.definition ?? p.definition,
    c = result?.counts;
  const follow = !!d.follow || d.start === 'question',
    action = d.start === 'question' ? 'Alert' : d.action[0]?.toUpperCase() + d.action.slice(1);
  const reset = () => {
    page(undefined);
    toggle(undefined);
  };
  return (
    <>
      <div className="oc-between oc-top">
        <Link to="/outcomes" search={member ? { member } : {}}>
          ← All outcomes
        </Link>
        <div className="oc-fields">
          {p.revision > 1 && (
            <select
              aria-label="Version"
              value={revision}
              onChange={(e) => {
                reset();
                select(undefined);
                setFilter(undefined);
                setRevision(+e.target.value);
              }}
            >
              {(result?.revisions ?? [revision]).map((v) => (
                <option key={v} value={v}>
                  Version {v}
                </option>
              ))}
            </select>
          )}
          {period}
          <button type="button" aria-expanded={rules} onClick={() => view(!rules)}>
            View rules
          </button>
          <button
            type="button"
            disabled={!result}
            onClick={() => (exporting ? progress.current?.abort() : void download())}
          >
            {exporting ? 'Cancel export' : 'Export CSV'}
          </button>
        </div>
      </div>
      {error && <p role="alert">Couldn’t export results. Please try again.</p>}
      {r.error && <p role="alert">{r.error.message}</p>}
      {r.isPending && <p>Loading results…</p>}
      {result && c && (
        <>
          {rules && (
            <div className="oc-estimate">
              <b>
                {startText(d, o)} → {success(d, o)} within {duration(d.hours)}
              </b>
              <p>
                {audience(d, o)} at the start. One entry per{' '}
                {d.start === 'question' ? 'question' : d.once ? 'member' : 'event'}.{' '}
                {d.goal === 'segment' &&
                  (d.manual ? 'Manual additions count.' : 'Manual additions do not count.')}{' '}
                Version {revision}.
              </p>
            </div>
          )}
          <div className="oc-hero">
            <div>
              <h2>{headline(d, o, c)}</h2>
              <p className="oc-sub">
                {goal(d, o)} from {startText(d, o).toLowerCase()}. {audience(d, o)} at the start.
              </p>
              <div className="oc-line">
                <button
                  type="button"
                  className="oc-link"
                  onClick={() => {
                    reset();
                    select(undefined);
                    setFilter(undefined);
                    document.getElementById('oc-people')?.scrollIntoView?.();
                  }}
                >
                  See who qualified →
                </button>
                <small>
                  {measured(c) + c.pending + c.incomplete} eligible · {c.pending} pending ·{' '}
                  {c.incomplete} incomplete
                </small>
              </div>
            </div>
            <div className="oc-result-bars">
              <Compare now={c} previous={result.previous} />
              <small>Only entries with a full {duration(d.hours)} of data count.</small>
            </div>
          </div>
          {follow && (
            <div className="oc-note">
              <div>
                <b>{d.follow ? label(o.workflows, d.follow) : 'Alert delivery'}</b>
                <p>
                  {c.acted} actions reported by the deadline. {c.afterReport} met the goal after a
                  report, {c.beforeReport} before it and {c.withoutReport} without a report.
                  {c.sameTime > 0 && ` ${c.sameTime} at the same time.`}
                </p>
              </div>
              <button
                className="oc-link"
                type="button"
                aria-expanded={details}
                onClick={() => show(!details)}
              >
                {action} breakdown →
              </button>
            </div>
          )}
          {follow && details && (
            <div className="oc-line">
              Among {c.met} successes{' '}
              {(
                [
                  ['after', 'After', c.afterReport],
                  ['before', 'Before', c.beforeReport],
                  ['same', 'At report', c.sameTime],
                  ['unreported', 'No report', c.withoutReport],
                ] as const
              ).map(([v, l, n]) => (
                <button
                  type="button"
                  key={v}
                  onClick={() => {
                    reset();
                    setFilter('met');
                    select(v);
                  }}
                >
                  {l} · {n}
                </button>
              ))}
            </div>
          )}
          <div className="oc-line" id="oc-people">
            <h2>People</h2>
            <div className="oc-tabs">
              {([undefined, 'measured', 'pending', 'incomplete'] as const).map((k) => (
                <button
                  type="button"
                  key={k ?? 'all'}
                  aria-pressed={filter === k}
                  onClick={() => {
                    reset();
                    setFilter(k);
                  }}
                >
                  {k
                    ? `${k} ${k === 'measured' ? measured(c) : c[k]}`
                    : `All ${measured(c) + c.pending + c.incomplete + c.excluded}`}
                </button>
              ))}
            </div>
            {follow && (
              <select
                aria-label="Action timing"
                value={timing ?? ''}
                onChange={(e) => {
                  reset();
                  select((e.target.value || undefined) as typeof timing);
                }}
              >
                <option value="">{action}</option>
                <option value="after">Met after report</option>
                <option value="before">Met before report</option>
                <option value="same">Same time</option>
                <option value="unreported">No report</option>
                <option value="reported">Reported, goal not observed</option>
              </select>
            )}
            <select
              aria-label="Result"
              value={filter ?? ''}
              onChange={(e) => {
                reset();
                setFilter((e.target.value || undefined) as typeof filter);
              }}
            >
              <option value="">Result</option>
              {(['measured', 'met', 'missed', 'pending', 'incomplete', 'excluded'] as const).map(
                (k) => (
                  <option key={k} value={k}>
                    {k} ({k === 'measured' ? measured(c) : c[k]})
                  </option>
                ),
              )}
            </select>
          </div>
          <div className="oc-grid oc-th">
            <span>Member</span>
            <span>{startText(d, o)}</span>
            <span>{follow ? action : 'Deadline'}</span>
            <span>{success(d, o)}</span>
            <span>Result</span>
          </div>
          {!result.entries.length && <p>No entries in this selection.</p>}
          {result.entries.map((e) => (
            <div key={e.id}>
              <div className="oc-grid">
                <Link to="/members/$id" params={{ id: e.member }}>
                  {e.name || `Member ${e.member.slice(0, 8)}`}
                </Link>
                <span>{date(e.start)}</span>
                <span>
                  {follow
                    ? e.action
                      ? `Reported ${words(e.action)}`
                      : 'No report'
                    : date(e.deadline)}
                </span>
                <span>
                  {e.observed
                    ? date(e.observed) +
                      ' · Day ' +
                      (Math.floor((Date.parse(e.observed) - Date.parse(e.start)) / 86400000) + 1)
                    : '—'}
                </span>
                <b className={e.state === 'met' ? 'oc-good' : ''}>{resultLabel(e, follow)}</b>
                <button
                  className="oc-link"
                  type="button"
                  aria-expanded={open === e.id}
                  onClick={() => toggle(open === e.id ? undefined : e.id)}
                >
                  View →
                </button>
              </div>
              {open === e.id && (
                <div className="oc-estimate">
                  Started {time(e.start)} · Due {time(e.deadline)}
                  {e.actionAt && ` · Reported ${time(e.actionAt)}`}
                  {e.observed && ` · Observed ${time(e.observed)}`}
                  {e.reason && <p>{e.reason}</p>}
                </div>
              )}
            </div>
          ))}
          <div className="oc-between">
            <small>
              These results show the order of events. Timing alone cannot establish cause.
            </small>
            {cursor && (
              <button type="button" onClick={() => page(undefined)}>
                First page
              </button>
            )}
            {result.next && (
              <button
                type="button"
                className="oc-link"
                onClick={() => page(result.next ?? undefined)}
              >
                Next →
              </button>
            )}
          </div>
        </>
      )}
    </>
  );
}
