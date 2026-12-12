import { useQuery } from '@tanstack/react-query';
import { api, type Member, unwrap } from '../../api/client.js';
import { useActivitySummary, useConnections } from '../../api/queries.js';
import { docsUrl } from '../../lib/docs.js';
import { sourceName } from '../../lib/language.js';
import { Sparkline } from '../../ui/Sparkline.js';
import { Tooltip } from '../../ui/Tooltip.js';
import { factLabel, Retry } from './parts.js';

export const WEEKS = 12;
const day = (value: string) =>
  new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
export function Glance({ member, latest }: { member: Member; latest?: string | undefined }) {
  const summary = useActivitySummary(member.memberId, 168);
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
  const buckets = Array.from({ length: 24 }, (_, i) =>
    (summary.data?.sources ?? []).reduce((sum, source) => sum + (source.buckets[i] ?? 0), 0),
  );
  const weeks = buckets.slice(-12);
  const total = weeks.reduce((a, b) => a + b, 0);
  const visit = presence.data?.days.slice().sort((a, b) => b.day.localeCompare(a.day))[0];
  const source = connections.data?.connections.find((c) => c.id === visit?.connectionId);
  const daysAgo = visit ? Math.floor((Date.now() - Date.parse(visit.day)) / 86400000) : 0;
  const last = latest ?? member.lastSeen;
  return (
    <div
      aria-busy={summary.isPending}
      className="flex flex-wrap items-end gap-5 rounded-sheet bg-panel px-4 pt-3.5 pb-3"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1 overflow-hidden">
        <Sparkline
          values={summary.data && !summary.isError ? weeks : []}
          label="Contributions per week"
          height={40}
          barWidth={22}
          gap={3}
        />
        {summary.data && (
          <div className="flex justify-between font-mono text-cap uppercase text-muted">
            {[83, 55, 27, 0].map((offset) => (
              <span key={offset}>
                {day(new Date(Date.parse(summary.data.until) - offset * 86400000).toISOString())}
              </span>
            ))}
          </div>
        )}
      </div>
      <section aria-label="This week" className="w-32 shrink-0">
        <h3 className={factLabel}>This week</h3>
        <p className="mt-1 text-row font-semibold text-ink">
          {summary.data && !summary.isError
            ? total === 0
              ? last
                ? `Quiet since ${day(last)}`
                : 'No contributions'
              : `${weeks.at(-1) ?? 0} contribution${weeks.at(-1) === 1 ? '' : 's'}`
            : '—'}
        </p>
      </section>
      <section aria-label="Community presence" className="w-36 shrink-0 border-l border-rule pl-4">
        <h3 className={factLabel}>
          <Tooltip
            content="Days a source saw them visit: reading, not posting. No visit data does not mean inactive."
            docsHref={docsUrl('activity/presence')}
          >
            Presence
          </Tooltip>
        </h3>
        <a
          href={`/activity?view=presence&member=${member.memberId}`}
          className="mt-1 block text-base font-semibold hover:text-accent-text"
        >
          {presence.isPending
            ? '—'
            : presence.isError
              ? "Couldn't check visits"
              : visit
                ? `Seen ${source?.kind === 'slack' ? 'in' : 'on'} ${source ? sourceName(source.kind) : 'a source'} ${daysAgo === 0 ? 'today' : `${daysAgo} d ago`}`
                : 'No visit data'}
        </a>
      </section>
      {summary.isError && (
        <Retry onRetry={() => void summary.refetch()}>Couldn't load activity totals.</Retry>
      )}
    </div>
  );
}
