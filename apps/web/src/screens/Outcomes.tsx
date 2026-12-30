import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { Fragment, type ReactNode, useEffect, useRef, useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { Callout } from '../ui/Callout.js';
import { Card } from '../ui/Card.js';
import { Confirm } from '../ui/Confirm.js';
import { DetailHero } from '../ui/DetailHero.js';
import { Select } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { HeldOption } from '../ui/HeldOption.js';
import { LoadError } from '../ui/LoadError.js';
import { Segmented } from '../ui/LogTable.js';
import { Control, cx } from '../ui/primitives.js';
import { SectionHeading } from '../ui/SectionHeading.js';
import { PageHeader, ScrollPage, usePhone } from '../ui/Shell.js';
import type { DotTone } from '../ui/StatusDot.js';
import { ResultDot } from '../ui/StatusDot.js';
import {
  CellAnchor,
  phoneGutter,
  Table,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  Td,
  Th,
} from '../ui/Table.js';
import { Toolbar } from '../ui/Toolbar.js';
import { useWidth } from '../ui/useWidth.js';
import { Builder, Chooser, textLink } from './OutcomeBuilder.js';
import { Change, OutcomeList, type OutcomeSort, useOutcomeActions } from './OutcomeList.js';
import { TestResults } from './OutcomeTest.js';
import { OutcomeActions, OutcomeTrend } from './OutcomeTrend.js';
import {
  audience,
  type Counts,
  type Definition,
  displayRate,
  duration,
  goal,
  goals,
  groupName,
  isTest,
  label,
  letter,
  measured,
  named,
  type Options,
  type Plan,
  rate,
  startText,
  success,
  type Template,
  words,
} from './outcome-model.js';

const capital = (s: string) => s.replace(/^./, (v) => v.toUpperCase());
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
          {score === null ? 'Waiting for results' : displayRate(score)}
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
          <span className="text-right font-semibold text-ink">{displayRate(rate(row))}</span>
          <span className="text-right">
            {row?.met ?? 0} of {measured(row)}
          </span>
        </div>
      ))}
      {note && <p className="text-fine text-muted">{note}</p>}
    </div>
  );
}
export function Outcomes() {
  const session = useSession().data;
  const owner = activeWorkspace(session)?.role === 'owner';
  const search = useSearch({ from: '/outcomes' });
  const navigate = useNavigate();
  const [days, period] = useState(60),
    [filter, setFilter] = useState<Plan['state']>('active'),
    [groupId, group] = useState(''),
    [target, setTarget] = useState(''),
    [sort, setSort] = useState<OutcomeSort>('started');
  const [editing, edit] = useState<'choose' | Template>();
  const query = useQuery({
    queryKey: ['outcomes', session?.activeWorkspaceId, days],
    queryFn: async () =>
      named(unwrap(await api.GET('/v1/outcomes', { params: { query: { days } } }))),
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
  const { menu, dialog, save, archive } = useOutcomeActions();
  const test = o?.tests.find((t) => t.plan === selected?.id);
  // Settings are fixed once somebody joins a test, so it is ended instead.
  const ending =
    !selected || !test?.joined
      ? undefined
      : test.status === 'collecting' && selected.state === 'active'
        ? 'paused'
        : selected.state === 'archived'
          ? 'active'
          : 'archived';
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
          if (selected) void query.refetch();
          else await query.refetch();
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
  const states = (['active', 'paused', 'archived', 'draft'] as const).filter(
    (state) =>
      state !== 'draft' || filter === state || o?.plans.some((plan) => plan.state === state),
  );
  return (
    <>
      <PageHeader
        title={editing ? 'Track an outcome' : (selected?.name ?? 'Outcomes')}
        {...(results ? { parent: { label: 'Outcomes', to: '/outcomes', search: member } } : {})}
        {...(editing
          ? {}
          : selected
            ? selected.state === 'active'
              ? {}
              : { summary: capital(selected.state) }
            : { summary: 'Follow what happens in your community' })}
        actions={
          editing ? (
            <Control onClick={() => edit(undefined)}>Cancel</Control>
          ) : owner ? (
            <>
              {selected && ending ? (
                <Control
                  disabled={save.isPending}
                  onClick={() =>
                    ending === 'archived'
                      ? archive(selected)
                      : save.mutate({ plan: selected, state: ending })
                  }
                >
                  {ending === 'paused'
                    ? 'Stop test'
                    : ending === 'archived'
                      ? 'Archive'
                      : 'Start test again'}
                </Control>
              ) : (
                <Control
                  variant={selected ? 'outline' : 'accent'}
                  onClick={() => edit(selected ? 'edit' : 'choose')}
                >
                  {selected ? 'Edit tracking' : 'Track an outcome'}
                </Control>
              )}
              {selected && menu(selected, ending)}
            </>
          ) : null
        }
      />
      {dialog}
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
            owner={owner}
          />
        ) : (
          o && (
            <>
              {search.plan && (
                <ErrorLine className="px-4 pt-4 md:px-6">This outcome is unavailable.</ErrorLine>
              )}
              <Toolbar
                label="Outcome filters"
                end={
                  <>
                    <Select
                      label="Sort"
                      className="w-[136px]"
                      value={sort}
                      onChange={(e) => setSort(e.target.value as OutcomeSort)}
                    >
                      <option value="started">Newest first</option>
                      <option value="rate">Success rate</option>
                    </Select>
                    {pickPeriod}
                  </>
                }
              >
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
                <Select
                  label="Audience"
                  className="w-[150px]"
                  value={groupId}
                  onChange={(e) => group(e.target.value)}
                >
                  <option value="">All audiences</option>
                  <HeldOption
                    value={groupId}
                    choices={[...o.segments, ...o.tags].map((v) => v.id)}
                  />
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
              {!plans.length &&
                (o.plans.length ? (
                  <p className="px-4 py-6 text-base text-muted md:px-6">
                    {target || groupId
                      ? 'No matching outcomes. Try another status or filter.'
                      : `No ${filter === 'active' ? 'tracked' : filter} outcomes.`}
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
              {!!plans.length && (
                <OutcomeList
                  plans={plans}
                  options={o}
                  days={days}
                  owner={owner}
                  search={member}
                  sort={sort}
                />
              )}
              {owner && !o.plans.length && (
                <Callout
                  className="mx-4 my-6 md:mx-6"
                  title="Analyze results in your own tools"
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
/** Delivery of the workflow a group started, until the workflow reports for itself. */
const runs: Record<string, string> = {
  pending: 'Queued',
  sending: 'Queued',
  success: 'Started',
  failed: 'Didn’t start',
  skipped: 'Didn’t start',
};
function Results({
  p,
  days,
  options: o,
  period,
  owner,
}: {
  p: Plan;
  owner: boolean;
  days: number;
  options: Options;
  period: ReactNode;
}) {
  const [revision, setRevision] = useState(p.revision);
  const [filter, setFilter] = useState<
    'met' | 'pending' | 'missed' | 'incomplete' | 'excluded' | 'measured' | 'waiting' | 'left'
  >();
  const [groupIndex, pickGroup] = useState<number>();
  const [ending, end] = useState(false);
  const { save } = useOutcomeActions();
  const [box, width] = useWidth();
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
    ...(filter === 'measured'
      ? { measured: 'yes' as const }
      : filter === 'waiting'
        ? { measured: 'waiting' as const }
        : filter === 'left'
          ? { measured: 'no' as const }
          : filter
            ? { state: filter }
            : {}),
    ...(groupIndex === undefined ? {} : { group: groupIndex }),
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
      const parts = [
        `Member,Start,Deadline,Action,Reported,Observed,Result,Timing,Reason${test ? ',Group,Workflow' : ''}\r\n`,
      ];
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
              e.merged ? ['Merged accounts', e.reason].filter(Boolean).join(' · ') : e.reason,
              ...(test ? [e.group === null ? null : letter(e.group), e.workflow] : []),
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
    test = result?.test ?? undefined,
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
  const left = test ? test.leftOut.already + test.leftOut.merged + test.leftOut.unmeasured : 0;
  const startTitle = startText(d, o),
    successTitle = success(d, o);
  const when = d.hours > shortWindow ? date : moment;
  const wide = width > 1000,
    roomy = width > 760;
  const columns = phone ? 2 : test ? 5 + Number(roomy) + Number(wide) : 6;
  const version = p.revision > 1 && (
    <Select
      label="Version"
      className="w-[110px]"
      value={revision}
      onChange={(e) => {
        choose(undefined);
        pickGroup(undefined);
        setRevision(+e.target.value);
      }}
    >
      {(result?.revisions ?? [revision]).map((v) => (
        <option key={v} value={v}>
          Version {v}
        </option>
      ))}
    </Select>
  );
  // A winner can be used for everyone once, from the version that found it.
  const winner = test?.winner == null ? undefined : test.groups[test.winner];
  const usable = owner && winner && revision === p.revision;
  const everyone = (): Definition => {
    const { groups: _groups, change: _change, people: _people, ...rest } = p.definition;
    return winner?.workflow ? { ...rest, groups: [{ workflow: winner.workflow }] } : rest;
  };
  return (
    <>
      {!isTest(d) && (
        <DetailHero
          as={phone ? 'h1' : 'h2'}
          name={phone ? p.name : goal(d, o)}
          meta={phone ? goal(d, o) : undefined}
          end={
            <>
              {period}
              {version}
              <Control aria-expanded={rules} onClick={() => view(!rules)}>
                View rules
              </Control>
              {result?.trend && <OutcomeActions plan={p} days={days} result={result} />}
            </>
          }
        />
      )}

      {error && (
        <ErrorLine className="px-4 pt-4 md:px-6">
          Couldn’t export results. Please try again.
        </ErrorLine>
      )}
      {r.isError && <LoadError what="results" layout="block" onRetry={() => void r.refetch()} />}
      {r.isPending && <p className="px-4 py-6 text-base text-muted md:px-6">Loading results…</p>}
      {result && c && (
        <>
          {test && (
            <TestResults
              test={test}
              state={revision === p.revision ? p.state : 'archived'}
              definition={d}
              options={o}
              phone={phone}
              version={version}
              rules={
                <button
                  type="button"
                  className={textLink}
                  aria-expanded={rules}
                  onClick={() => view(!rules)}
                >
                  View rules
                </button>
              }
              action={
                usable && (
                  <span className="flex flex-col gap-1.5 md:items-end">
                    <Control variant="accent" onClick={() => end(true)}>
                      {winner.workflow ? 'Use it for everyone' : 'Track everyone'}
                    </Control>
                    <span className="text-fine text-muted">Ends the test and keeps tracking</span>
                  </span>
                )
              }
            />
          )}
          {ending && winner && (
            <Confirm
              title={
                winner.workflow
                  ? `Use “${groupName(winner)}” for everyone?`
                  : 'End the test and track everyone?'
              }
              action={winner.workflow ? 'Use it for everyone' : 'Track everyone'}
              busy={save.isPending}
              onClose={() => end(false)}
              onConfirm={() =>
                save.mutate(
                  { plan: p, state: 'active', definition: everyone() },
                  { onSettled: () => end(false) },
                )
              }
            >
              {winner.workflow
                ? 'Datum starts this workflow for each new person who qualifies, but not again for people who already had it.'
                : 'Datum stops starting the other workflows from this outcome.'}{' '}
              The test’s results stay in version {revision}.
            </Confirm>
          )}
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
          {test ? null : result.trend ? (
            <OutcomeTrend result={result} days={days} />
          ) : (
            <div className="p-6">
              <Compare now={c} previous={result.previous} />
            </div>
          )}
          {follow && (
            <div className="flex flex-col gap-3 px-4 pb-6 md:px-6">
              <Callout
                title={d.follow ? label(o.workflows, d.follow) : 'Alert delivery'}
                detail={
                  `${c.acted} reported · ${c.afterReport} met after · ${c.beforeReport} before · ${c.withoutReport} without a report` +
                  (c.sameTime > 0 ? ` · ${c.sameTime} at the same time` : '')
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
                {test ? (
                  <Select
                    label="Group"
                    className="w-[180px]"
                    value={groupIndex ?? ''}
                    onChange={(e) => {
                      reset();
                      pickGroup(e.target.value ? Number(e.target.value) : undefined);
                    }}
                  >
                    <option value="">All groups</option>
                    {test.groups.map((g, i) => (
                      <option key={letter(i)} value={i}>
                        {letter(i)} · {groupName(g)}
                      </option>
                    ))}
                  </Select>
                ) : (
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
                )}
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
              options={
                test
                  ? [
                      {
                        value: 'all',
                        label: `All ${(test.measured + test.waiting + left).toLocaleString()}`,
                      },
                      { value: 'measured', label: `Finished ${test.measured.toLocaleString()}` },
                      { value: 'waiting', label: `Waiting ${test.waiting.toLocaleString()}` },
                      { value: 'left', label: `Left out ${left.toLocaleString()}` },
                    ]
                  : [
                      { value: 'all', label: `All ${every + c.excluded}` },
                      { value: 'measured', label: `Measured ${measured(c)}` },
                      { value: 'pending', label: `Pending ${c.pending}` },
                      { value: 'incomplete', label: `Incomplete ${c.incomplete}` },
                    ]
              }
            />
          </Toolbar>
          <div ref={box} className="contain-inline-size">
            <Table label="People" className={phoneGutter}>
              <TableHead>
                <Th>Member</Th>
                {!phone && (
                  <>
                    {test && <Th width="w-[20%]">Group</Th>}
                    {(!test || roomy) && (
                      <Th width={test ? 'w-[11%]' : 'w-[15%]'} title={startTitle}>
                        Started
                      </Th>
                    )}
                    {(!test || wide) && (
                      <Th width={test ? 'w-[12%]' : 'w-[15%]'}>
                        {test ? 'Workflow' : follow ? action : 'Deadline'}
                      </Th>
                    )}
                    <Th width="w-[18%]" title={successTitle}>
                      Goal met
                    </Th>
                  </>
                )}
                <Th width={test ? 'w-[140px]' : 'w-[170px]'}>Result</Th>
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
                  const group =
                    e.group === null
                      ? '—'
                      : `${letter(e.group)} · ${groupName(test?.groups[e.group] ?? { name: null, workflow: null })}`;
                  const ran = e.action ? capital(words(e.action)) : (runs[e.workflow ?? ''] ?? '—');
                  const outcome = (
                    <span className="flex">
                      <ResultDot tone={e.merged ? 'quiet' : (tones[e.state] ?? 'quiet')}>
                        {e.merged ? 'Merged' : resultLabel(e, follow)}
                      </ResultDot>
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
                                  {test && <span className="block truncate">{group}</span>}
                                  <span className="block truncate">
                                    Started {when(e.start)} ·{' '}
                                    {follow ? followed : `Due ${followed}`}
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
                            {test && <Td>{group}</Td>}
                            {(!test || roomy) && <Td kind="meta">{when(e.start)}</Td>}
                            {(!test || wide) && <Td kind="meta">{test ? ran : followed}</Td>}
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
                            {test && e.workflow && ` · Workflow ${ran.toLowerCase()}`}
                            {e.merged && (
                              <p>Left out because this person’s accounts were merged.</p>
                            )}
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
                <Control onClick={() => (exporting ? progress.current?.abort() : void download())}>
                  {exporting ? 'Cancel export' : 'Export CSV'}
                </Control>
              </TableFooter>
            </Table>
          </div>
        </>
      )}
    </>
  );
}
