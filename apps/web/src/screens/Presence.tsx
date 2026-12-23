/**
 * Presence: the other view of Activity (`/activity?view=presence`), and the
 * presence block on a member's page.
 *
 * Activity's tabs supply the heading, while the page header says how many
 * people were here in the window. Under the filters are three numbers, the
 * window's shape and who was here.
 *
 * The chart uses the tool's `perDay`, not the loaded rows, so it represents the
 * whole window. An unobserved day is unknown rather than zero (ADR 0030): every
 * calendar day keeps its column, with a stub on the baseline when no reading
 * exists.
 */

import { safeParseSegmentFilter } from '@ocmgr/core/segment-filter';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ApiError, api, type Connection, unwrap } from '../api/client.js';
import { useCanWrite } from '../api/permissions.js';
import {
  type PresenceCohortData,
  type PresenceFilter,
  type PresenceSort,
  presenceExportHref,
  usePresencePeople,
  usePresenceSummary,
  useSavePresenceCohort,
} from '../api/presence.js';
import { useConnections } from '../api/queries.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { docsUrl } from '../lib/docs.js';
import { encodeFilter } from '../lib/filter-url.js';
import { Checkbox } from '../ui/Checkbox.js';
import { Disclosure } from '../ui/Disclosure.js';
import { Field, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { LoadError } from '../ui/LoadError.js';
import { Overlay } from '../ui/Overlay.js';
import { Avatar, Control, cx, FilterToggle, Menu, MenuItem } from '../ui/primitives.js';
import { Scope } from '../ui/Scope.js';
import { grouped, usePhone } from '../ui/Shell.js';
import { Skeleton } from '../ui/Skeleton.js';
import { StatusDot } from '../ui/StatusDot.js';
import { phoneGutter, Table, TableBody, TableHead, TableRow, Td, Th } from '../ui/Table.js';
import { Tooltip } from '../ui/Tooltip.js';
import { useWidth } from '../ui/useWidth.js';

const DAY_MS = 86_400_000;
/** Circle collects during a daily walk, so a healthy source is often just over a day old. */
const isStale = (source: { mode: string; lastSuccessAt: string | null }) =>
  source.lastSuccessAt !== null &&
  Date.now() - Date.parse(source.lastSuccessAt) > (source.mode === 'circle' ? 2 : 1) * DAY_MS;
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const dayMs = (day: string): number => Date.parse(`${day}T00:00:00Z`);
const addDays = (day: string, n: number): string => isoDay(dayMs(day) + n * DAY_MS);

/*
 * Three letters, always. `toLocaleDateString('en-GB', { month: 'short' })`
 * says "Sept" on current ICU and "Sep" on older, and a chart axis is not the
 * place for that to move between browsers.
 */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * "18 Sep", for a UTC day. Pinned to UTC because these days are counted in
 * it: formatted in the reader's own zone, `2026-09-01` is 31 August for half
 * the world.
 */
export function shortDay(day: string): string {
  const at = new Date(`${day}T00:00:00Z`);
  return `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]}`;
}

/**
 * Every calendar day from `from` to `to`, inclusive, with or without a
 * reading. The input caps a window at 366 days; so does this.
 */
export function windowDays(from: string, to: string): string[] {
  const out: string[] = [];
  for (let at = dayMs(from), end = dayMs(to); at <= end && out.length < 367; at += DAY_MS)
    out.push(isoDay(at));
  return out;
}

/** "Today", "Yesterday", "3d ago", or the day itself past a month. */
function sinceDay(day: string, today: string): string {
  const n = Math.round((dayMs(today) - dayMs(day)) / DAY_MS);
  if (n <= 0) return 'Today';
  if (n === 1) return 'Yesterday';
  if (n < 30) return `${n}d ago`;
  return shortDay(day);
}

/** "14:00" today, "18 Sep, 14:00" before it: the reader's own clock. */
function collectedAt(iso: string, now: number = Date.now()): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (new Date(now).toDateString() === at.toDateString()) return time;
  return `${at.getDate()} ${MONTHS[at.getMonth()]}, ${time}`;
}

const PRESETS = [7, 30, 90] as const;
type Range = { days: (typeof PRESETS)[number] } | { from: string; to: string };
const MIN_DAYS = [1, 2, 3, 5, 10, 20] as const;
const QUIET_DEFINITION = 'No recorded contributions in this community and period';

/**
 * Named placeholder rows and bars, so the skeleton's keys are values rather
 * than array indices — React's list rules do not care that the list is
 * throwaway, and neither does the linter.
 */
const SKELETON_ROWS = ['a', 'b', 'c', 'd', 'e', 'f'] as const;
const GHOST_BARS = [
  ['a', 40],
  ['b', 62],
  ['c', 35],
  ['d', 70],
  ['e', 55],
  ['f', 80],
  ['g', 48],
  ['h', 66],
  ['i', 30],
  ['j', 58],
  ['k', 74],
  ['l', 52],
] as const;

type Answer = {
  from: string;
  to: string;
  sources: {
    connectionId: string;
    enabled: boolean;
    mode: 'discourse' | 'posthog' | 'circle' | 'push';
    host: string | null;
    lastSuccessAt: string | null;
    lastError: string | null;
  }[];
  days: {
    day: string;
    connectionId: string;
    memberId: string;
    name: string | null;
    daysVisited: number;
    contributions: number;
    bases: string[];
  }[];
  perDay?: { day: string; members: number }[];
};

/** One person in one community: the table's row. */
type Visitor = {
  key: string;
  memberId: string;
  name: string | null;
  connectionId: string;
  daysVisited: number;
  contributions: number;
  lastDay: string;
  history: Answer['days'];
};

function MemberPresence({
  memberId,
  onSummary,
}: {
  memberId?: string;
  /** The page header's line on Activity: how many people were here. */
  onSummary?: (summary: string | undefined) => void;
}) {
  // Fixed for the life of the view: a `from` derived from a bare `Date.now()`
  // is a new cache key on every render (`lib/since.ts` has the story).
  const [today] = useState(() => isoDay(Date.now()));
  const [range, setRange] = useState<Range>({ days: 30 });
  const [connectionId, setConnection] = useState('');
  const [quiet, setQuiet] = useState(false);
  const [minDays, setMinDays] = useState(1);
  const from = 'days' in range ? addDays(today, 1 - range.days) : range.from;
  const to = 'days' in range ? today : range.to;
  const connections = useConnections();
  const query = useInfiniteQuery({
    queryKey: ['presence', memberId, connectionId, quiet, minDays, from, to],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/v1/presence', {
          params: {
            query: {
              from,
              to,
              quiet,
              minDays,
              // The table is one row per person and community, folded from
              // one row per day: the largest page folds into the most people.
              limit: 100,
              ...(connectionId ? { connectionId } : {}),
              ...(memberId ? { memberId, includeTeam: true } : {}),
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (p) => p.nextCursor,
  });
  const answer = query.data?.pages[0] as Answer | undefined;
  const sources = answer?.sources ?? [];
  /*
   * The community menu lists every source, and an answer narrowed to one
   * connection carries only that one's — so the list is the last one seen
   * with no community chosen.
   */
  const [known, setKnown] = useState<Answer['sources']>([]);
  useEffect(() => {
    if (connectionId === '' && answer !== undefined) setKnown(answer.sources);
  }, [answer, connectionId]);
  const menuSources = known.length > 0 ? known : sources;
  const names = new Map(connections.data?.connections.map((c) => [c.id, c.name]) ?? []);
  const communityName = (id: string) =>
    names.get(id) ?? menuSources.find((s) => s.connectionId === id)?.host ?? 'Community';

  /*
   * One row per person and community, from one row per day. The API orders
   * days newest first, so the first row seen for a pair is its last visit, and
   * `daysVisited` and `contributions` are already the window's totals for that
   * pair. A later page only ever adds pairs last seen earlier, so the list
   * appends and never reorders.
   */
  const visitors = useMemo(() => {
    const seen = new Map<string, Visitor>();
    for (const page of (query.data?.pages ?? []) as Answer[])
      for (const r of page.days) {
        const key = `${r.memberId}:${r.connectionId}`;
        if (!seen.has(key))
          seen.set(key, {
            key,
            memberId: r.memberId,
            name: r.name,
            connectionId: r.connectionId,
            daysVisited: r.daysVisited,
            contributions: r.contributions,
            lastDay: r.day,
            history: [],
          });
        seen.get(key)?.history.push(r);
      }
    return [...seen.values()];
  }, [query.data]);

  /*
   * The first page's `perDay`, not every loaded page's: it is the whole window
   * and only the first page carries it.
   */
  const perDay = answer?.perDay ?? [];
  // Counted from the rows, so exact only once every page is in; until then it
  // is a floor, and says so with a "+".
  const complete = query.isSuccess && !query.hasNextPage;
  const contributionsByPerson = new Map<string, number>();
  for (const v of visitors)
    contributionsByPerson.set(
      v.memberId,
      (contributionsByPerson.get(v.memberId) ?? 0) + v.contributions,
    );
  const headcount = contributionsByPerson.size;
  const people = `${grouped(headcount)}${complete ? '' : '+'}`;
  // Over the days with a reading: an unobserved day is unknown, not empty.
  const average =
    perDay.length > 0
      ? Math.round(perDay.reduce((sum, d) => sum + d.members, 0) / perDay.length)
      : undefined;
  // A share of a partial list would be a share of whoever was seen most
  // recently, so it waits for the whole list.
  const quietShare =
    complete && headcount > 0
      ? Math.round(
          ([...contributionsByPerson.values()].filter((n) => n === 0).length / headcount) * 100,
        )
      : undefined;
  const windowLength = answer ? windowDays(answer.from, answer.to).length : 1;

  const summary = !query.isSuccess
    ? undefined
    : `${people} ${headcount === 1 && complete ? 'person was' : 'people were'} here ${
        'days' in range
          ? `in the last ${range.days} days`
          : `between ${shortDay(range.from)} and ${shortDay(range.to)}`
      }`;
  useEffect(() => {
    onSummary?.(summary);
  }, [summary, onSummary]);

  const onActivity = memberId === undefined;

  const filters = (
    <div
      className={cx(
        'flex flex-wrap items-center gap-2',
        onActivity && 'shrink-0 border-b border-rule px-6 py-2.5',
      )}
    >
      <RangeMenu range={range} from={from} to={to} onChange={setRange} />
      <Menu
        align="left"
        label={<span>{connectionId ? communityName(connectionId) : 'All communities'}</span>}
      >
        {(close) => (
          <>
            <MenuItem
              selected={connectionId === ''}
              onClick={() => {
                setConnection('');
                close();
              }}
            >
              All communities
            </MenuItem>
            {menuSources.map((s) => (
              <MenuItem
                key={s.connectionId}
                selected={connectionId === s.connectionId}
                onClick={() => {
                  setConnection(s.connectionId);
                  close();
                }}
              >
                {communityName(s.connectionId)}
              </MenuItem>
            ))}
          </>
        )}
      </Menu>
      <MinDaysMenu value={minDays} onChange={setMinDays} />
      {/* The definition is on the words somebody hovers, not in a sentence. */}
      <span title={QUIET_DEFINITION} className="inline-flex">
        <FilterToggle label="Visited without contributing" on={quiet} onChange={setQuiet} />
      </span>
    </div>
  );

  const body = (
    <>
      <div className="flex flex-wrap items-end gap-x-12 gap-y-4">
        {onActivity && (
          <>
            <Stat
              label="People present"
              value={query.isError ? 'Unavailable' : query.isSuccess ? people : undefined}
            />
            {(query.isPending || average !== undefined) && (
              <Stat
                label="On an average day"
                value={average === undefined ? undefined : grouped(average)}
              />
            )}
            {quietShare !== undefined && (
              <Stat label="Visited without contributing" value={`${quietShare}%`} />
            )}
          </>
        )}
        <div className="grow" />
        {sources.length > 0 && (
          <ul className="flex flex-col items-end gap-1">
            {sources.map((s) => (
              <SourceStatus
                key={s.connectionId}
                source={s}
                label={s.host ?? communityName(s.connectionId)}
              />
            ))}
          </ul>
        )}
      </div>
      <ErrorLine>{query.error?.message}</ErrorLine>
      <PresenceChart
        from={answer?.from ?? from}
        to={answer?.to ?? to}
        today={today}
        perDay={perDay}
        loading={query.isPending}
        error={query.isError}
      />
      {!query.isPending && !query.isError && visitors.length === 0 && (
        <p className="text-base text-muted">
          {sources.length > 0 ? (
            'No visits match these filters.'
          ) : (
            <>
              Presence is off. Turn it on for a source in{' '}
              <Link to="/sources" className="underline">
                Sources
              </Link>
              .
            </>
          )}
        </p>
      )}
      {/* The lanes are ruled while the first page is coming, so the rows
          arriving do not move them and a blank area never reads as "nobody". */}
      {(query.isPending || visitors.length > 0) && (
        <Table label="Days this community saw them" aria-busy={query.isPending} framed>
          <TableHead>
            {onActivity && <Th>Person</Th>}
            <Th width={onActivity ? 'w-44' : undefined}>Community</Th>
            <Th width="w-63">Days here</Th>
            <Th align="right" width="w-31.5">
              Contributions
            </Th>
            <Th align="right" width="w-28">
              Last seen
            </Th>
          </TableHead>
          <TableBody>
            {query.isPending &&
              SKELETON_ROWS.map((row) => (
                <TableRow key={row} density="compact">
                  <Td colSpan={onActivity ? 5 : 4}>
                    <Skeleton className="h-3.5 w-64" />
                  </Td>
                </TableRow>
              ))}
            {visitors.map((v) => (
              <TableRow key={v.key} density="compact">
                {onActivity && (
                  <Td kind="anchor">
                    <Link
                      to="/members/$id"
                      params={{ id: v.memberId }}
                      className="inline-flex max-w-full items-center gap-2.5 text-row font-medium text-ink hover:underline"
                    >
                      <Avatar name={v.name ?? undefined} size={24} />
                      <span className="truncate" title={v.name ?? undefined}>
                        {v.name ?? 'Member'}
                      </span>
                    </Link>
                  </Td>
                )}
                <Td wrap>{communityName(v.connectionId)}</Td>
                <Td wrap>
                  <span className="flex items-center gap-2.5">
                    <span className="h-1.5 w-37.5 shrink-0 overflow-hidden rounded-[3px] bg-wash">
                      <span
                        className="block h-full rounded-[3px] bg-accent"
                        style={{
                          width: `${Math.min(100, (v.daysVisited / windowLength) * 100)}%`,
                        }}
                      />
                    </span>
                    <span className="font-mono text-fine text-ink">{v.daysVisited}</span>
                  </span>
                  <Disclosure title="Daily history" inset={false}>
                    <ul className="flex flex-col gap-2 py-2 text-fine text-muted">
                      {v.history.map((day) => (
                        <li key={day.day}>
                          <time dateTime={day.day}>{day.day}</time>
                          {day.bases.includes('daily_active') && <div>Active in community</div>}
                          {day.bases.some((basis) => basis !== 'daily_active') && (
                            <div>Visited community</div>
                          )}
                        </li>
                      ))}
                    </ul>
                    {v.history.length < v.daysVisited && (
                      <p>
                        {v.history.length} of {v.daysVisited} observed days loaded.
                      </p>
                    )}
                  </Disclosure>
                </Td>
                <Td
                  align="right"
                  kind={v.contributions === 0 ? 'meta' : 'value'}
                  wrap
                  className="tabular-nums"
                >
                  {grouped(v.contributions)}
                </Td>
                <Td align="right" kind="meta">
                  {sinceDay(v.lastDay, today)}
                </Td>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {query.hasNextPage && (
        <Control
          className="self-start"
          onClick={() => void query.fetchNextPage()}
          disabled={query.isFetchingNextPage}
        >
          Load more presence
        </Control>
      )}
    </>
  );

  if (!onActivity)
    return (
      <section className="flex flex-col gap-4" aria-label="Community presence">
        {/*
         * A heading on the member page and none on Activity. On a member, this
         * is one block among `LinkedAccounts`, `Profile`, `CrmFacts` and
         * `Notes`, each of which names itself — an unlabelled filter row and
         * table between two labelled sections is not shorter, it is
         * unattributed.
         */}
        <h2 className="text-nav font-semibold text-ink">Community presence</h2>
        {filters}
        {body}
      </section>
    );
  return (
    <>
      {filters}
      <div className="grow overflow-y-auto">
        <div className="flex flex-col gap-6 p-6">{body}</div>
      </div>
    </>
  );
}

/**
 * The workspace view's range, source and scope, as Activity keeps them in its
 * URL (`days` or `from`/`to`, `connection`, `team=true` for Everyone), so a
 * reload or Back restores what somebody chose. Absent is the last 30 days, all
 * sources and the community.
 */
export interface PresenceScope {
  days?: 7 | 30 | 90 | undefined;
  from?: string | undefined;
  to?: string | undefined;
  connection?: string | undefined;
  team?: boolean | undefined;
}

export function Presence({
  memberId,
  onSummary,
  onExport,
  controlsContainer,
  scope,
  onScopeChange,
}: {
  memberId?: string;
  controlsContainer?: HTMLElement | null;
  onSummary?: (summary: string | undefined) => void;
  onExport?: (href: string | undefined) => void;
  scope?: PresenceScope;
  onScopeChange?: (patch: PresenceScope) => void;
}) {
  return memberId ? (
    <MemberPresence memberId={memberId} />
  ) : (
    <WorkspacePresence
      onSummary={onSummary}
      onExport={onExport}
      controlsContainer={controlsContainer}
      scope={scope}
      onScopeChange={onScopeChange}
    />
  );
}

function WorkspacePresence({
  onSummary,
  onExport,
  controlsContainer,
  scope: givenScope,
  onScopeChange,
}: {
  controlsContainer?: HTMLElement | null | undefined;
  onSummary?: ((summary: string | undefined) => void) | undefined;
  onExport?: ((href: string | undefined) => void) | undefined;
  scope?: PresenceScope | undefined;
  onScopeChange?: ((patch: PresenceScope) => void) | undefined;
}) {
  const [today] = useState(() => isoDay(Date.now()));
  // Local only when no caller keeps it (Activity keeps it in the URL).
  const [localScope, setLocalScope] = useState<PresenceScope>({});
  const scope = givenScope ?? localScope;
  const setScope = (patch: PresenceScope) =>
    onScopeChange ? onScopeChange(patch) : setLocalScope((s) => ({ ...s, ...patch }));
  const range: Range =
    scope.from && scope.to ? { from: scope.from, to: scope.to } : { days: scope.days ?? 30 };
  const setRange = (next: Range) =>
    setScope(
      'days' in next
        ? { days: next.days === 30 ? undefined : next.days, from: undefined, to: undefined }
        : { days: undefined, from: next.from, to: next.to },
    );
  const connectionId = scope.connection ?? '';
  const setConnection = (id: string) => setScope({ connection: id || undefined });
  const includeTeam = scope.team === true;
  const setTeam = (on: boolean) => setScope({ team: on || undefined });
  const [sort, setSort] = useState<PresenceSort>('last_seen');
  const [day, setDay] = useState<string>();
  const from = 'days' in range ? addDays(today, 1 - range.days) : range.from;
  const to = 'days' in range ? today : range.to;
  const filter: PresenceFilter = {
    from,
    to,
    includeTeam,
    ...(connectionId ? { connectionId } : {}),
  };
  const query = usePresencePeople(filter, sort);
  const summary = usePresenceSummary(filter);
  const connections = useConnections();
  const session = useSession();
  const owner = activeWorkspace(session.data)?.role === 'owner';
  const first = query.data?.pages[0];
  const sources = summary.data?.sources ?? first?.sources ?? [];
  const [known, setKnown] = useState<typeof sources>([]);
  useEffect(() => {
    if (!connectionId && sources.length) setKnown(sources);
  }, [connectionId, sources]);
  const menuSources = known.length ? known : sources;
  const communityName = (id: string) =>
    connections.data?.connections.find((c) => c.id === id)?.name ??
    menuSources.find((s) => s.connectionId === id)?.host ??
    'Community';
  // Compatibility with day pages keeps the documented summary fallback honest.
  const people = useMemo(() => {
    const byPerson = new Map<
      string,
      {
        memberId: string;
        connectionId: string;
        name: string | null;
        daysVisited: number;
        contributions: number;
        lastDay: string;
        days: string[];
      }
    >();
    for (const page of query.data?.pages ?? []) {
      for (const person of page.people ?? [])
        byPerson.set(`${person.memberId}:${person.connectionId}`, person);
      for (const visit of page.days) {
        const key = `${visit.memberId}:${visit.connectionId}`;
        const row = byPerson.get(key);
        if (row) row.days.push(visit.day);
        else byPerson.set(key, { ...visit, lastDay: visit.day, days: [visit.day] });
      }
    }
    return [...byPerson.values()];
  }, [query.data]);
  const peopleCount = new Set(people.map((p) => p.memberId)).size;
  const count = summary.data
    ? grouped(summary.data.people)
    : query.isSuccess
      ? `${grouped(peopleCount)}${query.hasNextPage ? '+' : ''}`
      : undefined;
  const perDay = first?.perDay ?? [];
  const average =
    summary.data?.averageDay ??
    (perDay.length
      ? Math.round(perDay.reduce((sum, d) => sum + d.members, 0) / perDay.length)
      : null);
  const collectionStatus = (source: (typeof sources)[number]) =>
    !source.enabled
      ? 'paused'
      : !source.lastSuccessAt
        ? 'nothing collected yet'
        : isStale(source)
          ? 'stale'
          : 'current';
  const collectionDetail = (source: (typeof sources)[number]) =>
    `${communityName(source.connectionId)} · ${collectionStatus(source)}${source.lastSuccessAt ? ` · Last collected ${new Date(source.lastSuccessAt).toLocaleString('en-GB')}` : ''}${source.lastError ? ` · ${source.lastError}` : ''}`;
  // Keep paused sources on the line so the dashboard says whether anything is
  // collecting.
  const attention = sources.filter(
    (source) => source.lastError || collectionStatus(source) !== 'current',
  );
  const coverage = `${sources.length ? sources.map(collectionDetail).join('. ') : 'No source has reported yet.'} Missing days aren't absences.`;
  const header = query.isSuccess
    ? `${count} ${summary.data?.people === 1 || (!summary.data && peopleCount === 1 && !query.hasNextPage) ? 'person was' : 'people were'} here ${'days' in range ? `in the last ${range.days} days` : `between ${shortDay(from)} and ${shortDay(to)}`}`
    : undefined;
  useEffect(() => {
    onSummary?.(header);
  }, [header, onSummary]);
  const exportHref = presenceExportHref(filter);
  useEffect(() => {
    onExport?.(exportHref);
    return () => onExport?.(undefined);
  }, [exportHref, onExport]);
  const quietFallback =
    !query.hasNextPage && query.isSuccess
      ? new Set(people.filter((p) => p.contributions === 0).map((p) => p.memberId)).size
      : undefined;
  const stickiness = summary.data?.stickiness;
  const trend =
    stickiness != null && summary.data?.stickinessPrevious != null
      ? Math.round((stickiness - summary.data.stickinessPrevious) * 100)
      : null;
  const unavailable = query.isError ? 'Unavailable' : undefined;
  const stripDays = windowDays(from, to).slice(-30);
  // The strip of days takes 300px, so it goes before the names are cut.
  const phone = usePhone();
  const [box, width] = useWidth();
  const compact = phone || width < 600;
  const strip = !compact && width >= 900;
  const sortLabels = {
    last_seen: 'Last seen',
    days: 'Most days',
    contributions: 'Most contributions',
  };
  const off = query.isSuccess && first?.sources.length === 0;
  const controls = (
    <div className="flex min-h-[42px] shrink-0 flex-wrap items-center justify-end gap-2 py-1.5">
      <Scope
        value={includeTeam ? 'everyone' : 'community'}
        options={['community', 'everyone']}
        onChange={(value) => setTeam(value === 'everyone')}
      />
      <Menu align="right" label={connectionId ? communityName(connectionId) : 'All sources'}>
        {(close) => (
          <>
            <MenuItem
              selected={!connectionId}
              onClick={() => {
                setConnection('');
                close();
              }}
            >
              All sources
            </MenuItem>
            {menuSources.map((source) => (
              <MenuItem
                key={source.connectionId}
                selected={connectionId === source.connectionId}
                onClick={() => {
                  setConnection(source.connectionId);
                  close();
                }}
              >
                {communityName(source.connectionId)}
              </MenuItem>
            ))}
          </>
        )}
      </Menu>
      <RangeMenu range={range} from={from} to={to} onChange={setRange} />
      {!owner && (
        <Tooltip content="Admins can export names" disabledReason>
          <Control disabled>Export CSV</Control>
        </Tooltip>
      )}
    </div>
  );
  return (
    <>
      {controlsContainer ? createPortal(controls, controlsContainer) : controls}
      <div className="grow overflow-y-auto">
        <div className="daily-presence flex flex-col gap-5 px-4 py-5 md:px-6">
          {off ? (
            <div className="flex flex-col items-center gap-3 py-12 text-base text-muted">
              Presence is off.
              <Link
                to="/sources"
                className="pressable rounded-control border border-input-rule px-3 py-1.5 text-ink"
              >
                Switch on in Sources
              </Link>
            </div>
          ) : (
            <>
              <div
                className={cx(
                  'daily-presence-stats grid grid-cols-2 gap-y-3 md:grid-cols-[200px_200px_280px_1fr]',
                  summary.isPlaceholderData && 'opacity-50',
                )}
                aria-busy={summary.isFetching}
              >
                <PresenceStat
                  label={`People present (${'days' in range ? `${range.days}d` : 'range'})`}
                  value={unavailable ?? count}
                  help={coverage}
                  anchor="observed-days-only-a-missing-day-is-unknown-not-absent"
                />
                <PresenceStat
                  label="On an average day"
                  value={
                    unavailable ??
                    (average === null ? (query.isPending ? undefined : '—') : grouped(average))
                  }
                />
                <PresenceStat
                  phoneLead
                  label="Stickiness"
                  value={
                    summary.isPending
                      ? undefined
                      : stickiness == null
                        ? '—'
                        : `${Math.round(stickiness * 100)}%`
                  }
                  help={`Average day ÷ people present in ${'days' in range ? `${range.days} days` : 'this range'}. Higher means visits are becoming a habit.`}
                  extra={
                    trend !== null && trend !== 0 ? (
                      <span
                        className={cx(
                          'text-fine font-normal',
                          trend > 0 ? 'text-healthy' : 'text-muted',
                        )}
                      >
                        {trend > 0 ? '▲' : '▼'} {Math.abs(trend)} pts
                      </span>
                    ) : undefined
                  }
                />
                <PresenceStat
                  label="Visited without contributing"
                  value={
                    summary.data
                      ? grouped(summary.data.visitedWithoutContributing)
                      : quietFallback === undefined
                        ? query.isPending
                          ? undefined
                          : 'Unavailable'
                        : grouped(quietFallback)
                  }
                  help="Present at least one day with no recorded contributions in the same community and period."
                  anchor="observed-days-only-a-missing-day-is-unknown-not-absent"
                  extra={
                    count ? (
                      <span className="text-fine font-normal text-muted">of {count} present</span>
                    ) : undefined
                  }
                />
              </div>
              {((!!summary.data?.teamExcluded && !includeTeam) || attention.length > 0) && (
                <div className="flex flex-wrap gap-2 text-fine text-muted">
                  {!!summary.data?.teamExcluded && !includeTeam && (
                    <span>Excludes {summary.data.teamExcluded} team</span>
                  )}
                  {attention.map((source) => (
                    <Tooltip
                      key={source.connectionId}
                      content={collectionDetail(source)}
                      docsHref={docsUrl('activity/presence')}
                    >
                      <Link
                        to="/sources/$id"
                        params={{ id: source.connectionId }}
                        className={source.lastError && source.enabled ? 'text-danger' : 'text-ink'}
                      >
                        {communityName(source.connectionId)}
                        {source.lastError && source.enabled
                          ? ' needs attention'
                          : ` · ${collectionStatus(source)}`}
                      </Link>
                    </Tooltip>
                  ))}
                </div>
              )}
              {query.isError && (
                <ErrorLine onRetry={() => void query.refetch()}>
                  Presence is unavailable right now.
                </ErrorLine>
              )}
              <p className="text-base text-muted md:hidden">{coverage}</p>
              <PresenceChart
                from={from}
                to={to}
                today={today}
                perDay={perDay}
                loading={query.isPending}
                error={query.isError}
                onSelect={setDay}
              />
              {summary.isError && (
                <LoadError
                  what="who visits often, never posts or stopped visiting"
                  onRetry={() => void summary.refetch()}
                />
              )}
              <div className="daily-presence-cohorts grid grid-cols-1 gap-6 md:grid-cols-3 md:gap-10">
                {(['regulars', 'lurkers', 'notObservedLately'] as const).map((key) => (
                  <PresenceCohort
                    key={`${key}:${JSON.stringify(summary.data?.cohorts[key].filter)}`}
                    kind={key}
                    includeTeam={includeTeam}
                    cohort={summary.data?.cohorts[key]}
                    loading={summary.isPending}
                    stale={summary.isPlaceholderData}
                  />
                ))}
              </div>
              <section
                ref={box}
                className="flex flex-col gap-2 contain-inline-size"
                aria-label="Everyone present"
              >
                <div className="flex items-center gap-2">
                  <h2 className="text-section-m font-semibold md:text-section">Everyone present</h2>
                  <span className="font-mono text-fine text-muted">{count ?? '–'}</span>
                  <div className="grow" />
                  <Menu label={`Sorted by ${sortLabels[sort].toLowerCase()}`}>
                    {(close) => (
                      <>
                        {(Object.keys(sortLabels) as PresenceSort[]).map((value) => (
                          <MenuItem
                            key={value}
                            selected={sort === value}
                            onClick={() => {
                              setSort(value);
                              close();
                            }}
                          >
                            {sortLabels[value]}
                          </MenuItem>
                        ))}
                      </>
                    )}
                  </Menu>
                </div>
                <Table
                  label="People seen"
                  framed
                  className={phoneGutter}
                  aria-busy={query.isPending}
                >
                  <TableHead>
                    <Th>Person</Th>
                    {!compact && <Th width="w-20">Source</Th>}
                    {strip && <Th width="w-[316px]">Last {stripDays.length} days</Th>}
                    <Th align="right" width={phone ? 'w-12' : 'w-16'}>
                      Days
                    </Th>
                    {!compact && (
                      <Th align="right" width="w-32">
                        Contributions
                      </Th>
                    )}
                    <Th align="right" width={phone ? 'w-21' : 'w-28'}>
                      Last seen
                    </Th>
                  </TableHead>
                  <TableBody>
                    {query.isPending &&
                      SKELETON_ROWS.map((key) => (
                        <TableRow key={key} density="compact">
                          <Td colSpan={strip ? 6 : compact ? 3 : 5}>
                            <Skeleton className="h-3.5 w-64" />
                          </Td>
                        </TableRow>
                      ))}
                    {people.map((person) => (
                      <TableRow
                        key={`${person.memberId}:${person.connectionId}`}
                        density={compact ? 'row' : 'compact'}
                      >
                        <Td kind="anchor">
                          <Link
                            to="/members/$id"
                            params={{ id: person.memberId }}
                            className="inline-flex max-w-full items-center gap-2.5 text-row font-medium hover:underline"
                          >
                            <Avatar name={person.name ?? undefined} size={24} />
                            <span className="truncate" title={person.name ?? 'Member'}>
                              {person.name ?? 'Member'}
                            </span>
                          </Link>
                          {compact && (
                            <span
                              className="block truncate text-fine font-normal text-muted"
                              title={communityName(person.connectionId)}
                            >
                              {communityName(person.connectionId)}
                            </span>
                          )}
                        </Td>
                        {!compact && (
                          <Td>
                            <span
                              role="img"
                              aria-label={communityName(person.connectionId)}
                              title={communityName(person.connectionId)}
                              className="inline-flex size-5 items-center justify-center rounded-chip bg-wash text-fine text-muted"
                            >
                              {sourceGlyph(
                                connections.data?.connections.find(
                                  (c) => c.id === person.connectionId,
                                )?.kind,
                              )}
                            </span>
                          </Td>
                        )}
                        {strip && (
                          <Td>
                            <span
                              role="img"
                              aria-label={`Observed days: ${person.days.join(', ')}`}
                              className="flex gap-1"
                            >
                              {stripDays.map((date) => (
                                <span
                                  key={date}
                                  title={`${shortDay(date)} · ${person.days.includes(date) ? 'observed' : 'no reading'}`}
                                  className={cx(
                                    'h-3.5 w-1.5 rounded-xs',
                                    person.days.includes(date) ? 'bg-accent' : 'bg-wash',
                                  )}
                                />
                              ))}
                            </span>
                          </Td>
                        )}
                        <Td align="right" className="tabular-nums">
                          {person.daysVisited}
                        </Td>
                        {!compact && (
                          <Td align="right" kind="meta" wrap>
                            {grouped(person.contributions)}
                          </Td>
                        )}
                        <Td align="right" kind="meta" wrap>
                          {sinceDay(person.lastDay, today)}
                        </Td>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                {query.isSuccess && !people.length && (
                  <p className="py-4 text-base text-muted">No visits match these filters.</p>
                )}
                {query.hasNextPage && (
                  <div className="flex items-center gap-3">
                    <Control
                      disabled={query.isFetchingNextPage}
                      onClick={() => void query.fetchNextPage()}
                    >
                      Show more
                    </Control>
                    <span className="text-fine text-muted">{people.length} loaded</span>
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </div>
      {day && (
        <PresenceDay
          day={day}
          filter={filter}
          communityName={communityName}
          onClose={() => setDay(undefined)}
        />
      )}
    </>
  );
}
function sourceGlyph(kind: string | undefined) {
  return kind === 'slack'
    ? '#'
    : kind === 'github'
      ? '⌘'
      : kind === 'discourse'
        ? '◉'
        : kind === 'csv'
          ? '▦'
          : '○';
}
function PresenceStat({
  label,
  value,
  help,
  anchor,
  extra,
  phoneLead = false,
}: {
  phoneLead?: boolean;
  label: string;
  value: string | undefined;
  help?: string;
  anchor?: string;
  extra?: React.ReactNode;
}) {
  return (
    <div
      className={cx(
        'flex flex-col gap-0.5 md:border-l md:border-rule md:pl-6 md:first:border-0 md:first:pl-0',
        phoneLead && 'max-md:order-first max-md:col-span-full',
      )}
    >
      <span className="text-fine text-muted">
        {help ? (
          <Tooltip
            content={help}
            docsHref={
              anchor
                ? docsUrl(
                    'activity/presence',
                    'observed-days-only-a-missing-day-is-unknown-not-absent',
                  )
                : docsUrl('activity/presence')
            }
          >
            {label}
          </Tooltip>
        ) : (
          label
        )}
      </span>
      {value === undefined ? (
        <Skeleton className="my-1 h-7 w-14" />
      ) : (
        <span
          className={cx(
            'flex items-baseline gap-2 text-figure font-semibold text-ink tabular-nums',
            phoneLead && 'max-md:text-display',
          )}
        >
          {value}
          {extra}
        </span>
      )}
    </div>
  );
}
const COHORTS = {
  regulars: { label: 'Regulars', help: 'Present on 10 or more of the last 30 days.' },
  lurkers: {
    label: 'Lurkers',
    help: 'On 3+ of the last 30 days, with no contributions in 90 days.',
  },
  notObservedLately: {
    label: 'Not observed lately',
    help: 'Seen before, not observed in the last 14 days. Not the same as gone.',
  },
};
function PresenceCohort({
  kind,
  includeTeam,
  cohort,
  loading,
  stale,
}: {
  kind: keyof typeof COHORTS;
  includeTeam: boolean;
  cohort: PresenceCohortData | undefined;
  loading: boolean;
  /** These people answer the filters before the last change. */
  stale: boolean;
}) {
  const canWrite = useCanWrite();
  const { label, help } = COHORTS[kind];
  const save = useSavePresenceCohort();
  const [alternative, setAlternative] = useState(0);
  const name =
    alternative === 0 ? label : `${label} (presence${alternative === 1 ? '' : ` ${alternative}`})`;
  // A previous summary can belong to a different team scope while this one loads.
  const parsed = cohort && !stale ? safeParseSegmentFilter(cohort.filter) : undefined;
  const members = parsed?.ok
    ? { filter: encodeFilter(parsed.filter), ...(includeTeam ? { team: true as const } : {}) }
    : undefined;
  const collision = save.data?.status === 'A segment with this name exists';
  const forbidden = save.error instanceof ApiError && save.error.code === 'FORBIDDEN';
  const submit = () => {
    if (cohort && !stale)
      save.mutate(
        { name, filter: cohort.filter },
        {
          onSuccess: (result) => {
            if (result.status === 'A segment with this name exists') setAlternative((n) => n + 1);
          },
        },
      );
  };
  return (
    <section
      aria-label={label}
      data-cohort={kind}
      className={cx(
        kind === 'lurkers' && 'max-md:rounded-sheet max-md:bg-panel max-md:p-4',
        kind === 'notObservedLately' && 'max-md:order-first',
      )}
    >
      <div className="daily-cohort-heading flex min-h-8 flex-wrap items-baseline gap-2 border-b border-rule pb-2.5">
        <h2 className="text-section-m font-semibold md:text-section">
          <Tooltip content={help} docsHref={docsUrl('activity/presence')}>
            <span>
              {' '}
              <span className={kind === 'lurkers' ? 'hidden md:inline' : undefined}>{label}</span>
              {kind === 'lurkers' && <span className="md:hidden">Visit, never post</span>}
            </span>
          </Tooltip>
        </h2>
        {cohort && <span className="font-mono text-fine text-muted">{cohort.count}</span>}
        <div className="grow" />
        {save.data ? (
          <Link
            to="/segments"
            search={{ open: save.data.id }}
            className="text-fine font-semibold text-accent-text"
          >
            {save.data.status} · Open
          </Link>
        ) : null}
        {canWrite && (!save.data || collision) && (
          <Tooltip
            docsHref={docsUrl('segments')}
            content={forbidden ? 'Needs write access' : 'Save these people as a live segment.'}
            disabledReason={forbidden}
          >
            <button
              type="button"
              disabled={!cohort || stale || save.isPending || forbidden}
              onClick={submit}
              className={cx(
                'daily-cohort-save text-fine font-semibold text-accent-text disabled:text-muted',
                kind === 'lurkers' &&
                  'pressable md:transition-none md:active:scale-100 max-md:order-last max-md:h-search-m max-md:rounded-control max-md:bg-accent max-md:px-4 max-md:text-on-accent max-md:disabled:bg-wash',
              )}
            >
              {save.isPending ? 'Saving…' : alternative ? `Save as “${name}”` : 'Save as segment'}
            </button>
          </Tooltip>
        )}
      </div>
      <p className="daily-cohort-description py-2 text-base text-muted md:hidden">{help}</p>
      {loading &&
        SKELETON_ROWS.slice(0, 5).map((key) => (
          <div key={key} className="flex h-8 items-center border-b border-rule/60">
            <Skeleton className="h-3.5 w-40" />
          </div>
        ))}
      {save.isError && !forbidden && (
        <ErrorLine onRetry={submit} className="py-2">
          {save.error.message}
        </ErrorLine>
      )}
      {cohort?.count === 0 && <p className="py-3 text-fine text-muted">Nobody yet</p>}
      {cohort?.sample.map((person) => (
        <div
          key={person.memberId}
          className="flex min-h-15 items-center gap-2 border-b border-rule/60 md:h-8 md:min-h-0"
        >
          <Avatar name={person.name ?? undefined} size={20} className="max-md:!size-9" />
          <Link
            to="/members/$id"
            params={{ id: person.memberId }}
            className="min-w-0 grow truncate text-base hover:underline"
          >
            {person.name ?? 'Member'}
            <span className="block truncate text-fine text-muted md:hidden">
              {person.visitedDays30d} days observed in 30 days
              {person.lastVisited ? ` · last ${shortDay(person.lastVisited)}` : ''}
            </span>
          </Link>
          {kind === 'notObservedLately' && person.lastVisited && (
            <span className="hidden text-fine text-muted md:inline">
              last {shortDay(person.lastVisited)}
            </span>
          )}
          {kind === 'notObservedLately' && (
            <Link
              to="/members/$id"
              params={{ id: person.memberId }}
              title="Open their profile to check in"
              className="pressable flex h-9 shrink-0 items-center rounded-control border border-input-rule px-3 text-base md:hidden"
            >
              Check in
            </Link>
          )}
          <span className="hidden w-11 text-right font-mono text-fine md:inline">
            {person.visitedDays30d} d
          </span>
        </div>
      ))}
      {members && kind === 'lurkers' && (
        <Link
          to="/members"
          search={members}
          className="pressable mt-2 inline-flex h-search-m items-center rounded-control border border-input-rule px-4 text-base md:hidden"
        >
          See who
        </Link>
      )}
      {members && cohort && cohort.count > cohort.sample.length && (
        <Link
          to="/members"
          search={members}
          className={cx(
            'inline-block py-1 text-fine text-muted hover:text-ink',
            kind === 'lurkers' && 'max-md:hidden',
          )}
        >
          + {cohort.count - cohort.sample.length} more
        </Link>
      )}
    </section>
  );
}
function PresenceDay({
  day,
  filter,
  communityName,
  onClose,
}: {
  day: string;
  filter: PresenceFilter;
  communityName: (id: string) => string;
  onClose: () => void;
}) {
  const query = usePresencePeople({ ...filter, from: day, to: day }, 'last_seen', 'day');
  const rows = query.data?.pages.flatMap((p) => p.days) ?? [];
  return (
    <Overlay title={`People present · ${shortDay(day)}`} onClose={onClose}>
      {query.isPending && SKELETON_ROWS.map((key) => <Skeleton key={key} className="h-3.5 w-64" />)}
      {query.isError && (
        <ErrorLine onRetry={() => void query.refetch()}>
          Presence is unavailable right now.
        </ErrorLine>
      )}
      {query.isSuccess && !rows.length && <p>Nobody observed on {shortDay(day)}.</p>}
      {rows.map((row) => (
        <div
          key={`${row.memberId}:${row.connectionId}`}
          className="flex items-center justify-between border-b border-rule py-2"
        >
          <Link
            to="/members/$id"
            params={{ id: row.memberId }}
            className="text-row font-medium hover:underline"
          >
            {row.name ?? 'Member'}
          </Link>
          <span className="text-fine text-muted">
            {communityName(row.connectionId)} · {row.contributions} contributions
          </span>
        </div>
      ))}
      {query.hasNextPage && (
        <Control onClick={() => void query.fetchNextPage()} disabled={query.isFetchingNextPage}>
          Show more
        </Control>
      )}
      <Control onClick={onClose}>Close</Control>
    </Overlay>
  );
}

function Stat({ label, value }: { label: string; value: string | undefined }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-fine text-muted">{label}</span>
      {value === undefined ? (
        <Skeleton className="my-1 h-[26px] w-14" />
      ) : (
        <span className="text-[28px] leading-[34px] font-semibold tracking-[-0.02em] text-ink tabular-nums">
          {value}
        </span>
      )}
    </div>
  );
}

/**
 * One line per collecting source: a dot, where it is, and when it last
 * reported. Any error is shown in full.
 */
function SourceStatus({ source, label }: { source: Answer['sources'][number]; label: string }) {
  const stale = isStale(source);
  const healthy = source.enabled && source.lastSuccessAt !== null && !stale && !source.lastError;
  const verb =
    source.mode === 'discourse' || source.mode === 'circle'
      ? 'snapshot'
      : source.mode === 'posthog'
        ? 'synced'
        : 'pushed';
  const when = !source.enabled
    ? 'paused'
    : source.lastSuccessAt === null
      ? 'nothing collected yet'
      : `${verb} at ${collectedAt(source.lastSuccessAt)}${stale ? ' · stale' : ''}`;
  return (
    <li className="flex items-center gap-2 text-fine text-muted">
      <StatusDot tone={healthy ? 'healthy' : 'quiet'} />
      <span>
        {label} · {when}
      </span>
      {source.lastError && (
        <>
          <span aria-hidden="true">·</span>
          <span role="status" className="text-ink">
            {source.lastError}
          </span>
        </>
      )}
    </li>
  );
}

function MinDaysMenu({ value, onChange }: { value: number; onChange: (days: number) => void }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const days = Number(draft);
  const valid = Number.isInteger(days) && days >= 1 && days <= 366;
  return (
    <Menu align="left" label={<span>Here {value}+ days</span>}>
      {(close) => (
        <>
          {MIN_DAYS.map((n) => (
            <MenuItem
              key={n}
              selected={value === n}
              onClick={() => {
                setDraft(String(n));
                onChange(n);
                close();
              }}
            >
              Here {n}+ days
            </MenuItem>
          ))}
          <form
            className="mt-1 flex flex-col gap-2 border-t border-rule px-3 pt-2.5 pb-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!valid) return;
              onChange(days);
              close();
            }}
          >
            <Field label="Minimum days present">
              <TextInput
                type="number"
                min={1}
                max={366}
                step={1}
                required
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
              />
            </Field>
            <Control type="submit" disabled={!valid} className="self-start">
              Apply
            </Control>
          </form>
        </>
      )}
    </Menu>
  );
}

/**
 * The date chip: three windows, or a custom one. The custom dates sit inside
 * the menu rather than in the bar, and are applied together so a half-typed
 * range is never a request.
 */
function RangeMenu({
  range,
  from,
  to,
  onChange,
}: {
  range: Range;
  from: string;
  to: string;
  onChange: (range: Range) => void;
}) {
  const [draft, setDraft] = useState({ from, to });
  useEffect(() => setDraft({ from, to }), [from, to]);
  const span = (dayMs(draft.to) - dayMs(draft.from)) / DAY_MS;
  const valid = draft.from !== '' && draft.to !== '' && span >= 0 && span <= 365;
  const label =
    'days' in range ? `Last ${range.days} days` : `${shortDay(range.from)} – ${shortDay(range.to)}`;
  return (
    <Menu align="left" label={<span>{label}</span>}>
      {(close) => (
        <>
          {PRESETS.map((days) => (
            <MenuItem
              key={days}
              selected={'days' in range && range.days === days}
              onClick={() => {
                onChange({ days });
                close();
              }}
            >
              Last {days} days
            </MenuItem>
          ))}
          <form
            className="mt-1 flex flex-col gap-2 border-t border-rule px-3 pt-2.5 pb-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!valid) return;
              onChange({ from: draft.from, to: draft.to });
              close();
            }}
          >
            <span className="text-fine text-muted">Custom range</span>
            <span className="flex items-center gap-2">
              <TextInput
                aria-label="Presence from"
                type="date"
                value={draft.from}
                max={draft.to}
                onChange={(e) => setDraft((d) => ({ ...d, from: e.target.value }))}
              />
              <span className="text-muted">–</span>
              <TextInput
                aria-label="Presence to"
                type="date"
                value={draft.to}
                min={draft.from}
                onChange={(e) => setDraft((d) => ({ ...d, to: e.target.value }))}
              />
            </span>
            {!valid && draft.from !== '' && draft.to !== '' && (
              <span className="text-fine text-ink">Pick up to 366 days, oldest first.</span>
            )}
            <Control type="submit" disabled={!valid} className="self-start">
              Apply
            </Control>
          </form>
        </>
      )}
    </Menu>
  );
}

/**
 * People present on each UTC day of the window, one column a day.
 *
 * Every calendar day gets its column, and a day absent from `perDay` is drawn
 * as a stub on the baseline: absent means nobody reported, which is not the
 * same as nobody came (ADR 0030), so a fortnight of silence stays a fortnight
 * wide instead of closing up. Today is the darker bar, because it is still
 * being counted.
 */
export function PresenceChart({
  from,
  to,
  today,
  perDay,
  loading,
  error = false,
  onSelect,
}: {
  from: string;
  to: string;
  today: string;
  perDay: readonly { day: string; members: number }[];
  loading: boolean;
  error?: boolean;
  onSelect?: (day: string) => void;
}) {
  const [active, setActive] = useState<string>();
  const action = useRef<HTMLButtonElement>(null);
  const [pinned, setPinned] = useState<string>();
  useEffect(() => {
    if (pinned) action.current?.focus();
  }, [pinned]);
  const days = windowDays(from, to);
  const counts = new Map(perDay.map((d) => [d.day, d.members]));
  const peak = Math.max(1, ...perDay.map((d) => d.members));
  const n = days.length;
  const step = n <= 10 ? 1 : n <= 31 ? 7 : n <= 120 ? 14 : 30;
  const ticks = days
    .map((day, index) => ({ day, index }))
    .filter(({ index }) => index === n - 1 || (index % step === 0 && n - 1 - index >= step / 2));
  const busiest = perDay.reduce<{ day: string; members: number } | undefined>(
    (best, d) => (best === undefined || d.members > best.members ? d : best),
    undefined,
  );
  return (
    <section
      aria-label="People present each day"
      aria-busy={loading}
      className="relative flex flex-col gap-2"
    >
      {loading ? (
        <div className="flex h-35 items-end gap-3 border-b border-rule" aria-hidden="true">
          {GHOST_BARS.map(([key, height]) => (
            <Skeleton
              key={key}
              className="grow basis-0 rounded-b-none!"
              style={{ height: `${height}%` }}
            />
          ))}
        </div>
      ) : error ? (
        <div className="flex h-35 items-center justify-center border-b border-rule text-base text-muted">
          Presence chart unavailable
        </div>
      ) : perDay.length === 0 && !onSelect ? (
        <div className="flex h-35 items-center justify-center border-b border-rule text-base text-muted">
          No visits observed in this range
        </div>
      ) : (
        // biome-ignore lint/a11y/useAriaPropsSupportedByRole: Both dynamic roles support the accessible chart label; the interactive chart is a group, the static member chart an image.
        <div
          role={onSelect ? 'group' : 'img'}
          aria-label={`People present each day, ${shortDay(from)} to ${shortDay(to)}${
            busiest ? `; most was ${busiest.members} on ${shortDay(busiest.day)}` : ''
          }`}
          className={cx(
            onSelect
              ? 'flex h-30 items-end border-b border-rule'
              : 'flex h-35 items-end border-b border-rule',
            n <= 31 ? 'gap-3' : n <= 92 ? 'gap-1' : 'gap-px',
          )}
        >
          {days.map((day) => {
            const members = counts.get(day);
            return members === undefined ? (
              <span
                key={day}
                title={`${shortDay(day)} · no reading`}
                className="h-[3px] grow basis-0 bg-rule"
              />
            ) : onSelect ? (
              <button
                key={day}
                type="button"
                aria-label={`${shortDay(day)} · ${members} ${members === 1 ? 'person' : 'people'}`}
                data-current={day === today || active === day}
                className={cx(
                  'grow basis-0 rounded-t-xs',
                  active === day ? 'bg-accent-text' : 'bg-accent',
                )}
                style={{ height: `${Math.max(2, (members / peak) * 100)}%` }}
                onMouseEnter={() => {
                  if (!pinned) setActive(day);
                }}
                onFocus={() => {
                  setPinned(undefined);
                  setActive(day);
                }}
                onClick={() => {
                  setActive(day);
                  setPinned(day);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    setActive(undefined);
                    setPinned(undefined);
                  }
                }}
              />
            ) : (
              <span
                key={day}
                title={`${shortDay(day)} · ${members} ${members === 1 ? 'person' : 'people'}`}
                className={cx(
                  'grow basis-0 rounded-t-xs',
                  day === today ? 'bg-accent-text' : 'bg-accent',
                )}
                style={{ height: `${Math.max(2, (members / peak) * 100)}%` }}
              />
            );
          })}
        </div>
      )}
      {onSelect && !loading && !error && perDay.length === 0 && (
        <span className="absolute inset-x-0 top-12 text-center text-fine text-muted">
          No visits observed in this window
        </span>
      )}
      {onSelect && active && (
        <fieldset
          className="absolute right-2 top-0 z-10 flex items-center gap-2 rounded-panel border border-rule bg-ground px-2.5 py-1.5 text-fine shadow-float"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              setActive(undefined);
              setPinned(undefined);
            }
          }}
        >
          <span className="font-semibold">{shortDay(active)}</span>
          <span className="font-mono">{counts.get(active)} people</span>
          <button
            ref={action}
            type="button"
            className="text-accent-text"
            onClick={() => onSelect(active)}
          >
            see who →
          </button>
        </fieldset>
      )}
      <div className="relative h-4 text-fine text-muted" aria-hidden="true">
        {ticks.map(({ day, index }) => (
          <span
            key={day}
            className={cx(
              'absolute top-0 whitespace-nowrap',
              index === 0 ? 'left-0' : index === n - 1 ? 'right-0' : '-translate-x-1/2',
            )}
            style={
              index === 0 || index === n - 1 ? undefined : { left: `${((index + 0.5) / n) * 100}%` }
            }
          >
            {day === today ? 'Today' : shortDay(day)}
          </span>
        ))}
      </div>
    </section>
  );
}
/**
 * Every configured source, in one call, shared by every row on the Sources
 * page.
 *
 * `/v1/presence` returns the whole `sources` list when no connection is named.
 * A shared query key lets React Query de-duplicate the rows onto one request
 * instead of a presence scan per row. `configurePresence` invalidates
 * `['presence']` wholesale.
 */
function usePresenceSources() {
  return useQuery({
    queryKey: ['presence', 'sources'],
    queryFn: async () => unwrap(await api.GET('/v1/presence', { params: { query: { limit: 1 } } })),
  });
}

export function SourcePresence({ connection }: { connection: Connection }) {
  const client = useQueryClient();
  const existing = usePresenceSources();
  const source = existing.data?.sources.find((s) => s.connectionId === connection.id);
  const [hostOverride, setHost] = useState<string>();
  const [enabledOverride, setEnabled] = useState<boolean>();
  const host = hostOverride ?? source?.host ?? '';
  const enabled = enabledOverride ?? source?.enabled ?? false;
  const save = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST('/v1/presence/sources', {
          body: { connectionId: connection.id, enabled, ...(host ? { host } : {}) },
        }),
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: ['presence'] }),
  });
  return (
    /*
     * The switch shows whether collection is on without opening a disclosure.
     * It fits beside the source's other settings with one line of explanation.
     */
    <section className="w-full pl-5 text-base">
      <h3 className="font-semibold text-ink">Community presence</h3>
      <p className="text-fine text-muted">
        {connection.kind === 'discourse'
          ? 'Collect last-seen snapshots hourly after the account import.'
          : connection.kind === 'circle'
            ? 'Collect last-seen snapshots during each Circle import. Enable daily reconciliation for automatic collection. Missing days remain unknown.'
            : connection.connector === 'piece:posthog'
              ? 'Convert identified pageviews on one exact hostname into daily presence. Import known PostHog persons first.'
              : 'Record presence from pushes to this source.'}
      </p>
      <form
        className="flex flex-wrap items-center gap-3 py-2"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        {connection.connector === 'piece:posthog' && (
          <Field label="Community hostname">
            <TextInput
              required
              placeholder="forum.example.com"
              value={host}
              onChange={(e) => setHost(e.target.value)}
            />
          </Field>
        )}
        <Checkbox
          label="Collect presence"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
        />
        <Control type="submit" disabled={save.isPending || existing.isPending || existing.isError}>
          Save presence settings
        </Control>
      </form>
      {existing.error && (
        <ErrorLine>Could not load presence settings: {existing.error.message}</ErrorLine>
      )}
      <ErrorLine>{save.error?.message}</ErrorLine>
      {save.isSuccess && (
        <p role="status">
          {save.data.enabled ? 'Presence enabled.' : 'Presence paused; recorded history remains.'}
        </p>
      )}
    </section>
  );
}
