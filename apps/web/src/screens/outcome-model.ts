import type { Json200 } from '../api/client.js';
import { eventVerb } from '../lib/activity-types.js';
import { sourceName } from '../lib/language.js';
export type Options = Json200<'list_outcomes'> & { activityNames?: Record<string, string> };
export type Plan = Options['plans'][number];
export type Definition = Plan['definition'];
export type Counts = Options['summary'][number] | Json200<'get_outcome_report'>['counts'];
export type Option = { id: string; name: string };
export type Test = NonNullable<Json200<'get_outcome_report'>['test']>;
export const letter = (i: number) => 'ABCD'.charAt(i);
export const isTest = (d: Definition) => (d.groups?.length ?? 0) > 1;
/** Only these starts can put a person in a group. */
export const canCompare = (d: Definition) =>
  ['first', 'activity', 'milestone', 'segment'].includes(d.start);
export const groupName = (g: { name: string | null; workflow: string | null }) =>
  g.name ?? (g.workflow ? 'Unavailable workflow' : 'No action');
/** A rough length of time: "12 days", "6 weeks", "3 months". */
export function span(days: number) {
  const say = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  return days < 21
    ? say(days, 'day')
    : days < 60
      ? say(Math.round(days / 7), 'week')
      : days < 730
        ? say(Math.round(days / 30.4), 'month')
        : say(Math.round(days / 365), 'year');
}
// The picker only knows the latest 5,000 events. Include older saved
// choices in the collision check without making them selectable again.
function activityLabels(o: Options) {
  const ids = new Set(o.activities.map(({ id }) => id));
  for (const { definition } of o.plans) {
    if (definition.start === 'activity' && definition.startActivity)
      ids.add(definition.startActivity);
    if (definition.goal === 'activity' && definition.goalActivity) ids.add(definition.goalActivity);
  }
  const labels = new Map<string, string>();
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const id of ids) {
    // Native options and ordinary text both collapse runs of whitespace.
    const name = eventVerb(id).trim().replace(/\s+/g, ' ');
    labels.set(id, name);
    if (seen.has(name)) ambiguous.add(name);
    seen.add(name);
  }
  for (const [id, name] of labels) if (ambiguous.has(name)) labels.set(id, `${name} · ${id}`);
  return labels;
}

/**
 * The workspace's own choices, with sources and activities named as the rest of
 * the app names them. Hand-added records are not a source somebody can pick.
 */
export const named = (o: Options): Options => {
  const labels = activityLabels(o);
  return {
    ...o,
    activityNames: Object.fromEntries(labels),
    sources: o.sources
      .filter((v) => v.id !== 'self')
      .map((v) => ({ ...v, name: sourceName(v.id) })),
    activities: o.activities.map((v) => ({ ...v, name: labels.get(v.id) ?? v.name })),
  };
};
const activityName = (o: Options, id: string) => {
  const name = o.activityNames?.[id];
  return typeof name === 'string' ? name : eventVerb(id);
};
export const words = (s: string) => s.replaceAll('_', ' ');
// Keep percentages unrounded until display, including for ordering and deltas.
export function rate(v?: Counts | Test['groups'][number]) {
  if (!v) return null;
  const total = 'finished' in v ? v.finished : v.met + v.missed;
  return total ? (100 * v.met) / total : null;
}
export const displayRate = (score: number | null) =>
  score === null ? '—' : `${Math.round(score)}%`;

// Subtracting rates can put an exact half point just below the rounding boundary.
export function pointSize(delta: number) {
  const magnitude = Math.abs(delta);
  const whole = Math.round(magnitude + 100 * Number.EPSILON);
  // A small but real change still needs a direction and a nonzero label.
  return whole || Number(magnitude.toPrecision(1));
}
export function pointLabel(delta: number, unit = 'point') {
  const n = pointSize(delta);
  return `${n} ${n === 1 ? unit : `${unit}s`}`;
}
export const duration = (hours: number) =>
  hours === 1
    ? '1 hour'
    : hours === 24
      ? '24 hours'
      : hours % 24
        ? `${hours} hours`
        : `${hours / 24} days`;
export const goals = {
  contribution: 'Make a contribution',
  activity: 'Record an activity',
  milestone: 'Reach a milestone',
  segment: 'Enter a segment',
  reply: 'Reply to another member’s question',
  team_reply: 'Team replies in the same thread',
};
export const starts = {
  first: 'First contribution',
  activity: 'Specific activity',
  milestone: 'Reaches a milestone',
  segment: 'Enters a segment',
  question: 'Unanswered question flagged',
  workflow: 'Workflow starts for a member',
};
// Goal, start and the phrase after “within … of”.
function milestoneText(d: Definition, o: Options, form: 0 | 1 | 2) {
  const side = form === 0 ? 'goal' : 'start';
  const kind = d[`${side}Milestone`],
    journey = d[`${side}Journey`],
    step = d[`${side}Step`];
  const source = side === 'start' ? d.startSource : d.source;
  const selected = o.journeys.find((j) => j.id === journey);
  const where = journey ? `the ${selected?.name ?? 'Unavailable'} journey` : 'a journey';
  const what = step ? `“${label(selected?.steps ?? [], step)}”` : 'a milestone';
  const phrases = {
    event_registered: ['Register', 'Registers', 'registering', 'for an event'],
    event_unregistered: ['Cancel', 'Cancels', 'cancelling', 'an event registration'],
    event_attended: ['Attend', 'Attends', 'attending', 'an event'],
    event_checked_in: ['Check', 'Checks', 'checking', 'in to an event'],
    award_given: ['Receive', 'Receives', 'receiving', 'an award'],
    course_enrolled: ['Enroll', 'Enrolls', 'enrolling', 'in a course'],
    course_completed: ['Complete', 'Completes', 'completing', 'a course'],
    course_ended: ['End', 'Ends', 'ending', 'a course enrollment'],
    certificate_issued: ['Receive', 'Receives', 'receiving', 'a certificate'],
    certificate_revoked: ['Have', 'Has', 'having', 'a certificate revoked'],
    onboarding_completed: ['Complete', 'Completes', 'completing', 'onboarding'],
    quiz_passed: ['Pass', 'Passes', 'passing', 'a quiz'],
    quiz_taken: ['Take', 'Takes', 'taking', 'a quiz'],
    journey_completed: ['Complete', 'Completes', 'completing', where],
    milestone_completed: ['Reach', 'Reaches', 'reaching', journey ? `${what} in ${where}` : what],
  };
  const phrase = phrases[kind ?? 'milestone_completed'];
  return `${phrase[form]} ${phrase[3]}${source ? ` on ${sourceName(source)}` : ''}`;
}

export function goal(d: Definition, o: Options) {
  if (d.goal === 'milestone') return `${success(d, o)} within ${duration(d.hours)}`;
  return (
    (d.goal === 'segment'
      ? `Enter ${o.segments.find((s) => s.id === d.goalSegment)?.name ?? 'a segment'}`
      : d.goal === 'activity'
        ? `Record ${d.goalActivity ? `“${activityName(o, d.goalActivity)}”` : 'an activity'}`
        : goals[d.goal]) +
    (d.source && (d.goal === 'activity' || d.goal === 'reply' || d.goal === 'contribution')
      ? ` on ${outcomeSource(o, d.source)}`
      : '') +
    ' within ' +
    duration(d.hours)
  );
}
export const blank: Definition = {
  start: 'first',
  goal: 'contribution',
  hours: 336,
  audience: [],
  match: 'all',
  manual: false,
  action: 'welcome',
  once: true,
};

export const examples = [
  [
    'regular',
    'Do newcomers become regulars?',
    'First contribution → Enter the Regulars segment within 30 days',
    'Segment entry',
    'Newcomers to Regulars',
  ],
  [
    'champion',
    'Do champions help other members?',
    'Enter Champions → Reply to someone else’s question within 14 days',
    'Specific activity',
    'Champions helping others',
  ],
  [
    'welcome',
    'Do first-time contributors come back?',
    'First contribution → Contribute again within 14 days',
    'Repeat contribution',
    'First-time contributor welcomes',
  ],
  [
    'question',
    'Do unanswered questions get a team reply?',
    'Question flagged → Team replies in the same thread within 24 hours',
    'Team reply',
    'Unanswered questions',
  ],
] as const;
export type Template = (typeof examples)[number][0] | 'custom' | 'edit';
export function preset(t: Template, o: Options): Definition {
  const find = (list: Option[], label: string) =>
    list.find((a) => a.name.toLowerCase() === label.toLowerCase())?.id;
  const newcomers = find(o.segments, 'Newcomers'),
    regulars = find(o.segments, 'Regulars'),
    staff = find(o.tags, 'Staff'),
    champions = find(o.segments, 'Champions'),
    mentor = find(o.tags, 'Mentor'),
    source = find(o.sources, 'Discourse');
  const audience: Definition['audience'] = [];
  if (t === 'regular') {
    if (newcomers) audience.push({ type: 'segment', id: newcomers, exclude: false });
    if (staff) audience.push({ type: 'tag', id: staff, exclude: true });
    const follow = find(o.workflows, 'Welcome first-time contributors');
    return {
      ...blank,
      goal: 'segment',
      hours: 720,
      audience,
      ...(regulars ? { goalSegment: regulars } : {}),
      ...(follow ? { follow } : {}),
    };
  }
  if (t === 'champion') {
    if (mentor) audience.push({ type: 'tag', id: mentor, exclude: false });
    return {
      ...blank,
      start: 'segment',
      goal: 'reply',
      audience,
      ...(champions ? { startSegment: champions } : {}),
      ...(source ? { source } : {}),
    };
  }
  if (t === 'question') return { ...blank, start: 'question', goal: 'team_reply', hours: 24 };
  return blank;
}
export const label = (list: Option[], id?: string) =>
  list.find((v) => v.id === id)?.name ?? 'Unavailable';
// Saved rules keep their source kind after a connection leaves the active picker.
export const outcomeSource = (o: Options, kind: string) =>
  o.sources.find((v) => v.id === kind)?.name ?? sourceName(kind);
export function audience(d: Definition, o: Options) {
  return (
    d.audience
      .map(
        (c) =>
          (c.type === 'tag'
            ? c.exclude
              ? 'Without tag '
              : 'Tagged '
            : c.exclude
              ? 'Outside '
              : 'In ') + label(c.type === 'tag' ? o.tags : o.segments, c.id),
      )
      .map((v, i) => (i ? v.charAt(0).toLowerCase() + v.slice(1) : v))
      .join(d.match === 'all' ? ' and ' : ' or ') || 'Everyone who matches'
  );
}
export function startText(d: Definition, o: Options) {
  switch (d.start) {
    case 'milestone':
      return milestoneText(d, o, 1);
    case 'first':
      return 'First contribution';
    case 'question':
      return d.rule ? label(o.rules, d.rule) : starts.question;
    case 'segment':
      return d.startSegment ? `Enter ${label(o.segments, d.startSegment)}` : starts.segment;
    case 'workflow':
      return d.workflow ? `${label(o.workflows, d.workflow)} starts` : starts.workflow;
    case 'activity':
      return (
        (d.startActivity ? activityName(o, d.startActivity) : starts.activity) +
        (d.startSource ? ` on ${outcomeSource(o, d.startSource)}` : '')
      );
  }
}
/** The start, worded to follow "within 1 hour of". Segment names are never bent to fit. */
export function startPoint(d: Definition, o: Options) {
  switch (d.start) {
    case 'milestone':
      return milestoneText(d, o, 2);
    case 'first':
      return 'their first contribution';
    case 'question':
      return 'the alert';
    case 'segment':
      return `entering ${d.startSegment ? label(o.segments, d.startSegment) : 'a segment'}`;
    case 'workflow':
      return d.workflow ? `the start of ${label(o.workflows, d.workflow)}` : 'the workflow start';
    case 'activity':
      return (
        (d.startActivity ? `“${activityName(o, d.startActivity)}”` : 'the activity') +
        (d.startSource ? ` on ${outcomeSource(o, d.startSource)}` : '')
      );
  }
}
export function success(d: Definition, o: Options) {
  if (d.goal === 'milestone') return milestoneText(d, o, 0);
  const verb =
    d.goal === 'segment'
      ? d.goalSegment
        ? `Enter ${label(o.segments, d.goalSegment)}`
        : 'Enter a segment'
      : d.goal === 'activity' && d.goalActivity
        ? activityName(o, d.goalActivity)
        : d.goal === 'contribution' && d.start === 'first'
          ? 'Contribute again'
          : goals[d.goal];
  return verb + (d.source ? ` on ${outcomeSource(o, d.source)}` : '');
}
export function question(d: Definition, o: Options) {
  const when = ` within ${duration(d.hours)} of ${startPoint(d, o)}?`;
  if (d.goal === 'team_reply') return `Does the team reply in the same thread${when}`;
  const goal =
    d.goal === 'activity' && d.goalActivity
      ? `record “${activityName(o, d.goalActivity)}”` +
        (d.source ? ` on ${outcomeSource(o, d.source)}` : '')
      : success(d, o).replace(/^./, (c) => c.toLowerCase());
  if (!d.groups || !isTest(d)) return `Do members ${goal}${when}`;
  const actions = d.groups.filter((g) => g.workflow);
  const one = actions.length === 1 && o.starts.find((s) => s.id === actions[0]?.workflow);
  return one
    ? `Does “${one.name}” help members ${goal}${when}`
    : `Which action helps members ${goal}${when}`;
}
export const measured = (c?: Counts) => (c ? c.met + c.missed : 0);
