/**
 * History: the audit trail, with an undo on the rows that have one.
 *
 * It is one trail rather than a decisions list on purpose — a merge somebody
 * accepted in the queue and a merge last night's run made are the same kind of
 * fact, and the person who opens History is usually asking "what happened to
 * this graph", which does not care who did it.
 *
 * Only `link.added` rows carry an Undo, because a link is the only thing with a
 * removal route. Rows for a rejection or a split say what would reverse them
 * rather than offering a button that would fail.
 */
import { Fragment, useState } from 'react';
import type { AuditRow } from '../api/client.js';
import { type AuditFilter, useAudit, useUnmerge } from '../api/queries.js';
import { useSession } from '../api/session.js';
import { dayMonthYear } from '../lib/language.js';
import { dayKey, localFormatter } from '../lib/since.js';
import { Control, cx, Panel } from '../ui/primitives.js';
import { Page, PageHeader } from '../ui/Shell.js';
import { useToast } from '../ui/Toast.js';
import { MemberLink } from './Member.js';
import { ConfirmDialog } from './member/confirmation.js';

const timeOfDay = localFormatter('en-GB', { hour: '2-digit', minute: '2-digit' });

const ACTIONS = [
  { label: 'Everything', value: undefined },
  { label: 'Merges', value: 'merges' },
  { label: 'Merges undone', value: 'undone' },
  { label: 'Splits', value: 'splits' },
  { label: 'Erasure refusals', value: 'erasure-refusals' },
] as const;

const ACTION_WORDS: Record<string, string> = {
  'link.added': 'merged',
  'link.removed': 'undid the merge of',
  'member.merged': 'folded one member into another',
  'members.merged': 'merged two members',
  'member.split': 'split a member',
  'member.emails_revealed': 'revealed email addresses',
  'member.redacted': 'erased a member’s personal data',
  'identity.split': 'split an account out',
  'review.decided': 'decided a review item',
  'review.reopened': 'reopened a review item',
  'member.write_refused': 'attempted a write to an erased member',
  'negative_assertion.added': 'recorded that two accounts are different people',
  'negative_assertion.revoked': 'withdrew a “not the same” decision',
  'connection.created': 'connected a source',
  'connection.connected': 'connected a source',
  'report.created': 'created a report',
  'report.updated': 'changed a report',
  'report.deleted': 'deleted a report',
  'manual_activity.accepted': 'added an activity by hand',
  'note.added': 'added a note',
  'tag.deleted': 'deleted a tag',
  'api_key.created': 'created an API key',
  'profile.corrected': 'corrected a profile',
  'api_key.revoked': 'revoked an API key',
  'workspace_user.added': 'joined the workspace',
  'workspace_user.invited': 'invited somebody to the workspace',
  'workspace_user.invitation_canceled': 'cancelled an invitation',
  'workspace_user.role_changed': 'changed somebody’s role',
  'workspace_user.removed': 'removed somebody from the workspace',
  'workspace_user.sign_in_requested': 'asked for a sign-in link',
  'workspace_user.two_factor_reset': 'reset somebody’s two-factor sign-in',
};

/** The graph's own changes are the matcher's; everything else the system writes is OCMGR's. */
const MATCHER_ACTIONS = new Set(['link.added', 'link.removed', 'member.merged']);

/** `report.created` → "report created": a sentence, never the raw event key. */
function actionWords(action: string): string {
  return ACTION_WORDS[action] ?? action.replace(/[._]+/g, ' ');
}

/**
 * An enterprise grant's actor chain, in the order the request travelled:
 * "Claude → agentgateway". RFC 8693 nests the earlier actor inside the later
 * one, so the innermost `act` comes first. A client is shown by its name, or its
 * metadata document's host, never a raw client-id URL.
 */
export function viaWords(via: unknown): string | null {
  const names: string[] = [];
  let node = via;
  for (let depth = 0; depth < 5 && node && typeof node === 'object'; depth++) {
    const actor = node as { sub?: unknown; name?: unknown; act?: unknown };
    if (typeof actor.name === 'string' && actor.name) names.unshift(actor.name);
    else if (typeof actor.sub === 'string' && actor.sub) {
      let label = actor.sub;
      try {
        const url = new URL(actor.sub);
        if (url.protocol === 'https:') label = url.hostname;
      } catch {
        // A plain subject identifier stays as it is.
      }
      names.unshift(label);
    }
    node = actor.act;
  }
  return names.length ? names.join(' → ') : null;
}

function actorWords(event: AuditRow, me: string | undefined): string {
  if (event.actor.type === 'system')
    return MATCHER_ACTIONS.has(event.action) ? 'The matcher' : 'Datum';
  if (event.actor.type === 'operator') return `${event.actor.id ?? 'Operator'} (terminal)`;
  if (event.actor.type === 'user') {
    const person =
      (event.action === 'member.emails_revealed' && event.actor.id) ||
      (me !== undefined && event.actor.id === me ? 'You' : 'A teammate');
    const chain = viaWords(event.actor.via);
    const client = event.actor.clientName;
    const via = client || chain || viaWords({ sub: event.actor.clientId?.replace(/^oauth:/, '') });
    return via ? `${person}, via ${via},` : person;
  }
  if (event.actor.type === 'import') return 'An import';
  if (event.actor.type === 'api') return 'An API client';
  return event.actor.type;
}

/** "slack:U-ADA and github:ada", or the raw link id when the accounts are unknown. */
function mergeLabel(event: AuditRow): string {
  const labels = (event.accounts ?? []).map((account) => account.label);
  return labels.length === 2 ? `${labels[0]} and ${labels[1]}` : 'two accounts';
}

export function History() {
  const [action, setAction] = useState<AuditFilter['kind']>(undefined);
  const query = useAudit(action === undefined ? {} : { kind: action });
  const unmerge = useUnmerge();
  const toast = useToast();
  const me = useSession().data?.user?.id ?? undefined;
  /*
   * Undo asks for a reason because it also records "not the same". A mis-click
   * would block the pair from merging again without an override.
   */
  const [undoing, setUndoing] = useState<AuditRow | null>(null);
  const events = (query.data?.pages ?? []).flatMap((p) => p.events);
  const total = query.data?.pages[0]?.total ?? 0;

  return (
    <>
      <PageHeader
        title="History"
        phoneSummary="Every change by a person or an agent"
        phoneActions={null}
        summary={`${total.toLocaleString('en-GB')} recorded change${total === 1 ? '' : 's'}`}
        actions={
          <Control
            className="max-md:hidden"
            onClick={() => void query.refetch()}
            disabled={query.isFetching}
          >
            {query.isFetching ? 'Reading…' : 'Refresh'}
          </Control>
        }
      />
      <Page className="max-md:pt-1">
        <div className="history-filters flex items-center gap-2 overflow-x-auto md:overflow-visible">
          {ACTIONS.map((a) => (
            <Control
              key={a.label}
              variant={a.value === action ? 'solid' : 'outline'}
              aria-pressed={a.value === action}
              onClick={() => setAction(a.value)}
            >
              {a.label}
            </Control>
          ))}
        </div>

        <Panel className="history-list">
          {events.map((event, index) => (
            <Fragment key={event.id}>
              {(index === 0 ||
                dayKey(events[index - 1]?.createdAt ?? event.createdAt) !==
                  dayKey(event.createdAt)) && (
                <h2 className="px-0 pb-2 pt-5 text-base text-muted first:pt-0 md:hidden">
                  {dayKey(event.createdAt)}
                </h2>
              )}
              <Row
                event={event}
                me={me}
                last={index === events.length - 1}
                busy={unmerge.isPending}
                onUndo={() => setUndoing(event)}
              />
            </Fragment>
          ))}
          {events.length === 0 && !query.isPending && (
            <p className="px-4 py-6 text-base text-muted">Nothing recorded under that filter.</p>
          )}
        </Panel>

        {query.hasNextPage && (
          <Control onClick={() => void query.fetchNextPage()} disabled={query.isFetching}>
            {query.isFetching ? 'Loading…' : 'Show more'}
          </Control>
        )}
      </Page>
      {undoing !== null && typeof undoing.subjects.linkId === 'string' && (
        <ConfirmDialog
          confirmation={{
            kind: 'undo',
            linkId: undoing.subjects.linkId,
            label: mergeLabel(undoing),
          }}
          busy={unmerge.isPending}
          onClose={() => setUndoing(null)}
          onRun={async (reason) => {
            /*
             * A refusal is the likely failure here, not a blip: History lists
             * every merge, including the pinned ones "Merge two members…"
             * writes, and undoing a pin needs admin. The dialog shows it.
             */
            const result = await unmerge
              .mutateAsync({ linkId: undoing.subjects.linkId as string, reason })
              .catch((err: unknown) => {
                throw new Error(
                  `That undo did not go through — the merge still stands. ${
                    err instanceof Error ? err.message : String(err)
                  }`,
                );
              });
            setUndoing(null);
            toast({
              message: result.removed ? 'Merge undone.' : 'That merge was already undone.',
              detail:
                result.members.length > 1
                  ? `${result.a} and ${result.b} are two people again.`
                  : 'Still one person — other merges hold those accounts together.',
            });
          }}
        >
          <p className="text-base text-muted">
            Separates these two accounts and records that they are different people, so the matcher
            does not merge them again.
            {undoing.accounts?.[0]?.name ? ` Merged into ${undoing.accounts[0].name}.` : ''}
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}

function Row({
  event,
  me,
  last,
  busy,
  onUndo,
}: {
  event: AuditRow;
  me: string | undefined;
  last: boolean;
  busy: boolean;
  onUndo: () => void;
}) {
  const subjects = event.subjects as {
    linkId?: string;
    survivor?: string;
    memberId?: string;
    memberIds?: string[];
    surface?: string;
    path?: string;
    erased_at?: string;
  };
  const linkId = event.action === 'link.added' ? subjects.linkId : undefined;
  const isMerge = event.action === 'link.added' || event.action === 'link.removed';
  const isEmailReveal = event.action === 'member.emails_revealed';
  /*
   * Which member, by name. A merge row names its two accounts and their current
   * member; other rows name the member they carry.
   */
  const people: { id: string; name?: string }[] = isMerge
    ? (event.accounts ?? [])
        .filter(
          (account, index, all) => all.findIndex((a) => a.memberId === account.memberId) === index,
        )
        .map((account) => ({
          id: account.memberId,
          ...(account.name ? { name: account.name } : {}),
        }))
    : (isEmailReveal
        ? (subjects.memberIds ?? [])
        : [subjects.survivor ?? subjects.memberId].filter(
            (id): id is string => typeof id === 'string',
          )
      ).map((id) => ({ id }));
  const actor =
    isEmailReveal && event.actor.type !== 'user'
      ? (event.actor.id ?? actorWords(event, me))
      : actorWords(event, me);
  const chain = event.actor.type === 'user' && event.actor.clientName && viaWords(event.actor.via);

  return (
    <div
      className={cx(
        'flex min-h-need-m items-start gap-3 px-0 py-3 md:min-h-0 md:px-4',
        !last && 'border-b border-rule',
      )}
    >
      <span className="hidden w-[110px] shrink-0 text-fine text-muted md:inline">
        {dayMonthYear(event.createdAt)}
      </span>
      <span className="flex min-w-0 grow flex-col gap-0.5 break-words md:break-normal">
        <span
          className="text-admin-row-m text-ink md:text-cell"
          title={event.actor.clientId?.replace(/^oauth:/, '')}
        >
          {actor} {actionWords(event.action)}
          {isMerge ? ` ${mergeLabel(event)}` : ''}
          {people.map((person) => (
            <Fragment key={person.id}>
              {' · '}
              <MemberLink id={person.id}>{person.name ?? person.id.slice(0, 8)}</MemberLink>
            </Fragment>
          ))}
        </span>
        <span className="text-base text-muted md:hidden">
          {isMerge && event.accounts?.length ? `${event.accounts.length} accounts · ` : ''}
          <time dateTime={event.createdAt}>{timeOfDay(new Date(event.createdAt))}</time>
        </span>
        {chain && chain !== event.actor.clientName && (
          <span className="text-fine text-muted">Delegated through {chain}</span>
        )}
        {isEmailReveal && event.surface !== undefined && (
          <span className="text-fine text-muted">{event.surface}</span>
        )}
        {event.action === 'member.write_refused' && (
          <span className="text-fine text-muted">
            {event.actor.id ? `${event.actor.id} · ` : ''}
            {subjects.surface} · {subjects.path}
            {subjects.erased_at ? ` · erased ${dayMonthYear(subjects.erased_at)}` : ''}
          </span>
        )}
        {event.reason !== undefined && (
          <span className="text-fine text-muted">“{event.reason}”</span>
        )}
        {event.undoOf !== undefined && (
          <span className="font-mono text-cap text-muted">reverses {event.undoOf.slice(0, 8)}</span>
        )}
      </span>
      {linkId !== undefined ? (
        <Control
          variant="ghost"
          aria-label="Undo this merge…"
          className="history-undo shrink-0"
          disabled={busy}
          onClick={onUndo}
        >
          <span className="md:hidden">Undo</span>
          <span className="hidden md:inline">Undo this merge…</span>
        </Control>
      ) : (
        // `text-faint` is #cccccc on white — 1.6:1, which is not a quiet colour,
        // it is an invisible one. `faint` is for rules and dead bars; text meant
        // to be read gets `muted` (5.3:1) at the least.
        <span className="hidden w-[132px] shrink-0 text-right text-fine text-muted md:inline">
          {event.action === 'link.removed' ? 'already undone' : ''}
        </span>
      )}
    </div>
  );
}
