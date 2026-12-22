import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import { useSession } from '../api/session.js';
import { MobileActionBar, PageHeader, usePhone } from '../ui/Shell.js';
import {
  audience,
  type Definition,
  duration,
  examples,
  goals,
  label,
  type Option,
  type Options,
  type Plan,
  preset,
  question,
  starts,
  startText,
  success,
  type Template,
} from './outcome-model.js';

const hints = {
  first: 'Their first post, reply or other contribution across linked accounts.',
  segment: 'Choose a saved group such as Champions or Newcomers.',
  activity: 'Choose an activity such as attending a meetup or opening an issue.',
  question: 'Start when an unanswered question matches an alert rule.',
  workflow: 'Count only runs that report a start and identify the member.',
};
function Mark({ i }: { i: number }) {
  const paths = [
    'M3 3h6v6H3zM13 3h5v5h-5zM3 13h5v5H3zM12 12h7v7h-7z',
    'M3 4h16v11H9l-4 4v-4H3z',
    'M4 10a7 7 0 1 1 2 6M4 4v6h6',
    'M3 4h16v11H9l-4 4v-4H3zM8 9h6',
    'M2 7h6l3 5h7m-5-4 5 4-5 4',
  ];
  return (
    <svg
      aria-hidden="true"
      width="18"
      height="18"
      viewBox="0 0 22 22"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinejoin="round"
    >
      <path d={paths[i]} />
    </svg>
  );
}
export function Chooser({
  choose,
  cancel,
}: {
  choose: (key: Template) => void;
  cancel: () => void;
}) {
  return (
    <div className="oc-chooser">
      <button className="oc-link" type="button" onClick={cancel}>
        ← Outcomes
      </button>
      <h1>What would you like to learn?</h1>
      <p>Choose an example and change any part of it, or start with your own question.</p>
      <button type="button" className="oc-custom" onClick={() => choose('custom')}>
        <span>
          <b>Start from scratch</b>
          <small>Choose when to start, who to include and what counts as success.</small>
        </span>
        <span className="oc-primary">+ Create a custom outcome</span>
      </button>
      <div className="oc-between">
        <h2>Editable examples</h2>
        <small>You can track a goal without sending a message.</small>
      </div>
      {examples.map(([key, title, description, type], i) => (
        <button type="button" className="oc-example" key={key} onClick={() => choose(key)}>
          <i>
            <Mark i={i} />
          </i>
          <span>
            <b>{title}</b>
            <small>{description}</small>
          </span>
          <small>{type}</small>
          <span>Use example →</span>
        </button>
      ))}
    </div>
  );
}
function Start({
  value,
  onChange,
}: {
  value: Definition['start'] | undefined;
  onChange: (k: Definition['start']) => void;
}) {
  const [open, toggle] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (e.target instanceof Node && !root.current?.contains(e.target)) toggle(false);
    };
    const dismissOnEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        toggle(false);
        root.current?.querySelector('button')?.focus();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', dismissOnEscape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', dismissOnEscape);
    };
  }, [open]);
  return (
    <div className="oc-start" ref={root}>
      <button
        type="button"
        aria-label="Start event"
        aria-expanded={open}
        onClick={() => toggle(!open)}
      >
        <Mark i={1} />
        {value
          ? value === 'first'
            ? 'First contribution across linked accounts'
            : starts[value]
          : 'Choose a starting event'}
        <span>⌄</span>
      </button>
      {open && (
        <div className="oc-menu">
          {(Object.keys(starts) as Definition['start'][]).map((k, i) => (
            <button
              type="button"
              key={k}
              aria-pressed={value === k}
              onClick={(e) => {
                onChange(k);
                toggle(false);
                e.currentTarget.closest('.oc-start')?.querySelector('button')?.focus();
              }}
            >
              <Mark i={[1, 2, 0, 3, 4][i] ?? 0} />
              <span>
                {starts[k]}
                <small>{hints[k]}</small>
              </span>
              {value === k ? '✓' : ''}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
type Preview = Json200<'preview_outcome'>;
function reason(key: string, d: Definition, o: Options) {
  const c = key.startsWith('condition:') ? d.audience[Number(key.slice(10))] : undefined;
  if (c)
    return (
      (c.type === 'tag'
        ? c.exclude
          ? 'Tagged '
          : 'Missing tag '
        : c.exclude
          ? 'In '
          : 'Outside ') + label(c.type === 'tag' ? o.tags : o.segments, c.id)
    );
  return key === 'already'
    ? `Already in ${label(o.segments, d.goalSegment)}`
    : key === 'repeat'
      ? 'Repeat matches'
      : key === 'unknown'
        ? 'History unavailable'
        : key === 'unmatched'
          ? 'Matches none of the conditions'
          : key === 'included'
            ? 'Included'
            : // A condition removed since the preview ran, or a newer server reason.
              'Excluded';
}
function Estimate({
  data,
  d,
  o,
  review,
}: {
  data: Preview;
  d: Definition;
  o: Options;
  review?: () => void;
}) {
  const count = d.once && d.start !== 'question' ? 'people' : 'entries';
  return (
    <div className={review ? 'oc-estimate' : ''}>
      {data.eligible !== null && (
        <b>
          {data.eligible} {count} would have qualified
        </b>
      )}
      <p>{data.note}</p>
      {review ? (
        <button type="button" className="oc-link" onClick={review}>
          Review exclusions →
        </button>
      ) : (
        <>
          {data.candidates !== null && (
            <div className="oc-stat">
              Starting matches<b>{data.candidates}</b>
            </div>
          )}
          {data.breakdown
            ?.filter((b) => b.reason !== 'included')
            .map((b) => (
              <div className="oc-stat" key={b.reason}>
                {reason(b.reason, d, o)}
                <b>− {b.count}</b>
              </div>
            ))}
          {!!data.examples?.length && (
            <>
              <h3>Examples</h3>
              {data.examples
                .filter(
                  (ex, i, all) =>
                    all.findIndex(
                      (other) => other.name === ex.name && other.reason === ex.reason,
                    ) === i,
                )
                .map((ex) => (
                  <div className="oc-stat" key={ex.name + ex.reason}>
                    {ex.name}
                    <small>{reason(ex.reason, d, o)}</small>
                  </div>
                ))}
            </>
          )}
          <div className="oc-estimate">
            <b>A preview only</b>
            <p>Tracking starts with new matches. Nobody in this preview will be contacted.</p>
          </div>
        </>
      )}
    </div>
  );
}
function Audience({
  d,
  o,
  update,
}: {
  d: Definition;
  o: Options;
  update: (change: Partial<Definition>) => void;
}) {
  const filters = [
    ...o.segments.map((v) => ({ ...v, type: 'segment' as const })),
    ...o.tags.map((v) => ({ ...v, type: 'tag' as const })),
  ];
  const [editing, setEditing] = useState(!!d.audience.length);
  return (
    <div className="oc-audience">
      <h1>Who should we include?</h1>
      <p>Check these conditions at the start of tracking for each person.</p>
      <div className="oc-tabs">
        <button
          type="button"
          aria-pressed={!editing}
          onClick={() => {
            setEditing(false);
            update({ audience: [] });
          }}
        >
          Everyone
        </button>
        <button type="button" aria-pressed={editing} onClick={() => setEditing(true)}>
          Filter by segment or tag
        </button>
      </div>
      {editing && (
        <>
          <div className="oc-line">
            Include people who match{' '}
            <div className="oc-tabs">
              {(['all', 'any'] as const).map((k) => (
                <button
                  type="button"
                  key={k}
                  aria-pressed={d.match === k}
                  onClick={() => update({ match: k })}
                >
                  {k === 'all' ? 'All conditions' : 'Any condition'}
                </button>
              ))}
            </div>
          </div>
          {d.audience.map((a, i) => {
            const change = (v: Partial<typeof a>) =>
              update({ audience: d.audience.map((c) => (c === a ? { ...c, ...v } : c)) });
            return (
              <div className="oc-fields" key={a.id}>
                <select
                  aria-label={`Condition type ${i + 1}`}
                  value={a.type}
                  onChange={(e) => {
                    const v = filters.find(
                      (f) => f.type === e.target.value && !d.audience.some((c) => c.id === f.id),
                    );
                    if (v) change({ type: v.type, id: v.id });
                  }}
                >
                  {(['segment', 'tag'] as const).map((t) => (
                    <option
                      key={t}
                      value={t}
                      disabled={
                        t !== a.type &&
                        !filters.some((f) => f.type === t && !d.audience.some((c) => c.id === f.id))
                      }
                    >
                      {t === 'segment' ? 'Segment' : 'Tag'}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Include or exclude"
                  value={a.exclude ? 'exclude' : 'include'}
                  onChange={(e) => change({ exclude: e.target.value === 'exclude' })}
                >
                  <option value="include">{a.type === 'tag' ? 'has' : 'is in'}</option>
                  <option value="exclude">
                    {a.type === 'tag' ? 'does not have' : 'is not in'}
                  </option>
                </select>
                <select
                  aria-label={`Condition ${i + 1}`}
                  value={a.id}
                  onChange={(e) => change({ id: e.target.value })}
                >
                  {!filters.some((f) => f.id === a.id) && <option value={a.id}>Unavailable</option>}
                  {filters
                    .filter(
                      (f) =>
                        f.type === a.type &&
                        (a.id === f.id || !d.audience.some((c) => c.id === f.id)),
                    )
                    .map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.name}
                      </option>
                    ))}
                </select>
                <button
                  aria-label={`Remove condition ${i + 1}`}
                  type="button"
                  onClick={() => update({ audience: d.audience.filter((c) => c !== a) })}
                >
                  ×
                </button>
              </div>
            );
          })}
          <div className="oc-between">
            <select
              aria-label="Add audience"
              value=""
              onChange={(e) => {
                const f = filters.find((v) => v.id === e.target.value);
                if (f)
                  update({ audience: [...d.audience, { id: f.id, type: f.type, exclude: false }] });
              }}
            >
              <option value="">+ Add condition</option>
              {filters
                .filter((f) => !d.audience.some((c) => c.id === f.id))
                .map((f) => (
                  <option value={f.id} key={f.id}>
                    {f.type} · {f.name}
                  </option>
                ))}
            </select>
            <Link to="/segments" search={{ open: 'new' }} target="_blank">
              Create a segment ↗
            </Link>
          </div>
        </>
      )}
      <hr />
      <h2>After tracking starts</h2>
      <p>
        Someone who qualifies stays in the original group even if their tags or segments change
        later.
      </p>
      {d.start === 'question' ? (
        <p>Each flagged question counts separately.</p>
      ) : (
        <label>
          <input
            type="checkbox"
            checked={d.once}
            onChange={(e) => update({ once: e.target.checked })}
          />{' '}
          Count each person only once
        </label>
      )}
    </div>
  );
}
export function Builder({
  options: o,
  plan,
  template,
  done,
  cancel,
  back,
}: {
  options: Options;
  plan: Plan | undefined;
  template: Template;
  done: (id: string) => void;
  cancel: () => void;
  back: () => void;
}) {
  const phone = usePhone();
  const [name, rename] = useState(plan?.name ?? examples.find((e) => e[0] === template)?.[4] ?? '');
  const [naming, setNaming] = useState(!name);
  const [base, set] = useState<Definition>(() => plan?.definition ?? preset(template, o));
  const [draft, stage] = useState<Definition>();
  const [chosen, choose] = useState(template !== 'custom'),
    [target, aim] = useState(template !== 'custom');
  const [custom, customize] = useState(![24, 168, 336, 720].includes(base.hours));
  const [part, open] = useState<number>();
  const d = draft ?? base,
    workspace = useSession().data?.activeWorkspaceId;
  const conflict =
    (d.startSegment && d.startSegment === d.goalSegment) ||
    d.audience.some((a) => a.id === d.startSegment || (a.id === d.goalSegment && !a.exclude));
  const ready =
    !conflict &&
    chosen &&
    target &&
    d.hours > 0 &&
    d.hours <= 8760 &&
    Number.isInteger(d.hours) &&
    (d.start !== 'segment' || !!d.startSegment) &&
    (d.start !== 'workflow' || !!d.workflow) &&
    (d.start !== 'question' || !!d.rule) &&
    (d.start !== 'activity' || !!d.startActivity) &&
    (d.goal !== 'segment' || !!d.goalSegment) &&
    (d.goal !== 'activity' || !!d.goalActivity);
  const [settled, settle] = useState<Definition>();
  useEffect(() => {
    const timer = setTimeout(() => settle(d), 450);
    return () => clearTimeout(timer);
  }, [d]);
  const preview = useQuery({
    queryKey: ['outcome-preview', workspace, d],
    enabled: ready && settled === d,
    staleTime: 60000,
    retry: false,
    queryFn: async ({ signal }) =>
      unwrap(await api.POST('/v1/outcomes/preview', { signal, body: { definition: d } })),
  });
  const save = useMutation({
    mutationFn: async (state: Plan['state']) =>
      unwrap(
        await api.POST('/v1/outcomes', {
          body: {
            name,
            state,
            definition: base,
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
    if (draft) stage(next);
    else set(next);
    save.reset();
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
        {d[key] && !list.some((a) => a.id === d[key]) && (
          <option value={d[key]} disabled>
            Unavailable
          </option>
        )}
        {list.map((v) => (
          <option key={v.id} value={v.id}>
            {v.name}
          </option>
        ))}
      </select>
    );
  }

  const review = () => stage(base);
  const summary = ready
    ? question(d, o)
    : 'Choose a starting event and a goal to see your question.';
  const missingAudience =
    template === 'regular' && !o.segments.some((v) => v.name.toLowerCase() === 'newcomers');
  const canSave = ready && !!name.trim() && !save.isPending;
  const draftButton = (!plan || plan.state === 'draft') && (
    <button
      className="oc-outline"
      type="button"
      disabled={!canSave}
      onClick={() => save.mutate('draft')}
    >
      Save draft
    </button>
  );
  const saveButton = (
    <button
      type="button"
      className="oc-primary"
      disabled={!canSave}
      onClick={() => save.mutate('active')}
    >
      {plan ? 'Save and track' : 'Start tracking'}
    </button>
  );
  const statusButton =
    plan?.state === 'active' || plan?.state === 'paused' ? (
      <button
        type="button"
        disabled={save.isPending}
        onClick={() => save.mutate(plan.state === 'active' ? 'paused' : 'archived')}
      >
        {plan.state === 'active' ? 'Pause' : 'Archive'}
      </button>
    ) : null;
  const form = [
    <div className="oc-fields" key="start">
      <Start
        value={chosen ? d.start : undefined}
        onChange={(start) => {
          choose(true);
          if (d.goal === 'team_reply' && start !== 'question') aim(false);
          update(
            {
              start,
              goal: d.goal === 'team_reply' && start !== 'question' ? 'contribution' : d.goal,
            },
            [
              'startSegment',
              'startSource',
              'workflow',
              'rule',
              'startActivity',
              ...(start === 'question' ? ['follow' as const] : []),
            ],
          );
        }}
      />
      {d.start === 'segment' && pick('startSegment', o.segments, 'Starting segment')}
      {d.start === 'workflow' && pick('workflow', o.workflows, 'Workflow')}
      {d.start === 'question' && pick('rule', o.rules, 'Unanswered question rule')}
      {d.start === 'activity' && (
        <>
          {pick('startSource', o.sources, 'All sources')}
          {pick('startActivity', o.activities, 'Starting activity')}
        </>
      )}
    </div>,
    <button type="button" key="aud" className="oc-aud-button" onClick={review}>
      {audience(d, o)} <span>Edit audience →</span>
    </button>,
    <div key="goal">
      <div className="oc-fields">
        <select
          aria-label="Success"
          value={target ? d.goal : ''}
          onChange={(e) => {
            aim(true);
            update({ goal: e.target.value as Definition['goal'], manual: false }, [
              'source',
              'goalSegment',
              'goalActivity',
            ]);
          }}
        >
          {!target && (
            <option disabled value="">
              Choose a goal
            </option>
          )}
          {Object.entries(goals)
            .filter(([k]) => k !== 'team_reply' || d.start === 'question')
            .map(([k, v]) => (
              <option value={k} key={k}>
                {v}
              </option>
            ))}
        </select>
        {target &&
          (d.goal === 'segment'
            ? pick('goalSegment', o.segments, 'Target segment')
            : d.goal !== 'team_reply' && pick('source', o.sources, 'Any source'))}
      </div>
      {target && d.goal === 'activity' && (
        <div className="oc-fields">{pick('goalActivity', o.activities, 'Qualifying activity')}</div>
      )}
      {target && d.goal === 'segment' && (
        <div className="oc-between">
          <label>
            <input
              type="checkbox"
              checked={d.manual}
              onChange={(e) => update({ manual: e.target.checked })}
            />{' '}
            Count people added by hand
          </label>
          {d.goalSegment && (
            <Link to="/segments" target="_blank" search={{ open: d.goalSegment }}>
              View segment rules ↗
            </Link>
          )}
        </div>
      )}
    </div>,
    <div key="time">
      <div className="oc-period">
        <div className="oc-tabs">
          {[...(d.start === 'question' || d.hours === 24 ? [24] : []), 168, 336, 720].map((n) => (
            <button
              key={n}
              type="button"
              aria-pressed={!custom && d.hours === n}
              onClick={() => {
                customize(false);
                update({ hours: n });
              }}
            >
              {duration(n)}
            </button>
          ))}
          <button type="button" aria-pressed={custom} onClick={() => customize(true)}>
            Custom
          </button>
        </div>
        <small>{chosen ? `from ${startText(d, o)}` : 'from the start'}</small>
      </div>
      {custom && (
        <label>
          <input
            aria-label="Hours"
            type="number"
            min={1}
            max={8760}
            value={d.hours || ''}
            onChange={(e) => update({ hours: Number(e.target.value) })}
          />{' '}
          hours
        </label>
      )}
    </div>,
    <div key="follow">
      {d.start === 'question' ? (
        <p>Track alert delivery separately from the team’s reply.</p>
      ) : (
        <>
          <div className="oc-fields">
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
          <p>
            {d.follow
              ? `We’ll show ${d.action} reports alongside the results.`
              : 'You can link a workflow later.'}
          </p>
        </>
      )}
    </div>,
  ];
  const titles = [
    'When should tracking start?',
    'Who should we include?',
    'What counts as success?',
    'How long should we wait?',
    'Which action should we follow? · Optional',
  ];
  const compact = ['Start', 'Audience', 'Success', 'Time allowed', 'Follow this action'];
  const values = [
    chosen ? startText(d, o) : 'Choose a starting event',
    audience(d, o),
    target
      ? success(d, o) + (d.goal === 'segment' && !d.manual ? ' by meeting its rules' : '')
      : 'Choose a goal',
    duration(d.hours),
    d.start === 'question' ? 'Alert delivery' : d.follow ? label(o.workflows, d.follow) : 'None',
  ];
  const previewPanel = (
    <>
      {ready && preview.data ? (
        <Estimate data={preview.data} d={d} o={o} {...(draft ? {} : { review })} />
      ) : (
        <p>
          {ready
            ? (preview.error?.message ?? 'Estimating recent matches…')
            : conflict
              ? 'Choose different start, audience and target segments.'
              : 'Complete your choices to preview recent matches.'}
        </p>
      )}
      {ready && (!preview.data || preview.isError) && (
        <button
          type="button"
          className="oc-link oc-refresh"
          disabled={preview.isFetching}
          onClick={() => void preview.refetch()}
        >
          Preview recent matches
        </button>
      )}
    </>
  );
  const nameField = (
    <input
      aria-label="Name"
      value={name}
      placeholder="Name your outcome"
      maxLength={160}
      onChange={(e) => rename(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && name.trim()) setNaming(false);
      }}
    />
  );
  const exit = () => (draft ? stage(undefined) : part !== undefined ? open(undefined) : cancel());
  const apply = () => {
    if (draft) {
      set(draft);
      stage(undefined);
    }
    open(undefined);
  };
  return (
    <>
      <PageHeader
        title="Track an outcome"
        summary={name}
        actions={
          <button type="button" className="oc-outline" onClick={cancel}>
            Cancel
          </button>
        }
        phoneBack={
          <button type="button" onClick={exit}>
            ‹ {draft || part !== undefined ? 'Back' : 'Outcomes'}
          </button>
        }
        phoneActions={draft || part !== undefined ? null : draftButton}
      />
      <div className="oc oc-editor" key={draft ? 'audience' : phone ? String(part) : 'editor'}>
        {!phone && (
          <div className="oc-between oc-top">
            <button className="oc-link" type="button" onClick={draft ? exit : plan ? cancel : back}>
              ← {draft ? 'Back to builder' : plan ? 'Back to results' : 'Choose a starting point'}
            </button>
            {draft ? (
              <button type="button" className="oc-link" onClick={() => update({ audience: [] })}>
                Clear conditions
              </button>
            ) : naming ? (
              <>
                {nameField}
                <button type="button" disabled={!name.trim()} onClick={() => setNaming(false)}>
                  Done
                </button>
              </>
            ) : (
              <button type="button" className="oc-link" onClick={() => setNaming(true)}>
                Rename outcome
              </button>
            )}
          </div>
        )}
        {draft ? (
          <div className="oc-split">
            <Audience d={d} o={o} update={update} />
            <aside>
              <small>Audience preview</small>
              {previewPanel}
            </aside>
          </div>
        ) : phone && part === undefined ? (
          <div className="oc-compact">
            {naming ? (
              nameField
            ) : (
              <button type="button" onClick={() => setNaming(true)}>
                <h1>{name}</h1>
              </button>
            )}
            <p>{summary}</p>
            {compact.map((v, i) => (
              <button
                className="oc-choice"
                key={v}
                type="button"
                onClick={() => (i === 1 ? review() : open(i))}
              >
                <span>
                  <small>{v}</small>
                  {values[i]}
                </span>
                ›
              </button>
            ))}
            {previewPanel}
            {statusButton}
          </div>
        ) : (
          <div className="oc-split">
            <div>
              {titles.map((title, i) =>
                phone && i !== part ? null : (
                  <section key={title}>
                    <h3>
                      <span>{i + 1}</span>
                      {title}
                    </h3>
                    {form[i]}
                  </section>
                ),
              )}
            </div>
            {!phone && (
              <aside>
                <small>Your question</small>
                <h1>{summary}</h1>
                <p>
                  {d.audience.length
                    ? `${audience(d, o)} at the start.`
                    : 'Everyone who matches the starting event qualifies.'}
                </p>
                {ready && (
                  <>
                    <hr />
                    <h3>Example</h3>
                    <p>
                      ● Day 1　
                      {d.start === 'first'
                        ? 'Ada posts for the first time'
                        : d.start === 'segment'
                          ? `Jo enters ${label(o.segments, d.startSegment)}`
                          : startText(d, o)}
                    </p>
                    <p className="oc-good">
                      ●{' '}
                      {d.hours >= 96
                        ? `Day ${Math.min(d.goal === 'segment' ? 18 : 4, Math.floor(d.hours / 24))}`
                        : `Within ${duration(d.hours)}`}
                      　
                      {d.start === 'first' && d.goal === 'segment'
                        ? `Ada enters ${label(o.segments, d.goalSegment)}`
                        : d.start === 'segment' && d.goal === 'reply'
                          ? 'Jo replies to another member’s question' +
                            (d.source ? ` on ${label(o.sources, d.source)}` : '')
                          : success(d, o)}
                    </p>
                    <p>
                      {d.goal === 'segment'
                        ? (d.manual
                            ? 'Manual additions count.'
                            : 'Adding someone by hand wouldn’t count.') +
                          ' People already in this segment are excluded.'
                        : d.goal === 'reply'
                          ? 'A new post or a reply to your own question wouldn’t count.'
                          : 'The starting event itself cannot count as success.'}
                    </p>
                  </>
                )}
                {previewPanel}
              </aside>
            )}
          </div>
        )}
        {missingAudience && !d.audience.length && (
          <p role="status">
            This workspace has no Newcomers segment. This example includes all first-time
            contributors unless you edit the audience.
          </p>
        )}
        {save.error && <p role="alert">{save.error.message}</p>}
      </div>
      <MobileActionBar desktopFallback>
        <div className="oc oc-bottom">
          {draft ? (
            <>
              <button type="button" onClick={exit}>
                Discard changes
              </button>
              <button type="button" className="oc-primary" onClick={apply}>
                Apply audience
              </button>
            </>
          ) : phone && part !== undefined ? (
            <button type="button" className="oc-primary" onClick={() => open(undefined)}>
              Done
            </button>
          ) : (
            <>
              <small>
                {phone
                  ? 'No messages will be sent.'
                  : 'Tracking starts when you activate this outcome. This won’t send anything.'}
              </small>
              {!phone && (
                <>
                  {statusButton}
                  {draftButton}
                </>
              )}
              {saveButton}
            </>
          )}
        </div>
      </MobileActionBar>
    </>
  );
}
