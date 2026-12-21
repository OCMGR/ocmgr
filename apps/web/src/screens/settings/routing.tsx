import { ROUTING_RULE_TEMPLATES, SourceKind } from '@ocmgr/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useSearch } from '@tanstack/react-router';
import { type ReactNode, type Ref, useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  api,
  type Connection,
  type RoutingRule,
  type RoutingRuleList,
  unwrap,
} from '../../api/client.js';
import { useEventSubscriptions } from '../../api/event-subscriptions.js';
import {
  useAllTags,
  useConnections,
  useDestinations,
  useDiscoveredTargets,
} from '../../api/queries.js';
import { verifyConnection } from '../../api/verification.js';
import { docsUrl } from '../../lib/docs.js';
import { sourceName } from '../../lib/language.js';
import { messagingLabel, provider, readableRuleName } from '../../lib/messaging.js';
import { connectionHref } from '../../lib/redirect.js';
import { routingSourceGroups } from '../../lib/routing-sources.js';
import { ago } from '../../lib/since.js';
import { uiErrorMessage, uiErrorText } from '../../lib/ui-error-text.js';
import { Confirm } from '../../ui/Confirm.js';
import { Field, inputClass } from '../../ui/Field.js';
import { MemberCondition } from '../../ui/MemberCondition.js';
import { Overlay } from '../../ui/Overlay.js';
import {
  ChevronDown,
  Control,
  CrossIcon,
  cx,
  MoreIcon,
  SWITCH_KNOB,
  SWITCH_TRACK,
} from '../../ui/primitives.js';
import { SettingsLeaveGuard } from '../../ui/SettingsLeaveGuard.js';
import { grouped, usePhone } from '../../ui/Shell.js';
import {
  DestinationSummary,
  MessagingConnectionSelect,
  SlackTargetPicker,
} from '../../ui/SlackTargetPicker.js';
import { SourceIcon } from '../../ui/SourceIcon.js';
import { useToast } from '../../ui/Toast.js';
import { Tooltip, tooltipOwnsKey } from '../../ui/Tooltip.js';
import { popoverOwnsKey, usePopover } from '../../ui/usePopover.js';
import { eventVerb, SOURCE_TYPES } from '../Activity.js';
import { AgentRules } from './agent-rules.js';
import { message } from './shared.js';
import '../plumbing-mobile.css';
import { type ConditionKey, type Draft, list, useRoutingSettings } from './use-routing.js';

const TONES = ['positive', 'neutral', 'negative', 'mixed'] as const;

export function RoutingSettings({ isOwner }: { isOwner: boolean }) {
  const connections = useConnections();
  return (
    <Routing
      isOwner={isOwner}
      connections={connections.data?.connections ?? []}
      connectionQuery={connections}
    />
  );
}

// ---------------------------------------------------------------------------
// Sentences
// ---------------------------------------------------------------------------

const orList = (parts: string[]): string =>
  parts.length <= 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} or ${parts.at(-1)}`;

/*
 * The Activity feed's past-tense verbs ("Opened an issue"), turned to the
 * present a rule is written in ("opens an issue"). Derived from the feed's own
 * table so the two screens call an event the same thing.
 */
const PRESENT: [RegExp, string][] = [
  [/^Opened /, 'opens '],
  [/^Posted /, 'posts '],
  [/^Replied/, 'replies'],
  [/^Reacted/, 'reacts'],
  [/^Started /, 'starts '],
  [/^Liked /, 'likes '],
  [/^Left /, 'leaves '],
  [/^Reviewed /, 'reviews '],
  [/^Pushed /, 'pushes '],
  [/^Starred /, 'stars '],
  [/^Forked /, 'forks '],
  [/^Joined/, 'joins'],
  [/^Was /, 'is '],
  [/^Is /, 'is '],
  [/^Asked /, 'asks '],
  [/^Answered /, 'answers '],
  [/^Published /, 'publishes '],
  [/^Registered /, 'registers '],
  [/^Attended /, 'attends '],
  [/^Cancelled /, 'cancels '],
  [/^Created /, 'creates '],
  [/^Hosted /, 'hosts '],
  [/^RSVPed /, 'RSVPs '],
  [/^Submitted /, 'submits '],
  [/^Shared /, 'shares '],
  [/^Had /, 'has '],
  [/^Signed /, 'signs '],
];

export function presentVerb(type: string): string {
  const past = eventVerb(type);
  for (const [pattern, present] of PRESENT) {
    if (pattern.test(past)) return past.replace(pattern, present);
  }
  const words = type.replace(/[._]+/g, ' ').trim();
  return `has ${/^[aeiou]/i.test(words) ? 'an' : 'a'} ${words} event`;
}

/** "opened an issue", for the card preview. */
const pastVerb = (type: string): string => eventVerb(type).replace(/^./, (c) => c.toLowerCase());

/**
 * One line saying what a rule fires on: "When someone in the community opens
 * an issue on GitHub". Assembled from the rule's own fields; ids the server
 * names in `referenceLabels` are shown by name.
 */
type SentencePart = { text: string; emphasis: boolean };
function ruleSentenceParts(rule: RoutingRule): SentencePart[] {
  const f = rule.filter;
  const label = (id: string) =>
    rule.referenceLabels?.[id] ?? (/^[a-f0-9-]{36}$/i.test(id) ? 'Saved condition' : id);
  const parts: SentencePart[] = [];
  const add = (text: string, emphasis = false) => parts.push({ text, emphasis });
  const who =
    rule.member?.name ??
    (f.member !== undefined
      ? 'this member'
      : f.not_team === false
        ? 'anyone'
        : 'someone in the community');
  add('When ');
  add(who, true);
  if (rule.segment !== undefined || f.segment !== undefined) {
    const name = rule.segment?.name ?? label(f.segment ?? '');
    const enters = rule.eventTypes.includes('segment.entered');
    const leaves = rule.eventTypes.includes('segment.left');
    add(` ${enters === leaves ? 'joins or leaves' : enters ? 'joins' : 'leaves'} the `);
    add(name, true);
    add(' segment');
  } else {
    add(' ');
    add(
      rule.eventTypes.length === 0 ? 'does anything' : orList(rule.eventTypes.map(presentVerb)),
      true,
    );
    if (rule.source !== undefined) {
      add(' on ');
      add(sourceName(rule.source), true);
    }
  }
  const where = [
    ...(f.repo_names ?? []),
    ...(f.channel_ids ?? []).map((c) => `#${label(c).replace(/^#/, '')}`),
    ...(f.category_ids ?? []).map(label),
  ];
  if (where.length) {
    add(' in ');
    add(orList(where), true);
  }
  if (f.first_time_contributor) {
    add(' ');
    add('for the first time', true);
  }
  if (f.activity_tags?.length) {
    add(', tagged ');
    add(orList(f.activity_tags.map(label)), true);
  }
  if (f.tone?.length) {
    add(', in a ');
    add(orList(f.tone), true);
    add(' tone');
  }
  if (f.tags?.length) {
    add(', if they are tagged ');
    add(orList(f.tags.map(label)), true);
  }
  if (f.organisation_tags?.length) {
    add(' at organizations tagged ');
    add(orList(f.organisation_tags.map(label)), true);
  }
  if (f.needs_reply) {
    add(', and ');
    add(`the question has no reply past ${f.needs_reply.after_hours} h`, true);
  }
  return parts;
}

export function ruleSentence(rule: RoutingRule): string {
  return ruleSentenceParts(rule)
    .map((p) => p.text)
    .join('');
}

/** Keep the narrowing conditions visible beside the compact source and trigger. */
function ruleFilterSummary(rule: RoutingRule): { key: string; text: string }[] {
  const f = rule.filter;
  const label = (id: string) =>
    rule.referenceLabels?.[id] ?? (/^[a-f0-9-]{36}$/i.test(id) ? 'Saved condition' : id);
  return [
    { key: 'member', text: f.member ? (rule.member?.name ?? label(f.member)) : '' },
    { key: 'repo_names', text: orList(f.repo_names ?? []) },
    {
      key: 'channel_ids',
      text: orList((f.channel_ids ?? []).map((id) => `#${label(id).replace(/^#/, '')}`)),
    },
    { key: 'category_ids', text: orList((f.category_ids ?? []).map(label)) },
    {
      key: 'first_time_contributor',
      text: f.first_time_contributor ? 'First-time contributor' : '',
    },
    {
      key: 'activity_tags',
      text: f.activity_tags?.length ? `Activity tagged ${orList(f.activity_tags.map(label))}` : '',
    },
    { key: 'tone', text: f.tone?.length ? `${orList(f.tone)} tone` : '' },
    { key: 'tags', text: f.tags?.length ? `Members tagged ${orList(f.tags.map(label))}` : '' },
    {
      key: 'organisation_tags',
      text: f.organisation_tags?.length
        ? `Orgs tagged ${orList(f.organisation_tags.map(label))}`
        : '',
    },
  ].filter(({ text }) => text !== '');
}

function recipientLabel(rule: RoutingRule): string {
  const d = rule.destination;
  // A legacy viewer-relative label must not claim to identify a different viewer.
  return (d.userName === 'me' ? undefined : d.userName) ?? 'Saved colleague';
}

/**
 * `#support` or `DM · Ada` — what a rule's destination is called on a screen.
 *
 */
export function destinationLabel(rule: RoutingRule): string {
  const d = rule.destination;
  return d.kind === 'user'
    ? `DM · ${recipientLabel(rule)}`
    : d.channelName
      ? `#${d.channelName}`
      : 'Saved channel';
}

/**
 * The vendor's reason, in plain words, and the fix where there is one. Slack's
 * code is kept in the row's tooltip; a reason this does not recognise is shown
 * as it came.
 */
export function plainFailure(reason: string): { text: string; fix?: 'reconnect' | 'edit' } {
  const code = /^([a-z_]+)(?::|$)/.exec(reason)?.[1] ?? '';
  const needs = /\(needs ([^)]+)\)/.exec(reason)?.[1];
  if (/is not on your team/.test(reason))
    return { text: 'This person is not on your team, so they cannot be messaged.', fix: 'edit' };
  if (/missing from the synced roster|is not anybody this workspace has ingested/.test(reason))
    return {
      text: 'This person is not in the synced roster. Sync the connection, then choose a colleague.',
      fix: 'edit',
    };
  switch (code) {
    case 'missing_scope':
      return {
        text:
          needs !== undefined
            ? `The Slack app is missing the ${needs} scope.`
            : 'The Slack app is missing a permission.',
        fix: 'reconnect',
      };
    case 'not_authed':
    case 'invalid_auth':
    case 'token_revoked':
    case 'account_inactive':
    case 'org_login_required':
      return { text: 'Slack no longer accepts this connection.', fix: 'reconnect' };
    case 'held_too_long':
      return { text: 'This card waited over 24 hours for posting permission.' };
    case 'teams_reconnect':
      return { text: 'Reconnect Microsoft Teams.', fix: 'reconnect' };
    case 'teams_forbidden':
      return { text: 'Check Microsoft Graph permissions and team access.', fix: 'reconnect' };
    case 'teams_self_dm':
      return {
        text: 'Choose a colleague or connect Teams with a separate sender account.',
        fix: 'edit',
      };
    case 'teams_not_member':
      return { text: 'This person is no longer on the Microsoft Teams roster.', fix: 'edit' };
    case 'teams_not_found':
      return { text: 'This Teams conversation could not be found.', fix: 'edit' };
    case 'not_in_channel':
      return { text: 'The Slack app is not in this channel. Invite it from Slack.' };
    case 'channel_not_found':
      return { text: 'This channel no longer exists.', fix: 'edit' };
    case 'is_archived':
      return { text: 'This channel is archived.', fix: 'edit' };
    case 'cannot_dm_bot':
    case 'is_bot':
      return { text: 'This is an app, not a person.', fix: 'edit' };
    case 'user_not_found':
    case 'users_not_found':
    case 'user_disabled':
    case 'user_not_visible':
      return { text: 'Slack cannot reach this person.', fix: 'edit' };
    default:
      return { text: reason };
  }
}

/** What a rule is called when nobody has named it. */
function generatedName(
  draft: Draft,
  ctx: { segmentName?: string | undefined; destination?: string | undefined },
): string {
  const what =
    draft.trigger === 'segment'
      ? `${ctx.segmentName ?? 'Segment'} joins and leaves`
      : draft.source === ''
        ? 'Member activity'
        : list(draft.eventType).length > 0
          ? `${sourceName(draft.source)} · ${list(draft.eventType).map(eventVerb).join(', ')}`
          : `${sourceName(draft.source)} activity`;
  return ctx.destination !== undefined ? `${what} → ${ctx.destination}` : what;
}

// ---------------------------------------------------------------------------
// Routing to Slack
// ---------------------------------------------------------------------------

/**
 * The routing section: what is being sent where, and whether it is arriving.
 *
 * Three decisions worth stating, because each is the opposite of the obvious
 * one:
 *
 * 1. **A new rule is created switched off.** Routing is the feature that puts
 *    messages in front of a whole team, and "I clicked Create and it started
 *    posting" is not a first experience anybody wants. The row that appears has
 *    a switch, and *Send a test message* sits in its menu.
 * 2. **A rule that cannot post says so on its own row**, with the reason in
 *    plain words and the fix beside it. `skipped` deliveries are the number
 *    that matters: a wall of them is a misconfigured rule, and an empty list is
 *    a quiet week.
 * 3. **Only Slack Web API and Teams connections are offered as destinations.** A
 *    `slack-export` import is a ZIP file with no token; offering it and failing
 *    later would be a form asking a question with a wrong answer on it.
 */
export function Routing({
  isOwner,
  connections,
  connectionQuery,
}: {
  isOwner: boolean;
  connections: Connection[];
  connectionQuery?: ReturnType<typeof useConnections>;
}) {
  const phone = usePhone();
  const state = useRoutingSettings({ isOwner, connections });
  const {
    sheet,
    openCreate,
    openEdit,
    draft,
    rules,
    create,
    update,
    remove,
    test,
    toast,
    archiving,
    setArchiving,
  } = state;

  const search = useSearch({ from: '/settings' });
  const agentDestinations = useDestinations();
  const subscriptions = useEventSubscriptions();
  const [templatesOpen, setTemplatesOpen] = useState(phone);
  const agentsShown =
    !isOwner ||
    (search.rule !== 'new' &&
      (search.routing_view === 'agents' ||
        !!search.agent ||
        !!search.subscriber ||
        !!search.grant ||
        !!search.subscription));
  const closeDraft = useRef(state.close);
  closeDraft.current = state.close;
  useEffect(() => {
    if (agentsShown) closeDraft.current();
  }, [agentsShown]);
  const agentCount =
    agentDestinations.data && subscriptions.data
      ? agentDestinations.data.destinations.filter((d) => d.type === 'claude_routine').length +
        subscriptions.data.subscriptions.length
      : undefined;
  const readiness = rules.data?.readiness ?? state.destinations.map(connectionReadiness);
  const kinds = new Set(readiness.map(messagingKind));
  const providers =
    kinds.size === 2 || rules.data?.readiness?.length === 0
      ? 'Slack or Teams'
      : kinds.has('teams')
        ? 'Teams'
        : 'Slack';
  const messagingTab =
    kinds.size === 2
      ? 'Slack & Teams'
      : rules.data?.readiness?.length === 0
        ? 'Messaging'
        : providers;
  const tabs = (
    <nav
      aria-label="Routing views"
      className="flex h-10 gap-7 border-b border-rule text-cell max-md:gap-4"
    >
      {isOwner && (
        <Link
          to="/settings"
          search={{ section: 'routing' }}
          activeOptions={{ exact: true, includeSearch: true }}
          aria-current={!agentsShown ? 'page' : undefined}
          className={cx(
            'flex items-center gap-2 border-b-2',
            !agentsShown ? 'border-accent font-semibold' : 'border-transparent text-muted',
          )}
        >
          {messagingTab} rules{' '}
          <span className="text-fine font-normal text-muted">
            {rules.data?.rules.length ?? '—'}
          </span>
        </Link>
      )}
      <Link
        to="/settings"
        search={{ section: 'routing', routing_view: 'agents' }}
        activeOptions={{ exact: true, includeSearch: true }}
        aria-current={agentsShown ? 'page' : undefined}
        className={cx(
          'flex items-center gap-2 border-b-2',
          agentsShown ? 'border-accent font-semibold' : 'border-transparent text-muted',
        )}
      >
        Agent rules <span className="text-fine font-normal text-muted">{agentCount ?? '—'}</span>
      </Link>
    </nav>
  );

  const [confirmRule, setConfirmRule] = useState<RoutingRule | null>(null);
  const [joinRule, setJoinRule] = useState<RoutingRule | null>(null);
  const [sampleRule, setSampleRule] = useState<RoutingRule | null>(null);
  const pendingRule = confirmRule ?? joinRule ?? sampleRule;
  const pendingConnection = state.destinations.find(
    (c) => c.id === pendingRule?.destination.connectionId,
  );
  const pendingDiscovery = useDiscoveredTargets(pendingConnection?.id);
  const lookupFailed = pendingDiscovery.isError || pendingDiscovery.data?.ok === false;
  const verifying =
    !pendingConnection || pendingDiscovery.isPending || pendingDiscovery.isFetching || lookupFailed;
  const saved = pendingRule?.destination;
  const currentTarget = pendingDiscovery.data?.targets.find((t) =>
    saved?.kind === 'user'
      ? t.kind === 'user' && t.id === saved.userId
      : t.kind === 'channel' && t.id === saved?.channelId,
  );
  const confirmedLabel = currentTarget
    ? currentTarget.kind === 'user'
      ? `DM · ${currentTarget.name}`
      : `#${currentTarget.name}`
    : pendingRule
      ? destinationLabel(pendingRule)
      : '';
  const confirmation =
    pendingRule &&
    (lookupFailed ? (
      <span className="block text-cell" role="alert">
        Could not verify the destination.{' '}
        {pendingDiscovery.error
          ? uiErrorMessage(pendingDiscovery.error)
          : uiErrorText(pendingDiscovery.data?.message ?? '')}{' '}
        <button
          type="button"
          className="text-accent-text"
          onClick={() => void pendingDiscovery.refetch()}
        >
          Try again
        </button>
      </span>
    ) : pendingConnection ? (
      <>
        <DestinationSummary
          connection={pendingConnection}
          details={pendingDiscovery.data ? (pendingDiscovery.data.details ?? {}) : undefined}
          target={confirmedLabel}
        />
        {/* A saved name can outlive its target: say so rather than confirm a stale label. */}
        {pendingDiscovery.isSuccess && !currentTarget?.selectable && (
          <span className="block text-cell" role="status">
            {saved?.kind === 'user'
              ? `Datum could not verify this colleague against the current ${provider(pendingConnection)} list. Check the saved recipient before continuing. Only staff can receive direct messages.`
              : `This channel is not in the current ${provider(pendingConnection)} list. It may be private, archived or removed. Edit the rule if it moved.`}
          </span>
        )}
      </>
    ) : (
      <span className="block text-cell">
        {destinationLabel(pendingRule)} · Check the messaging connection in Sources.
      </span>
    ));
  const [skippedRule, setSkippedRule] = useState<RoutingRule | null>(null);
  const join = useMutation({
    mutationFn: async (rule: RoutingRule) => {
      unwrap(
        await api.PATCH('/v1/connections/{id}', {
          params: { path: { id: rule.destination.connectionId } },
          body: { config: { joinChannels: true } },
        }),
      );
      const result = await test.mutateAsync(rule.id);
      if (!result.sent) throw new Error(result.reason ?? 'Test card was not posted.');
    },
    onSuccess: () => {
      toast({ message: 'Joined channel; test card posted.' });
      setJoinRule(null);
    },
    onError: (err) => toast({ message: message(err) }),
  });
  const primaryId = readiness.find(
    (r) => r.checkedAt !== null && (!r.canPost || !r.canDm),
  )?.connectionId;
  const missing = primaryId !== undefined;
  const toggle = (rule: RoutingRule) =>
    update.mutate(
      { id: rule.id, enabled: !rule.enabled },
      {
        onSuccess: () => {
          setConfirmRule(null);
          toast({ message: rule.enabled ? 'Rule switched off' : 'Rule switched on' });
        },
        onError: (err) => toast({ message: message(err) }),
      },
    );

  const header = (action: ReactNode) => (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1">
        <h2 className="text-title-m font-semibold md:text-section md:tracking-normal">
          <Tooltip
            content={
              agentsShown
                ? 'Run routines and notify subscribed agents.'
                : `Post community activity to ${providers} as it happens.`
            }
            docsHref={agentsShown ? docsUrl('agents/mcp-events') : docsUrl('routing', 'configure')}
          >
            Routing
          </Tooltip>
        </h2>
        <p className="col-start-1 row-start-2 text-base text-muted max-md:col-span-2">
          {isOwner
            ? 'Choose which community activity reaches your team and agents.'
            : 'See which community events your agents receive.'}
        </p>
        {action && <div className="col-start-2 row-start-1 md:row-span-2">{action}</div>}
      </div>
      {tabs}
    </div>
  );

  if (agentsShown) return <AgentRules owner={isOwner} header={header} />;

  const busy = update.isPending || remove.isPending || test.isPending;
  const sendTest = (rule: RoutingRule) => {
    test
      .mutateAsync(rule.id)
      .then((result) =>
        toast(
          result.sent
            ? { message: `Posted to ${destinationLabel(rule)}.` }
            : { message: 'That did not go through.', detail: uiErrorText(result.reason ?? '') },
        ),
      )
      .catch((err: unknown) => toast({ message: message(err) }));
  };
  const all = rules.data?.rules ?? [];
  const windowDays = all[0]?.deliveryStats?.windowDays;
  const sharedWindow =
    windowDays !== undefined && all.every((rule) => rule.deliveryStats?.windowDays === windowDays);

  // Put the fix before the rules when posting is blocked or setup is incomplete.
  const setupFirst =
    !readiness.length || readiness.some((r) => !r.checkedAt) || missing || connectionQuery?.isError;
  const connectionsPanel = (
    <section aria-label="Connections" className={cx('flex flex-col gap-3', !setupFirst && 'mt-2')}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-section font-semibold">Connections</h3>
          {!readiness.length && !connectionQuery?.isPending && !connectionQuery?.isError && (
            <p className="mt-1 text-base text-muted">
              Connect a service to start sending messages.
            </p>
          )}
        </div>
        {!connectionQuery?.isPending && !connectionQuery?.isError && (
          <div className="flex flex-wrap gap-2">
            {(['slack', 'teams'] as const).map((kind) =>
              kinds.has(kind) ? null : (
                <Link
                  key={kind}
                  to="/sources/connect/$kind"
                  params={{ kind }}
                  className={cx(
                    'pressable rounded-control px-2.5 py-[7px] text-base',
                    !readiness.length && kind === 'slack'
                      ? 'bg-accent font-semibold text-on-accent'
                      : 'border border-rule hover:bg-wash',
                  )}
                >
                  Connect {kind === 'slack' ? 'Slack' : 'Microsoft Teams'}
                </Link>
              ),
            )}
          </div>
        )}
      </div>
      {connectionQuery?.isPending ? (
        <LoadingRows label="Checking messaging connections" rows={1} />
      ) : connectionQuery?.isError ? (
        <div className="flex items-center gap-3 text-cell">
          Couldn't check messaging connections.{' '}
          <Control onClick={() => void connectionQuery.refetch()}>Retry</Control>
        </div>
      ) : (
        readiness.length > 0 && (
          <div className="flex flex-col divide-y divide-rule rounded-sheet border border-rule">
            {readiness.map((r) => (
              <MessagingReadiness
                key={r.connectionId}
                readiness={r}
                primary={primaryId === r.connectionId}
              />
            ))}
          </div>
        )
      )}
    </section>
  );

  return (
    <section className="plumbing-settings-page flex flex-col gap-6">
      {header(
        <Tooltip
          content="DMs go to your team only."
          docsHref={docsUrl('routing', 'direct-messages-go-to-your-team-only')}
        >
          <Control
            variant={!missing && readiness.length > 0 ? 'accent' : 'outline'}
            className="shrink-0 max-md:rounded-full"
            onClick={() => openCreate()}
          >
            New rule
          </Control>
        </Tooltip>,
      )}
      {setupFirst && connectionsPanel}
      <div className="routing-list flex flex-col max-md:gap-3 md:rounded-sheet md:border md:border-rule">
        {!phone && all.length > 0 && (
          <div
            aria-hidden="true"
            className="routing-slack-grid routing-column-headings h-thead items-center rounded-t-sheet bg-panel text-fine text-muted"
          >
            <span>Rule</span>
            <span className="pl-8">Send to</span>
            <span className="text-right">
              {sharedWindow ? `Deliveries · ${windowDays}d` : 'Deliveries'}
            </span>
            <span className="text-right">Last sent</span>
            <span />
          </div>
        )}
        {rules.isPending ? (
          <LoadingRows label="Loading rules" rows={3} />
        ) : rules.isError ? (
          <div className="flex items-center gap-3 p-4 text-cell">
            Couldn't load rules. <Control onClick={() => void rules.refetch()}>Retry</Control>
          </div>
        ) : all.length === 0 ? (
          <p className="p-4 text-cell text-muted max-md:rounded-sheet max-md:border max-md:border-rule">
            No rules yet.
          </p>
        ) : (
          all.map((rule) => {
            const ready = readiness.find((r) => r.connectionId === rule.destination.connectionId);
            const blocked =
              ready?.checkedAt != null &&
              (!ready.canPost || (rule.destination.kind === 'user' && !ready.canDm));
            return (
              <RuleRow
                readiness={ready}
                sharedWindow={sharedWindow}
                key={rule.id}
                rule={rule}
                busy={busy}
                blocked={blocked || rule.state === 'paused'}
                postingHeld={ready?.checkedAt != null && !ready.canPost}
                onEdit={() => openEdit(rule)}
                onTest={() => setSampleRule(rule)}
                onToggle={() => (rule.enabled ? toggle(rule) : setConfirmRule(rule))}
                onDelete={() => setArchiving(rule)}
                onJoin={() => setJoinRule(rule)}
                onSkipped={() => setSkippedRule(rule)}
              />
            );
          })
        )}
        {all.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-fine md:min-h-11 md:rounded-b-sheet md:border-t md:border-rule md:bg-panel md:px-4">
            <span className="text-muted">
              {all.filter((r) => r.enabled).length} enabled · Team excluded by default
            </span>
            <button
              type="button"
              aria-expanded={templatesOpen}
              onClick={() => setTemplatesOpen(!templatesOpen)}
              className="py-2 font-medium text-accent-text hover:underline"
            >
              {templatesOpen ? 'Hide templates' : 'Browse templates →'}
            </button>
          </div>
        )}
      </div>
      {(templatesOpen || (rules.isSuccess && all.length === 0)) && (
        <div className="flex flex-col gap-2.5">
          <h3 className="text-section-m font-semibold md:text-section">Start from a template</h3>
          <div className="flex flex-col gap-0 md:flex-row md:flex-wrap md:gap-2">
            {ROUTING_RULE_TEMPLATES.filter(
              (template) => template.id !== 'champions-entered' || state.session.data?.user,
            ).map((template) => (
              <Control
                key={template.id}
                className={
                  phone
                    ? 'min-h-row justify-between! rounded-none border-0 border-b border-rule px-0'
                    : 'min-h-0! text-fine! px-2! py-[5px]! border-input-rule!'
                }
                onClick={() => {
                  const rule = template.rule;
                  openCreate({
                    source: 'source' in rule ? rule.source : '',
                    eventType: 'event_types' in rule ? rule.event_types.join(',') : '',
                    ...('organisation_tags' in rule.filter
                      ? { organisationTags: [...rule.filter.organisation_tags] }
                      : {}),
                    ...('needs_reply' in rule.filter
                      ? { replyHours: String(rule.filter.needs_reply.after_hours) }
                      : {}),
                    ...(template.id === 'champions-entered'
                      ? {
                          trigger: 'segment',
                          segment:
                            state.segmentList.find((s) => s.name.toLowerCase() === 'champions')
                              ?.id ?? '',
                          destinationKind: 'user',
                          dmMe: true,
                        }
                      : {}),
                  });
                }}
              >
                {template.name}
                {phone && <span aria-hidden="true">›</span>}
              </Control>
            ))}
          </div>
        </div>
      )}
      {!setupFirst && connectionsPanel}
      {sampleRule && (
        <Confirm
          title="Send a sample card?"
          action="Send sample"
          busy={test.isPending || verifying}
          onClose={() => setSampleRule(null)}
          onConfirm={() => {
            sendTest(sampleRule);
            setSampleRule(null);
          }}
        >
          {confirmation}
          This posts one visible message. The rule’s enabled state stays the same.
        </Confirm>
      )}
      {confirmRule && (
        <Confirm
          title={`Start posting to ${confirmedLabel}?`}
          action="Switch on"
          busy={update.isPending || verifying}
          onClose={() => setConfirmRule(null)}
          onConfirm={() => toggle(confirmRule)}
        >
          {confirmation}
          Matching community activity will be posted here.
        </Confirm>
      )}
      {joinRule && (
        <Confirm
          title={`Let the app join ${confirmedLabel}?`}
          action="Join and send test"
          busy={join.isPending || verifying}
          onClose={() => setJoinRule(null)}
          onConfirm={() => join.mutate(joinRule)}
        >
          {confirmation}
          The Slack app will join {confirmedLabel} and any other public channel a rule posts to,
          then post one test card.
        </Confirm>
      )}
      {skippedRule && <SkippedCards rule={skippedRule} onClose={() => setSkippedRule(null)} />}

      {sheet !== null && <RuleSheet state={state} onTest={sendTest} />}
      <SettingsLeaveGuard
        dirty={sheet !== null && (draft.name !== '' || draft.channel !== '')}
        pending={create.isPending || update.isPending}
      />

      {archiving !== null && (
        <Confirm
          title={`Archive ${readableRuleName(archiving.name)}?`}
          action="Archive"
          busy={remove.isPending}
          onClose={() => setArchiving(null)}
          onConfirm={() => {
            const rule = archiving;
            setArchiving(null);
            remove
              .mutateAsync(rule.id)
              .then(() =>
                toast({
                  message: 'Archived.',
                  detail: 'What it already posted stays on the record.',
                }),
              )
              .catch((err: unknown) => toast({ message: message(err) }));
          }}
        >
          Nothing more is posted to {destinationLabel(archiving)}. Archiving is not deleting: what
          it already sent stays on the record.
        </Confirm>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

export function RuleRow({
  readiness,
  sharedWindow,
  rule,
  busy,
  blocked = false,
  postingHeld = false,
  onEdit,
  onTest,
  onToggle,
  onDelete,
  onJoin,
  onSkipped,
}: {
  rule: RoutingRule;
  readiness: Readiness | undefined;
  sharedWindow: boolean;
  busy: boolean;
  blocked?: boolean;
  postingHeld?: boolean;
  onEdit: () => void;
  onTest: () => void;
  onToggle: () => void;
  onDelete: () => void;
  onJoin?: () => void;
  onSkipped?: () => void;
}) {
  const phone = usePhone();
  const name = readableRuleName(rule.name);

  const service = readiness
    ? messagingKind(readiness) === 'teams'
      ? 'Teams'
      : 'Slack'
    : 'messaging';
  const connection = readiness ? connectionLabel(readiness) : rule.destination.connectionName;
  const stats = rule.deliveryStats;
  const counts = stats?.counts;
  const sent = counts?.delivered ?? rule.deliveries.sent;
  const skipped = counts?.skipped ?? rule.deliveries.skipped;
  const failed = counts?.failed ?? rule.deliveries.failed;
  const held = counts?.held ?? 0;
  const reasons = stats?.byReason.filter((r) => r.status === 'skipped') ?? [];
  // A historical not_in_channel must not offer to join again after Slack
  // accepted a newer message. The skipped count still opens the history.
  const recovered =
    !!stats?.lastDeliveredAt &&
    !!rule.lastFailure &&
    Date.parse(stats.lastDeliveredAt) > Date.parse(rule.lastFailure.at);
  // byReason groups the whole window by frequency. Only the latest failure
  // can tell us which fix to offer when a different error follows a recovery.
  const reason = recovered ? undefined : (rule.lastFailure?.reason ?? reasons[0]?.reason);
  const reasonCode = reason?.split(':')[0];
  const bucket = reasons.find((entry) => entry.reason === reasonCode);
  const draft =
    rule.state === 'draft' ||
    (!rule.enabled && Object.values(rule.deliveries).every((n) => n === 0));
  const toggleDisabled = busy || (!rule.enabled && blocked);
  const descriptionId = useId();
  return (
    <div
      className={cx(
        'routing-phone-row routing-slack-grid min-h-[68px] items-center border-rule py-3 md:border-t md:hover:bg-panel',
        skipped > 0 && !recovered && 'max-md:bg-accent-wash',
      )}
    >
      <div className="flex min-w-0 items-center gap-3 md:pr-3">
        {!phone && <RoutingIconTile kind={rule.source ?? 'all'} />}
        <div className="min-w-0 grow space-y-[3px]">
          <div className="flex items-center gap-1.5 text-row">
            <button
              type="button"
              aria-label={`Edit ${name}`}
              aria-describedby={descriptionId}
              onClick={onEdit}
              className="min-w-0 text-left hover:underline"
              title={`${name} — ${ruleSentence(rule)}`}
            >
              <span className="block truncate font-medium">{name}</span>
              {phone && (
                <span className="mt-1 block text-cell text-muted [overflow-wrap:anywhere]">
                  {ruleSentenceParts(rule).map((part, index) =>
                    part.emphasis ? (
                      <strong key={String(index)} className="font-medium text-ink">
                        {part.text}
                      </strong>
                    ) : (
                      <span key={String(index)}>{part.text}</span>
                    ),
                  )}
                  <span className="mt-1 block">
                    → <strong className="font-medium text-ink">{destinationLabel(rule)}</strong>
                    {connection && ` · ${connection}`}
                  </span>
                </span>
              )}
            </button>
            <span id={descriptionId} className="sr-only">
              {ruleSentence(rule)}
              {phone &&
                `. Send to ${destinationLabel(rule)}${connection ? ` · ${connection}` : ''}`}
            </span>
            {draft && (
              <span className="shrink-0 self-start rounded-chip bg-wash px-1.5 text-fine text-muted">
                Draft
              </span>
            )}
          </div>
          <div className="hidden md:flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-fine text-muted [overflow-wrap:anywhere]">
            {blocked && rule.enabled ? (
              <Tooltip
                content={
                  postingHeld
                    ? 'Matching cards are held, not lost; those from the last 24 h post when permission is back.'
                    : rule.destination.kind === 'user'
                      ? 'Skipped DM cards are not replayed when permission returns. Grant permission to send future cards.'
                      : 'Grant permission to send future cards.'
                }
                docsHref={docsUrl('routing', 'see-what-it-delivered')}
              >
                <span className="text-danger">
                  <span aria-hidden="true">● </span>Paused: needs {service} permission
                </span>
              </Tooltip>
            ) : !rule.enabled && !draft ? (
              <span>Disabled · </span>
            ) : null}
            <span className="min-w-0 truncate" title={ruleSentence(rule)}>
              <span>{rule.source ? sourceName(rule.source) : 'All sources'}</span> ·{' '}
              {rule.filter.needs_reply
                ? `No reply after ${rule.filter.needs_reply.after_hours} h`
                : rule.segment
                  ? `${rule.eventTypes.includes('segment.entered') && rule.eventTypes.includes('segment.left') ? 'Joins or leaves' : rule.eventTypes.includes('segment.left') ? 'Leaves' : 'Joins'} ${rule.segment.name}`
                  : rule.eventTypes.length
                    ? rule.eventTypes.map(eventVerb).join(', ')
                    : 'Any activity'}
            </span>
            {ruleFilterSummary(rule).map((filter) => (
              <span key={filter.key}>
                · <span>{filter.text}</span>
              </span>
            ))}
            {rule.filter.not_team === false && <span>· Includes team</span>}
            {draft && blocked && (
              <span>
                · needs {service} permission{rule.destination.kind === 'user' ? ' to DM' : ''}
              </span>
            )}
          </div>
          {phone && (
            <p className="pt-2 text-fine text-muted">
              {stats?.lastDeliveredAt
                ? `Last posted ${ago(stats.lastDeliveredAt)}`
                : 'Not posted yet'}{' '}
              · {grouped(sent)} {stats ? `in ${stats.windowDays} days` : 'all time'}
            </p>
          )}
          {phone && held > 0 && <p className="text-fine text-muted">{grouped(held)} held</p>}
          {phone && recovered && skipped > 0 && (
            <button
              type="button"
              onClick={onSkipped}
              className="pt-2 text-fine text-muted underline"
            >
              {grouped(skipped)} skipped
            </button>
          )}
          {phone && (blocked || (!recovered && (skipped > 0 || failed > 0))) && (
            <div className="flex items-start justify-between gap-2 pt-2 text-fine">
              <span className="text-danger [overflow-wrap:anywhere]">
                {!recovered && skipped > 0
                  ? `${grouped(skipped)} skipped`
                  : !recovered && failed > 0
                    ? `${grouped(failed)} failed`
                    : `Needs ${service} permission`}
                {reason ? ` · ${plainFailure(reason).text}` : ''}
              </span>
              <button
                type="button"
                className="shrink-0 text-accent-text"
                onClick={
                  reason?.startsWith('not_in_channel') &&
                  rule.destination.kind === 'channel' &&
                  rule.destination.channelId?.startsWith('C') &&
                  onJoin
                    ? onJoin
                    : onEdit
                }
              >
                Fix
              </button>
            </div>
          )}
          {!phone && reason && (
            <div className="flex flex-wrap gap-2 text-fine [overflow-wrap:anywhere]">
              <Tooltip
                content={plainFailure(reason).text}
                docsHref={docsUrl('routing', 'see-what-it-delivered')}
              >
                <span className="font-mono">
                  {bucket
                    ? `skipped: ${bucket.reason} (${bucket.count})`
                    : !stats && skipped > 0
                      ? `skipped: ${reasonCode} (${skipped})`
                      : `Last failure: ${reasonCode}`}
                </span>
              </Tooltip>
              {reason.startsWith('not_in_channel') &&
                rule.destination.kind === 'channel' &&
                rule.destination.channelId?.startsWith('C') &&
                onJoin && (
                  <button type="button" onClick={onJoin} className="text-accent-text">
                    Let the app join {destinationLabel(rule)} →
                  </button>
                )}
              {reasons.length > (bucket ? 1 : 0) && (
                <button type="button" onClick={onSkipped} className="text-accent-text">
                  +{reasons.length - (bucket ? 1 : 0)} more
                </button>
              )}
            </div>
          )}
        </div>
      </div>
      <div className="routing-destination flex min-w-0 items-center gap-4 text-cell">
        <svg
          aria-hidden="true"
          className="shrink-0 text-muted"
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M2 8h11m-4-4 4 4-4 4" />
        </svg>
        <div className="min-w-0">
          <div className="truncate font-medium" title={destinationLabel(rule)}>
            {destinationLabel(rule)}
          </div>
          {connection && (
            <div className="mt-[3px] truncate text-fine text-muted" title={connection}>
              {connection}
            </div>
          )}
        </div>
      </div>
      <div className="routing-deliveries text-right text-cell tabular-nums">
        <div className="text-row font-semibold">{grouped(sent)} sent</div>
        {skipped > 0 && (
          <button type="button" onClick={onSkipped} className="mt-1 text-fine text-muted underline">
            {grouped(skipped)} skipped
          </button>
        )}
        {held > 0 && <div className="text-fine text-muted">{held} held</div>}
        {failed > 0 && <div className="text-fine text-danger">{failed} failed</div>}
        <div className={cx('text-fine text-muted', sharedWindow && '@min-[660px]:sr-only')}>
          {stats ? `Last ${stats.windowDays} days` : 'all time'}
        </div>
      </div>
      <div
        className="routing-last text-right text-cell text-muted"
        title={
          stats?.lastDeliveredAt
            ? new Date(stats.lastDeliveredAt).toLocaleString('en-GB', {
                dateStyle: 'medium',
                timeStyle: 'short',
              })
            : undefined
        }
      >
        {stats?.lastDeliveredAt ? ago(stats.lastDeliveredAt) : stats ? 'Not yet' : '—'}
      </div>
      <div className="routing-actions flex items-center justify-end gap-2">
        <div className="flex justify-center">
          <Tooltip
            content={
              blocked
                ? `Check ${service} permissions before switching on.`
                : rule.enabled
                  ? 'Stop posting matching cards.'
                  : 'Start posting matching cards.'
            }
            docsHref={docsUrl('routing', 'configure')}
            disabledReason={toggleDisabled}
          >
            <button
              type="button"
              role="switch"
              aria-checked={rule.enabled}
              aria-label={name}
              disabled={toggleDisabled}
              onClick={onToggle}
              className={SWITCH_TRACK(rule.enabled)}
            >
              <span className={SWITCH_KNOB} />
            </button>
          </Tooltip>
        </div>
        <RowMenu label={`More actions for ${name}`}>
          {(close) => (
            <>
              <RowMenuItem
                onClick={() => {
                  close();
                  onEdit();
                }}
              >
                Edit
              </RowMenuItem>
              <RowMenuItem
                disabled={busy || blocked}
                onClick={() => {
                  close();
                  onTest();
                }}
              >
                Send a test message
              </RowMenuItem>
              <RowMenuItem
                disabled={busy}
                onClick={() => {
                  close();
                  onDelete();
                }}
              >
                Archive
              </RowMenuItem>
            </>
          )}
        </RowMenu>
      </div>
    </div>
  );
}

function LoadingRows({ label, rows }: { label: string; rows: number }) {
  return (
    <div role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={String(i)} className="flex h-20 items-center gap-4 border-b border-rule">
          <span className="h-4 w-8 rounded-control bg-wash" />
          <span className="h-4 w-2/3 rounded-control bg-wash" />
        </div>
      ))}
    </div>
  );
}
type Readiness = RoutingRuleList['readiness'][number];
function connectionReadiness(c: Connection): Readiness {
  const d = c.lastVerify?.details;
  return {
    connectionId: c.id,
    name: c.name,
    canPost: d?.chatWrite === true,
    canDm: d?.imWrite === true,
    canReadMembers: provider(c) === 'Teams' ? d?.canReadMembers === true : d?.emailScope === true,
    checkedAt: c.lastVerify?.checkedAt ?? null,
    auth: provider(c) === 'Teams' ? 'oauth2' : d?.auth === 'manifest' ? 'manifest' : 'token',
    ruleCount: 0,
  };
}
function RoutingIconTile({ kind }: { kind: string }) {
  return (
    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-wash">
      <SourceIcon decorative kind={kind} size={18} />
    </span>
  );
}

function messagingKind(r: Readiness) {
  return r.auth === 'oauth2' ? 'teams' : 'slack';
}

function connectionLabel(r: Readiness) {
  const service = sourceName(messagingKind(r));
  const named = messagingKind(r) === 'teams' ? /\bteams\b/i : /\bslack\b/i;
  return named.test(r.name) ? r.name : `${service} · ${r.name}`;
}

function MessagingReadiness({ readiness: r, primary }: { readiness: Readiness; primary: boolean }) {
  const cache = useQueryClient();
  const teams = messagingKind(r) === 'teams';
  const service = teams ? 'Teams' : 'Slack';
  const [url, setUrl] = useState<string>();
  const toast = useToast();
  const verify = useMutation({
    mutationFn: async () => verifyConnection(r.connectionId, teams ? 'teams' : 'slack'),
    onSuccess: (result) => {
      void cache.invalidateQueries({ queryKey: ['routing-rules'] });
      void cache.invalidateQueries({ queryKey: ['connections'] });
      void cache.invalidateQueries({ queryKey: ['discovered-targets', r.connectionId] });
      toast({ message: result.ok ? `${service} checked.` : result.message });
    },
    onError: (err) => toast({ message: message(err) }),
  });
  const grant = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST('/v1/connections/{id}/connect', {
          params: { path: { id: r.connectionId } },
          body: {},
        }),
      ),
    onSuccess: (result) => {
      const next = connectionHref(result.human_url);
      if (!next) {
        toast({ message: `Invalid ${service} consent URL.` });
        return;
      }
      setUrl(next);
      window.open(next, '_blank', 'noopener,noreferrer');
    },
    onError: (err) => toast({ message: message(err) }),
  });
  const verifyRef = useRef(verify.mutate);
  verifyRef.current = verify.mutate;
  useEffect(() => {
    if (!url) return;
    const returned = () => {
      setUrl(undefined);
      verifyRef.current();
    };
    window.addEventListener('focus', returned, { once: true });
    return () => window.removeEventListener('focus', returned);
  }, [url]);
  const known = r.checkedAt !== null;
  const unhealthy = known && (!r.canPost || !r.canDm);
  if (known && !unhealthy)
    return (
      <div className="flex min-h-16 flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 text-cell">
        <div className="flex min-w-0 items-center gap-3">
          <RoutingIconTile kind={messagingKind(r)} />
          <span className="truncate text-row font-medium" title={connectionLabel(r)}>
            {connectionLabel(r)}
          </span>
          <span className="flex items-center gap-1.5 text-muted">
            <span aria-hidden="true" className="size-[7px] shrink-0 rounded-full bg-healthy" />
            Connected
          </span>
        </div>
        <div className="flex items-center gap-4 max-md:w-full max-md:justify-between">
          <span className="text-fine text-muted">Checked {ago(r.checkedAt ?? undefined)}</span>
          <Link
            to="/sources/$id"
            params={{ id: r.connectionId }}
            search={{ tab: 'settings' }}
            className="text-accent-text"
          >
            Manage
          </Link>
        </div>
      </div>
    );
  return (
    <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3 text-cell">
      <div className="flex min-w-0 items-center gap-3">
        <RoutingIconTile kind={messagingKind(r)} />
        <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
          <div>
            {unhealthy && (
              <span className="mr-1.5 text-danger" aria-hidden="true">
                ●
              </span>
            )}
            <strong className="font-medium">{connectionLabel(r)} · </strong>
            {!known ? (
              'not checked yet'
            ) : (
              <>
                <span className={!r.canPost ? 'text-danger' : undefined}>
                  {r.canPost
                    ? 'can post ✓'
                    : r.lostAt?.chatWrite
                      ? `can't post since ${ago(r.lostAt.chatWrite)}`
                      : "can't post"}
                </span>
                {!r.canPost && (
                  <>
                    {' '}
                    (
                    <span className="font-mono text-fine">
                      {teams ? 'ChannelMessage.Send' : 'chat:write'}
                    </span>{' '}
                    {r.lostAt?.chatWrite ? 'was removed' : 'not granted'})
                  </>
                )}
              </>
            )}
          </div>
          {unhealthy && (
            <p className="text-fine text-muted">
              Can read members {r.canReadMembers ? '✓' : '✗'} ·{' '}
              <Tooltip
                content={
                  teams
                    ? 'DMs need Chat.ReadWrite and a synced team roster.'
                    : 'Rules can post to channels; DMs to your team need im:write too.'
                }
                docsHref={docsUrl('routing', 'configure')}
              >
                <span>can DM your team {r.canDm ? '✓' : '✗'}</span>
              </Tooltip>
              {!r.lostAt?.chatWrite && ` · checked ${ago(r.checkedAt ?? undefined)}`}
            </p>
          )}
        </div>
      </div>
      {!known ? (
        <Control disabled={verify.isPending} onClick={() => verify.mutate()}>
          Check now
        </Control>
      ) : (
        unhealthy &&
        (r.auth === 'token' ? (
          <Link
            to="/sources/$id"
            params={{ id: r.connectionId }}
            search={{ tab: 'settings' }}
            className={cx(
              'pressable shrink-0 rounded-control px-3 py-2 font-semibold',
              primary ? 'bg-accent text-on-accent' : 'border border-input-rule',
            )}
          >
            Replace token
          </Link>
        ) : (
          <Tooltip
            content={
              teams
                ? 'Reconnect Teams and check the delegated Graph permissions.'
                : r.canPost
                  ? 'Grant im:write so rules can DM your team.'
                  : 'Rules can be drafted but not enabled until Slack grants chat:write again.'
            }
            docsHref={docsUrl('routing', 'configure')}
          >
            <Control
              variant={primary ? 'accent' : 'outline'}
              disabled={grant.isPending}
              onClick={() => grant.mutate()}
            >
              Grant {service} permission
            </Control>
          </Tooltip>
        ))
      )}
      {url && (
        <a href={url} target="_blank" rel="noreferrer" className="text-accent-text">
          Continue to {service} ↗
        </a>
      )}
    </div>
  );
}
function SkippedCards({ rule, onClose }: { rule: RoutingRule; onClose: () => void }) {
  const deliveries = useQuery({
    queryKey: ['routing-deliveries', rule.id, 'skipped'],
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/routing-deliveries', {
          params: { query: { rule_id: rule.id, status: 'skipped', limit: 200 } },
        }),
      ),
  });
  return (
    <Overlay title="Skipped cards" onClose={onClose}>
      {deliveries.isPending ? (
        <LoadingRows label="Loading skipped cards" rows={3} />
      ) : deliveries.isError ? (
        <Control onClick={() => void deliveries.refetch()}>Retry</Control>
      ) : (
        deliveries.data.deliveries.map((d) => (
          <div key={d.id} className="border-b border-rule py-2 text-cell">
            {d.error ? uiErrorText(d.error) : 'Skipped'}
          </div>
        ))
      )}
    </Overlay>
  );
}
/** A small popover menu, closed by a click outside or Escape. */
function Popover({
  trigger,
  children,
  align = 'right',
}: {
  trigger: (props: { open: boolean; toggle: () => void; ref: Ref<HTMLButtonElement> }) => ReactNode;
  children: (close: () => void) => ReactNode;
  align?: 'left' | 'right';
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);
  const position = usePopover(open, triggerRef, menu, () => setOpen(false), align, 'below', {
    anchorParent: true,
    viewport: 'phone',
  });
  return (
    <div className="relative shrink-0">
      {trigger({ open, ref: triggerRef, toggle: () => setOpen((o) => !o) })}
      {open &&
        createPortal(
          <div
            ref={menu}
            style={position}
            role="menu"
            className={cx(
              'popover-enter floating fixed z-40 max-md:overflow-y-auto flex min-w-[200px] flex-col rounded-panel bg-ground py-1',
            )}
          >
            {children(close)}
          </div>,
          document.body,
        )}
    </div>
  );
}

function RowMenu({
  label,
  children,
}: {
  label: string;
  children: (close: () => void) => ReactNode;
}) {
  return (
    <Popover
      trigger={({ open, toggle, ref }) => (
        <button
          ref={ref}
          type="button"
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={toggle}
          className="flex size-8 min-h-0! max-md:size-11 items-center justify-center rounded-control text-muted hover:bg-wash hover:text-ink"
        >
          <MoreIcon />
        </button>
      )}
    >
      {children}
    </Popover>
  );
}

function RowMenuItem({
  children,
  disabled = false,
  onClick,
}: {
  children: ReactNode;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className="min-h-0! px-3 py-1.5 text-left text-base text-ink hover:bg-wash disabled:opacity-45"
    >
      {children}
    </button>
  );
}

// ---------------------------------------------------------------------------
// The sheet
// ---------------------------------------------------------------------------

function SectionLabel({ children }: { children: ReactNode }) {
  return <h3 className="text-fine font-medium text-muted">{children}</h3>;
}

/** One word of the WHEN sentence: a native select drawn as a token. */
function Token({
  label,
  value,
  onChange,
  disabled = false,
  mono = false,
  title,
  id,
  children,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  mono?: boolean;
  title?: string | undefined;
  id?: string;
  children: ReactNode;
}) {
  const token = (
    <span className="relative inline-flex max-w-full">
      <select
        id={id}
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className={cx(
          'h-8 max-w-full cursor-pointer appearance-none truncate rounded-control border border-rule bg-ground py-0 pr-7 pl-2.5 text-ink outline-none [field-sizing:content] hover:bg-wash focus:border-accent disabled:cursor-not-allowed disabled:opacity-60',
          mono ? 'font-mono text-base' : 'text-row',
        )}
      >
        {children}
      </select>
      <span className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-muted">
        <ChevronDown />
      </span>
    </span>
  );
  return title ? (
    <Tooltip content={title} docsHref={docsUrl('routing', 'configure')} disabledReason={disabled}>
      {token}
    </Tooltip>
  ) : (
    token
  );
}

const CONDITIONS: Record<ConditionKey, { label: string; aria: string; menu: string }> = {
  activityTag: { label: 'Activity tag is', aria: 'Activity tag', menu: 'Activity tag' },
  actorTag: { label: 'Person tag is', aria: 'Person tag', menu: 'Person tag' },
  member: { label: 'Member is', aria: 'Member', menu: 'Member' },
  tone: { label: 'Tone is', aria: 'Tone', menu: 'Tone' },
};

const SEGMENT_TRIGGER = '__segment';
const ACTIVITY_TRIGGER = '__activity';

function RuleSheet({
  state,
  onTest,
}: {
  state: ReturnType<typeof useRoutingSettings>;
  onTest: (rule: RoutingRule) => void;
}) {
  const {
    search,
    sheet,
    handedOff,
    close,
    draft,
    set,
    shownConditions,
    addCondition,
    removeCondition,
    create,
    update,
    test,
    toast,
    failure,
    setFailure,
    destinations,
    chosen,
    chosenOption,
    segmentList,
    segmentName,
    incompatible,
    triggerless,
    filter,
    eventTypes,
  } = state;
  const panel = useRef<HTMLDivElement>(null);
  const [focusKey, setFocusKey] = useState<ConditionKey | null>(null);
  const editing = sheet?.mode === 'edit' ? sheet.rule : undefined;
  const pending = create.isPending || update.isPending;
  // With no messaging connection there is nowhere to post, so creation waits.
  const noDestination = destinations.length === 0;
  const readiness = state.rules.data?.readiness?.find((r) => r.connectionId === chosen);
  const blocked =
    readiness?.checkedAt != null &&
    (!readiness.canPost || (draft.destinationKind === 'user' && !readiness.canDm));
  const isSegment = draft.trigger === 'segment';
  const destinationChanged =
    editing !== undefined &&
    (chosen !== editing.destination.connectionId ||
      draft.destinationKind !== editing.destination.kind ||
      draft.channel.trim() !==
        ((editing.destination.kind === 'user'
          ? editing.destination.userId
          : editing.destination.channelId) ?? ''));
  const segmentEvents = eventTypes();
  const enters = segmentEvents.includes('segment.entered');
  const leaves = segmentEvents.includes('segment.left');
  const segmentVerb = enters === leaves ? 'joins or leaves' : enters ? 'joins' : 'leaves';
  const segmentPast = enters === leaves ? 'joined or left' : enters ? 'joined' : 'left';

  /*
   * Escape closes, Tab stays inside, and focus goes back to whatever opened
   * the sheet. Listening in the bubble phase lets a dialog on top (the leave
   * guard) take Escape first: its capture listener stops it before this one.
   */
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || tooltipOwnsKey(e) || popoverOwnsKey(e)) return;
      if (e.key === 'Escape') {
        closeRef.current();
        return;
      }
      if (e.key !== 'Tab' || panel.current === null) return;
      const focusable = [
        ...panel.current.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ];
      const first = focusable[0];
      const last = focusable.at(-1);
      if (first === undefined || last === undefined) return;
      if (!panel.current.contains(document.activeElement)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (
        e.shiftKey &&
        (document.activeElement === first || document.activeElement === panel.current)
      ) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (opener?.isConnected === true) opener.focus();
    };
  }, []);

  const heldName = (() => {
    const d = editing?.destination;
    if (
      destinationChanged ||
      d === undefined ||
      draft.channel !== ((d.kind === 'user' ? d.userId : d.channelId) ?? '')
    )
      return undefined;
    return d.kind === 'user' ? d.userName : d.channelName;
  })();
  const unverified =
    !destinations.some((c) => c.id === chosen) ||
    state.targets.isFetching ||
    !state.targets.isSuccess ||
    state.targets.data?.ok === false;
  const memberMissing = shownConditions.includes('member') && !draft.member;
  const unavailable =
    memberMissing ||
    (unverified && (!editing || destinationChanged)) ||
    (!draft.dmMe && !chosenOption && (!editing || destinationChanged));
  const person = draft.destinationKind === 'user';
  const fallback = person ? 'Saved colleague' : 'Saved channel';
  const destName =
    draft.channel === ''
      ? undefined
      : `${person ? 'DM · ' : '#'}${chosenOption?.name ?? heldName ?? fallback}`;
  const generated = generatedName(draft, {
    segmentName: draft.segment ? segmentName(draft.segment) : undefined,
    destination: destName,
  });

  const sourceGroups = routingSourceGroups(state.connections, draft.source);

  const typeOptions = (() => {
    /*
     * With any source, offer each event type once, using connected sources
     * or the catalogue if none are loaded. Label shared types with their
     * sources so repeated verbs such as "joins" remain distinguishable.
     */
    const anySourceKinds = sourceGroups.connected.length
      ? sourceGroups.connected.map((o) => o.value)
      : Object.keys(SOURCE_TYPES);
    const sourcesOf = new Map<string, string[]>();
    if (draft.source === '')
      for (const kind of anySourceKinds)
        for (const t of SOURCE_TYPES[kind] ?? [])
          sourcesOf.set(t, [...(sourcesOf.get(t) ?? []), sourceName(kind)]);
    const types =
      draft.source === '' ? [...sourcesOf.keys()] : [...(SOURCE_TYPES[draft.source] ?? [])];
    const held = list(draft.eventType);
    const heldValue = held.join(',');
    const options = types
      .map((t) => {
        const from = sourcesOf.get(t) ?? [];
        return {
          value: t,
          label:
            from.length > 1
              ? `${presentVerb(t)} (${orList(from)})`
              : from.length === 1 && sourceGroups.connected.length > 1
                ? `${presentVerb(t)} (${from[0]})`
                : presentVerb(t),
        };
      })
      .sort((a, b) => (draft.source === '' ? a.label.localeCompare(b.label) : 0));
    if (held.length > 0 && !types.includes(heldValue))
      options.unshift({ value: heldValue, label: orList(held.map(presentVerb)) });
    return options;
  })();
  const freeTextType = draft.source !== '' && (SOURCE_TYPES[draft.source] ?? []).length === 0;

  const destinationFields = () =>
    draft.dmMe && state.session.data?.user
      ? {
          destinationUserEmail: state.session.data.user.email,
          destinationUserName: state.session.data.user.name,
        }
      : draft.destinationKind === 'user'
        ? {
            destinationUserId: draft.channel.trim(),
            ...((chosenOption?.name ?? heldName) !== undefined
              ? { destinationUserName: (chosenOption?.name ?? heldName) as string }
              : {}),
          }
        : {
            destinationChannelId: draft.channel.trim(),
            ...((chosenOption?.name ?? heldName) !== undefined
              ? { destinationChannelName: (chosenOption?.name ?? heldName) as string }
              : {}),
          };

  /** Create, switched off. Resolves to the new rule's id. */
  const createRule = async (): Promise<{ id: string } | undefined> => {
    setFailure(null);
    if (unavailable || (!draft.dmMe && draft.channel.trim() === '') || chosen === undefined) {
      setFailure('Choose where to post it.');
      return undefined;
    }
    const parsedSource =
      draft.source && !isSegment ? SourceKind.safeParse(draft.source) : undefined;
    if (parsedSource && !parsedSource.success) {
      setFailure('Choose a supported activity source.');
      return undefined;
    }
    return create.mutateAsync({
      name: draft.name.trim() || generated,
      ...(parsedSource?.success ? { source: parsedSource.data } : {}),
      eventTypes: eventTypes(),
      filter: filter(),
      destinationConnectionId: chosen,
      ...destinationFields(),
      // Off, deliberately: see `Routing`'s own comment.
      enabled: false,
    });
  };

  /** Save an edit. Resolves false when the form refused it before asking. */
  const saveEdit = async (rule: RoutingRule): Promise<boolean> => {
    setFailure(null);
    if (unavailable || draft.channel.trim() === '') {
      setFailure('Choose where to post it.');
      return false;
    }
    const d = rule.destination;
    const movedConnection = chosen !== undefined && chosen !== d.connectionId;
    const movedTarget =
      draft.destinationKind !== d.kind ||
      draft.channel !== ((d.kind === 'user' ? d.userId : d.channelId) ?? '');
    await update.mutateAsync({
      id: rule.id,
      name: draft.name.trim() || generated,
      eventTypes: eventTypes(),
      filter: filter(),
      ...(movedConnection ? { destinationConnectionId: chosen } : {}),
      ...(movedConnection || movedTarget ? destinationFields() : {}),
    });
    return true;
  };

  const submit = () => {
    if (pending) return;
    if (editing !== undefined) {
      saveEdit(editing)
        .then((saved) => {
          if (!saved) return;
          close();
          toast({ message: 'Saved.' });
        })
        .catch((err: unknown) => setFailure(message(err)));
      return;
    }
    createRule()
      .then((created) => {
        if (created === undefined) return;
        close();
        toast({
          message: 'Rule saved, switched off.',
          detail: 'Send a test message, then enable it.',
        });
      })
      .catch((err: unknown) => setFailure(message(err)));
  };

  const sendTest = () => {
    if (pending || test.isPending || destinationChanged || unverified) return;
    if (editing !== undefined) {
      onTest(editing);
      return;
    }
    // A test needs a rule to send from: save it, switched off, then send.
    createRule()
      .then((created) => {
        if (created === undefined) return;
        close();
        return test
          .mutateAsync(created.id)
          .then((result) =>
            toast(
              result.sent
                ? {
                    message: 'Rule saved, switched off.',
                    detail: `Test posted to ${destName ?? messagingLabel(destinations)}.`,
                  }
                : {
                    message: 'Rule saved, switched off. The test did not go through.',
                    detail: uiErrorText(result.reason ?? ''),
                  },
            ),
          )
          .catch((err: unknown) =>
            toast({
              message: 'Rule saved, switched off. The test did not go through.',
              detail: message(err),
              tone: 'error',
            }),
          );
      })
      .catch((err: unknown) => setFailure(message(err)));
  };

  const addable = (['activityTag', 'actorTag', 'member', 'tone'] as const).filter(
    (k) => !shownConditions.includes(k) && (!isSegment || k === 'actorTag'),
  );

  /*
   * Portalled to the body: out of Settings' content column, so its control
   * sizing rules do not reach the sheet and the sheet covers the shell.
   */
  return createPortal(
    <div className="fixed inset-0 z-30">
      <button
        type="button"
        aria-label="Close"
        onClick={close}
        className="backdrop-enter absolute inset-0 cursor-default bg-ink/20"
      />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={editing !== undefined ? 'Edit rule' : 'New rule'}
        tabIndex={-1}
        className="absolute top-0 right-0 flex h-full w-[520px] max-w-full flex-col border-l border-rule bg-ground floating outline-none"
      >
        <div className="flex h-14 shrink-0 items-center justify-between border-b border-rule px-6">
          <h2 className="text-title font-semibold text-ink">
            {editing !== undefined ? 'Edit rule' : 'New rule'}
          </h2>
          <button
            type="button"
            onClick={close}
            aria-label="Close"
            className="-mr-1.5 flex size-control items-center justify-center rounded-control text-muted hover:bg-wash hover:text-ink"
          >
            <CrossIcon />
          </button>
        </div>

        <form
          id="routing-rule"
          className="flex grow flex-col gap-7 overflow-y-auto p-6"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          {handedOff && search.uncarried && (
            <p className="text-base text-muted">
              Not carried into this rule:{' '}
              {search.uncarried
                .split(',')
                .map((word) => (word === 'organisation' ? 'organization' : word))
                .join(', ')}
              . Rules cannot hold these filters.
            </p>
          )}

          <div className="flex flex-col gap-2.5">
            <SectionLabel>When</SectionLabel>
            <div className="flex flex-wrap items-center gap-2">
              <Token
                label="Who"
                value={draft.notTeam ? 'community' : 'everyone'}
                onChange={(v) => set({ notTeam: v === 'community' })}
                disabled={pending}
              >
                <option value="community">someone in the community</option>
                <option value="everyone">anyone, team included</option>
              </Token>
              {isSegment ? (
                <>
                  <Token
                    label="Event type"
                    value={SEGMENT_TRIGGER}
                    disabled={pending || editing !== undefined}
                    title={editing !== undefined ? 'A saved rule keeps its trigger.' : undefined}
                    onChange={(v) => {
                      if (v === SEGMENT_TRIGGER) return;
                      set({
                        trigger: 'activity',
                        segment: '',
                        source: draft.source || state.defaultSource,
                      });
                    }}
                  >
                    <option value={SEGMENT_TRIGGER}>{segmentVerb}</option>
                    <option value={ACTIVITY_TRIGGER}>does something on a source</option>
                  </Token>
                  {segmentList.length > 0 ? (
                    <Token
                      label="Segment"
                      value={draft.segment}
                      onChange={(segment) => set({ segment })}
                      disabled={pending}
                    >
                      <option value="">choose a segment</option>
                      {draft.segment !== '' && !segmentList.some((s) => s.id === draft.segment) && (
                        <option value={draft.segment}>{draft.segment}</option>
                      )}
                      {segmentList.map((s) => (
                        <option key={s.id} value={s.id}>
                          the {s.name} segment
                        </option>
                      ))}
                    </Token>
                  ) : (
                    <input
                      aria-label="Segment"
                      value={draft.segment}
                      disabled={pending}
                      placeholder="segment id"
                      onChange={(e) => set({ segment: e.target.value })}
                      className={cx(inputClass, 'w-[180px]')}
                    />
                  )}
                </>
              ) : (
                <>
                  {freeTextType ? (
                    <input
                      aria-label="Event type"
                      value={draft.eventType}
                      disabled={pending}
                      placeholder="any event type"
                      onChange={(e) => set({ eventType: e.target.value })}
                      className={cx(inputClass, 'w-[160px]')}
                    />
                  ) : (
                    <Token
                      label="Event type"
                      value={draft.eventType}
                      disabled={pending}
                      onChange={(v) => {
                        if (v === SEGMENT_TRIGGER) {
                          set({ trigger: 'segment', source: '', eventType: '' });
                          return;
                        }
                        set({ eventType: v });
                      }}
                    >
                      <option value="">does anything</option>
                      {typeOptions.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                      {editing === undefined && (
                        <option value={SEGMENT_TRIGGER}>joins or leaves a segment</option>
                      )}
                    </Token>
                  )}
                  <span className="text-row text-muted">on</span>
                  <Token
                    label="Source"
                    value={draft.source}
                    disabled={pending || editing !== undefined}
                    title={editing !== undefined ? 'A saved rule keeps its source.' : undefined}
                    onChange={(source) => set({ source, eventType: '' })}
                  >
                    <option value="">any source</option>
                    {sourceGroups.connected.length > 0 ? (
                      <>
                        <optgroup label="Connected here">
                          {sourceGroups.connected.map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </optgroup>
                        <optgroup label="Not connected yet">
                          {sourceGroups.other.map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </optgroup>
                      </>
                    ) : (
                      sourceGroups.other.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))
                    )}
                  </Token>
                </>
              )}
            </div>
          </div>

          <div className="flex flex-col gap-2.5">
            <SectionLabel>Only if</SectionLabel>
            <div className="flex flex-wrap items-center gap-2">
              {/* A segment rule takes no source clause. A hand-off can still
                  carry one; it stays visible until somebody removes it. */}
              {isSegment && draft.source !== '' && (
                <ConditionChip
                  label={`On ${sourceName(draft.source)}`}
                  onRemove={() => set({ source: '' })}
                  conflict
                />
              )}
              {/* `segment.entered` / `segment.left` are the trigger's own
                  direction ("joins"), not a leftover event type: only a
                  non-segment type is a conflict. */}
              {isSegment && list(draft.eventType).some((type) => !type.startsWith('segment.')) && (
                <ConditionChip
                  label={`Event: ${orList(list(draft.eventType).map(pastVerb))}`}
                  onRemove={() => set({ eventType: '' })}
                  conflict
                />
              )}
              {shownConditions.map((key) =>
                key === 'activityTag' || key === 'actorTag' ? (
                  <TagConditions
                    key={key}
                    kind={key}
                    values={draft[key]}
                    labels={editing?.referenceLabels}
                    disabled={pending}
                    focus={focusKey === key}
                    conflict={isSegment && key === 'activityTag'}
                    onChange={(values) => set({ [key]: values })}
                    onRemove={() => removeCondition(key)}
                  />
                ) : (
                  <ConditionChip
                    key={key}
                    label={CONDITIONS[key].label}
                    aria={CONDITIONS[key].aria}
                    conflict={isSegment}
                    onRemove={() => removeCondition(key)}
                  >
                    {key === 'tone' ? (
                      <select
                        aria-label="Tone"
                        value={draft.tone}
                        disabled={pending}
                        // biome-ignore lint/a11y/noAutofocus: the field somebody just asked to add.
                        autoFocus={focusKey === key}
                        onChange={(e) => set({ tone: e.target.value })}
                        className="cursor-pointer appearance-none bg-transparent text-base text-ink outline-none"
                      >
                        <option value="">any tone</option>
                        {draft.tone !== '' &&
                          !(TONES as readonly string[]).includes(draft.tone) && (
                            <option value={draft.tone}>{orList(list(draft.tone))}</option>
                          )}
                        {TONES.map((t) => (
                          <option key={t} value={t}>
                            {t}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <MemberCondition
                        value={draft.member}
                        disabled={pending}
                        saved={editing?.member}
                        onChange={(member) => set({ member })}
                      />
                    )}
                  </ConditionChip>
                ),
              )}
              {addable.length > 0 && (
                <Popover
                  align="left"
                  trigger={({ open, toggle, ref }) => (
                    <button
                      ref={ref}
                      type="button"
                      aria-haspopup="menu"
                      aria-expanded={open}
                      disabled={pending}
                      onClick={toggle}
                      className="pressable flex h-7 items-center rounded-control border border-dashed border-input-rule px-2.5 text-base text-muted hover:text-ink"
                    >
                      + Add condition
                    </button>
                  )}
                >
                  {(closeMenu) =>
                    addable.map((key) => (
                      <RowMenuItem
                        key={key}
                        onClick={() => {
                          closeMenu();
                          addCondition(key);
                          setFocusKey(key);
                        }}
                      >
                        {CONDITIONS[key].menu}
                      </RowMenuItem>
                    ))
                  }
                </Popover>
              )}
            </div>
            {incompatible && (
              <Tooltip
                content="Segment rules watch arrivals and departures. Remove the incompatible conditions, or choose another trigger."
                docsHref={docsUrl('routing', 'configure')}
              >
                <span className="text-base text-muted">Incompatible conditions</span>
              </Tooltip>
            )}
          </div>

          <div className="flex flex-col gap-2.5">
            <SectionLabel>Post to</SectionLabel>
            {destinations.length === 0 ? (
              <p className="text-base text-muted">
                No messaging connection yet.{' '}
                <Link
                  to="/sources/connect/$kind"
                  params={{ kind: 'slack' }}
                  className="text-accent-text hover:underline"
                >
                  Connect Slack
                </Link>{' '}
                <Link
                  to="/sources/connect/$kind"
                  params={{ kind: 'teams' }}
                  className="text-accent-text"
                >
                  Connect Microsoft Teams
                </Link>
              </p>
            ) : draft.dmMe ? (
              <>
                <DestinationSummary
                  connection={destinations.find((c) => c.id === chosen)}
                  details={state.targets.data?.details}
                  target="Your direct messages"
                />
                <MessagingConnectionSelect
                  connections={destinations}
                  connectionId={chosen}
                  disabled={pending}
                  onChange={(connectionId) => set({ connectionId, channel: '' })}
                />
                <Tooltip
                  content="DMs go to your team only."
                  docsHref={docsUrl('routing', 'direct-messages-go-to-your-team-only')}
                >
                  <button
                    type="button"
                    onClick={() => set({ dmMe: false })}
                    className="self-start text-cell text-accent-text"
                  >
                    DM me · Change
                  </button>
                </Tooltip>
              </>
            ) : (
              <SlackTargetPicker
                connections={destinations}
                connectionId={chosen}
                onConnectionChange={(connectionId) => {
                  // The channel or person belongs to the connection it was chosen from.
                  set({ connectionId, channel: '' });
                }}
                kind={draft.destinationKind}
                onKindChange={(destinationKind) => set({ destinationKind, channel: '' })}
                value={draft.channel}
                onChange={(channel) => set({ channel })}
                targets={state.targets}
                disabled={pending}
                heldLabel={
                  heldName === undefined
                    ? undefined
                    : draft.destinationKind === 'channel'
                      ? `#${heldName}`
                      : heldName
                }
                help="Rules post to a channel, or DM someone on your own team."
                docsHref={docsUrl('routing', 'direct-messages-go-to-your-team-only')}
              />
            )}
          </div>

          {!isSegment && (
            <div className="flex flex-col gap-4">
              <Field label="Organization tags" as="div">
                {(draft.organisationTags.length ? draft.organisationTags : ['']).map(
                  (tag, index) => (
                    <TagConditionField
                      key={String(index)}
                      label="Organization tag"
                      value={tag}
                      labels={editing?.referenceLabels}
                      disabled={pending}
                      focus={false}
                      onChange={(next) => {
                        const tags = [...draft.organisationTags];
                        tags[index] = next;
                        set({ organisationTags: tags });
                      }}
                    />
                  ),
                )}
              </Field>
              <Field label="No reply after" hint="Hours without a reply, 1 to 168.">
                <input
                  aria-label="No reply after hours"
                  type="number"
                  min={1}
                  max={168}
                  className={cx(inputClass, 'w-[120px]')}
                  value={draft.replyHours}
                  onChange={(e) => set({ replyHours: e.target.value })}
                />
              </Field>
            </div>
          )}
          <div className="flex flex-col gap-2.5">
            <SectionLabel>Name</SectionLabel>
            <input
              aria-label="Name"
              value={readableRuleName(draft.name)}
              disabled={pending}
              placeholder={generated}
              onChange={(e) => set({ name: e.target.value })}
              className={cx(inputClass, 'w-full')}
            />
          </div>

          <div className="flex flex-col gap-2.5">
            <SectionLabel>Preview</SectionLabel>
            <CardPreview
              draft={draft}
              segmentName={segmentName(draft.segment)}
              segmentVerb={segmentPast}
            />
          </div>

          {triggerless && (
            <p id="routing-trigger-hint" className="sr-only">
              {isSegment
                ? 'Choose a segment to watch.'
                : 'With any source, a rule needs a member or a segment. Choose a source, or add a Member condition.'}
            </p>
          )}
          {destinationChanged && (
            <p id="routing-test-hint" className="sr-only">
              Save destination changes before sending a test.
            </p>
          )}
          {failure !== null && (
            <p className="text-base text-ink" role="alert">
              {failure}
            </p>
          )}
        </form>

        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-rule px-6 py-4">
          <label className="flex items-center gap-2 text-base text-ink">
            <input
              type="checkbox"
              checked={draft.notTeam}
              disabled={pending}
              onChange={(e) => set({ notTeam: e.target.checked })}
              className="size-4 accent-ink"
            />
            Leave out my team
          </label>
          <div className="flex items-center gap-2">
            <Tooltip
              content={
                noDestination
                  ? 'Connect Slack or Teams to post a test card.'
                  : incompatible
                    ? 'Remove the conditions marked in red before sending a test.'
                    : unverified && !destinationChanged
                      ? 'Verify the messaging connection before sending a test.'
                      : unavailable
                        ? memberMissing
                          ? 'Choose a member for the condition.'
                          : 'Choose a channel or colleague.'
                        : destinationChanged
                          ? 'Save destination changes before sending a test.'
                          : blocked
                            ? 'Grant posting permission before sending a test.'
                            : 'Posts one preview card to this destination.'
              }
              docsHref={docsUrl('routing', 'configure')}
              disabledReason={
                noDestination ||
                unavailable ||
                unverified ||
                destinationChanged ||
                blocked ||
                triggerless ||
                incompatible
              }
            >
              <Control
                disabled={
                  noDestination ||
                  pending ||
                  test.isPending ||
                  incompatible ||
                  triggerless ||
                  unavailable ||
                  unverified ||
                  destinationChanged ||
                  blocked
                }
                aria-describedby={destinationChanged ? 'routing-test-hint' : undefined}
                onClick={sendTest}
              >
                {test.isPending ? 'Sending…' : 'Send a test'}
              </Control>
            </Tooltip>
            <Tooltip
              content={
                noDestination
                  ? 'Connect Slack or Teams to create a rule.'
                  : unavailable
                    ? memberMissing
                      ? 'Choose a member for the condition.'
                      : 'Choose a channel or colleague.'
                    : incompatible
                      ? `Remove the conditions marked in red before saving: a segment rule takes only Person tag.`
                      : triggerless
                        ? isSegment
                          ? 'Choose a segment to watch.'
                          : 'Choose a source, or add a member, segment or organization tag.'
                        : 'Saves this rule. New rules start switched off.'
              }
              docsHref={docsUrl('routing', 'configure')}
              disabledReason={noDestination || unavailable || incompatible || triggerless}
            >
              <Control
                variant="solid"
                type="submit"
                form="routing-rule"
                disabled={noDestination || unavailable || pending || incompatible || triggerless}
                aria-describedby={triggerless ? 'routing-trigger-hint' : undefined}
              >
                {pending
                  ? 'Saving…'
                  : editing !== undefined
                    ? 'Save changes'
                    : blocked
                      ? 'Save as draft'
                      : 'Create rule'}
              </Control>
            </Tooltip>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function TagConditionField({
  label,
  value,
  labels,
  disabled,
  focus,
  onChange,
}: {
  label: string;
  value: string;
  labels: Record<string, string> | undefined;
  disabled: boolean;
  focus: boolean;
  onChange: (v: string) => void;
}) {
  const listId = useId();
  const tags = useAllTags();
  const options = tags.data ?? [];
  const name = labels?.[value] ?? options.find((t) => t.id === value)?.name;
  return (
    <>
      <input
        aria-label={label}
        value={name ?? (/^[a-f0-9-]{36}$/i.test(value) ? '' : value)}
        list={listId}
        disabled={disabled}
        // biome-ignore lint/a11y/noAutofocus: focus a newly requested condition.
        autoFocus={focus}
        placeholder={value && !name ? 'Saved tag' : 'Choose a tag'}
        onChange={(e) => onChange(e.target.value)}
        className="min-w-[100px] bg-transparent text-base text-ink outline-none [field-sizing:content]"
      />
      <datalist id={listId}>
        {options.map((t) => (
          <option key={t.id} value={t.name} />
        ))}
      </datalist>
    </>
  );
}

function TagConditions({
  kind,
  values,
  labels,
  disabled,
  focus,
  conflict,
  onChange,
  onRemove,
}: {
  kind: 'activityTag' | 'actorTag';
  values: string[];
  labels?: Record<string, string> | undefined;
  disabled: boolean;
  focus: boolean;
  conflict: boolean;
  onChange: (values: string[]) => void;
  onRemove: () => void;
}) {
  const shown = values.length > 0 ? values : [''];
  return (
    <>
      {shown.map((value, index) => (
        <ConditionChip
          // Values can repeat and are editable; position keeps focus while typing.
          // biome-ignore lint/suspicious/noArrayIndexKey: these fields have no persisted identity.
          key={index}
          label={CONDITIONS[kind].label}
          aria={CONDITIONS[kind].aria}
          conflict={conflict}
          onRemove={() => {
            if (shown.length === 1) onRemove();
            else onChange(shown.filter((_, i) => i !== index));
          }}
        >
          <TagConditionField
            label={CONDITIONS[kind].aria}
            value={value}
            labels={labels}
            disabled={disabled}
            focus={focus && index === 0}
            onChange={(next) => onChange(shown.map((tag, i) => (i === index ? next : tag)))}
          />
        </ConditionChip>
      ))}
      <button
        type="button"
        disabled={disabled}
        onClick={() => onChange([...shown, ''])}
        className="text-base text-muted hover:text-ink"
      >
        {kind === 'activityTag' ? 'Add activity tag' : 'Add person tag'}
      </button>
    </>
  );
}

function ConditionChip({
  label,
  aria,
  conflict = false,
  onRemove,
  children,
}: {
  label: string;
  aria?: string;
  conflict?: boolean;
  onRemove: () => void;
  children?: ReactNode;
}) {
  return (
    <span
      className={cx(
        'inline-flex h-7 max-w-full items-center gap-1.5 rounded-control bg-wash pr-2 pl-2.5 text-base',
        conflict ? 'text-danger' : 'text-ink',
      )}
    >
      <span className="shrink-0">{label}</span>
      {children}
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Remove condition: ${aria ?? label}`}
        className="text-muted hover:text-ink"
      >
        ×
      </button>
    </span>
  );
}

/** A word on the preview that a real activity fills in. */
function Slot({ children }: { children: ReactNode }) {
  return <span className="rounded-kbd bg-wash px-1 font-normal text-muted">{children}</span>;
}

/**
 * The Slack card's layout, with the fields a real activity fills in shown as
 * slots: the rule decides the verb and the source, and nothing here invents a
 * person or a title.
 */
function CardPreview({
  draft,
  segmentName,
  segmentVerb,
}: {
  draft: Draft;
  segmentName?: string | undefined;
  segmentVerb: string;
}) {
  const types = list(draft.eventType);
  const verb =
    draft.trigger === 'segment'
      ? `${segmentVerb} ${segmentName ?? 'the segment'}`
      : types.length === 1
        ? pastVerb(types[0] as string)
        : null;
  return (
    <div className="flex gap-2.5 rounded-panel border border-rule bg-panel p-3.5">
      <div className="w-1 shrink-0 self-stretch rounded-xs bg-accent-text" aria-hidden="true" />
      <div className="flex min-w-0 flex-col gap-1">
        {draft.replyHours && (
          <p className="text-fine font-semibold">
            Needs a reply · Unanswered for at least {draft.replyHours}h
          </p>
        )}
        <p className="text-row leading-5 font-semibold text-ink">
          <Slot>Member name</Slot> {verb ?? <Slot>what they did</Slot>}
          {draft.trigger !== 'segment' && (
            <>
              : <Slot>title</Slot>
            </>
          )}
        </p>
        <p className="text-fine text-muted">
          {draft.trigger !== 'segment' && (
            <>
              {draft.source ? sourceName(draft.source) : <Slot>Source</Slot>} · <Slot>where</Slot> ·{' '}
            </>
          )}
          <Slot>when</Slot>
        </p>
        <p className="text-base leading-[18px] text-ink">
          <Slot>Job title</Slot> · <Slot>Company</Slot> · first seen <Slot>date</Slot>
        </p>
        <p className="text-fine text-accent-text">
          {draft.replyHours && <>Open thread · </>}
          {draft.trigger === 'segment' && <>View segment · </>}View member in Datum
        </p>
      </div>
    </div>
  );
}
