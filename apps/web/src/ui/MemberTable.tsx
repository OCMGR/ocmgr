/**
 * The member table: one component, three screens (ADR 0036).
 *
 * Members, a segment's Members tab and an organisation's People are the same
 * question asked of three different sets, so they are one table rather than
 * three copies that drift — the column rules, the Accounts chip budget, the
 * sortable headers, the keyboard walk between rows and the checkbox column
 * (decision 5) all live here once. A screen hands it a page of rows and
 * says which columns are on; everything it knows about a *row* is in this file.
 *
 * Three shared constraints:
 *
 * - **Column preferences are per person, workspace and screen.** Custom
 *   fields belong to one workspace. Hiding Tags on a segment does not hide
 *   it on Members.
 * - **The table is a real table.** `<table>` with a `<caption>`, row links that
 *   are anchors, and arrow-key navigation between rows — a grid of divs looks
 *   the same and is unusable with a screen reader.
 * - **A header sorts only where a sort exists.** Person is "Name, A–Z",
 *   Activity is "Most active first", Last seen is "Recently seen first". The
 *   other columns are not sortable, and their headers are not buttons that
 *   pretend otherwise.
 */

import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type ReactNode, useEffect, useState } from 'react';
import { workspaceStorageKey } from '../api/browser-session.js';
import type { MemberRow } from '../api/client.js';
import type { MemberInclude } from '../api/queries/keys.js';
import type { MemberSort } from '../api/queries.js';
import { counted } from '../lib/counted.js';
import { accountSource, accountSourceTitle } from '../lib/language.js';
import { shortAgo } from '../lib/since.js';
import type { MemberSelection } from './MemberBulk.js';
import { Avatar, cx, SourceChip, Tag } from './primitives.js';
import { grouped } from './Shell.js';
import { Skeleton } from './Skeleton.js';
import { Sparkline } from './Sparkline.js';
import { useRowLinks } from './useRowLinks.js';

/** The columns a person can turn off. `person` is not one of them. */
export const MEMBER_COLUMNS = [
  { key: 'organisation', label: 'Organization' },
  { key: 'accounts', label: 'Accounts' },
  { key: 'tags', label: 'Tags' },
  { key: 'segments', label: 'Segments' },
  { key: 'activity', label: 'Activity · 12 weeks' },
  { key: 'lastSeen', label: 'Last seen' },
] as const;

export type MemberColumn = (typeof MEMBER_COLUMNS)[number]['key'];

/**
 * Named placeholder rows, so the skeleton's keys are values rather than array
 * indices — React's list rules do not care that the list is throwaway, and
 * neither does the linter.
 */
const SKELETON_ROWS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] as const;

/**
 * A per-person column choice, in this browser.
 *
 * `localStorage` throws outright in a few contexts — a private window with site
 * data blocked, a thumbnailer — and a table that fails to render because
 * somebody's browser will not remember which columns they like is a bad trade.
 * Every read and write is wrapped, and the fallback is "all of them".
 *
 * `defaultHidden` is what a column starts as for somebody who has never
 * touched the picker: the custom-field columns are opt-in, because a workspace
 * with forty imported fields should not open onto a table forty columns wide.
 */
function useSavedColumns(key: string, defaultHidden: readonly string[]) {
  const storageKey = workspaceStorageKey(useQueryClient(), key);
  const [columns, setColumns] = useState<string[]>(() => {
    try {
      if (!storageKey) return [...defaultHidden];
      const raw = globalThis.localStorage?.getItem(storageKey);
      if (raw === null || raw === undefined) return [...defaultHidden];
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter((c): c is string => typeof c === 'string')
        : [...defaultHidden];
    } catch {
      return [...defaultHidden];
    }
  });
  useEffect(() => {
    try {
      if (storageKey) globalThis.localStorage?.setItem(storageKey, JSON.stringify(columns));
    } catch {
      // Nothing to do and nothing to tell the person: the table still works.
    }
  }, [storageKey, columns]);
  return [columns, setColumns] as const;
}

export function useColumns(
  storageKey: string,
  all: readonly string[],
  defaultHidden: readonly string[] = [],
) {
  const [hidden, setHidden] = useSavedColumns(storageKey, defaultHidden);
  const shown = (key: string) => !hidden.includes(key);
  const toggle = (key: string) =>
    setHidden((h) => (h.includes(key) ? h.filter((k) => k !== key) : [...h, key]));
  /*
   * `key` is the stable thing to depend on. `shown` is a fresh closure every
   * render, so a `useMemo` keyed on the returned object recomputes for ever —
   * and when what it computes is a query's `include`, "for ever" means a
   * request on every render.
   */
  return { shown, toggle, all, key: [...hidden].sort().join(',') };
}

export interface Columns {
  shown(key: string): boolean;
}

/**
 * Columns that are off until somebody turns them on — the workspace's custom
 * fields (ADR 0036, decision 10). The opposite bookkeeping to `useColumns`:
 * this remembers what is *on*, so a field an import defines tomorrow does not
 * appear in everybody's table unasked.
 */
export function useOptInColumns(storageKey: string) {
  const [on, setOn] = useSavedColumns(storageKey, []);
  return {
    on,
    shown: (key: string) => on.includes(key),
    toggle: (key: string) =>
      setOn((current) =>
        current.includes(key) ? current.filter((k) => k !== key) : [...current, key],
      ),
  };
}

/** A custom field as a table column: its value on the row, or a dash. */
export function customFieldColumn(field: { key: string; name: string }): ExtraColumn {
  return {
    key: `custom:${field.key}`,
    label: field.name,
    width: 'w-[160px]',
    render: (member) => {
      const value = member.customFields?.[field.key];
      return value === undefined || value === null || value === '' ? (
        <span className="text-fine text-faint">—</span>
      ) : (
        <span className="block max-w-[160px] truncate text-cell text-ink" title={value}>
          {value}
        </span>
      );
    },
  };
}

/**
 * The `include` a page of this table needs: only the columns on screen.
 *
 * `include` is what widens the query behind `/v1/members` — the twelve-week
 * histogram is a grouped scan and `review` is a join — so a column somebody
 * turned off should stop costing them. It is part of the cache key for the
 * same reason: two different projections are two different answers.
 */
export function memberInclude(columns: Columns): MemberInclude[] {
  return [
    'title',
    ...(columns.shown('organisation') ? (['organisation'] as const) : []),
    // The chip row is the accounts *and* the matcher's open proposal.
    ...(columns.shown('accounts') ? (['accounts', 'review'] as const) : []),
    ...(columns.shown('tags') ? (['tags'] as const) : []),
    // `segments` is a join onto the materialised memberships, so it is asked
    // for only when the column is on — the same rule the histogram follows.
    ...(columns.shown('segments') ? (['segments'] as const) : []),
    ...(columns.shown('activity') ? (['activity'] as const) : []),
  ];
}

/** Which header sorts by what: only the three columns a sort exists for. */
const SORTABLE: Partial<Record<'person' | MemberColumn, MemberSort>> = {
  person: 'name',
  activity: 'most_active',
  lastSeen: 'last_seen',
};

/** An extra column a screen adds after the standard ones — a segment's Status. */
export interface ExtraColumn {
  key: string;
  label: string;
  width: string;
  render: (member: MemberRow) => ReactNode;
}

export interface MemberTableProps {
  members: MemberRow[];
  columns: Columns;
  pending: boolean;
  error: Error | null;
  empty: string;
  /** Segment name (lowercased) to id, so a chip can link to its segment. */
  segmentIds: Map<string, string>;
  /** What the rows are for a screen reader: "Members", "People in Acme". */
  caption: string;
  /** The applied sort, and what a sortable header does when it is pressed. */
  sort?: MemberSort | undefined;
  onSort?: ((sort: MemberSort) => void) | undefined;
  /** Columns after the standard ones, in order. */
  extra?: readonly ExtraColumn[];
  /**
   * A checkbox column, and what it ticks (ADR 0036, decision 5). Absent, the
   * table has no checkboxes at all — a list nobody can act on in bulk should
   * not offer to select anything.
   */
  selection?: MemberSelection | undefined;
}

export function MemberTable({
  members,
  columns,
  pending,
  error,
  empty,
  segmentIds,
  caption,
  sort,
  onSort,
  extra = [],
  selection,
}: MemberTableProps) {
  const body = useRowLinks();
  const pageIds = members.map((m) => m.memberId);
  const pageSelected =
    selection !== undefined && pageIds.length > 0 && pageIds.every((id) => selection.ids.has(id));
  /*
   * Count only visible columns. An excessive `colSpan` makes a screen reader
   * announce columns that do not exist and widens the table, stretching the
   * header lanes when skeleton or empty rows render.
   */
  const span =
    1 +
    (selection === undefined ? 0 : 1) +
    MEMBER_COLUMNS.filter((c) => columns.shown(c.key)).length +
    extra.length;

  if (error !== null) {
    return (
      <div className="grow overflow-y-auto px-6 py-6">
        <p className="text-nav text-ink">{error.message}</p>
      </div>
    );
  }

  const head = (key: 'person' | MemberColumn, label: string, className: string) => (
    <Th key={key} className={className} sortBy={SORTABLE[key]} sort={sort} onSort={onSort}>
      {label}
    </Th>
  );

  return (
    <div className="min-w-0 grow overflow-x-auto">
      <table
        className="w-full table-fixed border-collapse"
        style={{ minWidth: 180 + (selection ? 40 : 0) + (span - 1 - (selection ? 1 : 0)) * 80 }}
      >
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="h-thead border-b border-rule text-left">
            {selection !== undefined && (
              <th scope="col" className="w-10 pl-3">
                <input
                  type="checkbox"
                  aria-label="Select everyone on this page"
                  checked={pageSelected}
                  onChange={(e) => selection.setPage(pageIds, e.target.checked)}
                  className="accent-accent"
                />
              </th>
            )}
            {head('person', 'Person', selection === undefined ? 'w-[20%] pl-6' : 'w-[20%]')}
            {columns.shown('organisation') && head('organisation', 'Organization', 'w-auto')}
            {columns.shown('accounts') && head('accounts', 'Accounts', 'w-auto')}
            {columns.shown('tags') && head('tags', 'Tags', 'w-auto')}
            {columns.shown('segments') && head('segments', 'Segments', 'w-auto')}
            {columns.shown('activity') && head('activity', 'Activity · 12 weeks', 'w-[16%]')}
            {extra.map((c) => (
              <Th key={c.key} className={c.width}>
                {c.label}
              </Th>
            ))}
            {columns.shown('lastSeen') && head('lastSeen', 'Last seen', 'w-[8%] pr-2 text-right')}
          </tr>
        </thead>
        <tbody ref={body}>
          {pending &&
            members.length === 0 &&
            // Skeleton rows rather than a spinner: the table's height is the
            // page's height, and a spinner in the middle of an empty grid makes
            // the whole layout jump when the rows arrive.
            SKELETON_ROWS.map((row) => (
              <tr key={row} className="h-row border-b border-rule">
                <td className="pl-6" colSpan={span}>
                  <span className="flex items-center gap-2.5">
                    <Skeleton round className="size-8 shrink-0" />
                    <Skeleton className="h-3.5 w-48" />
                  </span>
                </td>
              </tr>
            ))}
          {!pending && members.length === 0 && (
            <tr>
              <td colSpan={span} className="px-6 py-8 text-base text-muted">
                {empty}
              </td>
            </tr>
          )}
          {members.map((m) => (
            <Row
              key={m.memberId}
              member={m}
              columns={columns}
              segmentIds={segmentIds}
              extra={extra}
              selection={selection}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * A column header, and a sort button when the column has a sort.
 *
 * The button is the header's own text with a direction mark beside the one
 * applied; it is not `pressable`, because it is type in a table header rather
 * than a button-shaped control, and a header that shrank under the pointer
 * would read as a row reacting.
 */
function Th({
  children,
  className,
  sortBy,
  sort,
  onSort,
}: {
  children: ReactNode;
  className?: string;
  sortBy?: MemberSort | undefined;
  sort?: MemberSort | undefined;
  onSort?: ((sort: MemberSort) => void) | undefined;
}) {
  const sorted = sortBy !== undefined && sort === sortBy;
  return (
    <th
      scope="col"
      aria-sort={sorted ? (sortBy === 'name' ? 'ascending' : 'descending') : undefined}
      className={cx('pr-2 text-fine [overflow-wrap:normal] font-normal text-muted', className)}
    >
      {sortBy === undefined || onSort === undefined ? (
        children
      ) : (
        <button
          type="button"
          onClick={() => onSort(sortBy)}
          className={cx('inline-flex items-center gap-1 hover:text-ink', sorted && 'text-ink')}
        >
          {children}
          {sorted && <span aria-hidden="true">{sortBy === 'name' ? '↑' : '↓'}</span>}
        </button>
      )}
    </th>
  );
}

/**
 * The segment names on a row.
 *
 * Read off the row defensively: the member *view* returns objects and a member
 * *row* returns names, and the chip renderer should not have to know which one
 * it was handed.
 */
function rowSegments(member: MemberRow): string[] {
  const value = (member as { segments?: unknown }).segments;
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry === 'string') return [entry];
    const name = (entry as { name?: unknown } | null)?.name;
    return typeof name === 'string' ? [name] : [];
  });
}

/**
 * How many source chips the Accounts column can show, by the *width* of their
 * labels rather than by a count of them.
 *
 * A fixed count cannot fit labels of different lengths into the 200px column:
 * `Slack GitHub +2` fits where `Discourse Enrichment CSV import` would clip.
 * Lay in chips until the next one would not fit, then count the hidden ones
 * instead of cutting a label through the middle.
 *
 * The unit is characters rather than pixels because a cell cannot be measured
 * while it is being rendered. 26 is the 200px column, less its right padding,
 * over the ~6.6px of a character at the badge size; a chip costs its label
 * plus three for its own padding, border and the gap after it — the bare count
 * costs one, having no border. `+1 to review` is reserved out of the budget
 * first: the matcher's open proposal is the one chip that must never be the
 * one dropped.
 *
 * The count reserves the width of the count that will be *drawn*, which is how
 * many are hidden. One chip is always shown, so that is at most one short of
 * the whole list: reserving `+10` on ten accounts would waste a character
 * because the count can only reach `+9`, potentially hiding a chip that fits.
 */
const ACCOUNTS_BUDGET = 26;
const chipWidth = (label: string): number => label.length + 3;
// A 12px source icon and its gap occupy about three more character units.
const accountWidth = (label: string): number => chipWidth(label) + 3;

export function accountsShown(labels: readonly string[], pending: number): number {
  const budget = ACCOUNTS_BUDGET - (pending > 0 ? chipWidth(`+${pending} to review`) : 0);
  if (labels.reduce((total, label) => total + accountWidth(label), 0) <= budget)
    return labels.length;
  // Something will be hidden, so the count is part of the width from here on —
  // and the widest it can read is one short of the list, the chip it sits after.
  let used = `+${labels.length - 1}`.length + 1;
  let shown = 0;
  for (const label of labels) {
    if (shown > 0 && used + accountWidth(label) > budget) break;
    used += accountWidth(label);
    shown += 1;
  }
  return shown;
}

function Row({
  member,
  columns,
  segmentIds,
  extra,
  selection,
}: {
  member: MemberRow;
  columns: Columns;
  segmentIds: Map<string, string>;
  extra: readonly ExtraColumn[];
  selection: MemberSelection | undefined;
}) {
  const name = member.name ?? member.handle ?? 'Unnamed';
  const weeks = member.activity12w ?? [];
  const pending = member.pendingReview ?? 0;
  const accounts = member.accounts ?? [];
  // By connection name where the row carries one, so two
  // generic webhooks are two labels rather than "Push API" twice.
  const shownAccounts = accountsShown(accounts.map(accountSource), pending);
  const selected = selection?.ids.has(member.memberId) === true;
  return (
    <tr
      className={cx(
        'h-row cursor-pointer border-b border-rule',
        selected ? 'bg-accent-wash' : 'hover:bg-wash',
      )}
    >
      {selection !== undefined && (
        <td className="py-2 pl-3 align-middle">
          <input
            type="checkbox"
            data-row-select
            aria-label={`Select ${name}`}
            checked={selected}
            onChange={() => selection.toggle(member.memberId)}
            className="accent-accent"
          />
        </td>
      )}
      <td className={cx('py-2 pr-4 align-middle', selection === undefined && 'pl-6')}>
        <Link
          to="/members/$id"
          params={{ id: member.memberId }}
          data-row-link
          className="flex items-center gap-2.5"
        >
          <Avatar name={name} memberId={member.memberId} hasAvatar={member.hasAvatar} />
          <span className="flex min-w-0 flex-col gap-[2px]">
            <span className="truncate text-row font-medium text-ink">{name}</span>
            {member.title !== undefined && (
              <span className="truncate text-fine text-muted">{member.title}</span>
            )}
          </span>
        </Link>
      </td>
      {columns.shown('organisation') && (
        <td className="py-2 pr-4 align-middle text-cell text-ink">
          {member.organisation === undefined ? (
            <span className="text-muted">Independent</span>
          ) : (
            <Link
              to="/organisations/$key"
              params={{ key: member.organisation.key ?? member.organisation.id }}
              className="truncate hover:underline"
            >
              {member.organisation.name}
            </Link>
          )}
        </td>
      )}
      {columns.shown('accounts') && (
        <td className="py-2 pr-4 align-middle">
          {/*
           * One line at the width this table is drawn for, and never a cut
           * chip below it: `accountsShown` caps the cell at what fits the
           * 200px column, and `flex-wrap` is what happens instead of clipping
           * when the column is narrower than that. The proposal is never the
           * chip that gets dropped — it is the one asking for a decision.
           */}
          <span className="flex flex-wrap items-center gap-1.5">
            {accounts.slice(0, shownAccounts).map((a) => (
              <SourceChip key={a.identityId} kind={a.source} title={accountSourceTitle(a)}>
                {accountSource(a)}
              </SourceChip>
            ))}
            {accounts.length > shownAccounts && (
              <span
                className="shrink-0 text-fine text-muted"
                title={accounts.map(accountSource).join(', ')}
              >
                +{accounts.length - shownAccounts}
              </span>
            )}
            {pending > 0 && <SourceChip lead>+{pending} to review</SourceChip>}
          </span>
        </td>
      )}
      {columns.shown('tags') && (
        <td className="py-2 pr-4 align-middle">
          <span className="flex flex-nowrap items-center gap-1.5 overflow-hidden">
            {(member.tags ?? []).slice(0, 3).map((t) => (
              <Tag key={t}>{t}</Tag>
            ))}
            {(member.tags ?? []).length > 3 && (
              <span className="shrink-0 text-fine text-muted">
                +{(member.tags ?? []).length - 3}
              </span>
            )}
          </span>
        </td>
      )}
      {columns.shown('segments') && (
        <td className="py-2 pr-4 align-middle">
          {/*
           * Names, because that is what the row carries. A chip links to the
           * segment when the workspace's segment list has been read and can
           * turn the name into an id; without it the name is still the truth
           * about this person and is rendered as one.
           */}
          <span className="flex flex-nowrap items-center gap-1.5 overflow-hidden">
            {rowSegments(member)
              .slice(0, 2)
              .map((segment) => {
                const id = segmentIds.get(segment.toLowerCase());
                return id === undefined ? (
                  <Tag key={segment}>{segment}</Tag>
                ) : (
                  <Link
                    key={segment}
                    to="/segments"
                    search={{ open: id, tab: 'filter' }}
                    className="inline-flex max-w-full items-center rounded-chip bg-wash px-[7px] py-[2px] text-badge text-ink hover:bg-rule"
                  >
                    <span className="truncate">{segment}</span>
                  </Link>
                );
              })}
            {rowSegments(member).length > 2 && (
              <span
                className="shrink-0 text-fine text-muted"
                title={rowSegments(member).join(', ')}
              >
                +{rowSegments(member).length - 2}
              </span>
            )}
          </span>
        </td>
      )}
      {columns.shown('activity') && (
        <td className="py-2 pr-4 align-middle">
          <span className="flex items-center gap-2">
            <Sparkline
              values={weeks}
              label={`${counted(member.activityCount ?? 0, 'event')} over twelve weeks`}
              tone="quiet"
            />
            <span className="ml-auto shrink-0 whitespace-nowrap text-row font-semibold text-ink tabular-nums">
              {grouped(member.activityCount ?? 0)}
            </span>
          </span>
        </td>
      )}
      {extra.map((c) => (
        <td key={c.key} className="py-2 pr-4 align-middle">
          {c.render(member)}
        </td>
      ))}
      {columns.shown('lastSeen') && (
        <td className="py-2 pr-2 text-right align-middle text-cell whitespace-nowrap text-muted">
          {shortAgo(member.lastSeen)}
        </td>
      )}
    </tr>
  );
}
