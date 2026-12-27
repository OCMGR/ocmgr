/**
 * The right pane: the question, the two identities side by side, the verdict
 * column, and the ninety days that say whether either account is alive.
 *
 * The head asks "Are these the same person?" and then answers the question a
 * reviewer actually has — *why is this on my desk* — from the matcher's gate
 * lines. That sentence is the reason this screen exists rather than a list of
 * scores: a pair at 87% is not interesting, a pair at 87% that would give one
 * person seven accounts is.
 */
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { ApiError, type ReviewCard, type ReviewItem } from '../api/client.js';
import { revealReviewEmails, type useReviewPreview } from '../api/queries/review-screen.js';
import { useActivitySummary } from '../api/queries.js';
import { docsUrl } from '../lib/docs.js';
import {
  accountSource,
  activitySummaryRows,
  agreeing,
  cardHandle,
  cardMeta,
  compareRows,
  disagreeClause,
  heldBecause,
  signalNoun,
  sourceName,
  VERDICT_LABEL,
  type Verdict,
} from '../lib/language.js';
import { NINETY_DAYS } from '../lib/since.js';
import {
  Avatar,
  Control,
  CrossIcon,
  cx,
  DashIcon,
  Lane,
  Panel,
  TickIcon,
} from '../ui/primitives.js';
import { MobileActionBar, usePhone } from '../ui/Shell.js';
import { Tooltip } from '../ui/Tooltip.js';
import { plainEvidence } from './Breakdown.js';
import { isSettled } from './presentation.js';

export interface DetailProps {
  item: ReviewItem;
  onDecide: (decision: 'merge' | 'not_same' | 'skip') => void;
  onExplain: () => void;
  /** The reason typed with R, waiting for the next decision; undefined = the default. */
  pendingReason?: string | undefined;
  onChangeReason?: () => void;
  onClearReason?: () => void;
  busy: boolean;
  canWrite: boolean;
  mergeRefused: boolean;
  preview: ReturnType<typeof useReviewPreview>;
}

export function Detail({
  item,
  onDecide,
  onExplain,
  pendingReason,
  onChangeReason,
  onClearReason,
  busy,
  canWrite,
  preview,
  mergeRefused,
}: DetailProps) {
  const phone = usePhone();
  const signals = agreeing(item.signals);
  const conflicts = item.signals.filter((signal) => signal.outcome === 'disagree');
  const held = heldBecause(item);
  const caution = item.gate.some((line) => /no_anchor|handle_derived_from_name/.test(line));
  const longHandle = item.gate.some((line) => line.includes('the handle is too long to compare'));
  const scoreTip = caution
    ? longHandle
      ? held
      : 'The handle is just the name again, so this rests on one fact, not two. Check the conflict before merging.'
    : held ||
      `Most likely first. Based on ${signals.length} agreeing signals; see the breakdown (E) for each one's weight.`;
  const settled = isSettled(item);
  const readonly = 'Your role can read the queue but not decide it.';
  return (
    <div className="daily-review-detail flex min-w-0 grow flex-col gap-5 overflow-y-auto px-4 py-2 md:px-8 md:py-6">
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="hidden text-head font-semibold text-ink md:block">
            {!settled
              ? 'Are these the same person?'
              : item.status === 'rejected'
                ? 'Decided: not the same person'
                : 'Decided: the same person'}
          </h1>
          {!settled && (
            <MobileActionBar desktopFallback className="daily-actions w-full">
              <div className="daily-review-actions flex shrink-0 items-center gap-2">
                <Tooltip
                  content={
                    !canWrite
                      ? readonly
                      : mergeRefused
                        ? `This merge would be refused: ${preview.error?.message}`
                        : 'Links the 2 accounts into one member. Nothing is deleted; you can split them later.'
                  }
                  docsHref={docsUrl('members/review', 'make-a-decision')}
                  disabledReason={!canWrite || mergeRefused}
                >
                  <Control
                    variant="accent"
                    onClick={() => onDecide('merge')}
                    disabled={busy || !canWrite || mergeRefused}
                    aria-label={phone ? 'Merge' : 'Yes, merge'}
                    aria-keyshortcuts="M"
                    className="max-md:order-3"
                  >
                    <span className="hidden md:inline">Yes, merge</span>
                    <span className="md:hidden">Merge</span>
                  </Control>
                </Tooltip>
                <Tooltip
                  content={
                    !canWrite
                      ? readonly
                      : item.actions.notSame.length < 140
                        ? item.actions.notSame
                        : 'Records that they are different people, so this pair is never proposed again. You can revoke it.'
                  }
                  docsHref={docsUrl('members/matching', 'not-the-same')}
                  disabledReason={!canWrite}
                >
                  <Control
                    onClick={() => onDecide('not_same')}
                    disabled={busy || !canWrite}
                    aria-label={phone ? 'Not the same' : 'No'}
                    aria-keyshortcuts="N"
                  >
                    <span className="hidden md:inline">No</span>
                    <span className="md:hidden">Not the same</span>
                  </Control>
                </Tooltip>
                <Tooltip
                  content={
                    !canWrite
                      ? readonly
                      : item.actions.skip.length < 140
                        ? item.actions.skip
                        : 'Sets the pair aside until its score climbs by 10 points.'
                  }
                  disabledReason={!canWrite}
                >
                  <Control
                    variant="ghost"
                    onClick={() => onDecide('skip')}
                    disabled={busy || !canWrite}
                    aria-keyshortcuts="S"
                  >
                    Skip
                  </Control>
                </Tooltip>
                <p className="daily-review-undo text-center text-fine text-muted md:hidden">
                  Every merge can be undone from History
                </p>
              </div>
            </MobileActionBar>
          )}
        </div>
        {settled && (
          <p className="m-0 text-base text-muted">
            {item.status === 'rejected' ? (
              'If that was wrong, choose “Merge two members…” above.'
            ) : (
              <>
                To undo it, split the accounts on{' '}
                <Link
                  to="/members/$id"
                  params={{ id: item.a.memberId }}
                  className="text-accent-text"
                >
                  the member’s page
                </Link>
                .
              </>
            )}
          </p>
        )}
        {canWrite && !settled && (
          <p
            className="m-0 flex flex-wrap items-baseline gap-x-2 text-fine text-muted"
            data-testid="pending-reason"
          >
            {pendingReason === undefined ? (
              <>
                <span>Reason: the default, “Reviewed side by side in the queue.”</span>
                {onChangeReason && (
                  <button type="button" className="text-accent-text" onClick={onChangeReason}>
                    Write your own
                  </button>
                )}
              </>
            ) : (
              <>
                <span className="text-ink">Reason for the next decision: “{pendingReason}”</span>
                {onChangeReason && (
                  <button type="button" className="text-accent-text" onClick={onChangeReason}>
                    Change
                  </button>
                )}
                {onClearReason && (
                  <button type="button" className="text-accent-text" onClick={onClearReason}>
                    Use the default
                  </button>
                )}
              </>
            )}
          </p>
        )}
        <div className="hidden flex-wrap items-center gap-2.5 text-row md:flex">
          <Tooltip
            content={scoreTip}
            docsHref={docsUrl('members/matching', 'guards-against-common-traps')}
            mark="text"
          >
            <button
              type="button"
              onClick={onExplain}
              aria-label="How this score was calculated"
              className="pressable rounded-pill border border-accent px-2 py-px text-base font-semibold text-accent-text"
            >
              {Math.floor(item.score * 100)}% likely
            </button>
          </Tooltip>
          {signals.length ? (
            <span className="text-ink">
              <span className="text-accent-text">✓</span>{' '}
              <strong>
                {signals.length} strong signal{signals.length === 1 ? '' : 's'}
              </strong>{' '}
              <span className="text-muted">
                ({signals.map((signal) => signalNoun(signal.signal)).join(', ')})
              </span>
            </span>
          ) : (
            <span className="text-muted">No strong signals</span>
          )}
          {conflicts.length > 0 && (
            <>
              <span className="text-faint">·</span>
              <span className="text-ink">
                ✕{' '}
                <strong>
                  {conflicts.length} conflict{conflicts.length === 1 ? '' : 's'}
                </strong>{' '}
                <span className="text-muted">
                  ({conflicts.map((signal) => disagreeClause(signal.signal)).join(', ')})
                </span>
              </span>
            </>
          )}
        </div>
      </div>
      <Compare item={item} />
      <section aria-label="Match evidence" className="flex flex-col gap-4 md:hidden">
        {[
          { label: 'Supports', values: signals, mark: '✓', tone: 'text-healthy' },
          { label: 'Against', values: conflicts, mark: '✕', tone: 'text-danger' },
        ].map((group) => (
          <div key={group.label}>
            <h2 className="mb-2 text-base font-semibold">{group.label}</h2>
            <ul className="flex flex-col gap-2">
              {group.values.length ? (
                group.values.map((signal) => (
                  <li
                    key={`${signal.signal}:${signal.variant ?? ''}`}
                    className="flex gap-2 text-base"
                  >
                    <span className={group.tone}>{group.mark}</span>
                    <span>
                      {plainEvidence(signal.evidence).join(' · ') || signalNoun(signal.signal)}
                    </span>
                  </li>
                ))
              ) : (
                <li className="text-base text-muted">None recorded</li>
              )}
            </ul>
          </div>
        ))}
        {held && <p className="rounded-sheet bg-panel p-3 text-base text-muted">{held}</p>}
      </section>
      {canWrite && <ResultingMember item={item} preview={preview} refused={mergeRefused} />}
      <ActivityStrip item={item} />
    </div>
  );
}

function ResultingMember({
  item,
  preview,
  refused,
}: {
  item: ReviewItem;
  preview: DetailProps['preview'];
  refused: boolean;
}) {
  const result = preview.data?.preview;
  if (refused)
    return (
      <p role="alert" className="text-base text-ink">
        This merge would be refused: {preview.error?.message}
      </p>
    );
  const name = result?.member.name ?? item.a.name ?? item.b.name ?? cardHandle(item.a);
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-base font-semibold text-ink">Resulting member</h2>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 border-y border-rule py-3">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <Avatar name={name} size={28} />
          <strong className="text-row text-ink">{name}</strong>
        </div>
        <div className="flex-1">
          <div className="text-fine text-muted">Sources</div>
          <div className="text-base text-ink">
            {[...new Set(result?.member.sources ?? [item.a.source, item.b.source])]
              .map(sourceName)
              .join(' + ')}
          </div>
        </div>
        <div className="flex-1">
          <div className="text-fine text-muted">Organization</div>
          <div className={cx('text-base', result ? 'text-ink' : 'text-faint')}>
            {result ? (result.member.organisation?.name ?? 'Independent') : '—'}
          </div>
        </div>
        {result &&
          (['entered', 'left'] as const).map((direction) => {
            const changes = result.segments[direction];
            const first = changes[0];
            if (!first) return null;
            const label = direction === 'entered' ? 'Enters segment' : 'Leaves segment';
            return (
              <div key={direction} className="flex-1">
                <Tooltip
                  content={`Merging ${direction === 'entered' ? 'puts this member into' : 'takes this member out of'} the segment, taking it from ${first.before} to ${first.after} people.`}
                  docsHref={docsUrl('segments', 'membership-history')}
                >
                  <span className="text-fine text-muted">{label}</span>
                </Tooltip>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded-chip border border-input-rule px-1.5 text-base text-ink">
                    {first.name}
                  </span>
                  {changes.length > 1 && (
                    <Tooltip
                      content={changes
                        .slice(1)
                        .map((change) => change.name)
                        .join(', ')}
                    >
                      <span className="rounded-chip border border-input-rule px-1.5 text-fine text-ink">
                        +{changes.length - 1}
                      </span>
                    </Tooltip>
                  )}
                  <span className="font-mono text-cap text-muted">
                    {first.before} → {first.after}
                  </span>
                </div>
              </div>
            );
          })}
      </div>
    </section>
  );
}

function Compare({ item }: { item: ReviewItem }) {
  const [expanded, setExpanded] = useState(false);
  const [emails, setEmails] = useState<[string[], string[]] | null>(null);
  const [showing, setShowing] = useState(false);
  const [error, setError] = useState<string>();
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const reveal = async () => {
    if (emails) {
      setEmails(null);
      return;
    }
    setShowing(true);
    setError(undefined);
    try {
      const result = await revealReviewEmails(item);
      if (alive.current) setEmails(result);
    } catch (error) {
      if (alive.current)
        setError(
          error instanceof ApiError && error.code === 'FORBIDDEN'
            ? "You can't see addresses in this workspace"
            : error instanceof Error
              ? error.message
              : String(error),
        );
    } finally {
      if (alive.current) setShowing(false);
    }
  };
  const rows = compareRows(
    emails
      ? { ...item, a: { ...item.a, emails: emails[0] }, b: { ...item.b, emails: emails[1] } }
      : item,
  );
  const order = ['Name', 'Handle', 'Email', 'Company', 'Location', 'Photo'];
  rows.sort((a, b) => order.indexOf(a.label) - order.indexOf(b.label));
  return (
    <div className="daily-review-compare md:contents">
      <Panel>
        <div className="daily-review-identities flex flex-col gap-3 border-b border-rule px-4 py-3.5 md:flex-row md:items-center md:gap-0">
          <div className="hidden w-lane shrink-0 md:block" />
          <IdentityHead card={item.a} />
          <div className="w-full border-y border-rule bg-panel py-2 text-center text-base font-medium text-accent-text md:hidden">
            {Math.floor(item.score * 100)}% likely the same person
          </div>
          <IdentityHead card={item.b} />
          <div className="hidden w-verdict shrink-0 md:block" />
        </div>
        {rows.map((row, index) => (
          <div
            key={row.label}
            className={cx(
              'daily-review-field items-center px-4 py-2.5 md:flex',
              expanded ? 'grid grid-cols-2 gap-2 md:gap-0' : 'hidden',
              index < rows.length - 1 && 'border-b border-rule',
            )}
          >
            <Lane>{row.label}</Lane>
            {row.kind === 'photo' ? (
              <>
                <PhotoCell card={item.a} />
                <PhotoCell card={item.b} />
              </>
            ) : (
              <>
                <Cell value={row.left} missing={row.leftMissing} />
                <div className="flex min-w-0 grow basis-0 flex-wrap items-center gap-2 pr-3">
                  <Cell value={row.right} missing={row.rightMissing} />
                  {row.label === 'Email' && (
                    <>
                      <Tooltip
                        content="Shows both full addresses. The reveal is logged in History under your name."
                        docsHref={docsUrl('members/profiles')}
                      >
                        <button
                          type="button"
                          disabled={showing}
                          className="shrink-0 text-fine text-accent-text underline underline-offset-2"
                          onClick={() => void reveal()}
                        >
                          {showing ? 'Showing…' : emails ? 'Hide addresses' : 'Show addresses'}
                        </button>
                      </Tooltip>
                      {error && (
                        <span role="status" className="text-fine text-muted">
                          {error}
                        </span>
                      )}
                    </>
                  )}
                </div>
              </>
            )}
            <VerdictCell verdict={row.verdict} />
          </div>
        ))}
      </Panel>
      <button
        type="button"
        className="mt-4 text-base text-accent-text md:hidden"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        {expanded ? 'Hide comparison' : 'Compare all fields'}
      </button>
    </div>
  );
}

/** Review photos use only the stored image of this exact account. */
function PhotoCell({ card }: { card: ReviewCard }) {
  return (
    <div className="grow basis-0 pr-3">
      <Avatar
        name={cardHandle(card)}
        size={28}
        className="max-md:!size-10"
        memberId={card.memberId}
        identityId={card.identityId}
        hasAvatar={card.hasAvatar}
      />
      {!card.hasAvatar && <span className="sr-only">No photo</span>}
    </div>
  );
}

function IdentityHead({ card }: { card: ReviewCard }) {
  return (
    <div className="flex w-full min-w-0 grow basis-0 items-center gap-2.5 md:w-auto">
      <div className="w-10 shrink-0 md:w-7">
        <PhotoCell card={card} />
      </div>
      <span className="flex min-w-0 flex-col gap-px">
        <span className="truncate text-title font-semibold text-ink md:text-base">
          <span className="md:hidden">{card.name ?? cardHandle(card)}</span>
          <span className="hidden md:inline">{cardHandle(card)}</span>
        </span>
        <span className="truncate text-fine text-muted">
          {cardMeta(card)}
          <span className="md:hidden">
            {' '}
            · {card.memberSize} {card.memberSize === 1 ? 'account' : 'accounts'}
          </span>
        </span>
      </span>
    </div>
  );
}

function Cell({ value, missing }: { value?: string | undefined; missing?: string | undefined }) {
  return (
    <div
      className={cx('grow basis-0 pr-3 text-cell', value === undefined ? 'text-muted' : 'text-ink')}
    >
      {value ?? missing ?? '—'}
    </div>
  );
}

/**
 * Tick, cross or dash, without a repeated label in each row. The word is
 * available through `aria-label` for screen readers and `title` for pointers.
 */
function VerdictCell({ verdict }: { verdict: Verdict }) {
  if (verdict === 'none')
    return (
      <div className="w-verdict shrink-0 text-faint" role="img" aria-label="Nothing to compare">
        –
      </div>
    );
  const tone =
    verdict === 'match' ? 'text-accent-text' : verdict === 'conflict' ? 'text-ink' : 'text-muted';
  return (
    <div className="flex w-verdict shrink-0 items-center">
      <span className={cx('inline-flex', tone)} role="img" aria-label={VERDICT_LABEL[verdict]}>
        <span title={VERDICT_LABEL[verdict]} className="inline-flex">
          {verdict === 'match' ? (
            <TickIcon />
          ) : verdict === 'conflict' ? (
            <CrossIcon />
          ) : (
            <DashIcon />
          )}
        </span>
      </span>
    </div>
  );
}

/**
 * Ninety days, one row per source, thirteen weekly bars.
 *
 * The bars are proportional within their own row, not across rows: a Slack
 * account with 212 messages and a GitHub account with 44 contributions are not
 * on one scale. A row with no events keeps its bars at the wash so the lane
 * still reads as a timeline.
 *
 * Three fixed columns — label, bars, count — keep the timelines aligned. A
 * content-sized count would give shorter labels more space for their bars,
 * making timeline length depend on the wording rather than the activity.
 */
function ActivityStrip({ item }: { item: ReviewItem }) {
  /*
   * Each side's member is its current owner, so on an accepted or linked item
   * both sides are one member. Read it once to avoid doubling every bar and
   * count.
   */
  const separate = item.b.memberId !== item.a.memberId;
  const left = useActivitySummary(item.a.memberId, NINETY_DAYS);
  const right = useActivitySummary(separate ? item.b.memberId : undefined, NINETY_DAYS);
  const sides = [
    { card: item.a, data: left.data },
    ...(separate ? [{ card: item.b, data: right.data }] : []),
  ];
  const rows = sides.map(({ card, data }) => {
    const buckets = Array.from({ length: 13 }, (_, week) =>
      (data?.sources ?? []).reduce((total, source) => total + (source.buckets[week] ?? 0), 0),
    );
    const onlySource = data?.sources.length === 1 ? data.sources[0]?.source : card.source;
    const row = activitySummaryRows([{ source: onlySource ?? card.source, buckets }])[0];
    return { ...row, card, buckets, summary: row?.summary ?? '0 events' };
  });
  const overlapWeeks =
    rows[0]?.buckets.filter((count, index) => count > 0 && (rows[1]?.buckets[index] ?? 0) > 0)
      .length ?? 0;
  const loading = left.isPending || (separate && right.isPending);
  // A failed read is not an idle account: "neither has done anything" about a
  // pair whose activity could not be read is a false statement to decide on.
  const failed = left.error ?? (separate ? right.error : null);

  return (
    <section className="flex flex-col gap-3 pt-2">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-ink">
          <Tooltip
            content={`Weeks each account was active. Both accounts were active in ${overlapWeeks} of the last 13 weeks.`}
            docsHref={docsUrl('members/matching', 'scores-the-probabilistic-tier')}
          >
            Last 90 days
          </Tooltip>
        </h2>
        <div className="flex items-center gap-4 text-fine text-muted">
          <span className="flex items-center gap-1.5">
            <span className="h-1.5 w-3 bg-accent" />
            both active
          </span>
          <span className="flex items-center gap-1.5">
            <span className="h-1.5 w-3 bg-faint" />
            one account
          </span>
        </div>
      </div>
      {loading && <p className="text-base text-muted">Reading both accounts’ activity…</p>}
      {failed !== null && (
        <p role="alert" className="text-base text-ink">
          Could not read this pair’s activity: {failed.message}
        </p>
      )}
      {!loading &&
        failed === null &&
        (rows.every((row) => row.buckets.every((count) => count === 0)) ? (
          <p className="text-base text-muted">Neither account has done anything in ninety days.</p>
        ) : (
          <div className="flex flex-col gap-2">
            {rows.map((row) => (
              <div key={row.card.identityId} className="flex items-center gap-3">
                <span className="w-48 shrink-0 truncate text-base text-muted">
                  {cardHandle(row.card)} · {accountSource(row.card)}
                </span>
                <div
                  className="flex grow items-end gap-0.5"
                  role="img"
                  aria-label={`${cardHandle(row.card)} events per week: ${row.buckets.join(', ')}`}
                >
                  {row.buckets.map((count, week) => (
                    <span
                      key={String(week)}
                      className={cx(
                        'h-2 grow rounded-kbd',
                        count === 0
                          ? 'bg-wash'
                          : separate && rows.every((side) => (side.buckets[week] ?? 0) > 0)
                            ? 'bg-accent'
                            : 'bg-faint',
                      )}
                    />
                  ))}
                </div>
                <span className="w-count shrink-0 text-right text-base text-ink">
                  {row.summary}
                </span>
              </div>
            ))}
          </div>
        ))}
    </section>
  );
}
