import { useEffect, useRef, useState } from 'react';
import { cx, Histogram } from './primitives.js';
import { Tooltip } from './Tooltip.js';

interface WeeklyProps {
  values: readonly number[];
  label: string;
}
function weeks(values: readonly number[]) {
  const known = values.slice(-12);
  return {
    padded: [...Array<number>(12 - known.length).fill(0), ...known],
    missing: 12 - known.length,
  };
}
function description(label: string, values: readonly number[], missing: number) {
  return `${label}: ${values.map((value, index) => (index < missing ? 'unknown' : value)).join(', ')}`;
}
export function Sparkline({
  values,
  label,
  height = 20,
  barWidth = 7,
  gap = 2,
  tone = 'accent',
  quiet = false,
}: WeeklyProps & {
  height?: number;
  barWidth?: number;
  gap?: number;
  tone?: 'accent' | 'quiet';
  /** The same as `tone="quiet"`, spelled as `LineSparkline` spells it. */
  quiet?: boolean;
}) {
  const { padded, missing } = weeks(values);
  return (
    <span
      className="inline-flex min-w-0 max-w-full border-b border-rule [&>[role=img]]:min-w-0 [&>[role=img]>span]:shrink"
      style={{ height: height + 1 }}
    >
      <Histogram
        weeks={padded}
        label={description(label, padded, missing)}
        height={height}
        barWidth={barWidth}
        gap={gap}
        leadingEmpty={missing}
        proportional
        tone={quiet ? 'quiet' : tone}
      />
    </span>
  );
}
export function LineSparkline({
  values,
  label,
  quiet = false,
  width = 96,
  height = 24,
}: WeeklyProps & { quiet?: boolean; width?: number; height?: number }) {
  const { padded, missing } = weeks(values);
  const peak = Math.max(1, ...padded);
  const points = padded
    .slice(missing)
    .map(
      (n, i) =>
        `${1 + ((i + missing) / 11) * (width - 2)},${height - 1 - (n / peak) * (height - 2)}`,
    )
    .join(' ');
  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={description(label, padded, missing)}
      className={quiet ? 'text-muted' : 'text-ink'}
    >
      <title>{description(label, padded, missing)}</title>
      <polyline
        points={points}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
export interface VolumeDay {
  date: string;
  count: number;
}
export type VolumeRange = readonly [number, number];
/** A local brush; the caller writes the URL only when onCommit fires on release. */
export function VolumeStrip({
  days,
  range,
  onCommit,
  label = 'Contributions per day',
  rangeLabel,
  formatDate,
  outside = false,
}: {
  days: readonly VolumeDay[];
  range: VolumeRange;
  onCommit: (range: VolumeRange) => void;
  label?: string;
  rangeLabel?: string;
  formatDate?: (day: string) => string;
  /** The range shown is entirely off the strip: select no bars until a handle moves. */
  outside?: boolean;
}) {
  const [draft, setDraft] = useState<VolumeRange>(range);
  const draftRef = useRef<VolumeRange>(range);
  const strip = useRef<HTMLDivElement>(null);
  const dragging = useRef<{
    handle: 0 | 1;
    clientX: number;
    value: number;
    dayWidth: number;
  } | null>(null);
  const dirty = useRef(false);
  const [moved, setMoved] = useState(false);
  const start = range[0];
  const end = range[1];
  // biome-ignore lint/correctness/useExhaustiveDependencies: a range moving off the strip (or back) resets the selection even when its indices stay the same.
  useEffect(() => {
    const next: VolumeRange = [start, end];
    draftRef.current = next;
    setDraft(next);
    dirty.current = false;
    setMoved(false);
  }, [start, end, outside]);
  const selecting = !outside || moved;
  const last = days.length - 1;
  const peak = Math.max(1, ...days.map((day) => day.count));
  const update = (handle: 0 | 1, value: number) => {
    const previous = draftRef.current;
    const clamped = Math.max(
      handle === 0 ? 0 : previous[0],
      Math.min(value, handle === 0 ? previous[1] : last),
    );
    const next: VolumeRange = handle === 0 ? [clamped, previous[1]] : [previous[0], clamped];
    dirty.current ||= next[handle] !== previous[handle];
    if (next[handle] !== previous[handle]) setMoved(true);
    draftRef.current = next;
    setDraft(next);
  };
  const commit = () => {
    if (dirty.current) {
      dirty.current = false;
      onCommit(draftRef.current);
    }
  };
  const dragTo = (handle: 0 | 1, clientX: number) => {
    const drag = dragging.current;
    if (drag?.handle !== handle || drag.dayWidth <= 0) return;
    // Both handles move relative to their initial value and grab position;
    // the end handle sits on the *following* day's boundary.
    update(handle, drag.value + Math.round((clientX - drag.clientX) / drag.dayWidth));
  };
  if (!days.length) return <span className="text-fine text-muted">not yet counted</span>;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex justify-between gap-4">
        <span className="text-fine text-muted">{label}</span>
        <span className="text-fine text-accent-text">
          {(!moved && rangeLabel) ||
            ((moved || draft[0] > 0 || draft[1] < days.length - 1) &&
              (formatDate
                ? `Showing ${formatDate(days[draft[0]]?.date ?? '')} – ${formatDate(days[draft[1]]?.date ?? '')}`
                : `${days[draft[0]]?.date} – ${days[draft[1]]?.date}`))}
        </span>
      </div>
      <div
        ref={strip}
        className="relative flex h-[52px] items-end justify-between border-b border-rule"
      >
        <div
          role="img"
          aria-label={`${label}: ${days.map((d) => `${d.date}: ${d.count}`).join(', ')}`}
          className="flex h-full w-full items-end justify-between gap-0.5"
        >
          {days.map((day, i) => (
            <span
              key={day.date}
              className={cx(
                'w-[18px] min-w-0 shrink',
                selecting && i >= draft[0] && i <= draft[1] ? 'bg-accent' : 'bg-faint',
              )}
              style={{ height: day.count ? `${(day.count / peak) * 100}%` : 2 }}
            />
          ))}
        </div>
        {selecting && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 rounded-chip border border-accent bg-[color-mix(in_srgb,var(--color-accent)_6%,transparent)]"
            style={{
              left: `${(draft[0] / days.length) * 100}%`,
              width: `${((draft[1] - draft[0] + 1) / days.length) * 100}%`,
            }}
          />
        )}
        {([0, 1] as const).map((handle) => (
          <Tooltip
            key={handle}
            content="Drag either handle or use the arrow keys to change the days the list shows."
            mark="none"
          >
            <span
              role="slider"
              tabIndex={0}
              aria-label={handle === 0 ? 'Start date' : 'End date'}
              aria-valuemin={handle === 0 ? 0 : draft[0]}
              aria-valuemax={handle === 0 ? draft[1] : last}
              aria-valuenow={draft[handle]}
              aria-valuetext={days[draft[handle]]?.date}
              className="absolute top-1/2 h-5 w-1.5 -translate-x-1/2 -translate-y-1/2 touch-none rounded-kbd border border-accent bg-ground"
              style={{ left: `${((draft[handle] + handle) / days.length) * 100}%` }}
              onKeyDown={(event) => {
                const n =
                  event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? last
                      : event.key === 'ArrowLeft' || event.key === 'ArrowDown'
                        ? draftRef.current[handle] - 1
                        : event.key === 'ArrowRight' || event.key === 'ArrowUp'
                          ? draftRef.current[handle] + 1
                          : null;
                if (n !== null) {
                  event.preventDefault();
                  update(handle, n);
                }
              }}
              onKeyUp={(event) => {
                if (
                  ['Home', 'End', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(
                    event.key,
                  )
                )
                  commit();
              }}
              onBlur={commit}
              onPointerDown={(event) => {
                dragging.current = {
                  handle,
                  clientX: event.clientX,
                  value: draftRef.current[handle],
                  dayWidth: (strip.current?.getBoundingClientRect().width ?? 0) / days.length,
                };
                event.currentTarget.setPointerCapture(event.pointerId);
                event.currentTarget.focus();
              }}
              onPointerMove={(event) => {
                dragTo(handle, event.clientX);
              }}
              onPointerUp={(event) => {
                if (dragging.current?.handle === handle) {
                  dragTo(handle, event.clientX);
                  dragging.current = null;
                  commit();
                }
              }}
              onPointerCancel={() => {
                dragging.current = null;
                dirty.current = false;
                draftRef.current = range;
                setDraft(range);
                setMoved(false);
              }}
            />
          </Tooltip>
        ))}
      </div>
      <div className="flex justify-between font-mono text-cap text-muted">
        {[
          ...new Set([
            0,
            Math.round(last / 4),
            Math.round(last / 2),
            Math.round((last * 3) / 4),
            last,
          ]),
        ].map((index) => (
          <span key={days[index]?.date}>
            {formatDate
              ? index === last
                ? 'Today'
                : formatDate(days[index]?.date ?? '')
              : days[index]?.date}
          </span>
        ))}
      </div>
    </div>
  );
}
