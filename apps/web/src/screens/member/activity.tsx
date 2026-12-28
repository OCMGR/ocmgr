import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { type SourceKind, useActivityFeed, useStats } from '../../api/queries.js';
import { eventVerb, typeOptions, workspaceSources } from '../../lib/activity-types.js';
import { activityHref, displayUrl } from '../../lib/href.js';
import { dayMonthYear, sourceName } from '../../lib/language.js';
import { localMidnight } from '../../lib/since.js';
import { DateFilterInput } from '../../ui/Field.js';
import { ReportedTag, ViaTag } from '../../ui/LinkVia.js';
import { LoadError } from '../../ui/LoadError.js';
import { Control, cx, FilterChip, Lane, Menu, MenuItem, Panel } from '../../ui/primitives.js';
import { SourceIcon } from '../../ui/SourceIcon.js';
import { AddActivity } from './manual-activity.js';

export function ActivityTab({ memberId, erased }: { memberId: string; erased: boolean }) {
  const [source, setSource] = useState<SourceKind | undefined>();
  const [type, setType] = useState<string | undefined>();
  const [since, setSince] = useState('');
  const stats = useStats();
  const query = useActivityFeed({
    memberId,
    source,
    type,
    since: since ? localMidnight(since) : undefined,
  });
  const shown = query.data?.pages.flatMap((p) => p.events) ?? [];
  const sources = Object.keys(stats.data?.identities.bySource ?? {}) as SourceKind[];
  const types = typeOptions(source !== undefined ? [source] : workspaceSources(stats.data));
  return (
    <div className="flex flex-col gap-4 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link
          to="/members/$id"
          params={{ id: memberId }}
          search={(old) => ({ ...old, tab: 'overview' })}
          className="text-fine text-accent-text hover:underline"
        >
          Back to history
        </Link>
        {!erased && <AddActivity memberId={memberId} />}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {source === undefined ? (
          <Menu label="Source" align="left">
            {(close) => (
              <>
                <MenuItem
                  onClick={() => {
                    setSource(undefined);
                    close();
                  }}
                >
                  All sources
                </MenuItem>
                {sources.map((s) => (
                  <MenuItem
                    key={s}
                    onClick={() => {
                      setSource(s);
                      close();
                    }}
                  >
                    {sourceName(s)}
                  </MenuItem>
                ))}
              </>
            )}
          </Menu>
        ) : (
          <FilterChip label={sourceName(source)} onRemove={() => setSource(undefined)} />
        )}
        <Menu label={type === undefined ? 'Type' : eventVerb(type)} align="left">
          {(close) => (
            <>
              <MenuItem
                onClick={() => {
                  setType(undefined);
                  close();
                }}
              >
                All types
              </MenuItem>
              {types.map((t) => (
                <MenuItem
                  key={t.value}
                  onClick={() => {
                    setType(t.value);
                    close();
                  }}
                >
                  {t.label}
                </MenuItem>
              ))}
            </>
          )}
        </Menu>
        <label className="text-fine text-muted">
          Since <DateFilterInput aria-label="Since" value={since} onChange={setSince} />
        </label>
      </div>
      {query.isPending && <p className="text-base text-muted">Reading…</p>}
      {query.isError && (
        <LoadError
          what="activity"
          reason={query.error.message}
          onRetry={() => void query.refetch()}
        />
      )}
      {/* A failed read is said above; it is no evidence of an empty history. */}
      {!query.isPending && !query.isError && shown.length === 0 && (
        <p className="text-base text-muted">Nothing recorded yet.</p>
      )}
      <Panel>
        {shown.map((event, index) => {
          // The reference is a link when the source gave one we would follow.
          const href = activityHref(event);
          return (
            <div
              key={event.id}
              className={cx(
                'flex items-baseline gap-3 px-4 py-2.5',
                index < shown.length - 1 && 'border-b border-rule',
              )}
            >
              <Lane>{dayMonthYear(event.occurredAt)}</Lane>
              <span className="shrink-0 text-cell text-ink">{eventVerb(event.type)}</span>
              <span className="min-w-0 grow truncate text-cell text-muted">
                {event.title ?? ''}
              </span>
              {event.attribution && <ViaTag via={event.attribution} />}
              {event.reportedSource && (
                <ReportedTag from={event.reportedSource} on={event.source} />
              )}
              <span className="shrink-0 font-mono text-fine text-muted">
                <SourceIcon decorative kind={event.source} size={12} /> {sourceName(event.source)}
                {event.ref !== undefined &&
                  (href === undefined ? (
                    ` · ${event.ref}`
                  ) : (
                    <>
                      {' · '}
                      <a
                        href={href}
                        target="_blank"
                        rel="noreferrer"
                        className="text-accent-text hover:underline"
                      >
                        {displayUrl(event.ref)}
                      </a>
                    </>
                  ))}
              </span>
            </div>
          );
        })}
      </Panel>
      {query.hasNextPage && (
        <Control disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
          Load more
        </Control>
      )}
    </div>
  );
}
