import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { PageHeader } from '../ui/Shell.js';
import './outcomes.css';

type Options = Json200<'list_outcomes'>;
type Plan = Options['plans'][number];
type Definition = Plan['definition'];
type Counts = Json200<'get_outcome_report'>['counts'];
type Option = { id: string; name: string };
const words = (s: string) => s.replaceAll('_', ' ');
const rate = (v?: Counts) =>
  v && v.met + v.missed ? Math.round((100 * v.met) / (v.met + v.missed)) : null;
const duration = (hours: number) => (hours % 24 ? hours + ' hours' : hours / 24 + ' days');
const goals = {
  contribution: 'Make a contribution',
  activity: 'Record an activity',
  segment: 'Join a segment',
  reply: 'Reply to another member’s question',
  team_reply: 'Team replies in the same thread',
};
const starts = {
  first: 'First contribution',
  activity: 'Specific activity',
  segment: 'Joins a segment',
  question: 'Unanswered question alert',
  workflow: 'Reported workflow start',
};
function goal(d: Definition, o: Options) {
  return (
    (d.goal === 'segment'
      ? 'Join ' + (o.segments.find((s) => s.id === d.goalSegment)?.name ?? 'a segment')
      : d.goal === 'activity'
        ? words(d.goalActivity ?? 'Record an activity')
        : goals[d.goal]) +
    ' within ' +
    duration(d.hours)
  );
}
const blank: Definition = {
  start: 'first',
  goal: 'contribution',
  hours: 336,
  audience: [],
  match: 'all',
  manual: false,
  action: 'welcome',
  once: true,
};
function Compare({ now, previous }: { now?: Counts | undefined; previous?: Counts | undefined }) {
  const score = rate(now),
    last = rate(previous);
  return (
    <div className="oc-comparison">
      <div className="oc-line">
        <strong>{score === null ? 'Waiting for results' : score + '%'}</strong>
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
            <div style={{ width: (rate(row) ?? 0) + '%' }} />
          </div>
          <b>{rate(row) === null ? '—' : rate(row) + '%'}</b>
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
    [audience, group] = useState(''),
    [target, setTarget] = useState('');
  const [editing, edit] = useState<'choose' | 'welcome' | 'question' | 'custom' | 'edit'>();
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
        (!audience || p.definition.audience.some((a) => a.id === audience && !a.exclude)),
    ) ?? [];
  const go = (id?: string) => {
    edit(undefined);
    void navigate({ to: '/outcomes', search: { ...search, ...(id ? { plan: id } : {}) } });
  };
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
        summary={editing ? 'Start with a question' : 'Follow what happens in your community'}
        actions={
          editing ? (
            <button type="button" onClick={() => edit(undefined)}>
              Cancel
            </button>
          ) : owner ? (
            <button
              type="button"
              className="oc-primary"
              onClick={() => edit(selected ? 'edit' : 'choose')}
            >
              {selected ? 'Edit outcome' : '+ Track an outcome'}
            </button>
          ) : null
        }
      />
      <div className="oc">
        <div className="oc-inner">
          {query.error && <p role="alert">{query.error.message}</p>}
          {!o && !query.error && <p>Loading outcomes…</p>}
          {o &&
            (editing === 'choose' ? (
              <div className="oc-cards">
                {(
                  [
                    [
                      'welcome',
                      'First-time contributor welcomes',
                      'Do new contributors come back within 14 days?',
                    ],
                    [
                      'question',
                      'Unanswered questions',
                      'Does a teammate reply within 24 hours of an alert?',
                    ],
                    ['custom', 'Start from scratch', 'Choose a starting event, audience and goal.'],
                  ] as const
                ).map(([key, label, desc]) => (
                  <button type="button" className="oc-card" key={key} onClick={() => edit(key)}>
                    <b>{label}</b>
                    <p>{desc}</p>
                    <span>Choose →</span>
                  </button>
                ))}
              </div>
            ) : editing ? (
              <Builder
                options={o}
                plan={selected}
                template={editing}
                done={async (id) => {
                  await query.refetch();
                  go(id);
                }}
              />
            ) : (
              <>
                {search.member && (
                  <div className="oc-note">
                    Select a report to see this member’s entries. Totals cover everyone.{' '}
                    <Link to="/outcomes">Clear member</Link>
                  </div>
                )}
                {selected ? (
                  <>
                    <div className="oc-line">
                      <Link to="/outcomes" search={search.member ? { member: search.member } : {}}>
                        ← All outcomes
                      </Link>
                      {pickPeriod}
                    </div>
                    <Results
                      key={selected.id + days + selected.revision}
                      p={selected}
                      options={o}
                      days={days}
                    />
                  </>
                ) : (
                  <>
                    {search.plan && <p role="alert">This outcome is unavailable.</p>}
                    <div className="oc-line oc-toolbar">
                      <div className="oc-tabs">
                        {['active', 'paused', 'draft', 'archived'].map((state) => (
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
                        value={audience}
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
                      return (
                        <div className={i === 0 ? 'oc-hero' : 'oc-row'} key={p.id}>
                          <div>
                            <h2>{p.name}</h2>
                            <p>{goal(p.definition, o)}</p>
                            <small>
                              {now?.pending ?? 0} pending · {now?.incomplete ?? 0} incomplete
                            </small>
                          </div>
                          {i === 0 ? (
                            <Compare now={now} previous={prev} />
                          ) : (
                            <b>
                              {rate(now) === null ? '—' : rate(now) + '%'} · {now?.met ?? 0} of{' '}
                              {(now?.met ?? 0) + (now?.missed ?? 0)}
                            </b>
                          )}
                          <Link to="/outcomes" search={{ ...search, plan: p.id }}>
                            Explore results →
                          </Link>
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
function Results({ p, days, options }: { p: Plan; days: number; options: Options }) {
  const [revision, setRevision] = useState(p.revision);
  const [filter, setFilter] = useState<'met' | 'pending' | 'incomplete' | 'missed' | 'excluded'>();
  const [cursor, page] = useState<string>();
  const { member } = useSearch({ from: '/outcomes' });
  const workspace = useSession().data?.activeWorkspaceId;
  const r = useQuery({
    queryKey: ['outcome', workspace, p.id, days, revision, filter, cursor, member],
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/outcomes/{id}', {
          params: {
            path: { id: p.id },
            query: {
              days,
              revision,
              ...(member ? { member } : {}),
              ...(cursor ? { cursor } : {}),
              ...(filter ? { state: filter } : {}),
            },
          },
        }),
      ),
  });
  const result = r.data,
    d = result?.definition ?? p.definition;
  return (
    <>
      {p.revision > 1 && (
        <label>
          Version{' '}
          <select
            value={revision}
            onChange={(e) => {
              page(undefined);
              setRevision(+e.target.value);
            }}
          >
            {(result?.revisions ?? [p.revision]).map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
      )}
      {r.error && <p role="alert">{r.error.message}</p>}
      {result && (
        <>
          <div className="oc-hero">
            <div>
              <h2>{goal(d, options)}</h2>
              <p>
                From {starts[d.start].toLowerCase()} ·{' '}
                {d.start === 'question' ? 'per question' : d.once ? 'per member' : 'per event'}
              </p>
              <small>Only complete windows count. Compared with the previous {days} days.</small>
            </div>
            <Compare now={result.counts} previous={result.previous} />
          </div>
          {(d.follow || d.start === 'question') && (
            <div className="oc-note">
              {result.counts.acted} recorded actions · {result.counts.before} before success. Timing
              alone cannot establish cause.
            </div>
          )}
          <div className="oc-line">
            <h2>Entries</h2>
            {([undefined, 'met', 'missed', 'pending', 'incomplete', 'excluded'] as const).map(
              (v) => (
                <button
                  key={v ?? 'all'}
                  type="button"
                  aria-pressed={v === filter}
                  onClick={() => {
                    page(undefined);
                    setFilter(v);
                  }}
                >
                  {v ? v + ' ' + result.counts[v] : 'All'}
                </button>
              ),
            )}
          </div>
          {!result.entries.length && <p>No entries in this selection.</p>}
          {result.entries.map((e) => (
            <div key={e.id} className="oc-row">
              <Link to="/members/$id" params={{ id: e.member }}>
                {e.name || 'Member ' + e.member.slice(0, 8)}
              </Link>
              <span>
                Started {new Date(e.start).toLocaleDateString()}
                <br />
                <small>Due {new Date(e.deadline).toLocaleString()}</small>
              </span>
              <span>{e.action ? words(e.action) : 'No action reported'}</span>
              <div>
                <b>{e.state}</b>
                <p>
                  {e.reason ??
                    (e.observed ? 'Observed ' + new Date(e.observed).toLocaleString() : '')}
                </p>
              </div>
            </div>
          ))}
          <div className="oc-line">
            {cursor && (
              <button type="button" onClick={() => page(undefined)}>
                First page
              </button>
            )}
            {result.next && (
              <button type="button" onClick={() => page(result.next ?? undefined)}>
                Next page →
              </button>
            )}
          </div>
        </>
      )}
    </>
  );
}

function Builder({
  options: o,
  plan,
  template,
  done,
}: {
  options: Options;
  plan: Plan | undefined;
  template: string;
  done: (id: string) => void;
}) {
  const question = template === 'question';
  const [name, rename] = useState(
    plan?.name ??
      (question
        ? 'Unanswered questions'
        : template === 'welcome'
          ? 'First-time contributor welcomes'
          : ''),
  );
  const [d, set] = useState<Definition>(
    plan?.definition ??
      (question ? { ...blank, start: 'question', goal: 'team_reply', hours: 24 } : blank),
  );
  const preview = useMutation({
    mutationFn: async () =>
      unwrap(await api.POST('/v1/outcomes/preview', { body: { definition: d } })),
  });
  const save = useMutation({
    mutationFn: async (state: Plan['state']) =>
      unwrap(
        await api.POST('/v1/outcomes', {
          body: {
            name,
            state,
            definition: d,
            request_key: crypto.randomUUID(),
            ...(plan ? { id: plan.id, revision: plan.revision } : {}),
          },
        }),
      ),
    onSuccess: (r) => done(r.id),
  });
  function update(change: Partial<Definition>, drop: (keyof Definition)[] = []) {
    const next = { ...d, ...change };
    for (const k of drop) delete next[k];
    set(next);
    preview.reset();
  }
  function pick(
    key:
      | 'startSegment'
      | 'startActivity'
      | 'workflow'
      | 'rule'
      | 'startSource'
      | 'goalSegment'
      | 'goalActivity'
      | 'follow'
      | 'source',
    list: Option[],
    placeholder: string,
  ) {
    return (
      <select
        aria-label={placeholder}
        value={d[key] ?? ''}
        onChange={(e) => (e.target.value ? update({ [key]: e.target.value }) : update({}, [key]))}
      >
        <option value="">{placeholder}</option>
        {list.map((v) => (
          <option key={v.id} value={v.id}>
            {v.name}
          </option>
        ))}
      </select>
    );
  }
  const filters = [
    ...o.segments.map((s) => ({ ...s, type: 'segment' as const })),
    ...o.tags.map((t) => ({ ...t, type: 'tag' as const })),
  ];
  return (
    <div className="oc-build">
      <div>
        <label className="oc-field">
          Name
          <input
            value={name}
            maxLength={160}
            placeholder="Newcomers to regulars"
            onChange={(e) => rename(e.target.value)}
          />
        </label>
        <section>
          <h2>1 · When should tracking start?</h2>
          <div className="oc-line">
            <select
              aria-label="Start event"
              value={d.start}
              onChange={(e) =>
                update(
                  {
                    start: e.target.value as Definition['start'],
                    goal: d.goal === 'team_reply' ? 'contribution' : d.goal,
                  },
                  ['startSegment', 'startSource', 'workflow', 'rule', 'startActivity'],
                )
              }
            >
              {Object.entries(starts).map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
                </option>
              ))}
            </select>
            {d.start === 'segment' && pick('startSegment', o.segments, 'Starting segment')}
            {d.start === 'workflow' && pick('workflow', o.workflows, 'Workflow')}
            {d.start === 'question' && pick('rule', o.rules, 'Unanswered question rule')}
            {d.start === 'activity' && (
              <>
                {pick('startSource', o.sources, 'All sources')}
                {pick('startActivity', o.activities, 'Starting activity')}
              </>
            )}
          </div>
          <small>
            {d.start === 'first'
              ? 'First recorded contribution across linked accounts.'
              : d.start === 'question'
                ? 'One entry per alert match. Choose an existing unanswered question routing rule.'
                : d.start === 'workflow'
                  ? 'Only reported runs with a known member count.'
                  : 'Only new matches count.'}
          </small>
        </section>
        <section>
          <h2>2 · Who should we include?</h2>
          {!d.audience.length ? (
            <p>Everyone who matches the starting event</p>
          ) : (
            <label>
              Match{' '}
              <select
                value={d.match}
                onChange={(e) => update({ match: e.target.value === 'all' ? 'all' : 'any' })}
              >
                <option value="all">all conditions</option>
                <option value="any">any condition</option>
              </select>
            </label>
          )}
          {d.audience.map((a) => (
            <div className="oc-line" key={a.id}>
              <select
                aria-label="Include or exclude"
                value={a.exclude ? 'exclude' : 'include'}
                onChange={(e) =>
                  update({
                    audience: d.audience.map((v) =>
                      v === a ? { ...a, exclude: e.target.value === 'exclude' } : v,
                    ),
                  })
                }
              >
                <option value="include">Include</option>
                <option value="exclude">Exclude</option>
              </select>
              {a.type} · {filters.find((f) => f.id === a.id)?.name ?? 'Unavailable'}
              <button
                type="button"
                onClick={() => update({ audience: d.audience.filter((v) => v !== a) })}
              >
                Remove
              </button>
            </div>
          ))}
          <div className="oc-line">
            <select
              aria-label="Add audience"
              value=""
              onChange={(e) => {
                const f = filters.find((a) => a.id === e.target.value);
                if (f)
                  update({ audience: [...d.audience, { id: f.id, type: f.type, exclude: false }] });
              }}
            >
              <option value="">+ Add segment or tag</option>
              {filters
                .filter((f) => !d.audience.some((a) => a.id === f.id))
                .map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.type} · {f.name}
                  </option>
                ))}
            </select>
            <Link to="/segments">Manage segments</Link>
          </div>
          <small>
            We check tags and segments at the time of the starting event. Later changes won’t remove
            anyone.
          </small>
        </section>
        <section>
          <h2>3 · What counts as success?</h2>
          <div className="oc-line">
            <select
              aria-label="Success"
              value={d.goal}
              onChange={(e) =>
                update({ goal: e.target.value as Definition['goal'], manual: false }, [
                  'goalActivity',
                  'source',
                  'goalSegment',
                ])
              }
            >
              {Object.entries(goals)
                .filter(([k]) => k !== 'team_reply' || d.start === 'question')
                .map(([k, l]) => (
                  <option key={k} value={k}>
                    {l}
                  </option>
                ))}
            </select>
            {d.goal === 'segment' ? (
              <>
                {pick('goalSegment', o.segments, 'Target segment')}
                <label>
                  <input
                    type="checkbox"
                    checked={d.manual}
                    onChange={(e) => update({ manual: e.target.checked })}
                  />{' '}
                  Count manual additions
                </label>
              </>
            ) : (
              d.goal !== 'team_reply' && pick('source', o.sources, 'Any source')
            )}
            {d.goal === 'activity' && pick('goalActivity', o.activities, 'Qualifying activity')}
          </div>
          <small>
            {d.goal === 'segment'
              ? 'People already in this segment are excluded.'
              : d.goal === 'reply'
                ? 'Requires a shared thread and a different author.'
                : 'The starting event cannot count as success.'}
          </small>
        </section>
        <section>
          <h2>4 · How long should we wait?</h2>
          <div className="oc-line">
            <input
              aria-label="Hours"
              type="number"
              min={1}
              max={8760}
              value={d.hours || ''}
              onChange={(e) => update({ hours: Number(e.target.value) })}
            />{' '}
            hours
            {[24, 168, 336, 720].map((n) => (
              <button type="button" key={n} onClick={() => update({ hours: n })}>
                {duration(n)}
              </button>
            ))}
          </div>
        </section>
        <section>
          <h2>
            5 · Follow an action <small>Optional</small>
          </h2>
          {d.start === 'question' ? (
            <p>Track delivery of the alert separately from the reply.</p>
          ) : (
            <div className="oc-line">
              {pick('follow', o.workflows, 'No workflow')}
              {d.follow && (
                <select
                  aria-label="Action"
                  value={d.action}
                  onChange={(e) => update({ action: e.target.value as Definition['action'] })}
                >
                  {['welcome', 'invitation', 'thanks', 'resource', 'contact'].map((a) => (
                    <option key={a}>{a}</option>
                  ))}
                </select>
              )}
            </div>
          )}
          <small>Reporting an action never counts as achieving the goal.</small>
        </section>
      </div>
      <aside className="oc-card">
        <h2>What you’ll measure</h2>
        <p>
          {starts[d.start]} → {goal(d, o)}
        </p>
        <p>
          One entry per {d.start === 'question' ? 'question' : 'member'}. Only complete observation
          windows count toward success.
        </p>
        <button type="button" disabled={preview.isPending} onClick={() => preview.mutate()}>
          Preview recent matches
        </button>
        {preview.data && (
          <p>
            {preview.data.eligible !== null && (
              <b>
                {preview.data.eligible} eligible of {preview.data.candidates} matches.{' '}
              </b>
            )}
            {preview.data.note}
          </p>
        )}
        <small>Saving won’t send a message. Edits apply to new matches.</small>
        {(preview.error || save.error) && (
          <p role="alert">{(preview.error ?? save.error)?.message}</p>
        )}
        <div className="oc-line">
          <button
            type="button"
            className="oc-primary"
            disabled={!name.trim() || save.isPending}
            onClick={() => save.mutate('active')}
          >
            {plan ? 'Save and track' : 'Start tracking'}
          </button>
          {(!plan || plan.state === 'draft') && (
            <button type="button" disabled={save.isPending} onClick={() => save.mutate('draft')}>
              Save draft
            </button>
          )}
          {plan?.state === 'active' && (
            <button type="button" disabled={save.isPending} onClick={() => save.mutate('paused')}>
              Pause
            </button>
          )}
          {plan?.state === 'paused' && (
            <button type="button" disabled={save.isPending} onClick={() => save.mutate('archived')}>
              Archive
            </button>
          )}
        </div>
      </aside>
    </div>
  );
}
