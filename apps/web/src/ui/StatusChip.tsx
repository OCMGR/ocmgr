/**
 * A person's status in a segment, as a chip in its tone (ADR 0036, decision 6).
 *
 * The four tones are the theme's own, and each keeps the one meaning
 * `theme.css` gives it: **accent** is "new — act on it" (the highlight's own
 * job), **healthy** is "going well, done", **danger** is "blocked, lost" — the
 * attention the header allows it — and **muted** is "parked". A segment's owner
 * picks which of their statuses means which; the chip does not invent a fifth
 * colour for anybody.
 *
 * A free-text status outside the segment's vocabulary is drawn muted with
 * its own words, preserving the label without inventing a tone for it.
 */
import type { SegmentStatusDef } from '../api/segments.js';
import { cx } from './primitives.js';

const TONE: Record<SegmentStatusDef['tone'], string> = {
  accent: 'border-accent text-accent-text',
  healthy: 'border-healthy text-healthy',
  danger: 'border-danger text-danger',
  muted: 'border-rule text-muted',
};

export function StatusChip({
  status,
  vocabulary,
}: {
  status: string;
  vocabulary: readonly SegmentStatusDef[];
}) {
  const def = vocabulary.find((s) => s.key === status);
  return (
    <span
      className={cx(
        'inline-flex max-w-full shrink-0 items-center rounded-chip border px-[7px] py-[2px] text-badge',
        TONE[def?.tone ?? 'muted'],
      )}
      data-testid="status-chip"
      data-tone={def?.tone ?? 'muted'}
    >
      <span className="truncate">{def?.label ?? status}</span>
    </span>
  );
}

const DOT: Record<SegmentStatusDef['tone'], string> = {
  accent: 'bg-accent-text',
  healthy: 'bg-healthy',
  danger: 'bg-danger',
  muted: 'bg-muted',
};

/** The table form: a pill with a dot in the status's tone and its label. */
export function StatusPill({
  status,
  vocabulary,
}: {
  status: string;
  vocabulary: readonly SegmentStatusDef[];
}) {
  const def = vocabulary.find((s) => s.key === status);
  const colour = def?.tone ?? 'muted';
  return (
    <span
      className="inline-flex h-6 max-w-[140px] items-center gap-1.5 rounded-pill border border-rule px-2 text-badge text-ink"
      data-testid="status-chip"
      data-tone={colour}
    >
      <span className={cx('size-1.5 shrink-0 rounded-full', DOT[colour])} aria-hidden="true" />
      <span className="truncate">{def?.label ?? status}</span>
    </span>
  );
}

export const STATUS_TONES: readonly SegmentStatusDef['tone'][] = [
  'accent',
  'healthy',
  'danger',
  'muted',
];
