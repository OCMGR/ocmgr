/**
 * Units given back this month (ADR 0035's amendment): unanswered calls,
 * provider 5xx responses, and calls that never left because of a missing key
 * or oversized question set or state. A provider's `calls` is net of these,
 * so show them beside that number in Settings → Usage and Settings → Matching
 * to explain the difference from an invoice that bills attempts.
 * Nothing when there are none.
 */
export function Refunded({ units }: { units: number | undefined }) {
  if (!units) return null;
  return (
    <span className="text-muted" data-testid="usage-refunded">
      {' '}
      ({units.toLocaleString()} refunded, not counted)
    </span>
  );
}
