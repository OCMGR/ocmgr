/**
 * Small shared elements: a bordered control, a pill, a key cap, a rule and
 * a lane. There are few enough shapes that a component library would cost
 * more than it saves (ADR 0013 allows shadcn/ui "where it earns its place"),
 * so these are plain elements with the shared design values.
 */
import {
  type ButtonHTMLAttributes,
  type CSSProperties,
  isValidElement,
  type ReactElement,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { workspaceDownloadHref } from '../api/browser-session.js';
import { BASE_URL } from '../api/client.js';
import { firstCharacter } from '../lib/characters.js';
import { SourceIcon } from './SourceIcon.js';
import { usePopover } from './usePopover.js';

export function cx(...parts: (string | false | undefined | null)[]): string {
  return parts.filter((p) => typeof p === 'string' && p !== '').join(' ');
}

/**
 * The words of a line that can be cut off, for its `title`. A component that
 * makes its own words can't be read from here, so a line with one has no title.
 */
export function textTitle(value: ReactNode): string | undefined {
  return words(value) || undefined;
}
function words(node: ReactNode): string | undefined {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) {
    const parts = node.map(words);
    return parts.includes(undefined) ? undefined : parts.join('');
  }
  if (!isValidElement<{ children?: ReactNode }>(node)) return undefined;
  if (typeof node.type !== 'string' && node.props.children === undefined) return undefined;
  return words(node.props.children);
}

export function describedBy(...ids: (string | undefined)[]) {
  return ids.filter(Boolean).join(' ') || undefined;
}

/** A key cap: `M`, `⌘K`, `J K`. Mono, boxed only when it stands alone. */
export function Kbd({ children, boxed = false }: { children: ReactNode; boxed?: boolean }) {
  return (
    <kbd
      className={cx(
        'inline-flex items-center self-center font-mono text-cap text-muted not-italic leading-none',
        boxed && 'rounded-kbd border border-rule px-[5px] py-px',
      )}
    >
      {children}
    </kbd>
  );
}

type ControlProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  /** React 19 passes this through to the button, including tooltip trigger refs. */
  ref?: Ref<HTMLButtonElement>;
  /**
   * Accent (also named `solid`) is the primary action. `bare` is the one that
   * paints nothing: a button whose colours are the caller's, because every
   * other variant sets a text colour and a second one in `className` does not
   * win — Tailwind emits `.text-muted` after `.text-accent-text`, both at one
   * class of specificity, so the variant quietly beats the override. A
   * segmented control's selected row is the case: `NavRow`'s treatment is
   * `bg-accent-wash` with `text-accent-text` semibold, and it has to arrive
   * unopposed.
   */
  variant?: 'outline' | 'solid' | 'ghost' | 'accent' | 'bare';
  /**
   * No press scale. The motion rule in `theme.css` gives every button the
   * 0.96 press; this switches it off where the movement would distract — a
   * control inside a row that is itself selectable, or one that fires on
   * every keystroke.
   */
  static?: boolean;
};

/** Share button treatments with links that navigate like a page action. */
export function controlClass(variant: ControlProps['variant'] = 'outline', isStatic = false) {
  return cx(
    'inline-flex items-center gap-1.5 whitespace-nowrap rounded-control px-2.5 py-[7px] text-base',
    'disabled:cursor-not-allowed disabled:opacity-45',
    !isStatic && 'pressable',
    variant === 'outline' && 'border border-rule text-ink hover:bg-wash',
    /*
     * Both primary variants use the accent (theme.css's colour rule).
     * Disabled primaries use the plain disabled treatment because a faded
     * fill can look broken in dark mode.
     */
    (variant === 'solid' || variant === 'accent') &&
      'bg-accent font-semibold text-on-accent hover:opacity-90 disabled:bg-wash disabled:text-muted disabled:opacity-100 [&_kbd]:text-inherit',
    variant === 'ghost' && 'text-muted hover:text-ink',
    // `bare` deliberately adds nothing: see the note on `variant`.
  );
}

/** A text link to somewhere else, on a line of its own or beside a value. */
export const textLink = 'text-base font-medium text-accent-text hover:underline';

/** The body of a side sheet or a set-up panel: its parts one under another, long IDs broken. */
export const panelStack = 'flex flex-col gap-4 text-base wrap-anywhere';

/** Shared button treatments for filters and actions. */
export function Control({
  variant = 'outline',
  static: isStatic = false,
  className,
  children,
  ...rest
}: ControlProps) {
  return (
    <button type="button" className={cx(controlClass(variant, isStatic), className)} {...rest}>
      {children}
    </button>
  );
}

/**
 * A 32px square button holding one icon: ⋯, close, refresh, columns
 * (DESIGN.md, "Icon button"). `label` is required, because the icon says
 * nothing to a screen reader; it also becomes the tooltip.
 */
export function IconButton({
  label,
  icon,
  variant = 'outline',
  className,
  ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type' | 'children'> & {
  label: string;
  icon: ReactNode;
  variant?: 'outline' | 'ghost';
  ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <button
      {...rest}
      type="button"
      aria-label={label}
      title={rest.title ?? label}
      className={cx(
        'pressable inline-flex size-control shrink-0 items-center justify-center rounded-control text-muted hover:text-ink',
        'disabled:cursor-not-allowed disabled:opacity-45',
        variant === 'outline' ? 'border border-rule hover:bg-wash' : 'hover:bg-wash',
        className,
      )}
    >
      {icon}
    </button>
  );
}

/**
 * The confidence pill. `lead` paints the figure in the accent, reserved for
 * the item being decided so the highlight means "this one". Use `accent-text`
 * rather than `accent` for type: see the contrast note in `theme.css`.
 */
export function Pill({
  children,
  lead = false,
  dim = false,
  filled = false,
}: {
  children: ReactNode;
  kind?: string;
  lead?: boolean;
  dim?: boolean;
  filled?: boolean;
}) {
  return (
    <span
      className={cx(
        'inline-block shrink-0 rounded-pill border border-rule px-2 py-[3px] text-badge font-semibold',
        filled && 'bg-ground',
        lead ? 'text-accent-text' : dim ? 'text-muted' : 'text-ink',
      )}
    >
      {children}
    </span>
  );
}

/** A label in the compare table's fixed left lane, and on the activity strip. */
export function Lane({ children }: { children: ReactNode }) {
  return <div className="w-lane shrink-0 text-cell text-muted">{children}</div>;
}

export function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cx('flex flex-col rounded-panel border border-rule', className)}>
      {children}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shared icons
// ---------------------------------------------------------------------------

const icon = (d: string, width = 14, stroke = 2, extra?: ReactNode) => (
  <svg
    width={width}
    height={width}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={stroke}
    aria-hidden="true"
    className="shrink-0"
  >
    {extra}
    <path d={d} />
  </svg>
);

export const TickIcon = () => icon('M5 12l5 5L20 7', 14, 2.5);
export const DashIcon = () => icon('M5 12h14', 14, 2.5);
export const CrossIcon = () => icon('M6 6l12 12M18 6L6 18', 14, 2.5);
export const FilterIcon = () => icon('M4 6h16M7 12h10M10 18h4', 13, 2);
export const ChevronDown = () => icon('M6 9l6 6 6-6', 11, 2.5);
export const ChevronUpDown = () => icon('M7 9l5-5 5 5M7 15l5 5 5-5', 10, 3);
export const SearchIcon = () => icon('M20 20l-3.5-3.5', 13, 2, <circle cx="11" cy="11" r="7" />);

/**
 * The nav glyphs use a 24px grid and render at 15px. Their strokes are
 * heavier than the 13px controls above because the sidebar is read at a
 * glance and the main pane is read closely.
 */
export const HomeIcon = () => icon('M3 11l9-8 9 8v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z', 15);
export const MembersIcon = () =>
  icon(
    'M2.5 20a6.5 6.5 0 0 1 13 0M16 4a3.5 3.5 0 0 1 0 7M21.5 20a6.5 6.5 0 0 0-5-6.3',
    15,
    2,
    <circle cx="9" cy="8" r="3.5" />,
  );
export const OrgsIcon = () =>
  icon(
    'M6 7h2M6 11h2M6 15h2M16 12h2M16 16h2',
    15,
    2,
    <>
      <rect x="3" y="3" width="8" height="18" rx="1" />
      <rect x="13" y="8" width="8" height="13" rx="1" />
    </>,
  );
/**
 * Segments: four blocks, the same glyph Common Room's panel uses for a segment
 * — a set carved out of a larger one. Drawn on the nav's 15px/24px grid so it
 * sits at the same weight as the people and the buildings beside it.
 */
export const SegmentsIcon = () => icon('M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z', 15);
export const TagIcon = () =>
  icon(
    'M20 12l-8 8-9-9V4h7l10 8z',
    15,
    2,
    <circle cx="7.5" cy="7.5" r="1.2" fill="currentColor" />,
  );
export const ActivityIcon = () => icon('M3 4h18v12h-7l-7 5v-5H3z', 15);
export const ReportsIcon = () => icon('M4 21V11h4v10zM10 21V3h4v18zM16 21V7h4v14z', 15);
/** Additional shell destinations, on the same 24px grid as the sidebar. */
export const MoreIcon = () =>
  icon(
    '',
    15,
    2,
    [5, 12, 19].map((x) => <circle key={x} cx={x} cy="12" r="1.5" fill="currentColor" />),
  );
export const NetworkIcon = () =>
  icon(
    'M8 7l8 10M16 7L8 17M6 9v6M18 9v6',
    15,
    2,
    [
      [6, 6],
      [18, 6],
      [6, 18],
      [18, 18],
    ].map(([x, y]) => <circle key={`${x}-${y}`} cx={x} cy={y} r="3" />),
  );
export const RoutingIcon = () => icon('M4 12h9M10 5h7l4 4-4 4M10 19h7l4-4-4-4', 15);
/** An outcome that follows everyone over time. */
export const TrendIcon = () => icon('M3 17l6-6 4 4 8-8M15 7h6v6', 16);
/** An outcome that compares groups: one start, then two ways. */
export const SplitIcon = () => icon('M3 12h5l6-7h7M8 12l6 7h7M18 2l3 3-3 3M18 16l3 3-3 3', 16);
export const SourcesIcon = () => icon('M12 3v12m-4-4 4 4 4-4M4 16v5h16v-5', 15);
export const DestinationsIcon = () => icon('M12 16V4m-4 4 4-4 4 4M4 16v5h16v-5', 15);
export const HistoryIcon = () => icon('M3 10a9 9 0 1 1 2 8M3 4v6h6M12 7v5l3 2', 15);
export const ReviewIcon = () =>
  icon(
    '',
    15,
    1.5,
    <>
      <circle cx="8" cy="12" r="6" />
      <circle cx="16" cy="12" r="6" />
    </>,
  );
export const SettingsIcon = () =>
  icon(
    'M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
    14,
    2,
    <circle cx="12" cy="12" r="3" />,
  );
/** A person: the Account item in the avatar menu. */
export const PersonIcon = () =>
  icon('M4.5 20c.9-3.9 4-6 7.5-6s6.6 2.1 7.5 6', 15, 2, <circle cx="12" cy="8" r="4" />);
/** A door with an arrow leaving it: Sign out. */
export const SignOutIcon = () =>
  icon('M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4M15 8l4 4-4 4M19 12H10', 15);
export const ImportIcon = () => icon('M12 3v11m0 0l-4-4m4 4l4-4M4 19h16', 15);
/** Tracked links: two chain links, on the nav's 15px grid. */
export const LinksIcon = () =>
  icon(
    'M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1',
    15,
  );
export const InfoIcon = () => icon('M12 11v5M12 8v.01', 14, 2, <circle cx="12" cy="12" r="9" />);
export const CopyIcon = () =>
  icon(
    'M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1',
    13,
    2,
    <rect x="9" y="9" width="12" height="12" rx="1.5" />,
  );
export const ShuffleIcon = () => icon('M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5', 13);
export const QrIcon = ({ size = 13 }: { size?: number }) =>
  icon(
    'M14 14h3v3h-3zM20 14v.01M14 20h.01M17 20h3v-3',
    size,
    2,
    <>
      <rect x="3" y="3" width="7" height="7" rx="1" />
      <rect x="14" y="3" width="7" height="7" rx="1" />
      <rect x="3" y="14" width="7" height="7" rx="1" />
    </>,
  );
export const RefreshIcon = () => icon('M20 11a8 8 0 1 0-2.3 6.7M20 5v6h-6', 15);
export const UndoIcon = () => icon('M9 7L4 12l5 5M4 12h9a6 6 0 0 1 0 12h-1', 13);

// ---------------------------------------------------------------------------
// The table vocabulary
//
// Shared shapes for Members, Organisations and Activity:
// a filter chip that can be taken off, a tag, a source chip, and the
// twelve-week bar histogram. They are here rather than in a component library
// for the reason the file header already gives — there are few enough of them
// that a library would cost more than it saves.
// ---------------------------------------------------------------------------

/**
 * A filter that is on, with the × that takes it off.
 *
 * The × is a real button inside the chip rather than the whole chip being a
 * toggle: the chip's label and its × are two targets. A person removing
 * "Not a team member" should not do it by mis-clicking the label they are reading.
 */
export function FilterChip({
  label,
  sourceKind,
  onRemove,
}: {
  label: ReactNode;
  sourceKind?: string | undefined;
  onRemove: () => void;
}) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-control bg-wash px-2.5 py-[5px] text-base text-ink">
      {sourceKind && <SourceIcon decorative kind={sourceKind} size={12} />}
      {label}
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Remove filter: ${typeof label === 'string' ? label : 'this filter'}`}
        className="text-muted hover:text-ink"
      >
        ×
      </button>
    </span>
  );
}

/** A filter that is off: the same shape, outlined, waiting to be switched on. */
export function FilterToggle({
  label,
  on,
  onChange,
}: {
  label: string;
  on: boolean;
  onChange: (on: boolean) => void;
}) {
  if (on) return <FilterChip label={label} onRemove={() => onChange(false)} />;
  return (
    <button
      type="button"
      onClick={() => onChange(true)}
      aria-pressed={false}
      className="pressable inline-flex items-center rounded-control border border-rule px-2.5 py-[5px] text-base text-muted hover:text-ink"
    >
      {label}
    </button>
  );
}

/** A tag on a person or a company: the community's own label, on the wash. */
export function Tag({
  children,
  onRemove,
  removeLabel,
}: {
  children: ReactNode;
  onRemove?: (() => void) | undefined;
  /** What the × says to a screen reader; a segment chip is not a tag. */
  removeLabel?: string;
}) {
  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded-chip bg-wash px-[7px] py-[2px] text-badge text-ink">
      <span className="truncate">{children}</span>
      {onRemove !== undefined && (
        <button
          type="button"
          onClick={onRemove}
          aria-label={removeLabel ?? `Remove tag ${typeof children === 'string' ? children : ''}`}
          className="text-muted hover:text-ink"
        >
          ×
        </button>
      )}
    </span>
  );
}

/**
 * The one way a list of chips is cut short: `+3`, muted, with every hidden
 * name in its tooltip (DESIGN.md rule 9). A button when the list can be
 * opened in place; plain text when the full list lives elsewhere.
 */
export function More({
  count,
  names,
  onClick,
}: {
  count: number;
  names?: readonly string[];
  onClick?: () => void;
}) {
  if (count <= 0) return null;
  const title = names?.join(', ');
  const className = 'shrink-0 whitespace-nowrap text-fine text-muted';
  return onClick ? (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={`Show ${count} more`}
      className={cx(className, 'hover:text-ink')}
    >
      +{count}
    </button>
  ) : (
    <span className={className} title={title}>
      +{count}
    </span>
  );
}

/**
 * A source on an account chip. `lead` paints it in the accent, reserved for a
 * candidate the matcher is proposing ("+1 to review", "Discourse · 87% match").
 * An account that is
 * actually linked is ink; a proposal carries the highlight, because the
 * highlight means "this one wants a decision".
 */
export function SourceChip({
  children,
  kind,
  lead = false,
  as = 'span',
  className: extraClassName,
  ...rest
}: {
  children: ReactNode;
  kind?: string;
  lead?: boolean;
  as?: 'span' | 'button';
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  const className = cx(
    'inline-flex shrink-0 items-center gap-1 rounded-chip border px-[7px] py-[2px] text-badge',
    lead ? 'border-accent text-accent-text' : 'border-rule text-ink',
    as === 'button' && 'pressable hover:bg-wash',
    extraClassName,
  );
  const content = (
    <>
      {kind && <SourceIcon decorative kind={kind} size={12} />}
      {children}
    </>
  );
  if (as === 'button') {
    return (
      <button type="button" className={className} {...rest}>
        {content}
      </button>
    );
  }
  return (
    <span className={className} title={rest.title}>
      {content}
    </span>
  );
}

/**
 * The twelve-week histogram.
 *
 * Bars use `flex-grow` to fit all twelve weeks into the available width;
 * fixed widths could overflow the 180px column or leave it half empty. Heights
 * are proportional to the largest week in *this row*, because the question
 * the column answers is "is this person's activity
 * going up or down", not "is this person busier than that one" — a shared scale
 * would flatten every row but the busiest into a straight line.
 *
 * A week with nothing in it still draws, in the rule colour at 2px, so twelve
 * weeks of silence reads as twelve weeks of silence rather than as no data.
 */
export function Histogram({
  weeks,
  label,
  height = 20,
  barWidth,
  gap = 2,
  leadingEmpty = 0,
  proportional = false,
  tone = 'accent',
}: {
  weeks: readonly number[];
  label: string;
  height?: number;
  barWidth?: number;
  gap?: number;
  leadingEmpty?: number;
  proportional?: boolean;
  /**
   * DESIGN.md, charts: past periods are a tint and the current period is the
   * full colour, so "now" is the one loud bar. `quiet` is the same rule in
   * greys, for a column of many sparklines (Members) where twelve rows of pink
   * would be twelve loud things.
   */
  tone?: 'accent' | 'quiet';
}) {
  const peak = Math.max(1, ...weeks);
  /*
   * Each bar carries the name of the week it is: "11 weeks ago" … "this week".
   * The list is a fixed twelve that never reorders, so an index key would be
   * correct today — but the week is what the bar *means*, and a key that says
   * so survives the day the window becomes configurable.
   */
  const bars = weeks.map((count, index) => ({
    count,
    week: `${weeks.length - 1 - index} weeks ago`,
  }));
  return (
    <span
      className="flex grow items-end gap-[2px]"
      style={{ height, gap }}
      role="img"
      aria-label={label}
    >
      {bars.map((bar, index) => (
        <span
          key={bar.week}
          className={cx(
            barWidth === undefined ? 'grow rounded-[2px]' : 'shrink-0 rounded-[2px]',
            index < leadingEmpty
              ? 'bg-wash'
              : bar.count === 0
                ? 'bg-rule'
                : index === bars.length - 1
                  ? tone === 'accent'
                    ? 'bg-accent'
                    : 'bg-muted'
                  : tone === 'accent'
                    ? 'bg-accent-tint'
                    : 'bg-faint',
          )}
          style={{
            width: barWidth,
            height:
              bar.count > 0
                ? `${Math.max(proportional ? 0 : 15, (bar.count / peak) * 100)}%`
                : '2px',
          }}
        />
      ))}
    </span>
  );
}

/** Private stored image, with an initial when unavailable or failed. */
export function Avatar({
  className,
  name,
  size = 32,
  memberId,
  hasAvatar,
  identityId,
  organisationId,
  hasLogo,
}: {
  name?: string | undefined;
  className?: string;
  size?: number;
  memberId?: string | undefined;
  hasAvatar?: boolean | undefined;
  identityId?: string | undefined;
  organisationId?: string | undefined;
  hasLogo?: boolean | undefined;
}) {
  const [failed, setFailed] = useState<string>();
  const path =
    hasAvatar && memberId
      ? `v1/members/${encodeURIComponent(memberId)}/avatar`
      : hasLogo && organisationId
        ? `v1/organisations/${encodeURIComponent(organisationId)}/logo`
        : undefined;
  const url = path ? new URL(path, BASE_URL) : undefined;
  if (url && identityId) url.searchParams.set('identity', identityId);
  const src = url ? workspaceDownloadHref(url.href) : undefined;
  const initial = firstCharacter((name ?? '?').trim()).toUpperCase();
  return (
    <span
      className={cx(
        'inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-clay font-semibold text-solid-ink',
        className,
      )}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.4) }}
      aria-hidden="true"
    >
      {src && failed !== src ? (
        <img
          src={src}
          alt=""
          width={size}
          height={size}
          loading="lazy"
          className="h-full w-full object-cover"
          onError={() => setFailed(src)}
        />
      ) : (
        initial
      )}
    </span>
  );
}

/**
 * Arrow keys, Home and End move between a menu's rows. A `disabled` row is
 * skipped. An `aria-disabled` one is not: its tooltip says why it is off, and a
 * keyboard has to reach it to read that. From a search box above the rows, the
 * down arrow goes to the first one. Other fields keep their own arrow keys, and
 * so does a menu opened from inside this one.
 */
export function moveInMenu(event: ReactKeyboardEvent, menu: HTMLElement | null) {
  const from = event.target;
  if (event.defaultPrevented || !(from instanceof HTMLElement) || !menu?.contains(from)) return;
  const search = from.matches('input[type="search"]');
  if (search ? event.key !== 'ArrowDown' : from.matches('input, select, textarea')) return;
  const rows = [...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([disabled])')];
  const at = rows.indexOf(from);
  const next = {
    ArrowDown: at + 1,
    ArrowUp: at < 0 ? rows.length - 1 : at - 1,
    Home: 0,
    End: rows.length - 1,
  }[event.key];
  if (next === undefined || rows.length === 0) return;
  event.preventDefault();
  rows[(next + rows.length) % rows.length]?.focus();
}

/**
 * A menu that hangs off a control: the sort picker and the columns picker.
 *
 * Dismissal is on `mousedown` and on Escape, and the trigger carries
 * `aria-expanded` — this is the only widget on these screens that a keyboard
 * user cannot reach by tabbing through the table itself.
 */
export function Menu({
  label,
  children,
  align = 'right',
  placement = 'below',
  renderTrigger = (button) => button,
  triggerClassName,
  chevron = true,
  role = 'menu',
  name,
  triggerTitle,
  rowsOnly = false,
  disabled,
}: {
  label: ReactNode;
  /** `dialog` when it holds a small form rather than rows to pick. */
  role?: 'menu' | 'dialog';
  /** What a screen reader hears when `label` is a picture or a value: "Status for Ada". */
  name?: string | undefined;
  triggerTitle?: string | undefined;
  /** Nothing inside but rows to press: focus goes to the first one at once, and Tab leaves. */
  rowsOnly?: boolean;
  disabled?: boolean;
  renderTrigger?: (button: ReactElement) => ReactElement;
  triggerClassName?: string;
  chevron?: boolean;
  /** `panel` is the menu itself, for a `Tooltip`'s `list`. */
  children: (close: () => void, panel: RefObject<HTMLDivElement | null>) => ReactNode;
  align?: 'left' | 'right';
  /** `above` for a trigger near the bottom of the screen — the bulk action bar's. */
  placement?: 'below' | 'above';
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const keyboardOpen = useRef(false);
  const position = usePopover(open, trigger, menu, () => setOpen(false), align, placement);
  const close = useCallback(() => {
    // An async form may finish after the user already dismissed its menu.
    if (menu.current === null) return;
    setOpen(false);
    trigger.current?.focus();
  }, []);
  const focusFirst = useCallback(() => {
    // Some callers render forms, others choices. Keep any focus a child
    // already took, otherwise enter at the first enabled control.
    if (menu.current?.contains(document.activeElement)) return;
    const first = menu.current?.querySelector<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])',
    );
    (first ?? menu.current)?.focus();
  }, []);
  useEffect(() => {
    if (!open || !(rowsOnly || keyboardOpen.current)) return;
    keyboardOpen.current = false;
    focusFirst();
  }, [open, rowsOnly, focusFirst]);
  return (
    <div className="relative" ref={ref}>
      {renderTrigger(
        <button
          ref={trigger}
          type="button"
          onClick={(e) => {
            keyboardOpen.current = e.detail === 0;
            if (open) close();
            else setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowDown') return;
            e.preventDefault();
            // Already open from a click, so the focus is still on the trigger.
            if (open) focusFirst();
            else {
              keyboardOpen.current = true;
              setOpen(true);
            }
          }}
          disabled={disabled}
          aria-haspopup={role}
          aria-expanded={open}
          aria-label={name}
          title={triggerTitle}
          // 2px less on the chevron's side: an icon carries less visual weight
          // than the text, so equal padding reads as the icon pushed outward.
          className={
            triggerClassName ??
            'pressable inline-flex items-center gap-1.5 rounded-control border border-rule py-[7px] pr-2 pl-2.5 text-base text-ink hover:bg-wash'
          }
        >
          {label}
          {chevron && (
            <span className="disclosure text-muted">
              <ChevronDown />
            </span>
          )}
        </button>,
      )}
      {open &&
        createPortal(
          // biome-ignore lint/a11y/noStaticElementInteractions: role is always menu or dialog; only a menu handles keys.
          // biome-ignore lint/a11y/useAriaPropsSupportedByRole: both roles take a label.
          <div
            ref={menu}
            role={role}
            aria-label={name}
            tabIndex={-1}
            onKeyDown={(e) => {
              if (rowsOnly && e.key === 'Tab') {
                // Keep usePopover from processing the same Tab a second time.
                e.stopPropagation();
                // A linked tooltip may already have moved focus. Otherwise let
                // Tab continue from the trigger to its neighbour.
                if (!e.defaultPrevented) close();
              } else if (role === 'menu') moveInMenu(e, menu.current);
            }}
            style={
              {
                ...position,
                '--popover-origin': `${placement === 'above' ? 'bottom' : 'top'} ${align}`,
              } as CSSProperties
            }
            className={cx(
              'popover-enter floating fixed z-40 flex min-w-[220px] max-w-[calc(100vw-16px)] flex-col overflow-y-auto rounded-panel bg-ground py-1',
            )}
          >
            {children(close, menu)}
          </div>,
          document.body,
        )}
    </div>
  );
}

/** The ⋯ button and its menu, for a row, a card or a page with two or more actions. */
export function MoreMenu({
  label,
  triggerClassName,
  ...props
}: {
  label: string;
  triggerClassName?: string;
  children: (close: () => void, panel: RefObject<HTMLDivElement | null>) => ReactNode;
  align?: 'left' | 'right';
  placement?: 'below' | 'above';
}) {
  return (
    <Menu
      {...props}
      name={label}
      rowsOnly
      chevron={false}
      triggerClassName={cx(
        'inline-flex size-8 items-center justify-center rounded-control text-muted hover:text-ink hover:bg-wash',
        triggerClassName,
      )}
      label={
        <>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
            <circle cx="3" cy="8" r="1.5" />
            <circle cx="8" cy="8" r="1.5" />
            <circle cx="13" cy="8" r="1.5" />
          </svg>
          <span className="sr-only">{label}</span>
        </>
      }
    />
  );
}

/** The look of a menu row, for a row that is a link: `<Link role="menuitem" className={menuRow}>`. */
const rowShape =
  'flex w-full items-center gap-2 px-3 py-[7px] text-left text-base hover:bg-wash disabled:cursor-not-allowed disabled:text-muted disabled:hover:bg-transparent aria-disabled:cursor-not-allowed aria-disabled:text-muted aria-disabled:hover:bg-transparent';
export const menuRow = `${rowShape} text-ink`;

/**
 * One row in a `Menu`. A choice passes `selected` and gets a tick after its
 * label; an action leaves it out and is announced as an action. The tick sits on the right so every label
 * starts at the same edge, whether or not anything is picked. A count goes in
 * `trailing`, which stays at the row's right edge.
 */
export function MenuItem({
  children,
  selected,
  multiple = false,
  trailing,
  unavailable = false,
  onClick,
  ...props
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type' | 'role' | 'onClick' | 'className'> & {
  ref?: Ref<HTMLButtonElement>;
  selected?: boolean;
  /** Each row turns on or off by itself, instead of one replacing another. */
  multiple?: boolean;
  trailing?: ReactNode;
  /** Off for a reason its tooltip gives, so a keyboard can still reach it. `disabled` skips the row. */
  unavailable?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      {...props}
      type="button"
      {...(selected === undefined
        ? { role: 'menuitem' }
        : {
            role: multiple ? 'menuitemcheckbox' : 'menuitemradio',
            'aria-checked': selected,
          })}
      aria-disabled={unavailable || undefined}
      onClick={() => {
        if (!unavailable) onClick();
      }}
      className={cx(
        rowShape,
        selected ? 'font-semibold text-ink' : selected === undefined ? 'text-ink' : 'text-muted',
      )}
    >
      <span className="min-w-0 grow">{children}</span>
      {selected !== undefined && (
        <span className="flex w-3.5 shrink-0 text-accent">
          <span className="icon-swap" data-shown={selected}>
            <TickIcon />
          </span>
        </span>
      )}
      {trailing != null && trailing !== false && (
        <span className="shrink-0 font-normal text-muted">{trailing}</span>
      )}
    </button>
  );
}

/**
 * A stub that says what it will do and that it is not available yet.
 * Its tooltip explains the disabled control rather than leaving a live one
 * that fails: a button that looks ordinary and then apologises is worse
 * than one that says so first.
 */
export function Stub({ children, why }: { children: ReactNode; why: string }) {
  return (
    <span title={why} className="inline-flex">
      <Control disabled aria-disabled="true">
        {children}
      </Control>
    </span>
  );
}
