import { useNavigate, useSearch } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import type { Connection, RoutingRule } from '../../api/client.js';
import {
  useCreateRoutingRule,
  useDeleteRoutingRule,
  useDiscoveredTargets,
  useRoutingRules,
  useSendRoutingTest,
  useUpdateRoutingRule,
} from '../../api/queries.js';
import { useSegments } from '../../api/segments.js';
import { useSession } from '../../api/session.js';
import { isMessagingConnection } from '../../lib/messaging.js';
import type { routingDraftSearch } from '../../lib/routing-draft.js';
import { defaultRoutingSource } from '../../lib/routing-sources.js';
import { useToast } from '../../ui/Toast.js';

export const isSegmentEvent = (type: string) =>
  type === 'segment.entered' || type === 'segment.left';

/** What a rule fires on: a source's activity, or somebody entering or leaving a segment. */
export type Trigger = 'activity' | 'segment';

/** The removable clauses under ONLY IF. */
export type ConditionKey = 'activityTag' | 'actorTag' | 'member' | 'tone';

/**
 * The rule being written, as the sheet holds it.
 *
 * Tags and event types stay separate because custom names can contain commas.
 */
export interface Draft {
  /** Empty means "use the generated name". */
  name: string;
  trigger: Trigger;
  source: string;
  eventTypes: string[];
  tone: string;
  activityTag: string[];
  actorTag: string[];
  member: string;
  segment: string;
  notTeam: boolean;
  organisationTags: string[];
  replyHours: string;
  dmMe: boolean;
  /*
   * Which arm of the destination. A channel and a person are refused for
   * different reasons — `chat:write` against `im:write` — so the kind is kept
   * explicitly rather than guessed from the id.
   */
  destinationKind: 'channel' | 'user';
  channel: string;
  connectionId: string;
}

export type Sheet = null | { mode: 'create' } | { mode: 'edit'; rule: RoutingRule };

const blank = (): Draft => ({
  name: '',
  trigger: 'activity',
  source: 'github',
  eventTypes: [],
  tone: '',
  activityTag: [],
  actorTag: [],
  member: '',
  segment: '',
  notTeam: true,
  organisationTags: [],
  replyHours: '',
  dmMe: false,
  destinationKind: 'channel',
  channel: '',
  connectionId: '',
});

type Search = ReturnType<typeof routingDraftSearch> & { rule?: 'new' };
const useSettingsSearch = (): Search => useSearch({ from: '/settings' });

/**
 * The draft the Activity feed hands over: its filters, and whether it was
 * showing the team. Read from the URL rather than from a store, so the hand-off
 * is a link somebody can send to whoever holds the Slack connection.
 */
function fromSearch(search: Search): Draft {
  return {
    ...blank(),
    trigger: search.segment ? 'segment' : 'activity',
    source: search.source ?? (search.segment || search.member ? '' : 'github'),
    eventTypes: search.type ? [search.type] : [],
    tone: search.tone ?? '',
    activityTag: search.tag === undefined ? [] : [search.tag],
    actorTag: search.actor_tag === undefined ? [] : [search.actor_tag],
    member: search.member ?? '',
    segment: search.segment ?? '',
    notTeam: search.team !== true,
  };
}

function fromRule(rule: RoutingRule): Draft {
  const d = rule.destination;
  return {
    name: rule.name,
    organisationTags: [...(rule.filter.organisation_tags ?? [])],
    replyHours: rule.filter.needs_reply ? String(rule.filter.needs_reply.after_hours) : '',
    dmMe: false,
    trigger:
      rule.segment !== undefined || rule.filter.segment !== undefined ? 'segment' : 'activity',
    source: rule.source ?? '',
    eventTypes: [...rule.eventTypes],
    tone: (rule.filter.tone ?? []).join(','),
    activityTag: [...(rule.filter.activity_tags ?? [])],
    actorTag: [...(rule.filter.tags ?? [])],
    member: rule.filter.member ?? '',
    segment: rule.segment?.id ?? rule.filter.segment ?? '',
    notTeam: rule.filter.not_team !== false,
    destinationKind: d.kind,
    channel: (d.kind === 'user' ? d.userId : d.channelId) ?? '',
    connectionId: d.connectionId,
  };
}

const conditionsIn = (d: Draft): ConditionKey[] =>
  (['activityTag', 'actorTag', 'member', 'tone'] as const).filter((k) => d[k].length > 0);

/** `a,b` → `['a', 'b']`; blank → nothing. */
export const list = (value: string): string[] =>
  value
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v !== '');

function draftFilter(draft: Draft): RoutingRule['filter'] {
  return {
    not_team: draft.notTeam,
    ...(draft.organisationTags.length
      ? { organisation_tags: draft.organisationTags.filter((tag) => tag.trim() !== '') }
      : {}),
    ...(draft.replyHours ? { needs_reply: { after_hours: Number(draft.replyHours) } } : {}),
    ...(list(draft.tone).length > 0
      ? { tone: list(draft.tone) as NonNullable<RoutingRule['filter']['tone']> }
      : {}),
    ...(draft.activityTag.some((tag) => tag !== '')
      ? { activity_tags: draft.activityTag.filter((tag) => tag !== '') }
      : {}),
    ...(draft.actorTag.some((tag) => tag !== '')
      ? { tags: draft.actorTag.filter((tag) => tag !== '') }
      : {}),
    ...(draft.member ? { member: draft.member } : {}),
    ...(draft.trigger === 'segment' && draft.segment ? { segment: draft.segment } : {}),
  };
}

// The API replaces an entire filter. Apply only edited clauses to the latest
// snapshot, including clauses the sheet cannot display. A conflicting edit
// must be resolved by reopening the rule.
export function ruleChanges(
  original: RoutingRule,
  latest: RoutingRule,
  draft: Draft,
  name: string,
) {
  const base = draftFilter(fromRule(original));
  const current = draftFilter(fromRule(latest));
  const next = draftFilter(draft);
  const filter = { ...latest.filter, ...(latest.segment ? { segment: latest.segment.id } : {}) };
  let filterChanged = false;
  // Each clause is a scalar, an ordered array, or a single-key delay.
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const keys = Object.keys({ ...base, ...next }) as (keyof typeof base)[];
  for (const key of keys) {
    if (same(base[key], next[key])) continue;
    if (!same(base[key], current[key]) && !same(next[key], current[key])) return undefined;
    if (next[key] === undefined) delete filter[key];
    else Object.assign(filter, { [key]: next[key] });
    filterChanged = true;
  }
  const renamed = name !== original.name;
  const typesChanged = !same(draft.eventTypes, original.eventTypes);
  if (renamed && latest.name !== original.name && latest.name !== name) return undefined;
  if (
    typesChanged &&
    !same(latest.eventTypes, original.eventTypes) &&
    !same(latest.eventTypes, draft.eventTypes)
  )
    return undefined;
  return {
    ...(renamed ? { name } : {}),
    ...(typesChanged ? { eventTypes: draft.eventTypes } : {}),
    ...(filterChanged ? { filter } : {}),
  };
}

export function useRoutingSettings({
  isOwner,
  connections,
}: {
  isOwner: boolean;
  connections: Connection[];
}) {
  const search = useSettingsSearch();
  const navigate = useNavigate();
  const session = useSession();
  const rules = useRoutingRules(isOwner);
  const create = useCreateRoutingRule();
  const update = useUpdateRoutingRule();
  const remove = useDeleteRoutingRule();
  const test = useSendRoutingTest();
  const toast = useToast();
  // `?rule=new` is the hand-off: the sheet arrives open, already filled in.
  const [sheet, setSheet] = useState<Sheet>(search.rule === 'new' ? { mode: 'create' } : null);
  const [draft, setDraft] = useState<Draft>(() => fromSearch(search));
  // A clause added from "+ Add condition" shows before it holds a value.
  const [added, setAdded] = useState<ConditionKey[]>(() => conditionsIn(fromSearch(search)));
  // Only the first sheet carries the hand-off; a later "New rule" starts blank.
  const [handedOff, setHandedOff] = useState(search.rule === 'new');
  // The hand-off's form was closed or saved, so its address can go.
  const [spent, setSpent] = useState(false);
  // A blocked Back has already moved the browser to the page before this one. It
  // returns a moment later, so replacing the entry then would replace that page's.
  const leaveBlocked = useRef(false);
  /*
   * Whether the draft's source is the form's placeholder rather than a choice
   * somebody (or a hand-off) made. Until the connections load it is GitHub;
   * once they do, it becomes the workspace's own busiest source, so a rule
   * never starts on a source this workspace does not have.
   */
  const [sourceDefaulted, setSourceDefaulted] = useState(
    () => search.source === undefined && !search.segment && !search.member,
  );
  const defaultSource = defaultRoutingSource(connections);
  const [failure, setFailure] = useState<string | null>(null);
  const [archiving, setArchiving] = useState<RoutingRule | null>(null);
  const segments = useSegments(undefined, isOwner);

  useEffect(() => {
    if (!sourceDefaulted || connections.length === 0) return;
    // Resolve the placeholder once. Later changes in volume must not retarget a draft.
    setSourceDefaulted(false);
    setDraft((d) =>
      d.trigger === 'activity' && d.source !== defaultSource ? { ...d, source: defaultSource } : d,
    );
  }, [sourceDefaulted, connections.length, defaultSource]);

  const set = (patch: Partial<Draft>) => {
    if (patch.source !== undefined || patch.eventTypes !== undefined) setSourceDefaulted(false);
    setDraft((d) => ({
      ...d,
      ...(patch.channel !== undefined ? { dmMe: false } : {}),
      ...patch,
      ...(patch.trigger === 'segment' ? { organisationTags: [], replyHours: '' } : {}),
    }));
  };

  const openCreate = (preset: Partial<Draft> = {}) => {
    const next = { ...blank(), source: defaultSource, ...preset };
    setSourceDefaulted(preset.source === undefined && connections.length === 0);
    setDraft(next);
    setAdded([]);
    setFailure(null);
    setHandedOff(false);
    setSheet({ mode: 'create' });
  };
  const openEdit = (rule: RoutingRule) => {
    const next = fromRule(rule);
    setSourceDefaulted(false);
    setDraft(next);
    setAdded(conditionsIn(next));
    setFailure(null);
    setHandedOff(false);
    setSheet({ mode: 'edit', rule });
  };
  const close = () => {
    setSheet(null);
    setFailure(null);
    setHandedOff(false);
    setDraft(blank());
    setAdded([]);
    if (isOwner && handedOff && search.rule === 'new') setSpent(true);
  };

  // The address still names the hand-off, so a reload would open its form again.
  // Clear it once a save settles, because the leave guard blocks navigation until then.
  useEffect(() => {
    if (!spent) return;
    if (search.rule !== 'new' || leaveBlocked.current) setSpent(false);
    else if (sheet === null && !create.isPending && !update.isPending) {
      setSpent(false);
      void navigate({
        to: '/settings',
        search: ({
          rule,
          source,
          type,
          tone,
          tag,
          actor_tag,
          segment,
          member,
          team,
          uncarried,
          ...rest
        }) => ({ ...rest, section: 'routing' }),
        hash: true,
        replace: true,
      });
    }
  }, [spent, search.rule, sheet, create.isPending, update.isPending, navigate]);

  const shownConditions = (['activityTag', 'actorTag', 'member', 'tone'] as const).filter(
    (k) => draft[k].length > 0 || added.includes(k),
  );
  const addCondition = (key: ConditionKey) => setAdded((a) => (a.includes(key) ? a : [...a, key]));
  const removeCondition = (key: ConditionKey) => {
    setAdded((a) => a.filter((k) => k !== key));
    set({ [key]: key === 'activityTag' || key === 'actorTag' ? [] : '' } as Partial<Draft>);
  };

  // The Slack export importer has no posting credentials.
  const destinations = connections.filter(isMessagingConnection);
  const chosen = draft.connectionId === '' ? destinations[0]?.id : draft.connectionId;
  // Never substitute a raw destination ID if provider discovery fails.
  const targets = useDiscoveredTargets(sheet ? chosen : undefined);
  const channels = (targets.data?.targets ?? []).filter(
    (t) => t.kind === 'channel' && t.selectable,
  );
  const people = (targets.data?.targets ?? []).filter((t) => t.kind === 'user' && t.selectable);
  const options = draft.destinationKind === 'user' ? people : channels;
  const chosenOption = options.find((t) => t.id === draft.channel.trim());

  const segmentList = segments.data?.segments ?? [];
  const segmentName = (id: string) => segmentList.find((s) => s.id === id)?.name;

  const isSegment = draft.trigger === 'segment';
  // Segment rules watch arrivals and departures, and take no source clause.
  const incompatible =
    isSegment &&
    Boolean(
      // A condition chip on a segment rule is a conflict even before it holds
      // a value, so an empty clause must block saving too.
      shownConditions.some((key) => key !== 'actorTag') ||
        draft.source ||
        draft.eventTypes.some((type) => !isSegmentEvent(type)) ||
        draft.tone ||
        draft.activityTag.some((tag) => tag !== '') ||
        draft.member ||
        draft.organisationTags.some((tag) => tag.trim() !== '') ||
        draft.replyHours,
    );
  // A reply delay narrows a trigger. It cannot select a source on its own.
  const triggerless = isSegment
    ? draft.segment === ''
    : !draft.source && !draft.member && !draft.organisationTags.some((tag) => tag.trim() !== '');

  const eventTypes = (): string[] =>
    isSegment && draft.eventTypes.length === 0
      ? ['segment.entered', 'segment.left']
      : draft.eventTypes;

  return {
    search,
    session,
    connections,
    defaultSource,
    sheet,
    handedOff,
    onLeaveBlocked: () => {
      leaveBlocked.current = true;
    },
    openCreate,
    openEdit,
    close,
    draft,
    set,
    shownConditions,
    addCondition,
    removeCondition,
    rules,
    create,
    update,
    remove,
    test,
    toast,
    failure,
    setFailure,
    archiving,
    setArchiving,
    destinations,
    chosen,
    channels,
    people,
    targets,
    options,
    chosenOption,
    segmentList,
    segmentName,
    incompatible,
    triggerless,
    filter: () => draftFilter(draft),
    eventTypes,
  };
}
