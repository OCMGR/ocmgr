import { Link } from '@tanstack/react-router';
import type { LinkExplanation, MemberReviewItem, Member as MemberView } from '../../api/client.js';
import { useCanWrite } from '../../api/permissions.js';
import { useSession } from '../../api/session.js';
import { docsUrl } from '../../lib/docs.js';
import {
  accountSource,
  dayMonthYear,
  externalIdFromLabel,
  percent,
  sourceName,
} from '../../lib/language.js';
import { ago } from '../../lib/since.js';
import { Avatar, Control, Panel, Pill } from '../../ui/primitives.js';
import { Tooltip } from '../../ui/Tooltip.js';
import type { Confirmation } from './confirmation.js';
import { LinkRow } from './history.js';
import { linkCredit } from './link-origin.js';

/**
 * Where a pending item is in the queue. Pending accounts include open and
 * skipped pairs; the link must carry the right status so the queue can find the
 * pair.
 */
export const reviewLink = (item: { id: string; status: string }) => ({
  status: item.status === 'skipped' ? ('skipped' as const) : ('open' as const),
  item: item.id,
});

// ---------------------------------------------------------------------------

export function LinkedAccounts({
  member,
  links,
  pending,
  onSplit,
}: {
  member: MemberView | undefined;
  links: LinkExplanation[];
  pending: MemberReviewItem[];
  onSplit: (identityId: string, label: string) => void;
}) {
  const canWrite = useCanWrite();
  const session = useSession();
  const identities = member?.identities.filter((identity) => !identity.carrier) ?? [];
  const only = identities.length < 2;
  // Never pick a single author from an arbitrary edge in a multi-link account.
  const byAccount = new Map(
    identities.map(({ identityId }) => [identityId, [] as LinkExplanation[]]),
  );
  for (const link of links) {
    if (!byAccount.has(link.a) || !byAccount.has(link.b)) continue;
    byAccount.get(link.a)?.push(link);
    byAccount.get(link.b)?.push(link);
  }
  return (
    <section className="flex flex-col rounded-panel border border-rule">
      <header className="flex items-baseline gap-3 border-b border-rule px-4 py-3">
        <h2 className="text-base font-semibold text-ink">Linked accounts</h2>
      </header>
      {identities.map((identity) => {
        const attached = byAccount.get(identity.identityId) ?? [];
        const credit =
          attached.length > 1
            ? `${attached.length} links`
            : attached[0]
              ? linkCredit(attached[0], session.data?.user?.id)
              : null;
        return (
          <div
            key={identity.identityId}
            className="flex items-center gap-3 border-b border-rule px-4 py-3 last:border-b-0"
          >
            <Avatar name={identity.externalId ?? identity.identityId} size={28} />
            <div className="flex min-w-0 grow flex-col gap-[2px]">
              <span className="text-row font-semibold text-ink [overflow-wrap:anywhere]">
                {identity.externalId ?? identity.identityId}
              </span>
              <span className="text-fine text-muted [overflow-wrap:anywhere]">
                {[
                  accountSource(identity),
                  identity.firstSeen === undefined
                    ? undefined
                    : `joined ${dayMonthYear(identity.firstSeen)}`,
                  identity.lastSeen === undefined
                    ? undefined
                    : `last seen ${ago(identity.lastSeen)}`,
                ]
                  .filter((p) => p !== undefined)
                  .join(' · ')}
              </span>
              {credit && (
                <span className="text-fine text-muted [overflow-wrap:anywhere]">{credit}</span>
              )}
              {identity.gamification && (
                <span className="text-fine text-muted">
                  {identity.gamification.stats
                    ? [
                        `${identity.gamification.stats.totalPoints.toLocaleString()} points`,
                        identity.gamification.stats.currentLevelName ??
                          (identity.gamification.stats.currentLevel === null
                            ? null
                            : `Level ${identity.gamification.stats.currentLevel}`),
                        identity.gamification.stats.levelProgress === null
                          ? null
                          : `${identity.gamification.stats.levelProgress}% to next level`,
                        identity.gamification.stats.pointsToNextLevel === null
                          ? null
                          : `${identity.gamification.stats.pointsToNextLevel.toLocaleString()} points to go`,
                      ]
                        .filter(Boolean)
                        .join(' · ')
                    : 'Gamification unavailable'}
                  {` · synced ${ago(identity.gamification.observedAt)}`}
                </span>
              )}
              {identity.quizResults && (
                <details className="text-fine text-muted">
                  <summary className="cursor-pointer">
                    Latest quiz results ({identity.quizResults.records.length}
                    {identity.quizResults.hasMore ? '+' : ''})
                  </summary>
                  <ul className="mt-2 space-y-1">
                    {identity.quizResults.records.map((quiz) => (
                      <li key={`${quiz.courseId}:${quiz.quizId}`}>
                        Course {quiz.courseId} · quiz {quiz.quizId}:{' '}
                        {quiz.result ?? 'result unavailable'} · synced {ago(quiz.observedAt)}
                      </li>
                    ))}
                  </ul>
                  <p className="mt-2">
                    Current provider results, not completion history.
                    {identity.quizResults.hasMore
                      ? ' Showing the 100 most recently observed results.'
                      : ''}
                  </p>
                </details>
              )}
            </div>
            {canWrite && (
              <Control
                variant="ghost"
                disabled={only}
                /*
                 * The visible label is one word; the accessible name identifies
                 * the account so a screen reader can distinguish the Split
                 * buttons.
                 */
                aria-label={`Split ${identity.label ?? identity.identityId} out of this member`}
                title={
                  only
                    ? 'This member has one account, so there is nothing to split it from.'
                    : 'Remove every merge touching this account'
                }
                onClick={() => onSplit(identity.identityId, identity.label ?? identity.identityId)}
              >
                Split
              </Control>
            )}
          </div>
        );
      })}
      {/*
       * The candidates, in the same list. A proposal is a fact about this
       * member's accounts — it belongs beside them, not in a queue somebody has
       * to remember to open.
       */}
      {pending.map((item) => {
        const name =
          externalIdFromLabel(item.candidateSource, item.candidateLabel) ??
          item.candidateLabel ??
          item.candidateIdentityId;
        return (
          <div
            key={item.id}
            className="flex items-center gap-3 border-t border-rule bg-wash px-4 py-3"
          >
            <Avatar name={name} size={28} />
            <div className="flex min-w-0 grow flex-col gap-[2px]">
              <span className="truncate text-row font-semibold text-ink">{name}</span>
              <span className="truncate text-fine text-muted">
                {sourceName(item.candidateSource)} · proposed by the matcher, not linked yet
              </span>
            </div>
            <Pill lead>{percent(item.score)}</Pill>
            <Link
              to="/review"
              search={reviewLink(item)}
              className="pressable shrink-0 rounded-control border border-rule px-2.5 py-[7px] text-base text-ink hover:bg-wash"
            >
              Review
            </Link>
          </div>
        );
      })}
      {identities.length === 0 && (
        <p className="px-4 py-3 text-base text-muted">No accounts on this member.</p>
      )}
    </section>
  );
}

export function AccountsTab({
  data,
  open,
  pending,
  explainPending,
  explainError,
  setConfirm,
}: {
  data: MemberView | undefined;
  open: LinkExplanation[];
  pending: MemberReviewItem[];
  explainPending: boolean;
  /** A failed read: "one account, no merge to undo" would be a claim made on no answer. */
  explainError?: Error | null;
  setConfirm: (value: Confirmation) => void;
}) {
  return (
    <>
      <LinkedAccounts
        member={data}
        links={open}
        pending={pending}
        onSplit={(identityId, label) => setConfirm({ kind: 'split', identityId, label })}
      />
      <section className="flex flex-col gap-3">
        <div className="flex items-baseline gap-3">
          <h2 className="text-nav font-semibold text-ink">Why these are one person</h2>
        </div>
        {explainPending && <p className="text-base text-muted">Reading the links…</p>}
        {explainError != null && (
          <p role="alert" className="text-base text-ink">
            Could not read the links holding this member together: {explainError.message}
          </p>
        )}
        {!explainPending && explainError == null && open.length === 0 && (
          <Tooltip
            content="One account has no identity links and no merge to undo."
            docsHref={docsUrl('members/matching')}
          >
            <span className="text-base text-muted">No links</span>
          </Tooltip>
        )}
        {open.length > 0 && (
          <Panel>
            {open.map((link, index) => (
              <LinkRow
                key={link.linkId}
                link={link}
                last={index === open.length - 1}
                onUndo={() =>
                  setConfirm({
                    kind: 'undo',
                    linkId: link.linkId,
                    label: `${link.aLabel} + ${link.bLabel}`,
                  })
                }
              />
            ))}
          </Panel>
        )}
      </section>
    </>
  );
}
