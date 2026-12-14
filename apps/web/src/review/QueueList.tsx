/**
 * The left pane: filter bar, queue and footer.
 *
 * Large queues use `@tanstack/react-virtual` so a Slack export can add
 * thousands of pairs without rendering them all. The fixed 54px row height
 * gives the virtualiser an exact measurement. The selected row stays in view
 * when J/K move it.
 */
import { useSearch } from '@tanstack/react-router';
import { useVirtualizer } from '@tanstack/react-virtual';
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReviewItem } from '../api/client.js';
import type { QueueFilter } from '../api/queries.js';
import { percent, reasonLine } from '../lib/language.js';
import { SearchInput } from '../ui/Field.js';
import { ChevronDown, Control, cx, FilterIcon, SearchIcon } from '../ui/primitives.js';
import { pairCount, pairTitle, queueSummary } from './presentation.js';

export const ROW_HEIGHT = 54;

/**
 * The queue pane, and the width the virtualiser starts from.
 *
 * Keep the filter controls together and leave room for the detail pane, where
 * the decision is made. Keep this in step with `--spacing-queue` in
 * `theme.css`.
 */
export const QUEUE_WIDTH = 340;

/**
 * Below this many rows the list is rendered plainly.
 *
 * Virtualising is for the workspace whose Slack export lands and turns 143
 * pairs into 14,000; it is pure overhead for the 143, and it costs real things
 * — the rows leave the accessibility tree when scrolled away, find-in-page
 * stops working, and the list cannot be measured by anything that does not do
 * layout. Two hundred rows of two lines each is nothing to a browser, so the
 * threshold sits well above the size a queue is usually worked at.
 */
export const VIRTUAL_ABOVE = 200;

export interface QueueListProps {
  items: ReviewItem[];
  total: number;
  lane?: ReactNode;
  laneItems?: ReviewItem[];
  batchBusy?: boolean;
  judgementTotal?: number | undefined;
  decidedToday?: number | undefined;
  onRetry?: () => void;
  /** Rows loaded before `query` was applied — what "3 of 25 loaded" counts. */
  loaded: number;
  selectedId: string | undefined;
  onSelect: (id: string) => void;
  filter: QueueFilter;
  onFilter: (filter: QueueFilter) => void;
  /** The find box's term. Filtering happens in `Review`, so J/K agree with it. */
  query: string;
  onQuery: (query: string) => void;
  onShowMore: () => void;
  hasMore: boolean;
  loading: boolean;
  /** The read failed. "Nothing waiting" would be a claim it cannot support. */
  failed: boolean;
}

const SORTS = [
  { label: 'Most likely first', minScore: undefined },
  { label: 'Only 90% and up', minScore: 0.9 },
  { label: 'Only 80% and up', minScore: 0.8 },
  { label: 'Only 60% and up', minScore: 0.6 },
] as const;

/*
 * Every status the route accepts needs a menu option, including `linked` for
 * merged pairs. Otherwise a deep-linked status would display the wrong label
 * and prevent returning to the open queue through the menu.
 */
const STATUSES: QueueFilter['status'][] = [
  'open',
  'skipped',
  'accepted',
  'rejected',
  'linked',
  'stale',
];

/*
 * Status labels describe the review decision: an accepted item can keep its
 * status after a split undoes its merge, so it does not mean "currently merged".
 */
const STATUS_WORDS: Record<string, string> = {
  open: 'Waiting',
  skipped: 'Skipped',
  accepted: 'Decided: same person',
  rejected: 'Decided: not the same',
  linked: 'Merged outside review',
  stale: 'No longer likely',
};

export function QueueList(props: QueueListProps) {
  const { items, selectedId, onSelect } = props;
  const scroller = useRef<HTMLElement>(null);
  const find = useRef<HTMLInputElement>(null);
  const prefix = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  useLayoutEffect(() => {
    const element = prefix.current;
    if (!element) return;
    const measure = () => setScrollMargin(element.getBoundingClientRect().height);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const [finding, setFinding] = useState(false);

  // Opening the box and then having to click it would be two actions for one
  // intention. Focusing on the next frame rather than on the click keeps the
  // element that fires the state change out of the way of the one that takes
  // the focus.
  useEffect(() => {
    if (finding) find.current?.focus();
  }, [finding]);

  /*
   * The list takes focus on mount so J/K and M/N/S work as soon as the queue
   * opens. Taking focus on every render would fight the find box and dialogs.
   */
  const focused = useRef(false);
  useEffect(() => {
    if (focused.current) return;
    focused.current = true;
    scroller.current?.focus({ preventScroll: true });
  }, []);

  const virtualised = items.length > VIRTUAL_ABOVE;
  const virtual = useVirtualizer({
    count: virtualised ? items.length : 0,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 8,
    scrollMargin,
    /*
     * A size to work from before the scroller has been measured.
     *
     * Without it the first render computes a zero-height window and paints no
     * rows, and the list only appears once the ResizeObserver fires — a visible
     * flash in a browser, and nothing at all in an environment that has no
     * ResizeObserver, which is what a jsdom test is. The real measurement
     * replaces this the moment it arrives.
     */
    initialRect: { width: QUEUE_WIDTH, height: 900 },
  });

  /**
   * Keep the selected row in view when J/K move it. The virtual list has to be
   * told; the plain one is scrolled by the element itself, which is both
   * simpler and the only thing that works when the rows are real DOM.
   */
  const selectedIndex = items.findIndex((i) => i.id === selectedId);
  const selectedItem =
    items[selectedIndex] ?? props.laneItems?.find((item) => item.id === selectedId);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Resizing the preceding lane moves the selected row even when its index is unchanged.
  useEffect(() => {
    if (!selectedId) return;
    if (virtualised && selectedIndex >= 0) {
      virtual.scrollToIndex(selectedIndex, { align: 'auto' });
      return;
    }
    scroller.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selectedId, selectedIndex, virtual, virtualised, scrollMargin]);

  return (
    <div className="flex w-queue shrink-0 flex-col border-r border-rule">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-rule px-4 py-3">
        <label className="flex h-control items-center gap-1.5 rounded-control border border-rule px-2.5 text-base text-ink">
          <FilterIcon />
          <span className="sr-only">Which items</span>
          <select
            className="cursor-pointer appearance-none bg-transparent text-base text-ink outline-none"
            value={props.filter.status}
            disabled={props.batchBusy}
            onChange={(e) =>
              props.onFilter({ ...props.filter, status: e.target.value as QueueFilter['status'] })
            }
          >
            {STATUSES.map((status) => (
              <option key={status} value={status}>
                {STATUS_WORDS[status] ?? status}
              </option>
            ))}
          </select>
          <ChevronDown />
        </label>
        <label className="flex h-control items-center gap-1.5 rounded-control border border-rule px-2.5 text-base text-ink">
          <span className="sr-only">Score floor</span>
          <select
            className="cursor-pointer appearance-none bg-transparent text-base text-ink outline-none"
            value={props.filter.minScore ?? ''}
            onChange={(e) => {
              const { minScore: _dropped, ...rest } = props.filter;
              props.onFilter(
                e.target.value === '' ? rest : { ...rest, minScore: Number(e.target.value) },
              );
            }}
          >
            {SORTS.map((sort) => (
              <option key={sort.label} value={sort.minScore ?? ''}>
                {sort.label}
              </option>
            ))}
            {/*
             * The route accepts any floor from 0 to 1. Show a custom floor in
             * the menu so its label stays accurate and the reviewer can remove
             * it.
             */}
            {props.filter.minScore !== undefined &&
              !SORTS.some((sort) => sort.minScore === props.filter.minScore) && (
                <option value={props.filter.minScore}>
                  Only {percent(props.filter.minScore)} and up
                </option>
              )}
          </select>
          <ChevronDown />
        </label>
        {/*
         * The find box follows the sort menu and takes the remaining width when
         * open; a fixed width would overflow a narrower queue. It filters
         * visible rows. Bulk acceptance belongs to the header button and `B`,
         * not the search icon.
         */}
        {finding || props.query !== '' ? (
          <SearchInput
            ref={find}
            label="Find in the loaded pairs"
            value={props.query}
            onChange={(e) => props.onQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                props.onQuery('');
                setFinding(false);
              }
            }}
            onBlur={() => props.query === '' && setFinding(false)}
            placeholder="Find a pair"
            className="w-full"
          />
        ) : (
          <Control
            className="size-control shrink-0 justify-center p-0"
            onClick={() => setFinding(true)}
            title="Find in the loaded pairs"
            aria-label="Find in the loaded pairs"
          >
            <SearchIcon />
          </Control>
        )}
      </div>

      {/* One navigation entry point; checkboxes remain independent native controls. */}
      <section
        ref={scroller}
        className="grow overflow-y-auto outline-none"
        data-testid="queue-scroller"
        aria-label="Pairs to review"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: The queue is the J/K and arrow-key navigation entry point.
        tabIndex={0}
      >
        <span className="sr-only" aria-live="polite">
          {selectedItem ? `Selected pair: ${pairTitle(selectedItem)}` : ''}
        </span>
        <div ref={prefix} data-queue-prefix>
          {props.lane}
          {props.filter.status === 'open' && (
            <div className="flex items-center justify-between border-b border-rule px-4 pt-4 pb-2">
              <span className="text-base font-semibold text-ink">
                Needs judgement{' '}
                <span className="text-fine font-normal text-muted">
                  · {props.judgementTotal ?? '—'}
                </span>
              </span>
              <span className="text-fine text-muted">one at a time</span>
            </div>
          )}
          {props.loading && items.length === 0 && <QueueSkeleton />}
          {items.length === 0 &&
            !props.loading &&
            (props.failed ? (
              <p className="px-4 py-6 text-fine text-muted">
                Could not read the queue. Try again.
                <button type="button" className="ml-2 text-accent-text" onClick={props.onRetry}>
                  Retry
                </button>
              </p>
            ) : props.query === '' ? (
              <p className="px-4 py-6 text-fine text-muted">
                {props.filter.status !== 'open'
                  ? queueSummary(props.filter.status, 0)
                  : props.total > 0
                    ? 'Everything left is in the lane above.'
                    : 'Nothing waiting.'}
              </p>
            ) : (
              <p className="px-4 py-6 text-fine text-muted">
                Nothing in the {props.loaded} pair{props.loaded === 1 ? '' : 's'} loaded so far
                matches “{props.query}”. Show more, then look again.
              </p>
            ))}
        </div>
        {/*
         * Plain divs rather than a `ul`/`li` pair: a listbox's only permitted
         * children are options and groups, and a `listitem` between the two
         * makes the row's `option` role unreachable to a screen reader —
         * markup that reads as a list to a validator and as nothing at all to
         * the person it was added for.
         */}
        {virtualised ? (
          <div className="relative w-full" style={{ height: `${virtual.getTotalSize()}px` }}>
            {virtual.getVirtualItems().map((row) => {
              const item = items[row.index];
              if (item === undefined) return null;
              return (
                <div
                  key={item.id}
                  className="absolute top-0 left-0 w-full"
                  style={{
                    height: `${row.size}px`,
                    transform: `translateY(${row.start - scrollMargin}px)`,
                  }}
                >
                  <QueueRow
                    item={item}
                    selected={item.id === selectedId}
                    onSelect={() => onSelect(item.id)}
                  />
                </div>
              );
            })}
          </div>
        ) : (
          <div className="w-full">
            {items.map((item) => (
              <div key={item.id} style={{ height: `${ROW_HEIGHT}px` }}>
                <QueueRow
                  item={item}
                  selected={item.id === selectedId}
                  onSelect={() => onSelect(item.id)}
                />
              </div>
            ))}
          </div>
        )}
        {props.hasMore && (
          <button
            type="button"
            className="w-full border-b border-rule py-2.5 pl-10 text-left text-fine text-accent-text hover:underline"
            onClick={props.onShowMore}
            disabled={props.loading}
          >
            {props.loading ? 'Loading…' : 'Show more'}
          </button>
        )}
      </section>

      <div className="flex items-center justify-between border-t border-rule px-4 py-2.5">
        <span className="whitespace-nowrap text-fine text-muted">
          {props.query === ''
            ? `${props.filter.status === 'open' ? `${props.total} left` : pairCount(props.filter.status, props.total)}${props.decidedToday === undefined ? '' : ` · ${props.decidedToday} decided today`}`
            : `${items.length} of the ${props.loaded} loaded`}
        </span>
      </div>
    </div>
  );
}

export function QueueRow({
  item,
  selected,
  onSelect,
}: {
  item: ReviewItem;
  selected: boolean;
  onSelect: () => void;
}) {
  const search = useSearch({ from: '/review' });
  const parameters = new URLSearchParams();
  for (const [key, value] of Object.entries({ ...search, item: item.id })) {
    if (value !== undefined) parameters.set(key, String(value));
  }
  return (
    <a
      href={`?${parameters}`}
      tabIndex={selected ? 0 : -1}
      id={`queue-${item.id}`}
      aria-current={selected ? 'true' : undefined}
      onClick={(event) => {
        if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          onSelect();
        }
      }}
      className={cx(
        'flex h-full min-w-0 w-full items-center gap-2.5 border-b border-l-[3px] border-rule py-2 pl-10 pr-4 text-left',
        selected ? 'border-l-accent bg-accent-wash' : 'border-l-transparent hover:bg-wash/60',
      )}
    >
      <span className="flex min-w-0 grow flex-col gap-[3px]">
        <span
          className={cx('truncate text-row text-ink', selected && 'font-semibold')}
          title={pairTitle(item)}
        >
          {pairTitle(item)}
        </span>
        <span className="truncate text-fine text-muted" title={reasonLine(item)}>
          {reasonLine(item)}
        </span>
      </span>
      <span
        className={cx(
          'w-9 shrink-0 whitespace-nowrap text-right font-mono text-fine',
          item.score < 0.65 ? 'text-muted' : 'text-ink',
        )}
      >
        {Math.floor(item.score * 100)}%
      </span>
    </a>
  );
}

export function QueueSkeleton() {
  return (
    <div role="status" aria-label="Loading pairs">
      {[0, 1, 2].map((key) => (
        <div
          key={key}
          style={{ height: ROW_HEIGHT }}
          className="flex items-center gap-3 border-b border-rule px-4"
        >
          <span className="h-3 w-3/4 rounded-chip bg-wash" />
          <span className="h-3 w-8 rounded-chip bg-wash" />
        </div>
      ))}
    </div>
  );
}
