import type { Member } from '../../api/client.js';
import { useActivitySummary } from '../../api/queries.js';
import { ago, monthYear } from '../../lib/since.js';
import { Fact, FactStrip } from '../../ui/Facts.js';

/**
 * The four numbers that decide what you do next with a person, in one bordered
 * strip under their name (DESIGN.md rule 6, "summaries scale"): how much they
 * have done lately, when they were last here, how long they have been here, and
 * how many accounts make them up. Labels are small and muted, values 20px
 * semibold, so the strip reads value-first.
 *
 * The twelve-week total is the same query the trend panel below draws from, so
 * this costs no extra request.
 */
export function KeyFacts({ member, pending }: { member: Member; pending: number }) {
  const summary = useActivitySummary(member.memberId, 365, {
    granularity: 'day',
    is_contribution: true,
  });
  const twelveWeeks = (start: number, end?: number) =>
    (summary.data?.sources ?? []).reduce(
      (sum, s) => sum + s.buckets.slice(start, end).reduce((a, b) => a + b, 0),
      0,
    );
  // This week so far and the eleven before it, Monday to Sunday in UTC: the
  // same window as the Members list, so one person has one twelve-week total.
  const today = new Date(summary.data?.until ?? Date.now()).getUTCDay();
  const days = 77 + (today || 7);
  const total = twelveWeeks(-days);
  const delta = total - twelveWeeks(-2 * days, -days);
  const years = member.firstSeen
    ? Math.floor((Date.now() - Date.parse(member.firstSeen)) / (365.25 * 86400000))
    : undefined;
  return (
    <FactStrip label="Key facts">
      <Fact
        label="Contributions · 12 weeks"
        value={summary.data && !summary.isError ? total.toLocaleString('en-GB') : '—'}
        note={
          summary.data && !summary.isError && total > 0 && delta !== 0 ? (
            <span className={delta > 0 ? 'text-healthy' : 'text-muted'}>
              {delta > 0 ? '▲' : '▼'} {Math.abs(delta)} vs prior
            </span>
          ) : undefined
        }
      />
      <Fact label="Last seen" value={member.lastSeen ? ago(member.lastSeen) : '—'} />
      <Fact
        label="Member since"
        value={member.firstSeen ? monthYear(member.firstSeen) : '—'}
        note={
          years !== undefined && years > 0 ? `${years} year${years === 1 ? '' : 's'}` : undefined
        }
      />
      <Fact
        label="Linked accounts"
        value={String(member.identityCount)}
        note={
          pending > 0 ? <span className="text-accent-text">+{pending} possible</span> : undefined
        }
      />
    </FactStrip>
  );
}
