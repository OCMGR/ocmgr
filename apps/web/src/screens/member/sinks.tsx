import { useNavigate } from '@tanstack/react-router';
import { useMemberSinks } from '../../api/queries.js';
import { dayMonthYear } from '../../lib/language.js';
import { SourceChip } from '../../ui/primitives.js';

/**
 * "In HubSpot as 4207" — where a copy of this person went (ADR 0031).
 *
 * A log, not a promise, which is `MemberRouting`'s rule one screen down: it
 * reads the deliveries that *happened* rather than working out which sinks'
 * filters this person would match, because "we copied you into a CRM" and "we
 * would" are different sentences and only one of them belongs on somebody's
 * page. It renders nothing at all when nothing has been written, rather than an
 * empty row — the chips above it are facts about the person, and "no sinks" is
 * a fact about the workspace.
 *
 * The far id is deliberately on the chip rather than in a tooltip: it is the
 * string somebody pastes into their CRM's search box when they are checking
 * that the two records really are the same person.
 *
 * The chip leads to the sink, as the review chip above leads to the pair it is
 * about: "why is this person in our CRM?" is answered by the sink's audience
 * and its mapping, and both are one click away in Settings → Destinations.
 */
export function MemberSinks({ memberId }: { memberId: string }) {
  const navigate = useNavigate();
  const records = useMemberSinks(memberId).data?.records ?? [];
  if (records.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5" data-testid="member-sinks">
      {records.map((row) => (
        <SourceChip
          key={row.sinkId}
          as="button"
          className="max-w-full flex-wrap gap-y-0 text-left"
          onClick={() => void navigate({ to: '/settings', search: { section: 'destinations' } })}
          title={
            row.sentAt === undefined
              ? 'Written to this sink — open it in Settings'
              : `Last written ${dayMonthYear(row.sentAt)} — open this sink in Settings`
          }
        >
          <span className="truncate" title={row.sink}>
            In {row.sink} as
          </span>
          <span className="wrap-anywhere text-muted">{row.farId}</span>
        </SourceChip>
      ))}
    </div>
  );
}
