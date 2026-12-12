/** Pulse: an analytical overview over one adaptive, tenant-scoped snapshot. */
import { Link } from '@tanstack/react-router';
import { lazy, Suspense, useState } from 'react';
import type { Stats } from '../api/client.js';
import { useConnections, usePulse } from '../api/queries.js';
import { externalIdFromLabel, sourceName } from '../lib/language.js';
import { connectionActivitySource, windowLabel } from '../lib/pulse.js';
import { ago } from '../lib/since.js';
import { isShownSource } from '../lib/source-health.js';
import { Avatar, Control, cx } from '../ui/primitives.js';
import { grouped, Page } from '../ui/Shell.js';
import { eventVerb } from './Activity.js';

const ActivityMap = lazy(async () => ({
  default: (await import('../ui/ActivityMap.js')).ActivityMap,
}));

export function CommunityPulse() {
  const [source, setSource] = useState<string>();
  const [frozen, setFrozen] = useState<Stats>();
  const paused = frozen !== undefined;
  const query = usePulse(source, paused);
  const connections = useConnections();
  const data = frozen ?? query.data;
  const pulse = data?.pulse;
  /*
   * The snapshot on screen is the previous source's while the new one loads
   * (`keepPreviousData`). Saying so is the whole point: numbers that stay put
   * and go grey read as a filter being applied, numbers that blank read as a
   * broken dashboard, and numbers that stay put silently are a lie.
   */
  const stale = !paused && query.isPlaceholderData;
  const bins = (pulse?.histogram ?? Array<number>(30).fill(0)).map((count, interval) => ({
    count,
    key: `interval-${interval}`,
  }));
  /* `since`, not `window`: a `const window` shadows the global for the whole component. */
  const since = pulse ? windowLabel(pulse.windowMinutes) : undefined;
  // The connections Sources shows: a provenance row (`manual`, `api:<client>`)
  // is not a source, and would add a line that never has an event.
  // `identities.bySource` leaves the same rows out server-side, counting them
  // under `identities.provenance` instead.
  const sourceConnections = (connections.data?.connections ?? []).filter(isShownSource);
  const sourceKinds = [
    ...new Set([
      ...Object.keys(data?.identities.bySource ?? {}),
      ...sourceConnections.map((c) => connectionActivitySource(c.kind)),
      ...(pulse?.sources.map((s) => s.source) ?? []),
      ...(source ? [source] : []),
    ]),
  ].sort();
  const rows = sourceKinds
    .filter((kind) => source === undefined || source === kind)
    .map((kind) => {
      const recent = pulse?.sources.find((s) => s.source === kind);
      const configured = sourceConnections.filter((c) => connectionActivitySource(c.kind) === kind);
      const lastRun = configured
        .flatMap((c) => (c.lastSuccessAt ? [c.lastSuccessAt] : []))
        .sort()
        .at(-1);
      return { kind, count: recent?.events ?? 0, lastEvent: recent?.lastEventAt, lastRun };
    })
    .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));
  const change =
    pulse && pulse.previousEvents > 0
      ? Math.round(((pulse.events - pulse.previousEvents) / pulse.previousEvents) * 100)
      : undefined;

  return (
    <>
      {/* The shared shell accent keeps sidebar selection consistent across screens. */}
      <Page className="@container">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-col gap-2">
            {/* `h2`: `PageHeader` above has already spent this page's `h1` on
                "Home", and two of them make heading navigation a coin toss. */}
            <h2 className="text-section font-semibold">Your community, right now</h2>
            <p className="text-base text-muted">
              {since
                ? `Community activity in the last ${since}`
                : 'Finding your community’s activity window…'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {/* Not a live region: this line changes every fifteen seconds, and
                a screen reader that reads "Updated 12 seconds ago" over
                whatever is being read is a reason to leave the page. Failures
                announce themselves through the alert below. */}
            <span className="text-fine text-muted">
              {paused
                ? 'Paused'
                : query.isError
                  ? 'Updates unavailable'
                  : stale
                    ? 'Updating…'
                    : pulse
                      ? `Updated ${ago(pulse.asOf)}`
                      : 'Loading…'}
            </span>
            <select
              aria-label="Activity source"
              value={source ?? ''}
              onChange={(e) => {
                setFrozen(undefined);
                setSource(e.target.value || undefined);
              }}
              className="rounded-control border border-rule bg-ground px-3 py-2 text-base text-ink"
            >
              <option value="">All sources</option>
              {sourceKinds.map((kind) => (
                <option key={kind} value={kind}>
                  {sourceName(kind)}
                </option>
              ))}
            </select>
          </div>
        </div>
        {query.isError && (
          <div role="alert" className="flex items-center gap-3 text-base text-ink">
            <span>
              {pulse ? 'Showing the last successful snapshot. ' : ''}
              {query.error.message}
            </span>
            <Control onClick={() => void query.refetch()}>Retry</Control>
          </div>
        )}
        <section
          aria-label="Community figures"
          className={cx(
            'grid grid-cols-2 gap-5 py-1 xl:grid-cols-[1fr_1fr_1fr_1.45fr] xl:gap-7',
            stale && 'opacity-55',
          )}
          aria-busy={query.isPending || stale}
        >
          <Figure label="Active members" value={pulse?.activeMembers} />
          {/*
           * The note compares the numbers with the previous window. With no
           * previous window, omit the note rather than saying there is none.
           */}
          <Figure
            label="Events"
            value={pulse?.events}
            {...(change === undefined
              ? {}
              : { note: `${change > 0 ? '+' : ''}${change}% vs previous ${since}` })}
          />
          <Figure label="Countries" value={pulse?.countries} />
          <div className="flex min-w-0 flex-col gap-2">
            <h3 className="text-base text-muted">Activity over time</h3>
            <div
              className="flex h-12 items-end gap-1"
              role="img"
              aria-label={
                pulse
                  ? `${pulse.events} events across 30 equal intervals in the last ${since}`
                  : 'Loading activity histogram'
              }
            >
              {bins.map(({ count, key }) => (
                <span
                  key={key}
                  className="min-w-0 flex-1 bg-accent/40 last:bg-accent"
                  style={{
                    height:
                      count === 0
                        ? 0
                        : `${Math.max(3, (count / Math.max(1, ...(pulse?.histogram ?? []))) * 48)}px`,
                  }}
                  title={`${count} events`}
                />
              ))}
            </div>
            <div className="flex justify-between text-cap text-muted">
              <span>{since ? `${since} ago` : '—'}</span>
              <span>{paused ? 'Snapshot' : 'Now'}</span>
            </div>
          </div>
        </section>
        <div
          className={cx(
            'grid min-w-0 items-start gap-6 @[820px]:grid-cols-[minmax(0,1.78fr)_minmax(280px,1fr)]',
            stale && 'opacity-55',
          )}
          aria-busy={stale}
        >
          <div className="flex min-w-0 flex-col gap-5">
            <section
              className="flex flex-col gap-3 rounded-panel border border-rule p-4"
              aria-label="Member activity map"
            >
              <div className="flex items-center justify-between gap-3">
                <h2 className="text-base font-semibold">Where members are active</h2>
                <span className="text-fine text-muted">Approximate areas</span>
              </div>
              <Suspense
                fallback={
                  <div className="aspect-[2.25] min-h-[180px] rounded-chip bg-panel p-4 text-base text-muted">
                    Loading map…
                  </div>
                }
              >
                <ActivityMap locations={pulse?.locations ?? []} />
              </Suspense>
              {pulse && pulse.locations.length === 0 && (
                <p className="text-base text-muted">
                  {pulse.activeMembers === 0
                    ? `No community activity in the last ${since}.`
                    : 'Recent members have no recognised city or country yet.'}
                </p>
              )}
            </section>
            <section aria-label="Sources" className="@container/sources flex min-w-0 flex-col">
              <div className="flex items-center justify-between gap-3 pb-2">
                <h2 className="text-section font-semibold">Sources</h2>
                <Link to="/sources" className="text-fine text-accent-text hover:underline">
                  Manage sources →
                </Link>
              </div>
              <p className="pb-2 text-fine text-muted">
                Events in the same {since ?? 'activity window'}
              </p>
              {rows.map((row) => (
                <div
                  key={row.kind}
                  className="grid grid-cols-[minmax(0,1fr)_minmax(16px,1fr)_minmax(32px,auto)_38px] items-center gap-3 border-b border-rule py-2 text-base @[400px]/sources:grid-cols-[minmax(72px,1fr)_minmax(16px,1fr)_48px_38px_96px]"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setFrozen(undefined);
                      setSource(row.kind);
                    }}
                    className="truncate text-left font-medium hover:text-accent-text"
                    title={`Show ${sourceName(row.kind)} activity`}
                  >
                    {sourceName(row.kind)}
                  </button>
                  <span aria-hidden="true" className="flex">
                    <span
                      className="h-1 bg-accent"
                      style={{ width: `${pulse?.events ? (row.count / pulse.events) * 100 : 0}%` }}
                    />
                  </span>
                  <span className="text-right font-mono text-fine">
                    {pulse ? grouped(row.count) : '—'}
                  </span>
                  <span className="text-right text-fine text-muted">
                    {pulse?.events ? Math.round((row.count / pulse.events) * 100) : 0}%
                  </span>
                  <span
                    className="hidden text-right text-cap text-muted @[400px]/sources:block"
                    title={
                      row.lastEvent
                        ? `Latest event: ${row.lastEvent}`
                        : row.lastRun
                          ? `Last source sync: ${row.lastRun}`
                          : 'No event in this window'
                    }
                  >
                    {row.lastEvent
                      ? ago(row.lastEvent)
                      : row.lastRun
                        ? `Synced ${ago(row.lastRun)}`
                        : 'No recent events'}
                  </span>
                </div>
              ))}
              {data && rows.length === 0 && (
                <p className="py-3 text-base text-muted">
                  No source accounts yet.{' '}
                  <Link to="/sources" className="text-accent-text hover:underline">
                    Connect a source
                  </Link>{' '}
                  to see activity here.
                </p>
              )}
              {connections.isError && (
                <p className="pt-2 text-fine text-muted">Source sync times are unavailable.</p>
              )}
            </section>
          </div>
          <section
            aria-label="Recent activity"
            className="min-w-0 overflow-hidden rounded-panel border border-rule"
          >
            <div className="flex h-[52px] items-center justify-between px-[18px]">
              <h2 className="flex items-center gap-2 text-base font-semibold">
                Recent activity
                <span
                  className={`size-1.5 rounded-full ${paused || query.isError ? 'bg-muted' : 'bg-healthy'}`}
                  aria-hidden="true"
                />
              </h2>
              <button
                type="button"
                disabled={!data}
                onClick={() => setFrozen(paused ? undefined : data)}
                className="text-fine text-muted hover:text-ink disabled:opacity-50"
              >
                {paused ? 'Resume updates' : 'Pause updates'}
              </button>
            </div>
            {pulse?.recentEvents.map((event) => {
              const name =
                event.actorName ??
                externalIdFromLabel(event.source, event.actor) ??
                event.actor ??
                'Unknown member';
              return (
                <article
                  key={event.id}
                  className="flex gap-3 border-t border-rule px-[18px] py-[15px]"
                >
                  <Avatar name={name} size={30} />
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex items-start justify-between gap-2">
                      <Link
                        to="/members/$id"
                        params={{ id: event.memberId }}
                        className="min-w-0 truncate text-base font-semibold hover:underline"
                      >
                        {name}
                      </Link>
                      <time dateTime={event.occurredAt} className="shrink-0 text-cap text-muted">
                        {ago(event.occurredAt)}
                      </time>
                    </div>
                    <span className="text-base">{eventVerb(event.type)}</span>
                    <span className="truncate text-cap text-muted" title={event.ref}>
                      {sourceName(event.source)}
                      {event.ref ? ` · ${event.ref}` : ''}
                    </span>
                  </div>
                </article>
              );
            })}
            {!pulse && (
              <p className="border-t border-rule px-[18px] py-6 text-base text-muted">
                {query.isError ? 'Activity could not be loaded.' : 'Loading recent activity…'}
              </p>
            )}
            {pulse?.recentEvents.length === 0 && (
              <p className="border-t border-rule px-[18px] py-6 text-base text-muted">
                No events in this window. New activity will appear here as sources sync.
              </p>
            )}
            <Link
              to="/activity"
              search={{ view: 'all', ...(source ? { source } : {}) }}
              className="flex justify-between border-t border-rule px-[18px] py-3.5 text-fine text-accent-text hover:underline"
            >
              <span>View all activity</span>
              <span aria-hidden="true">→</span>
            </Link>
            {/*
             * Show a notice only when paused: the reader needs to know this is
             * a snapshot, not how often the page polls.
             */}
            {paused && (
              <p className="border-t border-rule px-[18px] py-3 text-cap text-muted">
                Snapshot paused.
              </p>
            )}
          </section>
        </div>
      </Page>
    </>
  );
}

/**
 * A figure, and a note only when there is one. Omit the note's slot when absent
 * so an empty line does not push the tiles out of alignment.
 */
function Figure({
  label,
  value,
  note,
}: {
  label: string;
  value: number | undefined;
  note?: string;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1 border-r border-rule pr-4">
      <h3 className="text-base text-muted">{label}</h3>
      <span className="text-[42px] leading-[48px] font-semibold tracking-[-0.04em]">
        {value === undefined ? '—' : grouped(value)}
      </span>
      {note !== undefined && <p className="text-fine text-muted">{note}</p>}
    </div>
  );
}
