/** Pulse: an analytical overview over one adaptive, tenant-scoped snapshot. */
import { Link } from '@tanstack/react-router';
import { lazy, Suspense, useState } from 'react';
import type { Stats } from '../api/client.js';
import { useConnections, usePulse } from '../api/queries.js';
import { externalIdFromLabel, sourceName } from '../lib/language.js';
import { connectionActivitySource, windowLabel } from '../lib/pulse.js';
import { ago } from '../lib/since.js';
import { isShownSource } from '../lib/source-health.js';
import { Card } from '../ui/Card.js';
import { Fact, FactStrip } from '../ui/Facts.js';
import { Select } from '../ui/Field.js';
import { LoadError } from '../ui/LoadError.js';
import { Avatar, Control, cx, textLink } from '../ui/primitives.js';
import { SectionHeading } from '../ui/SectionHeading.js';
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
          <SectionHeading
            title="Your community, right now"
            description={
              since
                ? change === undefined
                  ? `Community activity in the last ${since}`
                  : `Activity in the last ${since}, against the ${since} before`
                : 'Finding your community’s activity window…'
            }
          />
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
            <Select
              label="Activity source"
              className="w-[160px]"
              value={source ?? ''}
              onChange={(e) => {
                setFrozen(undefined);
                setSource(e.target.value || undefined);
              }}
            >
              <option value="">All sources</option>
              {sourceKinds.map((kind) => (
                <option key={kind} value={kind}>
                  {sourceName(kind)}
                </option>
              ))}
            </Select>
          </div>
        </div>
        {query.isError && (
          <LoadError
            what={pulse ? 'the latest activity' : 'community activity'}
            reason={`${pulse ? 'Showing the last successful snapshot. ' : ''}${query.error.message}`}
            onRetry={() => void query.refetch()}
          />
        )}
        <section
          aria-label="Community figures"
          className={cx(
            'grid grid-cols-1 items-start gap-5 @[820px]:grid-cols-[minmax(0,1.78fr)_minmax(280px,1fr)] @[820px]:gap-6',
            stale && 'opacity-55',
          )}
          aria-busy={query.isPending || stale}
        >
          <FactStrip label="Community figures" columns={3} phoneColumns={3}>
            <Fact label="Active members" value={pulse ? grouped(pulse.activeMembers) : '—'} />
            {/*
             * The note compares the numbers with the previous window. With no
             * previous window, omit the note rather than saying there is none.
             */}
            <Fact
              label="Events"
              value={pulse ? grouped(pulse.events) : '—'}
              {...(change === undefined ? {} : { note: `${change > 0 ? '+' : ''}${change}%` })}
            />
            <Fact label="Countries" value={pulse ? grouped(pulse.countries) : '—'} />
          </FactStrip>
          <div className="flex min-w-0 flex-col gap-1.5">
            <h3 className="text-fine text-muted">Activity over time</h3>
            <div
              className="flex h-9 items-end gap-1"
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
                        : `${Math.max(3, (count / Math.max(1, ...(pulse?.histogram ?? []))) * 36)}px`,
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
            <Card
              label="Member activity map"
              heading={
                <SectionHeading
                  level="card"
                  title="Where members are active"
                  action={<span className="text-fine text-muted">Approximate areas</span>}
                />
              }
            >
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
                <p className="pt-2 text-base text-muted">
                  {pulse.activeMembers === 0
                    ? `No community activity in the last ${since}.`
                    : 'Recent members have no recognised city or country yet.'}
                </p>
              )}
            </Card>
            <section aria-label="Sources" className="@container/sources flex min-w-0 flex-col">
              <SectionHeading
                className="pb-2"
                title="Sources"
                description={`Events in the same ${since ?? 'activity window'}.`}
                action={
                  <Link to="/sources" className={textLink}>
                    Manage sources →
                  </Link>
                }
              />
              {rows.map((row) => (
                <div
                  key={row.kind}
                  className="grid grid-cols-[minmax(0,1fr)_minmax(16px,1fr)_minmax(32px,auto)_38px] items-center gap-3 border-b border-rule py-2 text-base @[400px]/sources:grid-cols-[minmax(72px,1fr)_minmax(16px,1fr)_48px_38px_112px]"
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
                  <span className="text-right tabular-nums">
                    {pulse ? grouped(row.count) : '—'}
                  </span>
                  <span className="text-right text-fine tabular-nums text-muted">
                    {pulse?.events ? Math.round((row.count / pulse.events) * 100) : 0}%
                  </span>
                  <span
                    className="hidden truncate text-right text-fine text-muted @[400px]/sources:block"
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
                  <Link to="/sources" className={textLink}>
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
            className="raised min-w-0 overflow-hidden rounded-sheet bg-raised"
          >
            <SectionHeading
              level="card"
              as="h2"
              className="py-2 pr-1.5 pl-4"
              title={
                <span className="flex items-center gap-2">
                  Recent activity
                  <span
                    className={cx(
                      'size-1.5 rounded-full',
                      paused || query.isError ? 'bg-muted' : 'bg-healthy',
                    )}
                    aria-hidden="true"
                  />
                </span>
              }
              action={
                <Control
                  variant="ghost"
                  disabled={!data}
                  onClick={() => setFrozen(paused ? undefined : data)}
                >
                  {paused ? 'Resume updates' : 'Pause updates'}
                </Control>
              }
            />
            {pulse?.recentEvents.map((event) => {
              const name =
                event.actorName ??
                externalIdFromLabel(event.source, event.actor) ??
                event.actor ??
                'Unknown member';
              return (
                <article key={event.id} className="flex gap-3 border-t border-rule px-4 py-3">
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
                      <time dateTime={event.occurredAt} className="shrink-0 text-fine text-muted">
                        {ago(event.occurredAt)}
                      </time>
                    </div>
                    <span className="text-base">{eventVerb(event.type)}</span>
                    <span className="truncate text-fine text-muted" title={event.ref}>
                      {sourceName(event.source)}
                      {event.ref ? ` · ${event.ref}` : ''}
                    </span>
                  </div>
                </article>
              );
            })}
            {!pulse && (
              <p className="border-t border-rule px-4 py-6 text-base text-muted">
                {query.isError ? 'Activity could not be loaded.' : 'Loading recent activity…'}
              </p>
            )}
            {pulse?.recentEvents.length === 0 && (
              <p className="border-t border-rule px-4 py-6 text-base text-muted">
                No events in this window. New activity will appear here as sources sync.
              </p>
            )}
            <Link
              to="/activity"
              search={{ view: 'all', ...(source ? { source } : {}) }}
              className="flex justify-between border-t border-rule px-4 py-3 text-base font-medium text-accent-text hover:underline"
            >
              <span>View all activity</span>
              <span aria-hidden="true">→</span>
            </Link>
            {/*
             * Show a notice only when paused: the reader needs to know this is
             * a snapshot, not how often the page polls.
             */}
            {paused && (
              <p className="border-t border-rule px-4 py-3 text-fine text-muted">
                Snapshot paused.
              </p>
            )}
          </section>
        </div>
      </Page>
    </>
  );
}
