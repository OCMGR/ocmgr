import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { Fragment, type ReactNode, useEffect, useRef, useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { Callout } from '../ui/Callout.js';
import { Card } from '../ui/Card.js';
import { DetailHero } from '../ui/DetailHero.js';
import { Select } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { LoadError } from '../ui/LoadError.js';
import { Segmented } from '../ui/LogTable.js';
import { Control, cx } from '../ui/primitives.js';
import { SectionHeading } from '../ui/SectionHeading.js';
import { PageHeader, ScrollPage, usePhone } from '../ui/Shell.js';
import type { DotTone } from '../ui/StatusDot.js';
import { ResultDot } from '../ui/StatusDot.js';
import { StatusWord } from '../ui/StatusWord.js';
import {
  CellAnchor,
  Table,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  Td,
  Th,
} from '../ui/Table.js';
import { Toolbar } from '../ui/Toolbar.js';
import { useRowLinks } from '../ui/useRowLinks.js';
import { Builder, Chooser, textLink } from './OutcomeBuilder.js';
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
  sentence,
  startPoint,
  startText,
  success,
  type Template,
  words,
} from './outcome-model.js';

const capital = (s: string) => s.replace(/^./, (v) => v.toUpperCase());
/** The change in a success rate, in points, with the one word style every delta uses. */
function Change({ now, last, unit }: { now: number | null; last: number | null; unit: string }) {
  if (now === null || last === null) return <span className="text-muted">—</span>;
  const points = Math.abs(now - last);
  return points ? (
    <StatusWord
      family="delta"
      state={now > last ? 'up' : 'down'}
      value={`${points} ${points === 1 ? unit : `${unit}s`}`}
    />
  ) : (
    <StatusWord family="delta" state="flat" />
  );
}
function Compare({
  now,
  previous,
  note,
}: {
  now?: Counts | undefined;
  previous?: Counts | undefined;
  note?: string;
}) {
  const score = rate(now);
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex items-baseline gap-3">
        <strong className="text-hero font-semibold tabular-nums text-ink">
          {score === null ? 'Waiting for results' : `${score}%`}
        </strong>
        {score !== null && rate(previous) !== null && (
          <Change now={score} last={rate(previous)} unit="percentage point" />
        )}
      </div>
      {[now, previous].map((row, i) => (
        <div
          key={i ? 'previous' : 'current'}
          className="grid grid-cols-[72px_minmax(0,1fr)_40px_72px] items-center gap-2.5 text-fine tabular-nums text-muted"
        >
          <span>{i ? 'Previous' : 'This period'}</span>
          <span aria-hidden="true" className="h-3 overflow-hidden rounded-[3px] bg-wash">
            <span
              className={cx('block h-full', i ? 'bg-accent-tint' : 'bg-accent')}
              style={{ width: `${rate(row) ?? 0}%` }}
            />
          </span>
          <span className="text-right font-semibold text-ink">
            {rate(row) === null ? '—' : `${rate(row)}%`}
          </span>
          <span className="text-right">
            {row?.met ?? 0} of {measured(row)}
          </span>
        </div>
      ))}
      {note && <p className="text-fine text-muted">{note}</p>}
    </div>
  );
}
/** The answer on the left, the two periods on the right. */
function Summary({ children, compare }: { children: ReactNode; compare: ReactNode }) {
  return (
    <section className="grid items-center gap-x-12 gap-y-6 px-4 py-6 md:px-6 md:py-8 xl:grid-cols-2">
      <div className="flex min-w-0 flex-col gap-2.5">{children}</div>
      {compare}
    </section>
  );
}

export function Outcomes() {
  const session = useSession().data;
  const owner = activeWorkspace(session)?.role === 'owner';
  const search = useSearch({ from: '/outcomes' });
  const navigate = useNavigate();
  const phone = usePhone();
  const rowLinks = useRowLinks();
  const [days, period] = useState(60),
    [filter, setFilter] = useState<Plan['state']>('active'),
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
        p.state === filter &&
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
    <Select
      label="Reporting period"
      className="w-[130px]"
      value={days}
      onChange={(e) => period(+e.target.value)}
    >
      {[7, 30, 60, 90, 180, 365, 730].map((n) => (
        <option key={n} value={n}>
          Last {n} days
        </option>
      ))}
    </Select>
  );
  const member = search.member ? { member: search.member } : {};
  const results = !editing && selected;
  const [lead, ...others] = plans;
  const counted = (id: string, current: boolean) =>
    o?.summary.find((s) => s.plan === id && s.current === current);
  const states = (['active', 'paused', 'draft', 'archived'] as const).filter(
    (state) =>
      state === 'active' || filter === state || o?.plans.some((plan) => plan.state === state),
  );
  return (
    <>
      <PageHeader
        title={editing ? 'Track an outcome' : (selected?.name ?? 'Outcomes')}
        {...(results ? { parent: { label: 'Outcomes', to: '/outcomes', search: member } } : {})}
        {...(editing || selected ? {} : { summary: 'Follow what happens in your community' })}
        actions={
          editing ? (
            <Control onClick={() => edit(undefined)}>Cancel</Control>
          ) : owner ? (
            <Control
              variant={selected ? 'outline' : 'accent'}
              onClick={() => edit(selected ? 'edit' : 'choose')}
            >
              {selected ? 'Edit tracking' : 'Track an outcome'}
            </Control>
          ) : null
        }
      />
      <ScrollPage key={editing ?? selected?.id ?? 'overview'}>
        {query.error && !o && (
          <LoadError what="outcomes" layout="block" onRetry={() => void query.refetch()} />
        )}
        {query.error && o && (
          <LoadError
            what="the latest outcomes"
            className="px-4 pt-4 md:px-6"
            onRetry={() => void query.refetch()}
          />
        )}
        {query.isPending && (
          <p className="px-4 py-6 text-base text-muted md:px-6">Loading outcomes…</p>
        )}
        {search.member && o && !editing && (
          <Callout
            className="mx-4 mt-4 md:mx-6"
            title={
              selected
                ? 'The list below shows one member’s entries'
                : 'Select an outcome to see this member’s entries'
            }
            detail="Totals cover everyone."
            action={
              <Link
                className={textLink}
                to="/outcomes"
                search={selected ? { plan: selected.id } : {}}
              >
                Clear member
              </Link>
            }
          />
        )}
        {o && editing === 'choose' ? (
          <Chooser choose={edit} />
        ) : o && selected ? (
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
          o && (
            <>
              {search.plan && (
                <ErrorLine className="px-4 pt-4 md:px-6">This outcome is unavailable.</ErrorLine>
              )}
              <Toolbar label="Outcome filters">
                <Segmented
                  label="Tracking state"
                  value={filter}
                  onChange={setFilter}
                  options={states.map((state) => ({
                    value: state,
                    label: `${state === 'active' ? 'Tracking' : capital(state)} ${
                      o.plans.filter((p) => p.state === state).length
                    }`,
                  }))}
                />
                {pickPeriod}
                <Select
                  label="Audience"
                  className="w-[150px]"
                  value={groupId}
                  onChange={(e) => group(e.target.value)}
                >
                  <option value="">All audiences</option>
                  {[...o.segments, ...o.tags].map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name}
                    </option>
                  ))}
                </Select>
                <Select
                  label="Goal"
                  className="w-[180px]"
                  value={target}
                  onChange={(e) => setTarget(e.target.value)}
                >
                  <option value="">All goals</option>
                  {Object.entries(goals).map(([v, l]) => (
                    <option key={v} value={v}>
                      {l}
                    </option>
                  ))}
                </Select>
              </Toolbar>
              {!lead &&
                (o.plans.length ? (
                  <p className="px-4 py-6 text-base text-muted md:px-6">
                    No matching outcomes. Try another status or filter.
                  </p>
                ) : (
                  <div className="px-4 py-6 md:px-6">
                    <SectionHeading
                      title="What changes after a welcome?"
                      description="Track whether people contribute again, join a segment or get a reply. Tracking starts with new events."
                      {...(owner
                        ? {
                            action: (
                              <Control onClick={() => edit('choose')}>
                                Choose a starting point
                              </Control>
                            ),
                          }
                        : {})}
                    />
                  </div>
                ))}
              {lead && (
                <Summary
                  compare={
                    <Compare now={counted(lead.id, true)} previous={counted(lead.id, false)} />
                  }
                >
                  <h2 className="text-section font-semibold text-ink">{lead.name}</h2>
                  <p className="text-fact text-ink">
                    {sentence(lead.definition, o, counted(lead.id, true))}
                  </p>
                  <div className="flex flex-wrap items-center gap-3">
                    <Link className={textLink} to="/outcomes" search={{ ...search, plan: lead.id }}>
                      Explore results →
                    </Link>
                    <span className="text-fine text-muted">
                      {!!lead.definition.audience.length && `${audience(lead.definition, o)} · `}
                      {counted(lead.id, true)?.pending ?? 0} pending ·{' '}
                      {counted(lead.id, true)?.incomplete ?? 0} incomplete
                    </span>
                  </div>
                </Summary>
              )}
              {!!others.length && (
                <>
                  <SectionHeading
                    className="px-4 pb-3 md:px-6"
                    title="Other outcomes"
                    count={others.length}
                    {...(phone
                      ? {}
                      : {
                          action: (
                            <span className="text-fine text-muted">
                              Compared with the previous {days} days
                            </span>
                          ),
                        })}
                  />
                  <Table label="Other outcomes" ref={rowLinks} className={phoneGutter}>
                    <TableHead>
                      <Th>Outcome</Th>
                      {!phone && (
                        <>
                          <Th width="w-[24%]">Starting audience</Th>
                          <Th width="w-[120px]" align="right">
                            Measured
                          </Th>
                        </>
                      )}
                      <Th width="w-[120px]" align="right">
                        Success rate
                      </Th>
                      {!phone && (
                        <Th width="w-[150px]" align="right">
                          Change
                        </Th>
                      )}
                    </TableHead>
                    <TableBody>
                      {others.map((p) => {
                        const now = counted(p.id, true),
                          current = rate(now),
                          last = rate(counted(p.id, false));
                        const who = audience(p.definition, o);
                        return (
                          <TableRow key={p.id} className="cursor-pointer">
                            <Td kind="anchor" className="max-md:py-2.5">
                              <CellAnchor
                                secondary={
                                  phone ? (
                                    <>
                                      <span className="block truncate">
                                        {goal(p.definition, o)}
                                      </span>
                                      <span className="block truncate">{who}</span>
                                    </>
                                  ) : (
                                    goal(p.definition, o)
                                  )
                                }
                              >
                                <Link
                                  data-row-link
                                  to="/outcomes"
                                  search={{ ...search, plan: p.id }}
                                >
                                  {p.name}
                                </Link>
                              </CellAnchor>
                            </Td>
                            {!phone && (
                              <>
                                <Td title={who}>{who}</Td>
                                <Td align="right" className="tabular-nums">
                                  {now?.met ?? 0} of {measured(now)}
                                </Td>
                              </>
                            )}
                            <Td kind="figure" align="right">
                              {current === null ? '—' : `${current}%`}
                              {phone && (
                                <span className="block text-fine font-normal text-muted">
                                  {now?.met ?? 0} of {measured(now)}
                                  <span className="block">
                                    <Change now={current} last={last} unit="point" />
                                  </span>
                                </span>
                              )}
                            </Td>
                            {!phone && (
                              <Td align="right">
                                <Change now={current} last={last} unit="point" />
                              </Td>
                            )}
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </>
              )}
              {owner && (
                <Callout
                  className="mx-4 my-6 md:mx-6"
                  title="Analyse results in your own tools"
                  detail="Send changes to a webhook, even without tracking a goal."
                  action={
                    <Link className={textLink} to="/destinations/webhooks">
                      Set up a webhook →
                    </Link>
                  }
                />
              )}
            </>
          )
        )}
      </ScrollPage>
    </>
  );
}

const phoneGutter = 'max-md:[&_tr>:first-child]:pl-4 max-md:[&_tr>:last-child]:pr-4';

type Report = Json200<'get_outcome_report'>;
type Entry = Report['entries'][number];
const date = (s: string) =>
  new Date(s).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
const time = (s: string) => new Date(s).toLocaleString();
/** Entries with a window this short need times: every date would read the same. */
const shortWindow = 72;
const moment = (s: string) =>
  new Date(s).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
/** How long after the start something happened. */
export function elapsed(start: string, end: string, hours: number) {
  const minutes = Math.floor((Date.parse(end) - Date.parse(start)) / 60000);
  return hours > shortWindow
    ? `Day ${Math.floor(minutes / 1440) + 1}`
    : minutes < 60
      ? `${minutes} min`
      : `${Math.floor(minutes / 60)} h`;
}
function resultLabel(e: Entry, follow: boolean) {
  if (e.state !== 'met') return e.state === 'missed' ? 'Missed deadline' : capital(words(e.state));
  if (!follow) return 'Met';
  return e.timing === 'before'
    ? 'Met before report'
    : e.timing === 'after'
      ? 'Met after report'
      : e.timing === 'same'
        ? 'Met at report time'
        : 'Met · no report';
}
// Incomplete and excluded entries fall back to quiet.
const tones: Record<string, DotTone> = {
  met: 'healthy',
  missed: 'attention',
  pending: 'waiting',
};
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
  const phone = usePhone();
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
    action = d.start === 'question' ? 'Alert' : capital(d.action);
  const reset = () => {
    page(undefined);
    toggle(undefined);
  };
  const choose = (state: typeof filter, when?: typeof timing) => {
    reset();
    setFilter(state);
    select(when);
  };
  const every = c ? measured(c) + c.pending + c.incomplete : 0;
  const startTitle = startText(d, o),
    successTitle = success(d, o);
  const when = d.hours > shortWindow ? date : moment;
  const columns = phone ? 2 : 6;
  return (
    <>
      <DetailHero as={phone ? 'h1' : 'h2'} name={p.name} meta={`${startTitle} → ${successTitle}`} />
      <Toolbar
        label="Report options"
        end={
          <>
            <Control aria-expanded={rules} onClick={() => view(!rules)}>
              View rules
            </Control>
            <Control
              disabled={!result}
              onClick={() => (exporting ? progress.current?.abort() : void download())}
            >
              {exporting ? 'Cancel export' : 'Export CSV'}
            </Control>
          </>
        }
      >
        {period}
        {p.revision > 1 && (
          <Select
            label="Version"
            className="w-[110px]"
            value={revision}
            onChange={(e) => {
              choose(undefined);
              setRevision(+e.target.value);
            }}
          >
            {(result?.revisions ?? [revision]).map((v) => (
              <option key={v} value={v}>
                Version {v}
              </option>
            ))}
          </Select>
        )}
      </Toolbar>
      {error && (
        <ErrorLine className="px-4 pt-4 md:px-6">
          Couldn’t export results. Please try again.
        </ErrorLine>
      )}
      {r.isError && <LoadError what="results" layout="block" onRetry={() => void r.refetch()} />}
      {r.isPending && <p className="px-4 py-6 text-base text-muted md:px-6">Loading results…</p>}
      {result && c && (
        <>
          {rules && (
            <Card
              className="mx-4 mt-4 md:mx-6"
              heading={
                <SectionHeading
                  level="card"
                  as="h2"
                  title={`${startTitle} → ${successTitle} within ${duration(d.hours)}`}
                />
              }
            >
              <p className="text-base text-muted">
                {audience(d, o)} at the start. One entry per{' '}
                {d.start === 'question' ? 'question' : d.once ? 'member' : 'event'}.{' '}
                {d.goal === 'segment' &&
                  (d.manual ? 'Manual additions count.' : 'Manual additions do not count.')}{' '}
                Version {revision}.
              </p>
            </Card>
          )}
          <Summary
            compare={
              <Compare
                now={c}
                previous={result.previous}
                note={`Only entries with a full ${duration(d.hours)} of data count.`}
              />
            }
          >
            <h2 className="text-fact font-semibold text-ink">{headline(d, o, c)}</h2>
            <p className="text-row text-muted">
              {goal(d, o)} of {startPoint(d, o)}. {audience(d, o)} at the start.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                className={textLink}
                onClick={() => {
                  choose(undefined);
                  document.getElementById('oc-people')?.scrollIntoView?.();
                }}
              >
                See who qualified →
              </button>
              <span className="text-fine text-muted">
                {every} eligible · {c.pending} pending · {c.incomplete} incomplete
              </span>
            </div>
          </Summary>
          {follow && (
            <div className="flex flex-col gap-3 px-4 pb-6 md:px-6">
              <Callout
                title={d.follow ? label(o.workflows, d.follow) : 'Alert delivery'}
                detail={
                  `${c.acted} actions reported by the deadline. ${c.afterReport} met the goal after a report, ${c.beforeReport} before it and ${c.withoutReport} without a report.` +
                  (c.sameTime > 0 ? ` ${c.sameTime} at the same time.` : '')
                }
                action={
                  <button
                    type="button"
                    className={textLink}
                    aria-expanded={details}
                    onClick={() => show(!details)}
                  >
                    {action} breakdown →
                  </button>
                }
              />
              {details && (
                <div className="flex flex-wrap items-center gap-3 text-base text-muted">
                  Among {c.met} successes
                  <Segmented
                    label="When the goal was met"
                    className="flex-wrap"
                    value={(filter === 'met' && timing) || 'any'}
                    onChange={(v) => choose('met', v === 'any' ? undefined : v)}
                    options={(
                      [
                        ['after', 'After', c.afterReport],
                        ['before', 'Before', c.beforeReport],
                        ['same', 'At report', c.sameTime],
                        ['unreported', 'No report', c.withoutReport],
                      ] as const
                    ).map(([value, l, n]) => ({ value, label: `${l} · ${n}` }))}
                  />
                </div>
              )}
            </div>
          )}
          <Toolbar
            className="scroll-mt-2"
            label="Entry filters"
            end={
              <>
                {follow && (
                  <Select
                    label="Action timing"
                    className="w-[190px]"
                    value={timing ?? ''}
                    onChange={(e) => {
                      reset();
                      select((e.target.value || undefined) as typeof timing);
                    }}
                  >
                    <option value="">Any {action.toLowerCase()} timing</option>
                    <option value="after">Met after report</option>
                    <option value="before">Met before report</option>
                    <option value="same">Same time</option>
                    <option value="unreported">No report</option>
                    <option value="reported">Reported, goal not observed</option>
                  </Select>
                )}
                <Select
                  label="Result"
                  className="w-[140px]"
                  value={filter ?? ''}
                  onChange={(e) => {
                    reset();
                    setFilter((e.target.value || undefined) as typeof filter);
                  }}
                >
                  <option value="">All results</option>
                  {(
                    ['measured', 'met', 'missed', 'pending', 'incomplete', 'excluded'] as const
                  ).map((k) => (
                    <option key={k} value={k}>
                      {capital(k)} ({k === 'measured' ? measured(c) : c[k]})
                    </option>
                  ))}
                </Select>
              </>
            }
          >
            <h2 id="oc-people" className="mr-2 text-section font-semibold text-ink">
              People
            </h2>
            <Segmented
              label="Entries"
              value={filter ?? 'all'}
              onChange={(v) => {
                reset();
                setFilter(v === 'all' ? undefined : v);
              }}
              options={[
                { value: 'all', label: `All ${every + c.excluded}` },
                { value: 'measured', label: `Measured ${measured(c)}` },
                { value: 'pending', label: `Pending ${c.pending}` },
                { value: 'incomplete', label: `Incomplete ${c.incomplete}` },
              ]}
            />
          </Toolbar>
          <Table label="People" className={phoneGutter}>
            <TableHead>
              <Th>Member</Th>
              {!phone && (
                <>
                  <Th width="w-[15%]" title={startTitle}>
                    Started
                  </Th>
                  <Th width="w-[15%]">{follow ? action : 'Deadline'}</Th>
                  <Th width="w-[18%]" title={successTitle}>
                    Goal met
                  </Th>
                </>
              )}
              <Th width="w-[170px]">Result</Th>
              {!phone && (
                <Th width="w-[104px]">
                  <span className="sr-only">Details</span>
                </Th>
              )}
            </TableHead>
            <TableBody>
              {!result.entries.length && (
                <tr>
                  <td colSpan={columns} className="px-4 py-6 text-base text-muted md:px-6">
                    No entries in this selection.
                  </td>
                </tr>
              )}
              {result.entries.map((e) => {
                const shown = open === e.id;
                const followed = follow
                  ? e.action
                    ? `Reported ${words(e.action)}`
                    : 'No report'
                  : when(e.deadline);
                const observed =
                  e.observed && `${when(e.observed)} · ${elapsed(e.start, e.observed, d.hours)}`;
                const outcome = (
                  <span className="flex">
                    <ResultDot tone={tones[e.state] ?? 'quiet'}>{resultLabel(e, follow)}</ResultDot>
                  </span>
                );
                const more = (
                  <Control
                    variant="ghost"
                    aria-expanded={shown}
                    aria-label={`Details for ${e.name || 'this member'}`}
                    onClick={() => toggle(shown ? undefined : e.id)}
                  >
                    Details
                  </Control>
                );
                return (
                  <Fragment key={e.id}>
                    <TableRow density={phone ? 'row' : 'compact'}>
                      <Td kind="anchor" className="max-md:py-2.5">
                        <CellAnchor
                          secondary={
                            phone ? (
                              <>
                                <span className="block truncate">
                                  Started {when(e.start)} · {follow ? followed : `Due ${followed}`}
                                </span>
                                {observed && (
                                  <span className="block truncate">Observed {observed}</span>
                                )}
                              </>
                            ) : undefined
                          }
                        >
                          <Link
                            className="hover:underline"
                            to="/members/$id"
                            params={{ id: e.member }}
                          >
                            {e.name || `Member ${e.member.slice(0, 8)}`}
                          </Link>
                        </CellAnchor>
                      </Td>
                      {!phone && (
                        <>
                          <Td kind="meta">{when(e.start)}</Td>
                          <Td kind="meta">{followed}</Td>
                          <Td kind="meta">{observed || '—'}</Td>
                        </>
                      )}
                      <Td>
                        {phone ? (
                          <button
                            type="button"
                            aria-expanded={shown}
                            onClick={() => toggle(shown ? undefined : e.id)}
                          >
                            {outcome}
                          </button>
                        ) : (
                          outcome
                        )}
                      </Td>
                      {!phone && <Td align="right">{more}</Td>}
                    </TableRow>
                    {shown && (
                      <tr className="border-b border-rule bg-panel">
                        <td colSpan={columns} className="px-4 py-3 text-base text-muted md:px-6">
                          Started {time(e.start)} · Due {time(e.deadline)}
                          {e.actionAt && ` · Reported ${time(e.actionAt)}`}
                          {e.observed && ` · Observed ${time(e.observed)}`}
                          {e.reason && <p>{e.reason}</p>}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </TableBody>
            <TableFooter
              colSpan={columns}
              action={
                (cursor || result.next) && (
                  <span className="flex shrink-0 items-center gap-2">
                    {cursor && <Control onClick={() => page(undefined)}>First page</Control>}
                    {result.next && (
                      <Control onClick={() => page(result.next ?? undefined)}>Next →</Control>
                    )}
                  </span>
                )
              }
            >
              These results show the order of events. Timing alone cannot establish cause.
            </TableFooter>
          </Table>
        </>
      )}
    </>
  );
}
