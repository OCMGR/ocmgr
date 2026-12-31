/** The closed-period digest, shared with the CLI and MCP. */

import { useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useAttention } from '../api/attention.js';
import { ApiError, api, unwrap } from '../api/client.js';
import {
  type Digest,
  type DigestItem,
  type DigestPeriod,
  readDigest,
  useDigest,
} from '../api/queries/digest.js';
import { useMemberViewCount } from '../api/queries/member-views.js';
import { useConnections } from '../api/queries.js';
import { useReports } from '../api/reports.js';
import { useSessionScope } from '../api/screen-request.js';
import { useSegments } from '../api/segments.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { useVerifyConnection } from '../api/sources.js';
import { counted } from '../lib/counted.js';
import { docsUrl } from '../lib/docs.js';
import { errorCopy, errorReason } from '../lib/error-copy.js';
import { encodeFilter } from '../lib/filter-url.js';
import { sourceDisplayName } from '../lib/language.js';
import { memberTotalLabel } from '../lib/member-total.js';
import { QUIET_SEARCH } from '../lib/member-views.js';
import { provider } from '../lib/messaging.js';
import { providerHref } from '../lib/redirect.js';
import { ago } from '../lib/since.js';
import { isShownSource } from '../lib/source-health.js';
import { Callout } from '../ui/Callout.js';
import { Textarea } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { LoadError } from '../ui/LoadError.js';
import { Segmented } from '../ui/LogTable.js';
import { Overlay } from '../ui/Overlay.js';
import { Control, CopyIcon, cx, InfoIcon, textLink } from '../ui/primitives.js';
import { SectionHeading } from '../ui/SectionHeading.js';
import { grouped, Page, PageHeader, usePhone } from '../ui/Shell.js';
import { Skeleton } from '../ui/Skeleton.js';
import {
  CellAnchor,
  PhoneTableHead,
  phoneGutter,
  Table,
  TableBody,
  TableHead,
  TableRow,
  Td,
  Th,
} from '../ui/Table.js';
import { useToast } from '../ui/Toast.js';
import { Tooltip } from '../ui/Tooltip.js';
import { useRowLinks } from '../ui/useRowLinks.js';
import { PinnedReports } from './PinnedReports.js';

const periods: { value: DigestPeriod; label: string }[] = [
  { value: 'week', label: 'Week' },
  { value: '28d', label: '28 days' },
  { value: 'quarter', label: 'Quarter' },
];
const periodName = { week: 'Last week', '28d': 'Last 28 days', quarter: 'Last quarter' };
const comparisonName = {
  week: 'the week before',
  '28d': 'the 28 days before',
  quarter: 'the quarter before',
};
const itemName = {
  review: 'Review',
  unanswered: 'Questions',
  newcomers: 'Newcomers',
  routing: 'Routing',
  sources: 'Sources',
};
function periodLabel(period: Digest['period']) {
  const format = (value: string | number) =>
    new Date(value).toLocaleDateString('en-GB', {
      timeZone: 'UTC',
      ...(period.kind === 'week' ? { weekday: 'short' as const } : {}),
      ...(period.kind !== 'quarter' ? { day: 'numeric' as const } : {}),
      month: 'short',
    });
  return `${periodName[period.kind]} · ${format(period.start)} – ${format(Date.parse(period.end) - 1)}`;
}
function phonePeriodLabel(period: Digest['period']) {
  const start = new Date(period.start);
  const end = new Date(Date.parse(period.end) - 1);
  const format = (value: Date, month: boolean) =>
    value.toLocaleDateString('en-GB', {
      timeZone: 'UTC',
      ...(period.kind === 'week' ? { weekday: 'short' as const } : {}),
      ...(period.kind !== 'quarter' ? { day: 'numeric' as const } : {}),
      ...(month ? { month: 'short' as const } : {}),
    });
  return `${format(start, period.kind === 'quarter' || start.getUTCMonth() !== end.getUTCMonth())} – ${format(end, true)}`;
}
const age = (at: string, now: string) =>
  counted(Math.max(0, Math.floor((Date.parse(now) - Date.parse(at)) / 86400000)), 'day');
function duration(seconds: number | null) {
  if (seconds === null) return '—';
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 1440)
    return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
}

export function Home() {
  const currentSession = useSessionScope();
  const { period = 'week' } = useSearch({ from: '/' });
  const navigate = useNavigate();
  const query = useDigest(period);
  const connections = useConnections();
  const reports = useReports();
  const toast = useToast();
  const [copying, setCopying] = useState(false);
  const [copyText, setCopyText] = useState<string>();
  const data = query.data;
  const quiet = useMemberViewCount('quiet').data;
  // Absence of the sources item alone is not proof of an empty workspace.
  const empty = connections.isSuccess && !connections.data.connections.some(isShownSource);
  const openItems = data?.needs_you?.items.filter((item) => 'error' in item || item.open) ?? [];
  const checkCount = empty ? 1 : openItems.length + (quiet?.total ? 1 : 0);
  const pinned = reports.data?.reports.some((report) => report.pinned);
  async function copySummary() {
    setCopying(true);
    try {
      const result = await readDigest(period, 'text');
      if (!currentSession()) return;
      if (result.text === undefined) throw new Error('Summary unavailable');
      try {
        await navigator.clipboard.writeText(result.text);
        if (currentSession()) toast({ message: 'Summary copied' });
      } catch {
        if (currentSession()) setCopyText(result.text);
      }
    } catch (error) {
      if (!currentSession()) return;
      toast({
        message: errorCopy(error).message,
        tone: 'error',
        action: { label: 'Retry', run: copySummary },
      });
    } finally {
      setCopying(false);
    }
  }
  return (
    <>
      <PageHeader
        title="Home"
        summary={
          data && (
            <>
              <span className="md:hidden">{phonePeriodLabel(data.period)} · community only</span>
              <span className="hidden md:inline">
                {periodLabel(data.period)}
                {data.team_excluded > 0 && (
                  <>
                    {' '}
                    · community only,{' '}
                    <Tooltip
                      content="Staff have verified emails on your team domains, or the team tag. Every count here leaves them out."
                      docsHref={docsUrl('admin/workspace', 'what-team-changes')}
                    >
                      <span>excludes {grouped(data.team_excluded)} team</span>
                    </Tooltip>
                  </>
                )}
              </span>
            </>
          )
        }
        actions={
          <>
            <span className="flex items-center gap-1.5 max-md:w-full">
              <Segmented
                label="Digest period"
                options={periods}
                value={period}
                onChange={(next) => void navigate({ to: '/', search: { period: next } })}
                className="max-md:grow max-md:[&>button]:flex-1 max-md:[&>button]:py-2"
              />
              {/* Beside the switch, so it is there with no numbers on the page too. */}
              <Tooltip
                content="Closed UTC periods, compared with the period just before."
                docsHref={docsUrl('reports/home', 'how-the-community-did')}
                placement="bottom-end"
                mark="none"
              >
                <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-control text-muted max-md:size-9">
                  <InfoIcon />
                  <span className="sr-only">About these periods</span>
                </span>
              </Tooltip>
            </span>
            <span className="hidden md:contents">
              <Tooltip content="Copies this period’s numbers and community checks as plain text, ready to paste into an update.">
                <Control disabled={copying || query.isPending} onClick={() => void copySummary()}>
                  {copying ? 'Copying…' : 'Copy summary'}
                </Control>
              </Tooltip>
            </span>
          </>
        }
      />
      <Page className="home-page gap-6 pt-3 md:pt-7">
        <HomeAttention />
        {query.error ? (
          <DigestError error={query.error} retry={() => void query.refetch()} />
        ) : (
          <div
            className={cx('flex flex-col gap-6', query.isPlaceholderData && 'opacity-55')}
            aria-busy={query.isPending || query.isPlaceholderData}
          >
            <section aria-label="Community checks">
              <h2 className="mb-3 flex items-baseline gap-2 text-section font-semibold">
                Community checks
                {data?.needs_you && (
                  <span className="text-base font-normal text-muted md:hidden">
                    · {checkCount} {checkCount === 1 ? 'thing' : 'things'}
                  </span>
                )}
              </h2>
              {/* DESIGN.md: each open ask is a card with one number, one line of
                  context and one link; what is caught up shrinks to a line. */}
              <div className="flex flex-col gap-3">
                {query.isPending ? (
                  <QueueSkeleton />
                ) : empty ? (
                  <NeedRow
                    count={1}
                    title="Connect your first source"
                    action={
                      <Link to="/sources/connect" className={textLink}>
                        Connect source →
                      </Link>
                    }
                  />
                ) : (
                  <>
                    {data?.needs_you && checkCount === 0 && (
                      <p className="text-base">
                        <span className="text-healthy">✓</span> Nothing needs you{' '}
                        {period === 'week' ? 'this week' : 'this period'}
                      </p>
                    )}
                    {checkCount > 0 && (
                      <div className="grid grid-cols-1 gap-0 md:grid-cols-2 md:gap-3 xl:grid-cols-3">
                        {data &&
                          openItems.map((item) => (
                            <NeedItem key={item.kind} item={item} digest={data} />
                          ))}
                        {!!quiet?.total && (
                          <NeedRow
                            count={memberTotalLabel(quiet, false)}
                            title="People gone quiet"
                            detail="Active in the past year, nothing in the last 90 days"
                            action={
                              <Link to="/members" search={QUIET_SEARCH} className={textLink}>
                                See who went quiet →
                              </Link>
                            }
                          />
                        )}
                      </div>
                    )}
                    {data?.needs_you?.items.some((item) => !('error' in item) && !item.open) && (
                      <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center md:gap-x-6 md:gap-y-1">
                        {data.needs_you.items
                          .filter((item) => !('error' in item) && !item.open)
                          .map((item) => (
                            <NeedItem key={item.kind} item={item} digest={data} />
                          ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            </section>
            {!empty && <Kpis data={data} requestedPeriod={period} allReports={!pinned} />}
            <Control
              className="h-row-compact w-full justify-center gap-2 text-title md:hidden"
              aria-label="Copy summary for an update"
              aria-busy={copying}
              disabled={copying || query.isPending}
              onClick={() => void copySummary()}
            >
              <CopyIcon />
              {copying ? 'Copying…' : 'Copy summary for an update'}
            </Control>
          </div>
        )}
        {!empty && <PinnedReports />}
        <PinnedSegments />
        {data?.kpis && (
          <p className="text-base text-muted md:hidden">
            Returning members{' '}
            <span className="font-semibold text-ink">
              {grouped(data.kpis.returning_members.value)}
            </span>
          </p>
        )}
      </Page>
      {copyText !== undefined && (
        <Overlay title="Copy summary" onClose={() => setCopyText(undefined)}>
          <CopyText text={copyText} />
        </Overlay>
      )}
    </>
  );
}
function CopyText({ text }: { text: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const timer = setTimeout(() => {
      ref.current?.focus();
      ref.current?.select();
    }, 0);
    return () => clearTimeout(timer);
  }, []);
  return (
    <Tooltip content="Press ⌘C (Mac) or Ctrl+C to copy the selected summary.">
      <Textarea
        ref={ref}
        aria-label="Summary text"
        readOnly
        value={text}
        rows={14}
        className="w-full"
      />
    </Tooltip>
  );
}
function DigestError({ error, retry }: { error: Error; retry: () => void }) {
  const code = error instanceof ApiError ? error.code : 'INTERNAL';
  if (code === 'FORBIDDEN') return <ErrorLine>You don’t have access to this workspace.</ErrorLine>;
  const what = 'this period’s numbers';
  return (
    <div className="flex flex-col items-start gap-x-4 gap-y-2 md:flex-row md:items-center">
      {code === 'UNAUTHENTICATED' ? (
        <>
          <LoadError what={what} reason={error.message} />
          <a href="/" className={textLink}>
            Sign in
          </a>
        </>
      ) : (
        <LoadError what={what} reason={errorReason(error)} onRetry={retry} />
      )}
      {code === 'INTERNAL' && (
        <a className={textLink} href="https://github.com/OCMGR/ocmgr/issues/new">
          Report it
        </a>
      )}
    </div>
  );
}
function NeedRow({
  count,
  title,
  detail,
  action,
  attention = false,
}: {
  attention?: boolean;
  count: number | string;
  title: ReactNode;
  detail?: ReactNode;
  action?: ReactNode;
}) {
  // DESIGN.md, "One line each": the title never wraps, so every card's number
  // and title sit on the same baseline; the context line is clamped to two.
  const label = typeof count === 'number' ? grouped(count) : count;
  // The phone lane is fixed so titles line up; a long figure steps down a size
  // to stay inside it rather than run into its title.
  const phoneSize =
    label.length <= 3 ? 'text-hero' : label.length <= 5 ? 'text-section-m' : 'text-section';
  return (
    <div className="home-need-row raised grid min-h-need-m min-w-0 grid-cols-[56px_minmax(0,1fr)_44px] items-center gap-x-3 border-b border-rule py-3 md:flex md:min-h-0 md:flex-col md:items-stretch md:gap-1.5 md:rounded-sheet md:border-0 md:bg-raised md:px-[18px] md:py-4">
      <div className="contents md:flex md:min-w-0 md:items-baseline md:gap-2.5">
        <span
          className={cx(
            'row-span-2 shrink-0 whitespace-nowrap font-semibold tracking-[-0.02em] tabular-nums md:text-[32px] md:leading-[36px]',
            phoneSize,
          )}
        >
          {attention && (
            <span
              className="inline-block size-2 rounded-full bg-danger md:hidden"
              role="img"
              aria-label="Needs attention"
            />
          )}
          <span className={attention ? 'hidden md:inline' : undefined}>{label}</span>
        </span>
        <h3 className="col-start-2 min-w-0 truncate text-title font-medium md:text-row">{title}</h3>
      </div>
      {detail && (
        <p className="col-start-2 row-start-2 line-clamp-2 text-base text-muted">{detail}</p>
      )}
      {action && (
        <div className="home-need-action col-start-3 row-start-1 row-span-2 md:mt-auto md:pt-2">
          {action}
        </div>
      )}
    </div>
  );
}
function NeedItem({ item, digest }: { item: DigestItem; digest: Digest }) {
  if ('error' in item)
    return (
      <div className="raised flex min-h-11 items-center gap-3 rounded-sheet bg-raised px-[18px] py-4 text-base text-muted">
        <span>—</span>
        <Tooltip content={item.error.message}>
          <span>{itemName[item.kind]}: Couldn’t check</span>
        </Tooltip>
      </div>
    );
  if (!item.open)
    return (
      <div className="flex min-h-row-compact items-center gap-3.5 text-base text-muted md:min-h-0 md:gap-1.5">
        <span className="w-8 shrink-0 text-healthy md:w-auto">✓</span>
        {itemName[item.kind]}: caught up
        {item.kind === 'unanswered' ? ` for the last ${item.window_days} days` : ''}.
        {item.kind === 'sources' && item.oldest_success_at
          ? ` All ${item.total} synced ${ago(item.oldest_success_at)}.`
          : item.kind === 'routing'
            ? ` ${counted(item.delivered, 'card')} reached your colleagues.`
            : ''}
      </div>
    );
  switch (item.kind) {
    case 'review':
      return (
        <NeedRow
          count={item.count}
          title="Possible duplicates"
          detail={[
            item.high_confidence > 0 ? `${grouped(item.high_confidence)} at 95% or higher` : '',
            item.oldest_open_at ? `oldest waiting ${age(item.oldest_open_at, digest.as_of)}` : '',
          ]
            .filter(Boolean)
            .join(' · ')}
          action={
            <Tooltip
              content="Pairs scored 95% or higher are the quickest to confirm, so start there."
              docsHref={docsUrl('members/review', 'accept-everything-above-a-score')}
            >
              <Link
                to="/review"
                search={item.high_confidence ? { min: 0.95 } : {}}
                className={textLink}
              >
                {item.high_confidence
                  ? `Review the ${grouped(item.high_confidence)} first`
                  : 'Open the queue'}{' '}
                →
              </Link>
            </Tooltip>
          }
        />
      );
    case 'unanswered':
      return (
        <NeedRow
          count={item.capped ? `${grouped(item.count - 1)}+` : item.count}
          title={
            <Tooltip
              content={`Questions from the last ${item.window_days} days that are still unanswered after your reply window. Change the reply window in Settings. Activity shows all unanswered questions.`}
              docsHref={docsUrl('admin/workspace', 'response-timing')}
              mark="none"
            >
              <span>Unanswered questions</span>
            </Tooltip>
          }
          detail={[
            `Last ${item.window_days} days`,
            `No reply within ${
              item.reply_sla_hours >= 48
                ? `${item.reply_sla_hours / 24} days`
                : `${item.reply_sla_hours} h`
            }`,
            item.oldest ? `longest open ${age(item.oldest.at, digest.as_of)}` : '',
          ]
            .filter(Boolean)
            .join(' · ')}
          action={
            <Link to="/activity" search={{ reply: true }} className={textLink}>
              Answer in Activity →
            </Link>
          }
        />
      );
    case 'newcomers':
      return (
        <NeedRow
          count={item.count}
          title="First-time contributors"
          detail={`${grouped(item.at_known_organisations)} at organizations already here${item.top_organisation && item.top_organisation.count >= 2 ? ` · ${item.top_organisation.count} from ${item.top_organisation.name}` : ''}`}
          action={
            <Tooltip
              content="Opens Members filtered to people whose first contribution (not a like or reaction) is in this period."
              docsHref={docsUrl('reports/home', 'how-the-community-did')}
            >
              <Link
                to="/members"
                search={{
                  filter: encodeFilter({
                    all: [
                      {
                        field: 'activity.first_at',
                        op: 'after',
                        value: digest.period.start,
                        where: { initiated_by_member: true },
                      },
                      {
                        field: 'activity.first_at',
                        op: 'before',
                        value: digest.period.end,
                        where: { initiated_by_member: true },
                      },
                    ],
                  }),
                  sort: 'first_seen',
                }}
                className={textLink}
              >
                See newcomers →
              </Link>
            </Tooltip>
          }
        />
      );
    case 'routing':
      return (
        <NeedRow
          count={item.delivered}
          attention={item.can_post === false}
          title={
            <>
              {item.can_post === false && <span className="md:hidden">Routing can’t post</span>}
              <span className={item.can_post === false ? 'hidden md:inline' : undefined}>
                {item.delivered ? 'Cards reached your colleagues' : 'Cards routed to colleagues'}
              </span>
            </>
          }
          detail={[
            item.can_post === false ? "Routing can't post" : '',
            item.enabled_rules
              ? `${item.enabled_rules} ${item.enabled_rules === 1 ? 'rule' : 'rules'}`
              : 'No rules yet',
            item.skipped ? `${grouped(item.skipped)} skipped` : '',
          ]
            .filter(Boolean)
            .join(' · ')}
          action={
            item.can_post === false && item.connection_id ? (
              <ConnectionAction id={item.connection_id} slack />
            ) : (
              <Tooltip
                content="Send new activity to a Slack or Teams channel or a colleague. Start from a template."
                docsHref={docsUrl('routing')}
              >
                <Link
                  to="/settings"
                  search={{ section: 'routing', rule: 'new' }}
                  className={textLink}
                >
                  Set up routing →
                </Link>
              </Tooltip>
            )
          }
        />
      );
    case 'sources':
      return (
        <NeedRow
          count={item.needing_attention}
          attention
          title="Sources need attention"
          detail={sourceProblemSummary(item.problems)}
          action={
            item.problems.length === 1 && item.problems[0] ? (
              <ConnectionAction id={item.problems[0].connection_id} />
            ) : (
              <Link to="/sources" className={textLink}>
                Open Sources →
              </Link>
            )
          }
        />
      );
  }
}
/**
 * What is wrong, by kind, never by source: "18 not syncing · 2 delivery
 * failed". Twenty-two names in a card is a wall; the Sources page is the list.
 */
function sourceProblemSummary(
  problems: { health: { state: string; reason?: string | null | undefined } }[],
) {
  const counts = new Map<string, number>();
  for (const problem of problems) {
    const label =
      problem.health.state === 'no_recent_data'
        ? 'not syncing'
        : (problem.health.reason ?? problem.health.state).replaceAll('_', ' ');
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const groups = [...counts].sort((a, b) => b[1] - a[1]);
  const rest = groups.slice(2).reduce((sum, [, n]) => sum + n, 0);
  return [
    ...groups.slice(0, 2).map(([label, n]) => `${grouped(n)} ${label}`),
    ...(rest ? [`${grouped(rest)} other`] : []),
  ].join(' · ');
}
function ConnectionAction({ id, slack = false }: { id: string; slack?: boolean }) {
  const connections = useConnections();
  const connection = connections.data?.connections.find((value) => value.id === id);
  const service = provider(connection);
  const session = useSession();
  const admin = activeWorkspace(session.data)?.role === 'owner';
  const verify = useVerifyConnection();
  const client = useQueryClient();
  const toast = useToast();
  const [pending, setPending] = useState(false);
  const [awaitingReturn, setAwaitingReturn] = useState(false);
  const [approvalUrl, setApprovalUrl] = useState<string>();
  const [stillMissing, setStillMissing] = useState(false);
  useEffect(() => {
    if (!awaitingReturn) return;
    const check = () => {
      setAwaitingReturn(false);
      setApprovalUrl(undefined);
      verify.mutate(id, {
        onSuccess: (result) => setStillMissing(slack && result.details?.chatWrite !== true),
        onError: (error) => toast({ message: errorCopy(error).message, tone: 'error' }),
      });
    };
    window.addEventListener('focus', check, { once: true });
    return () => window.removeEventListener('focus', check);
  }, [awaitingReturn, id, slack, verify.mutate, toast]);
  async function connect() {
    setPending(true);
    try {
      const result = unwrap(
        await api.POST('/v1/connections/{id}/connect', { params: { path: { id } }, body: {} }),
      );
      const href = providerHref(result.human_url, 'connect');
      setApprovalUrl(href);
      window.open(href, '_blank', 'noopener,noreferrer');
      setAwaitingReturn(true);
      void client.invalidateQueries({ queryKey: ['digest'] });
    } catch (error) {
      toast({ message: errorCopy(error).message, tone: 'error' });
    } finally {
      setPending(false);
    }
  }
  if (!admin)
    return (
      <Tooltip content="Only a workspace owner can reconnect a source.">
        <span className="home-need-guidance text-base text-muted">
          {slack ? `Ask an owner to grant ${service} permission` : 'Ask an owner to reconnect'}
        </span>
      </Tooltip>
    );
  if (
    (slack && connection?.authKind === 'secret') ||
    connection?.health?.fix?.action === 'replace_token'
  )
    return (
      <Link to="/sources/$id" params={{ id }} search={{ tab: 'settings' }} className={textLink}>
        Replace token →
      </Link>
    );
  if (!slack && connection?.health?.fix?.action !== 'reconnect')
    return (
      <Link to="/sources/$id" params={{ id }} className={textLink}>
        Open source →
      </Link>
    );
  return (
    <div className="flex flex-col gap-1">
      <Tooltip
        content="Re-approve the connection’s permissions with the provider. Nothing is posted."
        docsHref={docsUrl(slack ? 'routing' : 'sources')}
      >
        <button
          type="button"
          disabled={pending || verify.isPending}
          onClick={() => void connect()}
          className={cx(textLink, 'text-left')}
        >
          {verify.isPending
            ? `Checking ${service}…`
            : pending
              ? 'Connecting…'
              : slack
                ? `Grant ${service} permission →`
                : 'Reconnect →'}
        </button>
      </Tooltip>
      {approvalUrl && (
        <a href={approvalUrl} target="_blank" rel="noopener noreferrer" className={textLink}>
          Continue authorization ↗
        </a>
      )}
      {stillMissing && <span className="text-fine text-muted">{service} still can’t post</span>}
    </div>
  );
}
const metrics = [
  [
    'active_members',
    'Active members',
    'People with at least one contribution in this period. Your team is left out.',
  ],
  [
    'new_members',
    'New members',
    'People whose first post, reply or other contribution was in this period. A like or reaction doesn’t make someone new.',
  ],
  [
    'returning_members',
    'Returning members',
    'Active this period and not new: they contributed before it, or have only reacted so far. New + returning = active.',
  ],
  [
    'contributions',
    'Contributions',
    'Posts, replies, issues, commits and other activity. Joins and account events don’t count.',
  ],
] as const;
const QUIET = 'source quiet';
function Kpis({
  data,
  requestedPeriod,
  allReports,
}: {
  data: Digest | undefined;
  requestedPeriod: DigestPeriod;
  allReports: boolean;
}) {
  const kpis = data?.kpis;
  const sourceItem = data?.needs_you?.items.find((item) => item.kind === 'sources');
  const problem = sourceItem && 'problems' in sourceItem ? sourceItem.problems[0] : undefined;
  const sourcesUnknown = sourceItem && 'error' in sourceItem;
  const kind = data?.period.kind ?? requestedPeriod;
  const comparison = comparisonName[kind];
  return (
    <section aria-label="How the community did">
      <div className="mb-3 flex items-baseline justify-between gap-3">
        <h2 className="text-section font-semibold">
          <span className="md:hidden">{periodName[kind]}</span>
          <span className="hidden md:inline">How the community did</span>
        </h2>
        <div className="flex gap-4 text-fine text-muted">
          <span>
            vs {comparison}
            <span className="hidden md:inline">{data ? ` · updated ${ago(data.as_of)}` : ''}</span>
          </span>
          {allReports && (
            <Link to="/reports" className={cx(textLink, 'hidden md:inline')}>
              All reports →
            </Link>
          )}
        </div>
      </div>
      <div className="grid grid-cols-2 overflow-hidden rounded-sheet border border-rule lg:grid-cols-5">
        {metrics.map(([key, label, tip]) => {
          const metric = kpis?.[key];
          const delta = metric ? metric.value - metric.previous : 0;
          // Scale the integer count first so half points round symmetrically.
          const percent = metric?.previous
            ? Math.round((Math.abs(delta) * 100) / metric.previous)
            : 0;
          const disrupted =
            metric && metric.value * 2 <= metric.previous && (problem || sourcesUnknown);
          const change = !metric
            ? ''
            : disrupted
              ? problem
                ? QUIET
                : 'Couldn’t check sources'
              : metric.previous === 0
                ? metric.value === 0
                  ? 'flat'
                  : 'new'
                : (key === 'new_members' ? delta === 0 : percent === 0)
                  ? 'flat'
                  : key === 'new_members'
                    ? `${delta > 0 ? '▲' : '▼'} ${grouped(Math.abs(delta))} vs ${comparison}`
                    : `${delta > 0 ? '▲' : '▼'} ${percent}% · ${grouped(metric.previous)} ${comparison}`;
          return (
            <div
              key={key}
              className={cx(
                'home-kpi min-w-0 flex-col gap-0.5 border-rule px-3.5 py-3 md:gap-1 md:border-l md:px-[18px] md:py-3.5 md:first:border-l-0',
                key === 'returning_members' ? 'hidden md:flex' : 'flex',
              )}
            >
              <Tooltip content={tip} docsHref={docsUrl('reports/defaults', 'what-ships')}>
                <span className="w-fit text-fine text-muted">{label}</span>
              </Tooltip>
              {metric ? (
                <>
                  <span className="text-hero font-semibold md:text-figure">
                    {grouped(metric.value)}
                  </span>
                  <span
                    className={cx(
                      'text-fine',
                      disrupted
                        ? 'text-muted'
                        : metric.previous === 0 || change === 'flat'
                          ? 'text-muted'
                          : delta > 0
                            ? 'text-healthy'
                            : 'text-danger',
                    )}
                  >
                    {change === QUIET ? (
                      /*
                       * Name the source and the drop neutrally: "No data" would
                       * imply nothing was measured, while the digest reports a
                       * falling count and the last event.
                       */
                      <Tooltip
                        content={`${sourceDisplayName(metric.quiet_source?.name ?? problem?.name ?? 'Source')} has not sent recent data.${metric.previous > 0 ? ` ${grouped(metric.previous)} ${comparison}.` : ''}${metric.quiet_source?.last_event_at ? ` Last activity: ${new Date(metric.quiet_source.last_event_at).toLocaleDateString('en-GB')}.` : ' No activity recorded for this source.'}`}
                      >
                        <span>{`${sourceDisplayName(metric.quiet_source?.name ?? problem?.name ?? 'Source')} quiet`}</span>
                      </Tooltip>
                    ) : (
                      change
                    )}
                  </span>
                </>
              ) : (
                <StatSkeleton />
              )}
            </div>
          );
        })}
        <div className="home-kpi flex flex-col gap-0.5 border-rule px-3.5 py-3 md:gap-1 md:border-l md:px-[18px] md:py-3.5">
          <Tooltip
            content="Median wait from a member’s first post in a thread to the first team reply. Unanswered threads are left out."
            docsHref={docsUrl('reports/defaults', 'reading-them')}
          >
            <span className="w-fit text-fine text-muted">Median time to first reply</span>
          </Tooltip>
          {kpis ? (
            <>
              <span className="text-hero font-semibold md:text-figure">
                {duration(kpis.median_first_reply.seconds)}
              </span>
              <span className="text-fine text-muted">
                {kpis.median_first_reply.seconds === null
                  ? 'no answered threads'
                  : `${grouped(kpis.median_first_reply.answered_threads)} of ${counted(kpis.median_first_reply.known_threads, 'thread')} answered`}
              </span>
            </>
          ) : (
            <StatSkeleton />
          )}
        </div>
      </div>
    </section>
  );
}
function StatSkeleton() {
  return (
    <>
      <Skeleton className="my-1 h-7 w-20" />
      <Skeleton className="h-3 w-28" />
    </>
  );
}
function QueueSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading needs you"
      className="grid grid-cols-1 gap-0 md:grid-cols-2 md:gap-3 xl:grid-cols-3"
    >
      {['review', 'questions', 'newcomers'].map((key) => (
        <div
          key={key}
          className="raised flex flex-col gap-2 rounded-sheet bg-raised px-[18px] py-4"
        >
          <Skeleton className="h-9 w-24" />
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-28" />
        </div>
      ))}
    </div>
  );
}
function PinnedSegments() {
  const query = useSegments(undefined, true, true);
  const rowLinks = useRowLinks();
  const phone = usePhone();
  if (query.isError)
    return (
      <LoadError
        what="the segments you watch"
        reason={query.error.message}
        onRetry={() => void query.refetch()}
      />
    );
  if (!query.data?.segments.length) return null;
  const movement = (segment: { enteredLast7d: number; leftLast7d: number }) => ({
    entered: segment.enteredLast7d > 0 ? `+${grouped(segment.enteredLast7d)}` : '0',
    left: segment.leftLast7d > 0 ? `−${grouped(segment.leftLast7d)}` : '0',
  });
  return (
    <section aria-label="Pinned segments" className="flex flex-col gap-3">
      <SectionHeading title="Segments you watch" description="Movement in the last seven days." />
      <Table framed label="Segments you watch" ref={rowLinks} className={phoneGutter}>
        {phone ? (
          <PhoneTableHead first="Segment and movement" second="People" />
        ) : (
          <TableHead>
            <Th>Segment</Th>
            <Th width="w-[120px]" align="right">
              People
            </Th>
            <Th width="w-[110px]" align="right">
              Entered
            </Th>
            <Th width="w-[110px]" align="right">
              Left
            </Th>
          </TableHead>
        )}
        <TableBody>
          {query.data.segments.map((segment) => (
            <TableRow
              key={segment.id}
              density={phone ? 'row' : 'compact'}
              className="cursor-pointer"
            >
              <Td kind="anchor">
                <CellAnchor
                  secondary={
                    phone
                      ? `${movement(segment).entered} entered · ${movement(segment).left} left`
                      : undefined
                  }
                >
                  <Link
                    to="/segments"
                    search={{ open: segment.id, tab: 'members' }}
                    data-row-link
                    title={segment.name}
                  >
                    {segment.name}
                  </Link>
                </CellAnchor>
              </Td>
              {/* The segment's own count, which is whoever its definition holds —
                  your team included — so it is not "community members" (ADR 0036). */}
              <Td kind="figure" align="right">
                {grouped(segment.memberCount)}
                <span className="sr-only">
                  {' '}
                  {segment.memberCount === 1 ? 'person' : 'people'} in it
                </span>
              </Td>
              {!phone && (
                <>
                  <Td kind="meta" align="right">
                    <span className={segment.enteredLast7d > 0 ? 'text-healthy' : undefined}>
                      {movement(segment).entered}
                    </span>
                  </Td>
                  <Td kind="meta" align="right">
                    {movement(segment).left}
                  </Td>
                </>
              )}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  );
}

function HomeAttention() {
  const q = useAttention(),
    data = q.data;
  if (!data)
    return q.isError ? (
      <LoadError what="issues and requests" onRetry={() => void q.refetch()} />
    ) : null;
  const total = data.issues + data.requests;
  if (!total && !q.isError) return null;
  return (
    <section aria-label="Needs attention" className="shrink-0">
      <Callout
        title="Needs attention"
        detail={`${data.issues} ${data.issues === 1 ? 'issue' : 'issues'} · ${data.requests} ${
          data.requests === 1 ? 'request' : 'requests'
        } · ${data.mine} assigned to me`}
        action={
          <span className="flex flex-wrap items-center justify-end gap-3">
            {q.isError && (
              <Control onClick={() => void q.refetch()}>Counts may be out of date. Retry</Control>
            )}
            <Link className={textLink} to="/attention">
              View all {total} →
            </Link>
          </span>
        }
      />
    </section>
  );
}
