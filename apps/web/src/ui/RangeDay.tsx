import { useRef, useState } from 'react';
import { isEnter } from '../lib/enter.js';
import { DateFilterInput } from './Field.js';

/**
 * One end of a date range. A typed date passes through other valid dates
 * (2026 starts as year 0002), and each would reload the list and could clear
 * the other end. Hold typed dates until Enter or leaving the box; a date
 * picked from the calendar applies at once.
 */
function RangeDay({
  label,
  value,
  max,
  onCommit,
}: {
  label: string;
  value: string;
  max: string;
  onCommit: (day: string) => void;
}) {
  const [draft, setDraft] = useState<string>();
  const typing = useRef(false);
  return (
    <label className="flex items-center gap-2 text-fine text-muted">
      {label}
      <DateFilterInput
        value={draft ?? value}
        max={max}
        onKeyDown={(e) => {
          if (isEnter(e)) e.currentTarget.blur();
          else if (/^(\d|Backspace|Delete|ArrowUp|ArrowDown)$/.test(e.key)) typing.current = true;
        }}
        onChange={(day) => (typing.current ? setDraft(day) : onCommit(day))}
        onBlur={() => {
          typing.current = false;
          if (draft === undefined) return;
          setDraft(undefined);
          if (draft !== value) onCommit(draft);
        }}
      />
    </label>
  );
}

type Days = { since?: string | undefined; until?: string | undefined };

export function RangeDays({ range, onChange }: { range: Days; onChange: (days: Days) => void }) {
  const apply = (name: keyof Days, day: string) => {
    const next = { since: range.since, until: range.until, [name]: day || undefined };
    // Keep the day just edited when it crosses the other end of the range.
    if (next.since && next.until && next.since > next.until) {
      if (name === 'since') next.until = undefined;
      else next.since = undefined;
    }
    onChange(next);
  };
  return (['since', 'until'] as const).map((k) => (
    <RangeDay
      key={k}
      label={k === 'since' ? 'From' : 'To'}
      value={range[k] ?? ''}
      max={k === 'until' ? '9999-12-30' : '9999-12-31'}
      onCommit={(day) => apply(k, day)}
    />
  ));
}
