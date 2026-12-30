import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { cloneElement, type ReactNode, useEffect, useState } from 'react';
import { api, type Json200, unwrap } from '../api/client.js';
import { useSessionScope } from '../api/screen-request.js';
import { useSession } from '../api/session.js';
import { counted, people } from '../lib/counted.js';
import { isEnter } from '../lib/enter.js';
import { sourceName } from '../lib/language.js';
import { useEditForm } from '../lib/use-edit-form.js';
import { wording } from '../lib/workflow-labels.js';
import { Card } from '../ui/Card.js';
import { Checkbox } from '../ui/Checkbox.js';
import { EditConflicts } from '../ui/EditConflicts.js';
import { inputClass, Select, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { HeldOption } from '../ui/HeldOption.js';
import { Segmented } from '../ui/LogTable.js';
import {
  ActivityIcon,
  Control,
  CrossIcon,
  cx,
  HistoryIcon,
  IconButton,
  MembersIcon,
  Menu,
  MenuItem,
  SegmentsIcon,
} from '../ui/primitives.js';
import { SectionHeading } from '../ui/SectionHeading.js';
import { MobileActionBar, PageHeader, ScrollPage, usePhone } from '../ui/Shell.js';
import { Tile } from '../ui/Tile.js';
import { Toolbar } from '../ui/Toolbar.js';
import {
  EveryoneWorkflow,
  GroupsField,
  LearnChoice,
  SizeCheck,
  usualChange,
} from './OutcomeGroups.js';
import {
  audience,
  canCompare,
  type Definition,
  duration,
  examples,
  goals,
  isTest,
  label,
  letter,
  type Option,
  type Options,
  outcomeSource,
  type Plan,
  preset,
  question,
  startPoint,
  starts,
  startText,
  success,
  type Template,
} from './outcome-model.js';

const hints = {
  milestone: 'Choose an event, award, course or journey milestone.',
  first: 'Their first post, reply or other contribution across linked accounts.',
  segment: 'Choose a saved group such as Champions or Newcomers.',
  activity: 'Choose an activity such as attending a meetup or opening an issue.',
  question: 'Start when an unanswered question matches an alert rule.',
  workflow: 'Count only runs that report a start and identify the member.',
};
export const textLink = 'text-base font-medium text-accent-text hover:underline';
const icons = {
  regular: SegmentsIcon,
  champion: MembersIcon,
  welcome: HistoryIcon,
  question: ActivityIcon,
};

export function Chooser({ choose }: { choose: (key: Template) => void }) {
  return (
    <div className="flex flex-col gap-7 px-4 py-6 md:px-6 md:py-8">
      <div className="flex flex-col gap-1.5">
        <h2 className="text-hero font-semibold text-ink">What would you like to learn?</h2>
        <p className="text-row text-muted">
          Choose an example and change any part of it, or start with your own question.
        </p>
      </div>
      <SectionHeading
        className="relative items-center! rounded-sheet bg-panel px-4 py-4 max-md:flex-col max-md:items-start!"
        title="Start from scratch"
        description="Choose when to start, who to include and what counts as success."
        action={
          <Control
            variant="accent"
            // The whole panel is the button's target. A press scale would
            // shrink that target mid-click, so this one stays still.
            static
            className="after:absolute after:inset-0 after:rounded-sheet"
            onClick={() => choose('custom')}
          >
            Create a custom outcome
          </Control>
        }
      />
      <div>
        <SectionHeading
          className="pb-3"
          title="Editable examples"
          description="You can track a goal without sending a message."
        />
        {examples.map(([key, title, description, type]) => {
          const Icon = icons[key];
          return (
            <button
              type="button"
              className="flex min-h-row w-full items-center gap-3.5 border-b border-rule py-3 text-left first-of-type:border-t hover:bg-wash"
              key={key}
              onClick={() => choose(key)}
            >
              <Tile>
                <Icon />
              </Tile>
              <span className="flex min-w-0 grow flex-col gap-0.5">
                <span className="text-row font-medium text-ink">{title}</span>
                <span className="truncate text-fine text-muted" title={description}>
                  {description}
                </span>
              </span>
              <span className="w-[140px] shrink-0 text-cell text-muted max-md:hidden">{type}</span>
              <span className="shrink-0 text-base font-medium text-accent-text max-md:hidden">
                Use example →
              </span>
            </button>
          );
        })}
      </div>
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
  const chosen = !value
    ? 'Choose a starting event'
    : value === 'first'
      ? 'First contribution across linked accounts'
      : starts[value];
  return (
    <Menu
      align="left"
      label={<span className="grow truncate text-left">{chosen}</span>}
      triggerClassName={cx(inputClass, 'flex w-full items-center gap-2 hover:bg-wash')}
      renderTrigger={(button) =>
        cloneElement(button as React.ReactElement<React.AriaAttributes>, {
          'aria-label': `Start event: ${chosen}`,
        })
      }
    >
      {(close) =>
        (Object.keys(starts) as Definition['start'][]).map((k) => (
          <MenuItem
            key={k}
            selected={value === k}
            onClick={() => {
              onChange(k);
              close();
            }}
          >
            <span className="block text-ink">{starts[k]}</span>
            <span className="block text-fine font-normal text-muted">{hints[k]}</span>
          </MenuItem>
        ))
      }
    </Menu>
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
  const once = d.once && d.start !== 'question';
  const count = (n: number) => (once ? people(n) : counted(n, 'entry', 'entries'));
  const row = (key: string, label: string, value: ReactNode) => (
    <div key={key} className="flex min-h-8 items-center justify-between gap-3 text-base text-ink">
      <span className="truncate" title={label}>
        {label}
      </span>
      <span className="shrink-0 tabular-nums">{value}</span>
    </div>
  );
  return (
    <div className="flex flex-col gap-2">
      {data.eligible !== null && (
        <p className="text-row font-semibold text-ink">
          {count(data.eligible)} would have qualified
        </p>
      )}
      <p className="text-fine text-muted">{data.note}</p>
      {review ? (
        <button type="button" className={cx(textLink, 'self-start')} onClick={review}>
          Review exclusions →
        </button>
      ) : (
        <>
          <div>
            {data.candidates !== null && row('matches', 'Starting matches', data.candidates)}
            {data.breakdown
              ?.filter((b) => b.reason !== 'included')
              .map((b) => row(b.reason, reason(b.reason, d, o), `− ${b.count}`))}
          </div>
          {!!data.examples?.length && (
            <div>
              <SectionHeading level="card" title="Examples" className="py-1" />
              {data.examples
                .filter(
                  (ex, i, all) =>
                    all.findIndex(
                      (other) => other.name === ex.name && other.reason === ex.reason,
                    ) === i,
                )
                .map((ex) =>
                  row(
                    ex.name + ex.reason,
                    ex.name,
                    <span className="text-muted">{reason(ex.reason, d, o)}</span>,
                  ),
                )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

type DefinitionChange = Partial<Definition> | ((current: Definition) => Partial<Definition>);

function Audience({
  d,
  o,
  update,
}: {
  d: Definition;
  o: Options;
  update: (change: DefinitionChange) => void;
}) {
  const filters = [
    ...o.segments.map((v) => ({ ...v, type: 'segment' as const })),
    ...o.tags.map((v) => ({ ...v, type: 'tag' as const })),
  ];
  const [editing, setEditing] = useState(!!d.audience.length);
  return (
    <div className="flex min-w-0 max-w-[720px] flex-col gap-7">
      <div className="flex flex-col gap-4">
        <SectionHeading
          title="Who should we include?"
          description="Check these conditions at the start of tracking for each person."
        />
        <Segmented
          label="Audience"
          value={editing ? 'filter' : 'everyone'}
          onChange={(v) => {
            setEditing(v === 'filter');
            if (v === 'everyone') update({ audience: [] });
          }}
          options={[
            { value: 'everyone', label: 'Everyone' },
            { value: 'filter', label: 'Filter by segment or tag' },
          ]}
        />
        {editing && (
          <>
            <div className="flex flex-wrap items-center gap-3 text-base text-ink">
              Include people who match
              <Segmented
                label="Conditions to match"
                value={d.match}
                onChange={(match) => update({ match })}
                options={[
                  { value: 'all', label: 'All conditions' },
                  { value: 'any', label: 'Any condition' },
                ]}
              />
            </div>
            {d.audience.map((a, i) => {
              const change = (v: Partial<typeof a>) =>
                update(({ audience }) => ({
                  audience: audience.map((c) => (c.id === a.id ? { ...c, ...v } : c)),
                }));
              return (
                <div className="flex items-center gap-2" key={a.id}>
                  <Select
                    label={`Condition type ${i + 1}`}
                    className="flex-1"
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
                          !filters.some(
                            (f) => f.type === t && !d.audience.some((c) => c.id === f.id),
                          )
                        }
                      >
                        {t === 'segment' ? 'Segment' : 'Tag'}
                      </option>
                    ))}
                  </Select>
                  <Select
                    label="Include or exclude"
                    className="flex-1"
                    value={a.exclude ? 'exclude' : 'include'}
                    onChange={(e) => change({ exclude: e.target.value === 'exclude' })}
                  >
                    <option value="include">{a.type === 'tag' ? 'has' : 'is in'}</option>
                    <option value="exclude">
                      {a.type === 'tag' ? 'does not have' : 'is not in'}
                    </option>
                  </Select>
                  <Select
                    label={`Condition ${i + 1}`}
                    className="flex-1"
                    value={a.id}
                    onChange={(e) => change({ id: e.target.value })}
                  >
                    <HeldOption
                      value={a.id}
                      choices={filters.filter((f) => f.type === a.type).map((f) => f.id)}
                      unavailable="Unavailable"
                    />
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
                  </Select>
                  <IconButton
                    label={`Remove condition ${i + 1}`}
                    icon={<CrossIcon />}
                    variant="ghost"
                    onClick={() =>
                      update(({ audience }) => ({
                        audience: audience.filter((c) => c.id !== a.id),
                      }))
                    }
                  />
                </div>
              );
            })}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <Select
                label="Add audience"
                className="w-[180px]"
                value=""
                onChange={(e) => {
                  const f = filters.find((v) => v.id === e.target.value);
                  if (f)
                    update(({ audience }) => ({
                      audience: [...audience, { id: f.id, type: f.type, exclude: false }],
                    }));
                }}
              >
                <option value="">+ Add condition</option>
                {(['segment', 'tag'] as const).map((type) => (
                  <optgroup key={type} label={type === 'segment' ? 'Segments' : 'Tags'}>
                    {filters
                      .filter((f) => f.type === type && !d.audience.some((c) => c.id === f.id))
                      .map((f) => (
                        <option value={f.id} key={f.id}>
                          {f.name}
                        </option>
                      ))}
                  </optgroup>
                ))}
              </Select>
              <Link className={textLink} to="/segments" search={{ open: 'new' }} target="_blank">
                Create a segment ↗
              </Link>
            </div>
          </>
        )}
      </div>
      <div className="flex flex-col gap-4">
        <SectionHeading
          title="After tracking starts"
          description="Someone who qualifies stays in the original group even if their tags or segments change later."
        />
        {d.start === 'question' ? (
          <p className="text-base text-muted">Each flagged question counts separately.</p>
        ) : d.groups ? (
          <p className="text-base text-muted">Each person counts once.</p>
        ) : (
          <Checkbox
            label="Count each person only once"
            checked={d.once}
            onChange={(e) => update({ once: e.target.checked })}
          />
        )}
      </div>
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
  const [seed] = useState(() => preset(template, o));
  const editor = useEditForm(plan?.id ?? template, {
    name: plan?.name ?? examples.find((e) => e[0] === template)?.[4] ?? '',
    definition: plan?.definition ?? seed,
  });
  const { value: name, setValue: rename } = editor.field('name');
  const { value: base, setValue: set } = editor.field('definition');
  // A retry must never silently advance the revision that guards this write.
  const [editing, setEditing] = useState(plan && { id: plan.id, revision: plan.revision });
  const [naming, setNaming] = useState(!name);
  const [draft, stage] = useState(false);
  const audienceEdit = useEditForm(plan?.id ?? template, { definition: base });
  const [chosen, choose] = useState(template !== 'custom'),
    [target, aim] = useState(template !== 'custom');
  const [custom, customize] = useState(![24, 168, 336, 720].includes(base.hours));
  const [part, open] = useState<number>();
  const d = draft ? audienceEdit.values.definition : base,
    workspace = useSession().data?.activeWorkspaceId;
  const sameMilestone =
    d.start === 'milestone' &&
    d.goal === 'milestone' &&
    !!d.startMilestone &&
    d.startMilestone === d.goalMilestone &&
    d.startJourney === d.goalJourney &&
    d.startStep === d.goalStep &&
    d.startSource === d.source;
  const conflict =
    (d.startSegment && d.startSegment === d.goalSegment) ||
    d.audience.some((a) => a.id === d.startSegment || (a.id === d.goalSegment && !a.exclude));
  const badHours = !(d.hours > 0 && d.hours <= 8760 && Number.isInteger(d.hours));
  const questionReady =
    !conflict &&
    !sameMilestone &&
    (d.start !== 'milestone' || !!d.startMilestone) &&
    (d.goal !== 'milestone' || !!d.goalMilestone) &&
    chosen &&
    target &&
    !badHours &&
    (d.start !== 'segment' || !!d.startSegment) &&
    (d.start !== 'workflow' || !!d.workflow) &&
    (d.start !== 'question' || !!d.rule) &&
    (d.start !== 'activity' || !!d.startActivity) &&
    (d.goal !== 'segment' || !!d.goalSegment) &&
    (d.goal !== 'activity' || !!d.goalActivity);
  const ready = questionReady && !d.groups?.some((g) => g.workflow === '');
  const test = isTest(d);
  // The size of change to look for does not change who would have qualified.
  const { change: _change, people: _people, ...matching } = d;
  // Include the saved change so the preview can offer it alongside the presets.
  // Switching among these estimates requires no new audience query.
  const previewDefinition =
    test && plan?.definition.change ? { ...matching, change: plan.definition.change } : matching;
  const [settled, settle] = useState<Definition>();
  useEffect(() => {
    const timer = setTimeout(() => settle(d), 450);
    return () => clearTimeout(timer);
  }, [d]);
  const preview = useQuery({
    queryKey: ['outcome-preview', workspace, previewDefinition],
    enabled: ready && settled === d,
    staleTime: 60000,
    retry: false,
    queryFn: async ({ signal }) =>
      unwrap(
        await api.POST('/v1/outcomes/preview', { signal, body: { definition: previewDefinition } }),
      ),
  });
  const forecast = test ? preview.data?.forecast : undefined;
  const people =
    d.people ?? forecast?.sizes.find((s) => s.change === (d.change ?? usualChange))?.people;
  const client = useQueryClient();
  const current = useSessionScope();
  const save = useMutation({
    mutationFn: async (state: Plan['state']) =>
      unwrap(
        await api.POST('/v1/outcomes', {
          body: {
            name,
            state,
            definition: test
              ? { ...matching, change: d.change ?? usualChange, ...(people ? { people } : {}) }
              : base,
            request_key: crypto.randomUUID(),
            ...editing,
          },
        }),
      ),
    onSuccess: (result) => {
      if (!current()) return;
      if (plan)
        client.setQueriesData<Options>(
          { queryKey: ['outcomes', workspace] },
          (data) =>
            data && {
              ...data,
              plans: data.plans.map((p) => (p.id === result.id ? { ...p, ...result } : p)),
            },
        );
      return done(result.id);
    },
  });
  function update(change: DefinitionChange, drop: (keyof Definition)[] = []) {
    if (save.isPending) return;
    const apply = (current: Definition) => {
      const next = { ...current, ...(typeof change === 'function' ? change(current) : change) };
      // Keep the saved sample on a rename or unchanged save. Recompute it for a new design.
      delete next.people;
      for (const k of drop) delete next[k];
      return next;
    };
    if (draft) audienceEdit.change('definition', apply);
    else set(apply);
    save.reset();
  }
  function pick(
    key:
      | 'startMilestone'
      | 'startJourney'
      | 'startStep'
      | 'goalMilestone'
      | 'goalJourney'
      | 'goalStep'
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
    clear: (keyof Definition)[] = [],
    empty = placeholder,
  ) {
    return (
      <Select
        label={placeholder}
        className="w-full"
        value={d[key] ?? ''}
        onChange={(e) =>
          e.target.value ? update({ [key]: e.target.value }, clear) : update({}, [key, ...clear])
        }
      >
        <option value="">{empty}</option>
        <HeldOption
          value={d[key] ?? ''}
          choices={list.map((v) => v.id)}
          unavailable={
            key === 'source' || key === 'startSource'
              ? `${sourceName(d[key] ?? '')} (unavailable)`
              : 'Unavailable'
          }
        />
        {list.map((v) => (
          <option key={v.id} value={v.id}>
            {v.name}
          </option>
        ))}
      </Select>
    );
  }

  function milestoneFields(side: 'start' | 'goal') {
    const prefix = side === 'start' ? 'Starting' : 'Target';
    const source = side === 'start' ? 'startSource' : 'source';
    const kind = d[`${side}Milestone`],
      journey = d[`${side}Journey`];
    const sources = o.milestones.find((m) => m.id === kind)?.sources ?? [];
    const choices = o.milestones.map(({ id }) => ({
      id,
      name:
        id === 'quiz_taken'
          ? 'Quiz taken'
          : id === 'course_ended'
            ? 'Course enrollment ended'
            : wording(id),
    }));
    return (
      <>
        {pick(`${side}Milestone`, choices, `${prefix} milestone`, [
          source,
          `${side}Journey`,
          `${side}Step`,
        ])}
        {(kind === 'journey_completed' || kind === 'milestone_completed') &&
          pick(`${side}Journey`, o.journeys, `${prefix} journey`, [`${side}Step`], 'Any journey')}
        {kind === 'milestone_completed' &&
          journey &&
          pick(
            `${side}Step`,
            o.journeys.find((j) => j.id === journey)?.steps ?? [],
            `${prefix} step`,
            [],
            'Any step',
          )}
        {/* Keep a saved restriction visible and removable even if its source went away. */}
        {(sources.length > 1 || !!d[source]) &&
          pick(
            source,
            sources.map((id) => ({ id, name: sourceName(id) })),
            `${prefix} source`,
            [],
            'Any source',
          )}
      </>
    );
  }

  const review = () => stage(true);
  function incompleteRule() {
    if (sameMilestone) return 'Choose a different milestone for the goal.';
    if (conflict) return 'Choose different start, audience and target segments.';
    if (chosen && target && badHours) return 'Enter a whole number of hours, from 1 to 8,760.';
  }
  const summary = questionReady
    ? question(d, o)
    : (incompleteRule() ?? 'Choose a starting event and a goal to see your question.');
  function previewHint() {
    if (ready) return preview.error?.message ?? 'Estimating recent matches…';
    if (!questionReady)
      return incompleteRule() ?? 'Complete your choices to preview recent matches.';
    return o.starts.length
      ? 'Choose an action for each group to preview recent matches.'
      : 'Connect a workflow to preview recent matches.';
  }
  const missingAudience =
    template === 'regular' && !o.segments.some((v) => v.name.toLowerCase() === 'newcomers');
  const canSave = ready && !!name.trim() && !save.isPending;
  const acting = (d.groups ?? []).flatMap((g, i) => (g.workflow ? [letter(i)] : []));
  const draftButton = (!plan || plan.state === 'draft') && (
    <Control disabled={!canSave} onClick={() => save.mutate('draft')}>
      Save draft
    </Control>
  );
  const saveButton = (
    <Control
      variant="accent"
      disabled={!canSave || (test && !people)}
      onClick={() => save.mutate('active')}
    >
      {test ? 'Start test' : plan ? 'Save and track' : 'Start tracking'}
    </Control>
  );
  const pair = 'grid gap-2 md:grid-cols-2';
  const form = [
    <div className={pair} key="start">
      <div className={cx(d.start === 'first' && 'md:col-span-2')}>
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
                'startMilestone',
                'startJourney',
                'startStep',
                'startSource',
                'workflow',
                'rule',
                'startActivity',
                ...(start === 'question' ? ['follow' as const] : []),
                ...(canCompare({ ...d, start }) ? [] : (['groups', 'change', 'people'] as const)),
              ],
            );
          }}
        />
      </div>
      {d.start === 'milestone' && milestoneFields('start')}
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
    <button
      type="button"
      key="aud"
      className={cx(
        inputClass,
        'flex w-full items-center justify-between gap-3 text-left hover:bg-wash',
      )}
      onClick={review}
    >
      {audience(d, o)}{' '}
      <span className="shrink-0 font-medium text-accent-text">Edit audience →</span>
    </button>,
    <div key="goal" className="flex flex-col gap-2.5">
      <div className={pair}>
        <Select
          label="Success"
          className={cx('w-full', (!target || d.goal === 'team_reply') && 'md:col-span-2')}
          value={target ? d.goal : ''}
          onChange={(e) => {
            aim(true);
            update({ goal: e.target.value as Definition['goal'], manual: false }, [
              'source',
              'goalSegment',
              'goalMilestone',
              'goalJourney',
              'goalStep',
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
        </Select>
        {target &&
          (d.goal === 'milestone'
            ? milestoneFields('goal')
            : d.goal === 'segment'
              ? pick('goalSegment', o.segments, 'Target segment')
              : d.goal !== 'team_reply' && pick('source', o.sources, 'Any source'))}
        {target &&
          d.goal === 'activity' &&
          pick('goalActivity', o.activities, 'Qualifying activity')}
      </div>
      {target && d.goal === 'segment' && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Checkbox
            label="Count people added by hand"
            checked={d.manual}
            onChange={(e) => update({ manual: e.target.checked })}
          />
          {d.goalSegment && (
            <Link
              className={textLink}
              to="/segments"
              target="_blank"
              search={{ open: d.goalSegment }}
            >
              View segment rules ↗
            </Link>
          )}
        </div>
      )}
    </div>,
    <div key="time" className="flex flex-wrap items-center gap-3 text-base text-muted">
      <Segmented
        label="Time allowed"
        value={custom ? 'custom' : String(d.hours)}
        onChange={(v) => {
          customize(v === 'custom');
          if (v !== 'custom') update({ hours: Number(v) });
        }}
        options={[
          ...[...(d.start === 'question' || d.hours === 24 ? [24] : []), 168, 336, 720].map(
            (n) => ({ value: String(n), label: duration(n) }),
          ),
          { value: 'custom', label: 'Custom' },
        ]}
      />
      {custom && (
        <label className="flex items-center gap-2">
          <TextInput
            aria-label="Hours"
            type="number"
            className="w-20"
            min={1}
            max={8760}
            value={d.hours || ''}
            onChange={(e) => update({ hours: Number(e.target.value) })}
          />
          hours
        </label>
      )}
      <span>{chosen ? `after ${startPoint(d, o)}` : 'after the start'}</span>
    </div>,
    <div key="learn" className="flex flex-col gap-4">
      <LearnChoice d={d} o={o} update={update} />
      {test ? (
        <GroupsField d={d} o={o} clashes={forecast?.clashes ?? []} update={update} />
      ) : d.groups ? (
        <EveryoneWorkflow d={d} o={o} update={update} />
      ) : d.start === 'question' ? (
        <p className="text-base text-muted">
          Track alert delivery separately from the team’s reply.
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          <span className="text-fine text-muted">Action to follow · Optional</span>
          <div className={pair}>
            {pick('follow', o.workflows, 'No workflow')}
            {d.follow && (
              <Select
                label="Action"
                className="w-full"
                value={d.action}
                onChange={(e) => update({ action: e.target.value as Definition['action'] })}
              >
                {['welcome', 'invitation', 'thanks', 'resource', 'contact'].map((a) => (
                  <option key={a} value={a}>
                    {a[0]?.toUpperCase() + a.slice(1)}
                  </option>
                ))}
              </Select>
            )}
          </div>
          <p className="text-fine text-muted">
            {d.follow
              ? `We’ll show ${d.action} reports alongside the results.`
              : 'You can link a workflow later.'}
          </p>
        </div>
      )}
    </div>,
  ];
  const titles = [
    'When should tracking start?',
    'Who should we include?',
    'What counts as success?',
    'How long should we wait?',
    'What do you want to learn?',
  ];
  const compact = ['Start', 'Audience', 'Success', 'Time allowed', 'What to learn'];
  const values = [
    chosen ? startText(d, o) : 'Choose a starting event',
    audience(d, o),
    target
      ? success(d, o) + (d.goal === 'segment' && !d.manual ? ' by meeting its rules' : '')
      : 'Choose a goal',
    duration(d.hours),
    test
      ? `Compare ${d.groups?.length} groups`
      : d.start === 'question'
        ? 'Alert delivery'
        : d.groups?.[0]?.workflow
          ? `Start ${label(o.starts, d.groups[0].workflow)}`
          : d.follow
            ? `Follow ${label(o.workflows, d.follow)}`
            : 'Track everyone',
  ];
  const previewPanel = (
    <>
      {ready && forecast && !draft ? (
        <SizeCheck forecast={forecast} d={d} update={update} />
      ) : ready && preview.data ? (
        <Estimate data={preview.data} d={d} o={o} {...(draft ? {} : { review })} />
      ) : (
        <p className="text-fine text-muted">{previewHint()}</p>
      )}
      {ready && (!preview.data || preview.isError) && (
        <Control
          className="self-start"
          disabled={preview.isFetching}
          onClick={() => void preview.refetch()}
        >
          Preview recent matches
        </Control>
      )}
    </>
  );
  const nameField = (
    <TextInput
      autoFocus={naming}
      aria-label="Name"
      disabled={save.isPending}
      className="w-full md:w-[280px]"
      value={name}
      placeholder="Outcome name"
      maxLength={160}
      onChange={(e) => rename(e.target.value)}
      onKeyDown={(e) => {
        if (isEnter(e) && name.trim()) setNaming(false);
      }}
    />
  );
  const discardAudience = () => {
    audienceEdit.reset();
    stage(false);
  };
  const exit = () => (draft ? discardAudience() : part !== undefined ? open(undefined) : cancel());
  const apply = () => {
    if (draft) {
      set(d);
      discardAudience();
    }
    open(undefined);
  };
  const example = ready && [
    [
      d.hours >= 96 ? 'Day 1' : 'At the start',
      d.start === 'first'
        ? 'Ada posts for the first time'
        : d.start === 'segment'
          ? `Jo enters ${label(o.segments, d.startSegment)}`
          : startText(d, o),
    ],
    [
      d.hours >= 96
        ? `Day ${Math.min(d.goal === 'segment' ? 18 : 4, Math.floor(d.hours / 24))}`
        : `Within ${duration(d.hours)}`,
      d.start === 'first' && d.goal === 'segment'
        ? `Ada enters ${label(o.segments, d.goalSegment)}`
        : d.start === 'segment' && d.goal === 'reply'
          ? 'Jo replies to another member’s question' +
            (d.source ? ` on ${outcomeSource(o, d.source)}` : '')
          : success(d, o),
    ],
  ];
  const split =
    'grid items-start gap-x-12 gap-y-8 px-4 py-6 md:px-6 md:py-8 xl:grid-cols-[minmax(0,1fr)_400px]';
  return (
    <>
      <PageHeader
        title="Track an outcome"
        summary={name}
        actions={<Control onClick={cancel}>Cancel</Control>}
        phoneBack={
          <button type="button" className="text-title text-accent-text" onClick={exit}>
            ‹ {draft || part !== undefined ? 'Back' : 'Outcomes'}
          </button>
        }
        phoneActions={draft || part !== undefined ? null : draftButton}
      />
      {!phone && (
        <Toolbar
          label="Outcome setup"
          end={
            draft ? (
              <Control variant="ghost" onClick={() => update({ audience: [] })}>
                Clear conditions
              </Control>
            ) : naming ? (
              <>
                {nameField}
                <Control disabled={!name.trim()} onClick={() => setNaming(false)}>
                  Done
                </Control>
              </>
            ) : (
              <Control variant="ghost" onClick={() => setNaming(true)}>
                Rename outcome
              </Control>
            )
          }
        >
          <button type="button" className={textLink} onClick={draft ? exit : plan ? cancel : back}>
            ← {draft ? 'Back to builder' : plan ? 'Back to results' : 'Choose a starting point'}
          </button>
        </Toolbar>
      )}
      <EditConflicts
        conflicts={[...new Set([...editor.conflicts, ...audienceEdit.conflicts])]}
        labels={{ name: 'Name', definition: 'Tracking conditions' }}
        disabled={save.isPending}
        reset={() => {
          if (plan) setEditing({ id: plan.id, revision: plan.revision });
          editor.resetConflicts();
          audienceEdit.resetConflicts();
        }}
      />
      <ScrollPage key={draft ? 'audience' : phone ? String(part) : 'editor'}>
        <fieldset disabled={save.isPending} className="contents">
          {draft ? (
            <div className={split}>
              <Audience d={d} o={o} update={update} />
              <Card
                heading={<SectionHeading level="card" as="h2" title="Audience preview" />}
                footer="Tracking starts with new matches. Nobody in this preview will be contacted."
              >
                {previewPanel}
              </Card>
            </div>
          ) : phone && part === undefined ? (
            <div className="flex flex-col gap-4 px-4 py-5">
              {naming ? (
                nameField
              ) : (
                <button type="button" className="text-left" onClick={() => setNaming(true)}>
                  <h1 className="text-hero font-semibold text-ink">{name}</h1>
                </button>
              )}
              <p className="text-base text-muted wrap-anywhere">{summary}</p>
              <div>
                {compact.map((v, i) => (
                  <button
                    className="flex min-h-row w-full items-center justify-between gap-3 border-b border-rule py-2 text-left"
                    key={v}
                    type="button"
                    onClick={() => (i === 1 ? review() : open(i))}
                  >
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="text-fine text-muted">{v}</span>
                      <span className="truncate text-row text-ink">{values[i]}</span>
                    </span>
                    <span aria-hidden="true" className="text-muted">
                      ›
                    </span>
                  </button>
                ))}
              </div>
              <Card label="Recent matches">{previewPanel}</Card>
            </div>
          ) : (
            <div className={split}>
              <ol className="flex min-w-0 max-w-[720px] flex-col gap-7">
                {titles.map((title, i) =>
                  phone && i !== part ? null : (
                    <li key={title} className="flex gap-3">
                      <span
                        aria-hidden="true"
                        className="flex size-6 shrink-0 items-center justify-center rounded-full border border-faint text-fine font-semibold text-ink max-md:hidden"
                      >
                        {i + 1}
                      </span>
                      <div className="flex min-w-0 grow flex-col gap-3">
                        <SectionHeading title={title} />
                        {form[i]}
                      </div>
                    </li>
                  ),
                )}
              </ol>
              {!phone && (
                <Card
                  className="xl:sticky xl:top-8"
                  heading={<SectionHeading level="card" as="h2" title="Your question" />}
                  footer={previewPanel}
                >
                  <div className="flex flex-col gap-3 pb-1">
                    <p className="text-fact font-semibold text-ink wrap-anywhere">{summary}</p>
                    <p className="text-base text-muted">
                      {d.audience.length
                        ? `${audience(d, o)} at the start.`
                        : 'Everyone who matches the starting event qualifies.'}
                    </p>
                    {example && (
                      <>
                        <dl
                          aria-label="Example"
                          className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-base"
                        >
                          {example.map(([when, what]) => (
                            <div key={when} className="contents">
                              <dt className="text-muted">{when}</dt>
                              <dd className="text-ink">{what}</dd>
                            </div>
                          ))}
                        </dl>
                        <p className="text-fine text-muted">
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
                  </div>
                </Card>
              )}
            </div>
          )}
        </fieldset>
        {missingAudience && !d.audience.length && (
          <p role="status" className="px-4 pb-6 text-base text-muted md:px-6">
            This workspace has no Newcomers segment. This example includes all first-time
            contributors unless you edit the audience.
          </p>
        )}
        <ErrorLine className="px-4 pb-6 md:px-6">{save.error?.message}</ErrorLine>
      </ScrollPage>
      <MobileActionBar desktopFallback>
        <div className="flex w-full shrink-0 items-center justify-end gap-2 md:border-t md:border-rule md:px-6 md:py-3">
          {draft ? (
            <>
              <Control onClick={exit}>Discard changes</Control>
              <Control variant="accent" onClick={apply}>
                Apply audience
              </Control>
            </>
          ) : phone && part !== undefined ? (
            <Control variant="accent" onClick={() => open(undefined)}>
              Done
            </Control>
          ) : (
            <>
              <span className="mr-auto text-fine text-muted">
                {acting.length
                  ? test
                    ? `Starting the test runs the chosen workflow for group${acting.length > 1 ? 's' : ''} ${acting.join(', ').replace(/, (?=.$)/, ' and ')}.`
                    : 'This runs the chosen workflow for everyone who qualifies.'
                  : phone
                    ? 'No messages will be sent.'
                    : 'Tracking starts when you activate this outcome. This won’t send anything.'}
              </span>
              {!phone && <>{draftButton}</>}
              {saveButton}
            </>
          )}
        </div>
      </MobileActionBar>
    </>
  );
}
