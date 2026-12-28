import { useQueries } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import type { Member } from '../../api/client.js';
import { api, unwrap } from '../../api/client.js';
import { type SourceKind, useActivityFeed, useDeliveriesFor } from '../../api/queries.js';
import { useSession } from '../../api/session.js';
import { eventVerb } from '../../lib/activity-types.js';
import { counted } from '../../lib/counted.js';
import { docsUrl } from '../../lib/docs.js';
import { activityHref, webHref } from '../../lib/href.js';
import { sourceName } from '../../lib/language.js';
import { deliveryLabel } from '../../lib/messaging.js';
import { localDayMonth, localFormatter, localHourMinute, monthYear } from '../../lib/since.js';
import { ReportedTag, ViaTag } from '../../ui/LinkVia.js';
import { Segmented } from '../../ui/LogTable.js';
import { cx } from '../../ui/primitives.js';
import { usePhone } from '../../ui/Shell.js';
import { Tooltip } from '../../ui/Tooltip.js';
import { Actions, MemberHistory } from '../Actions.js';
import { Glance } from './glance.js';
import { LinkClicks } from './link-clicks.js';
import { AddActivity } from './manual-activity.js';
import { Retry, Skeleton, SourceGlyph, textAction } from './parts.js';

// Compact labels for the fixed member-history lane; the full feed keeps its sentences.
const HISTORY_VERBS: Record<string, string> = {
  message: 'Posted',
  thread_reply: 'Replied',
  topic: 'Posted topic',
  topic_created: 'Posted topic',
  post: 'Posted topic',
  post_created: 'Posted topic',
  pull_request: 'Opened PR',
  pr: 'Opened PR',
  issue: 'Opened issue',
  comment: 'Commented',
  comment_created: 'Commented',
  review: 'Reviewed PR',
  commit: 'Committed',
  star: 'Starred',
  starred: 'Starred',
  fork: 'Forked',
  like: 'Liked',
  discussion: 'Discussed',
  discussion_created: 'Discussed',
  thread_created: 'Started thread',
  question: 'Asked',
  answer: 'Answered',
  article: 'Published',
};
/** A source names its own types, so one can also be a name every object inherits. */
export const historyVerb = (type: string): string =>
  Object.hasOwn(HISTORY_VERBS, type) ? (HISTORY_VERBS[type] as string) : eventVerb(type);
const utcDay = localFormatter('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
export const shortDate = (value: string) => utcDay(new Date(value));
const localMonth = localFormatter('en-GB', { month: 'long', year: 'numeric' });
/**
 * Rows per page of history. Twenty-five fills the column beside the context
 * rail on an ordinary profile.
 */
const HISTORY_PAGE = 25;
type HistoryTab = 'all' | 'contributions' | 'events' | 'actions';
const HISTORY_TABS: { value: HistoryTab; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'contributions', label: 'Contributions' },
  { value: 'events', label: 'Milestones & events' },
  { value: 'actions', label: 'Actions' },
];
export function Contributions({
  member,
  source,
}: {
  member: Member;
  source: SourceKind | undefined;
}) {
  const phone = usePhone();
  const enabled = useSession().data?.workflows;
  const [tab, setTab] = useState<HistoryTab>(source ? 'contributions' : 'all');
  const navigate = useNavigate();
  useEffect(() => {
    if (source) setTab('contributions');
  }, [source]);
  const query = useActivityFeed({ memberId: member.memberId, source, isContribution: true });
  const [visible, setVisible] = useState(HISTORY_PAGE);
  const events = query.data?.pages.flatMap((p) => p.events) ?? [];
  const shown = events.slice(0, visible);
  const deliveries = useDeliveriesFor(shown.map((e) => e.id));
  const groups = new Map<string, typeof shown>();
  for (const event of shown) {
    const month = localMonth(new Date(event.occurredAt));
    groups.set(month, [...(groups.get(month) ?? []), event]);
  }
  const sourceKinds = [...new Set(member.identities.map((i) => i.source))];
  const counts = useQueries({
    queries: sourceKinds.map((source) => ({
      queryKey: ['activity-feed', 'member-source-contributions', member.memberId, source],
      queryFn: async ({ signal }: { signal: AbortSignal }) =>
        unwrap(
          await api.GET('/v1/activity', {
            signal,
            params: {
              query: {
                member_id: member.memberId,
                source,
                is_contribution: true,
                include: ['totals'],
                limit: 1,
              },
            },
          }),
        ),
    })),
  });
  const sources = sourceKinds.filter((_, index) => (counts[index]?.data?.total ?? 0) > 0);
  const countFor = (source: string) =>
    counts[sourceKinds.indexOf(source as SourceKind)]?.data?.total;
  // With the filter row the phone has the whole history here. Without it, the
  // phone shows the latest three and links to the Activity tab.
  const brief = !enabled;
  const more = events.length > visible || query.hasNextPage;
  return (
    <section className="flex min-w-0 flex-col gap-6" aria-label="Contribution history">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-baseline gap-3">
          <h2 className="text-section-m font-semibold md:text-section">
            <Tooltip
              content="Titles and places only. Message text is never stored."
              docsHref={docsUrl('activity')}
            >
              <span>{phone ? 'Recent activity' : 'History'}</span>
            </Tooltip>
          </h2>
          <span className="text-fine text-muted">
            {counted(member.contributionCount, 'contribution')}
          </span>
        </div>
        {member.contributionCount > 0 && (
          <fieldset
            className="m-0 hidden flex-wrap gap-0.5 rounded-panel border-0 bg-wash p-0.5 md:flex"
            aria-label="History sources"
          >
            {[undefined, ...sources].map((s) => (
              <button
                key={s ?? 'all'}
                type="button"
                aria-pressed={source === s}
                className={cx(
                  'pressable rounded-control px-2.5 py-1.5 text-base',
                  source === s
                    ? 'raised bg-raised font-semibold text-ink'
                    : 'text-muted hover:text-ink',
                )}
                onClick={() => {
                  setVisible(HISTORY_PAGE);
                  if (enabled) setTab('contributions');
                  void navigate({
                    from: '/members/$id',
                    to: '/members/$id',
                    params: { id: member.memberId },
                    search: (old) => ({ ...old, source: s }),
                  });
                }}
              >
                {s ? sourceName(s) : 'All'}
                {s && ' '}
                {s && (
                  <span className="ml-0.5 text-fine font-normal text-muted tabular-nums">
                    {countFor(s)?.toLocaleString('en-GB') ?? '—'}
                  </span>
                )}
              </button>
            ))}
          </fieldset>
        )}
      </div>
      {!phone && !member.erasedAt && (
        <Glance key={member.memberId} member={member} source={source} />
      )}
      {enabled && (
        <Segmented
          label="History type"
          options={HISTORY_TABS}
          value={tab}
          onChange={(next) => {
            setTab(next);
            // The other lists aren't about one source, so its filter goes with the tab.
            if (source && next !== 'contributions')
              void navigate({
                from: '/members/$id',
                to: '/members/$id',
                params: { id: member.memberId },
                search: (old) => ({ ...old, source: undefined }),
              });
          }}
          className="max-w-full overflow-x-auto"
        />
      )}
      {enabled && (tab === 'all' || tab === 'events') && !member.erasedAt && (
        <MemberHistory
          key={member.memberId + tab}
          member={member.memberId}
          {...(tab === 'events' ? { record: 'member_event' } : {})}
        />
      )}
      {enabled && tab === 'actions' && !member.erasedAt && <Actions member={member.memberId} />}
      {(!enabled || tab === 'contributions' || !!member.erasedAt) && (
        <>
          <div className="hidden flex-wrap items-start gap-3 md:flex">
            {!member.erasedAt && <AddActivity memberId={member.memberId} />}
            <Link
              to="/members/$id"
              params={{ id: member.memberId }}
              search={(old) => ({ ...old, tab: 'activity' })}
              className={cx(textAction, 'py-2')}
            >
              Activity filters
            </Link>
          </div>
          {query.isPending && <Skeleton />}
          {query.isError && !query.isFetchNextPageError && (
            <Retry onRetry={() => void query.refetch()}>Couldn't load history.</Retry>
          )}
          {!query.isPending && !query.isError && events.length === 0 && (
            <p className="text-base text-muted">
              {source ? `No ${sourceName(source)} contributions.` : 'No contributions recorded.'}
            </p>
          )}
          {[...groups].map(([month, rows]) => (
            <section key={month} className="flex flex-col gap-2">
              <h3 className={cx('items-baseline gap-2 pt-1 md:flex', brief ? 'hidden' : 'flex')}>
                <span className="text-base font-semibold text-ink">{month}</span>
                <span className="text-fine text-muted">· {rows.length}</span>
              </h3>
              {rows.map((event) => {
                const href = activityHref(event);
                const title =
                  event.title ||
                  (/reply|comment|answer/.test(event.type) ? 'In a thread' : 'Untitled thread');
                const sent = deliveries.data.deliveries.filter(
                  (d) => d.activityId === event.id && d.status === 'sent',
                );
                const place = webHref(event.ref)
                  ? sourceName(event.source)
                  : [sourceName(event.source), event.ref].filter(Boolean).join(' · ');
                return (
                  <div
                    key={event.id}
                    className={cx(
                      brief && !events.slice(0, 3).includes(event) && 'max-md:hidden',
                      'daily-contribution grid min-h-12 grid-cols-[24px_minmax(0,1fr)_52px] items-center gap-2 border-b border-rule py-2 text-cell md:min-h-9 md:grid-cols-[18px_112px_minmax(0,1fr)_minmax(80px,150px)_92px] md:items-start md:gap-3 md:max-xl:grid-cols-[18px_112px_minmax(0,1fr)_92px]',
                    )}
                  >
                    <SourceGlyph phoneCode source={event.source} />
                    <Tooltip
                      content={eventVerb(event.type)}
                      docsHref={docsUrl('activity')}
                      mark="none"
                    >
                      <span className="hidden truncate text-muted md:block">
                        {historyVerb(event.type)}
                      </span>
                    </Tooltip>
                    <div className="min-w-0">
                      <span
                        className={cx(
                          'block truncate text-row',
                          event.title ? 'text-ink' : 'text-muted',
                        )}
                        title={event.title ?? undefined}
                      >
                        {href ? (
                          <a
                            href={href}
                            target="_blank"
                            rel="noreferrer"
                            className="hover:text-accent-text hover:underline"
                          >
                            {title}
                          </a>
                        ) : (
                          title
                        )}
                      </span>
                      {event.attribution && (
                        <div className="mt-1">
                          <ViaTag via={event.attribution} />
                        </div>
                      )}
                      {event.reportedSource && (
                        <div className="mt-1">
                          <ReportedTag from={event.reportedSource} on={event.source} />
                        </div>
                      )}
                      {sent.map((d) => (
                        <div key={d.id} className="mt-1">
                          <Tooltip
                            content="A routing rule shared this activity."
                            docsHref={docsUrl('routing', 'see-what-it-delivered')}
                          >
                            <a
                              href={`/settings?section=routing&member=${member.memberId}`}
                              className="rounded-chip bg-wash px-1.5 py-0.5 text-fine"
                            >
                              Routed → {deliveryLabel(d)}
                              {d.postedAt ? ` · ${shortDate(d.postedAt)}` : ''}
                            </a>
                          </Tooltip>
                        </div>
                      ))}
                    </div>
                    <span className="truncate text-muted max-xl:hidden" title={place}>
                      {place}
                    </span>
                    <time
                      className="text-right font-mono text-fine text-muted"
                      dateTime={event.occurredAt}
                    >
                      {localDayMonth(new Date(event.occurredAt))}{' '}
                      <span className="max-md:block">
                        {localHourMinute(new Date(event.occurredAt))}
                      </span>
                    </time>
                  </div>
                );
              })}
            </section>
          ))}
          {more && (
            <button
              type="button"
              disabled={query.isFetchingNextPage}
              className={cx(
                textAction,
                'self-start disabled:opacity-45 md:block',
                brief && 'hidden',
              )}
              onClick={async () => {
                if (visible >= events.length) {
                  const result = await query.fetchNextPage();
                  if (result.isError) return;
                }
                setVisible((n) => n + HISTORY_PAGE);
              }}
            >
              {query.isFetchingNextPage
                ? 'Loading…'
                : query.isFetchNextPageError
                  ? "Couldn't load. Retry"
                  : `Show ${Math.min(HISTORY_PAGE, Math.max(1, (query.data?.pages[0]?.total ?? member.contributionCount) - shown.length))} earlier${member.firstSeen ? `, back to ${monthYear(member.firstSeen)}` : ''} →`}
            </button>
          )}
          <Link
            to="/members/$id"
            params={{ id: member.memberId }}
            search={(old) => ({ ...old, tab: 'activity' })}
            className="text-base text-accent-text md:hidden"
          >
            View activity
          </Link>
          <LinkClicks memberId={member.memberId} />
        </>
      )}
    </section>
  );
}
