import { contributionColours } from '@ocmgr/chart-theme';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { memo, useEffect, useRef, useState } from 'react';
import { api, type Member, unwrap } from '../../api/client.js';
import { useActivitySummary, useConnections } from '../../api/queries.js';
import { docsUrl } from '../../lib/docs.js';
import { sourceName } from '../../lib/language.js';
import { ChevronDown } from '../../ui/primitives.js';
import { SourceIcon } from '../../ui/SourceIcon.js';
import { Tooltip } from '../../ui/Tooltip.js';
import { Retry } from './parts.js';

function Presence({ member }: { member: Member }) {
  const presence = useQuery({
    queryKey: ['presence', 'member', member.memberId],
    queryFn: async ({ signal }) =>
      unwrap(
        await api.GET('/v1/presence', {
          signal,
          params: {
            query: { memberId: member.memberId, includeTeam: true, limit: 1, sort: 'last_seen' },
          },
        }),
      ),
  });
  const connections = useConnections();
  const visit = presence.data?.days.slice().sort((a, b) => b.day.localeCompare(a.day))[0];
  const source = connections.data?.connections.find((c) => c.id === visit?.connectionId);
  const daysAgo = visit ? Math.floor((Date.now() - Date.parse(visit.day)) / 86400000) : 0;
  return (
    <section
      aria-label="Community presence"
      className="flex items-center gap-2 md:border-l md:border-rule md:pl-3"
    >
      <h3>
        <Tooltip
          content="Days a source saw them visit, including reading without posting. No visit data does not mean inactive."
          docsHref={docsUrl('activity/presence')}
        >
          Presence
        </Tooltip>
      </h3>
      <a
        href={`/activity?view=presence&member=${member.memberId}`}
        className="text-muted hover:text-accent-text"
      >
        {presence.isPending
          ? '—'
          : presence.isError
            ? "Couldn't check visits"
            : visit
              ? `Seen ${source?.kind === 'slack' ? 'in' : 'on'} ${source ? sourceName(source.kind) : 'a source'} ${daysAgo === 0 ? 'today' : `${daysAgo} d ago`}`
              : presence.data.sources.length
                ? 'No visits recorded in the last 30 days'
                : 'No visit data'}
      </a>
    </section>
  );
}

const DAY = 86_400_000;
const shortDate = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});
const fullDate = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});
const dayLabel = new Intl.DateTimeFormat('en-GB', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});
const month = new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' });
const number = new Intl.NumberFormat('en-GB');
const levels = ['0', '1', '2–3', '4–7', '8+'];
const level = (n: number) => (n >= 8 ? 4 : n >= 4 ? 3 : n >= 2 ? 2 : n);
const contributions = (n: number) => `${number.format(n)} contribution${n === 1 ? '' : 's'}`;
const sum = (counts: number[]) => counts.reduce((total, n) => total + n, 0);

type Props = { member: Member; source?: string | undefined; phone?: boolean };

// A side rail can leave less room than a tablet even on desktop.
export const Glance = memo(function Glance(props: Props) {
  const root = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const node = root.current;
    if (!node || props.phone) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width > 0) setNarrow(entry.contentRect.width < 620);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [props.phone]);
  const days = props.phone || narrow ? 84 : 365;
  return (
    <div ref={root} className="min-w-0">
      <Calendar key={days} {...props} days={days} />
    </div>
  );
});

function Calendar({ member, source, phone, days }: Props & { days: number }) {
  // Hold the server's current UTC date as the paging anchor. The current
  // window shares the key facts request, including on narrow screens.
  const [offset, setOffset] = useState(0);
  const [anchor, setAnchor] = useState(0);
  const until = offset
    ? `${new Date(anchor - offset * DAY).toISOString().slice(0, 10)}T23:59:59.999999Z`
    : undefined;
  const summary = useActivitySummary(member.memberId, until ? days : 365, {
    granularity: 'day',
    is_contribution: true,
    ...(until && { until }),
  });
  const [selectedDate, setSelectedDate] = useState<number>();
  const data = summary.data;
  const last = data ? Date.parse(data.until.slice(0, 10)) : 0;
  const first = last - (days - 1) * DAY;
  // A refresh across UTC midnight moves every bucket one position.
  const selected =
    selectedDate !== undefined && selectedDate >= first && selectedDate <= last
      ? (selectedDate - first) / DAY
      : undefined;
  const active = (data?.sources ?? []).filter((s) => !source || s.source === source);
  const counts = Array.from({ length: days }, (_, i) =>
    active.reduce((total, s) => total + (s.buckets.at(i - days) ?? 0), 0),
  );
  const busyDays = counts.filter(Boolean).length;
  const compact = days === 84;
  const dateFormat =
    compact && !offset && new Date(first).getUTCFullYear() === new Date(last).getUTCFullYear()
      ? shortDate
      : fullDate;
  function page(direction: number) {
    if (!offset) setAnchor(last);
    setOffset(offset + direction * days);
    setSelectedDate(undefined);
  }
  const loaded = data && !summary.isError;
  return (
    <section
      aria-label="Daily contributions"
      aria-busy={summary.isPending}
      className="flex min-w-0 flex-col gap-3.5 text-fine md:rounded-sheet md:border md:border-rule md:px-[18px] md:pt-3.5 md:pb-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <h3 className="text-section-m font-semibold md:text-row">
            {phone && source
              ? sourceName(source)
              : loaded && (!phone || offset)
                ? contributions(sum(counts))
                : 'Contributions'}
          </h3>
          {phone && source && (
            <Link
              from="/members/$id"
              to="/members/$id"
              params={{ id: member.memberId }}
              search={(old) => ({ ...old, source: undefined })}
              className="text-accent-text"
            >
              All sources
            </Link>
          )}
          {!compact && loaded && (
            <span className="text-muted">
              on {busyDays} {busyDays === 1 ? 'day' : 'days'}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-label="Previous period"
            className="calendar-step"
            disabled={!loaded || Boolean(member.firstSeen && Date.parse(member.firstSeen) >= first)}
            onClick={() => page(1)}
          >
            <span className="rotate-90">
              <ChevronDown />
            </span>
          </button>
          <span className="font-medium" aria-live="polite">
            {loaded
              ? `${dateFormat.format(first)} – ${dateFormat.format(last)}`
              : summary.isPending
                ? 'Loading…'
                : 'Unavailable'}
          </span>
          <button
            type="button"
            aria-label="Next period"
            className="calendar-step"
            disabled={!offset || summary.isPending}
            onClick={() => page(-1)}
          >
            <span className="-rotate-90">
              <ChevronDown />
            </span>
          </button>
        </div>
      </div>
      {summary.isPending && <div className="h-28 rounded-control bg-wash" />}
      {summary.isError && (
        <Retry onRetry={() => void summary.refetch()}>Couldn't load activity totals.</Retry>
      )}
      {loaded && (
        <>
          <Days
            key={first}
            first={first}
            counts={counts}
            selected={selected}
            select={(i) => setSelectedDate(i === undefined ? undefined : first + i * DAY)}
          />
          <div className="flex flex-wrap items-center justify-between gap-3 text-muted">
            <div className="flex flex-wrap items-center gap-3">
              {!phone && (
                <span className="font-medium text-ink">
                  {number.format(sum(counts.slice(-7)))}{' '}
                  {offset ? `in 7 days to ${shortDate.format(last)}` : 'in the last 7 days'}
                </span>
              )}
              {!offset && <Presence member={member} />}
            </div>
            <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 max-md:mx-auto">
              Per day
              {levels.map((label, i) => (
                <span key={label} className="flex items-center gap-1">
                  <span
                    style={{ backgroundColor: contributionColours[i] }}
                    className="size-[11px] rounded-[2px]"
                  />
                  {label}
                </span>
              ))}
            </div>
          </div>
          <div aria-live="polite" className="empty:hidden">
            {selected !== undefined && (
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-rule pt-3 text-base">
                <div className="flex flex-wrap justify-between gap-x-2 max-md:w-full">
                  <strong className="font-semibold">
                    {dayLabel.format(first + selected * DAY)}
                  </strong>
                  <span className="text-muted">{contributions(counts[selected] ?? 0)}</span>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 empty:hidden max-md:w-full">
                  {active.map((s) => {
                    const n = s.buckets.at(selected - days);
                    return n ? (
                      <span key={s.source} className="flex items-center gap-1.5">
                        <SourceIcon kind={s.source} size={15} decorative />
                        {sourceName(s.source)}{' '}
                        <strong className="font-semibold">{number.format(n)}</strong>
                      </span>
                    ) : null;
                  })}
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}

function Days({
  first,
  counts,
  selected,
  select,
}: {
  first: number;
  counts: number[];
  selected: number | undefined;
  select: (i: number | undefined) => void;
}) {
  const [cursor, setCursor] = useState(counts.length - 1);
  const pad = (new Date(first).getUTCDay() + 6) % 7;
  const columns = Math.ceil((pad + counts.length) / 7);
  const compact = counts.length === 84;
  const columnsStyle = { gridTemplateColumns: `repeat(${columns}, minmax(0,1fr))` };
  // Targets relative to the focused date, which a pointer may have moved.
  const moves: Record<string, (i: number) => number> = {
    ArrowRight: (i) => i + 7,
    ArrowLeft: (i) => i - 7,
    ArrowUp: (i) => i - 1,
    ArrowDown: (i) => i + 1,
    Home: () => 0,
    End: () => counts.length - 1,
  };
  return (
    <div className="calendar-grid text-muted" data-compact={compact}>
      <div aria-hidden="true" className="col-start-2 grid" style={columnsStyle}>
        {counts.map((_, i) => {
          const date = new Date(first + i * DAY);
          const col = Math.floor((pad + i) / 7);
          if (date.getUTCDate() !== 1 || col > columns - (compact ? 2 : 3)) return null;
          return (
            <span
              className="whitespace-nowrap"
              key={date.getTime()}
              style={{ gridColumn: col + 1 }}
            >
              {month.format(date)}
            </span>
          );
        })}
      </div>
      <div aria-hidden="true" className="grid grid-rows-7 items-center">
        {['Mon', 'Wed', 'Fri', 'Sun'].map((name, i) => (
          <span key={name} className="leading-none" style={{ gridRow: i * 2 + 1 }}>
            {name}
          </span>
        ))}
      </div>
      <div className="grid grid-flow-col grid-rows-7" style={columnsStyle}>
        {counts.map((count, i) => {
          const time = first + i * DAY;
          const label = `${dayLabel.format(time)} UTC, ${contributions(count)}`;
          return (
            <button
              key={time}
              type="button"
              className="calendar-day"
              style={i === 0 ? { gridRowStart: pad + 1 } : undefined}
              aria-label={label}
              title={label}
              aria-pressed={selected === i}
              tabIndex={cursor === i ? 0 : -1}
              onFocus={() => setCursor(i)}
              onClick={() => {
                setCursor(i);
                select(selected === i ? undefined : i);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  select(undefined);
                  return;
                }
                const move = moves[event.key];
                if (move === undefined) return;
                event.preventDefault();
                const next = Math.max(0, Math.min(counts.length - 1, move(i)));
                const target = event.currentTarget.parentElement?.children[next];
                if (target instanceof HTMLButtonElement) {
                  setCursor(next);
                  target.focus();
                  select(next);
                }
              }}
            >
              <span
                className="calendar-square"
                style={{ backgroundColor: contributionColours[level(count)] }}
              />
            </button>
          );
        })}
      </div>
    </div>
  );
}
