/**
 * A segment's Members tab: the set, walked (ADR 0036, decision 1).
 *
 * The same table Members draws (`ui/MemberTable.tsx`), narrowed by `segment` —
 * which the server reads off the materialised membership, so the rows are
 * exactly the people the segment's `memberCount` counts, the ones somebody
 * added by hand included.
 *
 * Above it, one row of status filters (decision 6): All, each status in the
 * segment's vocabulary, each with its count, an Include snoozed toggle, then a search
 * inside the segment. Every count is the server's `total` for that narrowing,
 * asked with `limit: 1`, so a number on a chip is the number of rows the chip
 * would show. "No status" is not offered: `segment_status` takes a key, and a
 * chip whose rows the server cannot return would be a count nobody can open.
 *
 * Staff are left out unless somebody asks for them, like every headline in the
 * product. The segment's own count (in the hero) is the segment's, because who
 * is in a segment is what its definition says; the chips here are the
 * community's.
 */

import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { MemberRow } from '../api/client.js';
import { api, unwrap } from '../api/client.js';
import { useCanWrite } from '../api/permissions.js';
import { type MembersFilter, memberQuery, useMembersTable } from '../api/queries.js';
import {
  type SegmentStatusDef,
  useSegmentStatus,
  useSegments,
  useSetSegmentStatus,
} from '../api/segments.js';
import { counted } from '../lib/counted.js';
import { isEnter } from '../lib/enter.js';
import { memberTotalLabel } from '../lib/member-total.js';
import { localInstant } from '../lib/since.js';
import { SearchInput, TextInput } from '../ui/Field.js';
import { ErrorLine } from '../ui/FormMessage.js';
import { SelectionBar, useForgetDeparted, useMemberSelection } from '../ui/MemberBulk.js';
import { MEMBER_COLUMNS, MemberTable, memberInclude, useColumns } from '../ui/MemberTable.js';
import { Control, cx, FilterToggle, Menu, MenuItem } from '../ui/primitives.js';
import { grouped } from '../ui/Shell.js';
import { Sparkline } from '../ui/Sparkline.js';
import { StatusPill } from '../ui/StatusChip.js';
import { useToast } from '../ui/Toast.js';

/** What the Members tab is narrowed to. Held by the page, so Export can follow it. */
export interface SegmentMembersView {
  withTeam: boolean;
  onlyTeam?: boolean | undefined;
  /** Only the people with this status (ADR 0036, decision 6). */
  onlyStatus?: string | undefined;
  showSnoozed: boolean;
  /** Free text inside the segment. */
  query: string;
}

export const DEFAULT_MEMBERS_VIEW: SegmentMembersView = {
  withTeam: false,
  showSnoozed: false,
  query: '',
};

/** The table's filter, and the export's: the two cannot disagree. */
export function segmentMembersFilter(id: string, view: SegmentMembersView): MembersFilter {
  return {
    segment: id,
    showSnoozed: view.showSnoozed,
    team: view.onlyTeam ? true : view.withTeam ? undefined : false,
    ...(view.onlyStatus !== undefined ? { segmentStatus: view.onlyStatus } : {}),
    ...(view.query.trim() !== '' ? { query: view.query.trim() } : {}),
    sort: 'last_seen',
  };
}

/**
 * How many people one narrowing of the segment holds: the server's `total`,
 * one row asked for. Keyed under `members-table` so every write that moves a
 * member row (a status, a snooze, a walk) moves these counts too.
 */
export function useSegmentCount(filter: MembersFilter, enabled = true) {
  const query = memberQuery(filter);
  return useQuery<string, Error>({
    enabled,
    queryKey: ['members-table', 'segment-count', query],
    queryFn: async ({ signal }) =>
      memberTotalLabel(
        unwrap(
          await api.GET('/v1/members', {
            params: { query: { ...query, limit: 1 } },
            signal,
          }),
        ),
        false,
      ),
  });
}

export function SegmentMembers({
  id,
  view,
  onView,
  onAddStatus,
}: {
  id: string;
  view: SegmentMembersView;
  onView: (next: SegmentMembersView) => void;
  /** Adds a status to the segment's vocabulary and saves it. */
  onAddStatus?: ((label: string) => Promise<void>) | undefined;
}) {
  const status = useSegmentStatus(id);
  const [snoozeUntil, setSnoozeUntil] = useState('');
  const snoozeAt = localInstant(snoozeUntil);
  const walking =
    status.data !== undefined &&
    !status.data.broken &&
    (status.data.refresh?.inProgress === true || status.data.evaluatedAt == null);
  const vocabulary = (status.data?.statuses ?? []) as SegmentStatusDef[];
  const setStatus = useSetSegmentStatus();
  const canWrite = useCanWrite();
  const toast = useToast();
  /*
   * One outcome per change. `mutate`'s per-call callbacks belong to the latest
   * call only, so each status change needs its own promise to preserve its
   * toast and any refusal.
   */
  const change = (
    input: Parameters<typeof setStatus.mutateAsync>[0],
    done: () => void,
    asError?: 'error',
  ) =>
    void setStatus.mutateAsync(input).then(done, (e: unknown) =>
      toast({
        message: e instanceof Error ? e.message : String(e),
        ...(asError === undefined ? {} : { tone: 'error' as const }),
      }),
    );

  const { withTeam, onlyStatus, showSnoozed } = view;
  const filter = useMemo(() => segmentMembersFilter(id, view), [id, view]);
  // Default to Organisation, Status, Activity and Last seen. Status and
  // Activity are extra columns so they stay together when other columns are added.
  const columns = useColumns(
    'ocmgr.columns.segment-members',
    MEMBER_COLUMNS.map((c) => c.key),
    ['accounts', 'tags', 'segments'],
  );
  const showSegments = columns.shown('segments');
  const segmentList = useSegments('', showSegments);
  const segmentIds = useMemo(
    () => new Map((segmentList.data?.segments ?? []).map((s) => [s.name.toLowerCase(), s.id])),
    [segmentList.data],
  );
  // The status column is always on here: it is what this tab has that Members does not.
  const include = [...memberInclude(columns), 'status' as const];
  const query = useMembersTable(filter, include);
  const selection = useMemberSelection();
  const clearSelection = selection.clear;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new scope is a new list.
  useEffect(
    () => clearSelection(),
    [id, withTeam, onlyStatus, showSnoozed, view.query, view.onlyTeam],
  );
  const pages = query.data?.pages ?? [];
  const members = pages.flatMap((p) => p.members);
  const total = pages[0]?.total;
  useForgetDeparted(
    selection,
    JSON.stringify([filter, include]),
    query.data && !query.isFetching ? members.map((m) => m.memberId) : undefined,
  );

  const all = useSegmentCount({ ...filter, segmentStatus: undefined });
  const [search, setSearch] = useState(view.query);
  const latest = useRef(view);
  latest.current = view;
  useEffect(() => {
    if (search === latest.current.query) return;
    const timer = setTimeout(() => onView({ ...latest.current, query: search }), 300);
    return () => clearTimeout(timer);
  }, [search, onView]);

  const setStatusFor = (member: MemberRow, key: string | null) =>
    change({ segmentId: id, memberIds: [member.memberId], status: key }, () =>
      toast({
        message:
          key === null
            ? 'Status cleared.'
            : `Marked “${vocabulary.find((v) => v.key === key)?.label ?? key}”.`,
      }),
    );

  return (
    <>
      <div className="flex min-h-toolbar shrink-0 flex-wrap items-center gap-2 border-b border-rule px-6 py-2.5">
        <StatusFilter
          label="All"
          count={all.data}
          on={onlyStatus === undefined}
          onClick={() => onView({ ...view, onlyStatus: undefined })}
          testId="segment-members-all"
        />
        {vocabulary.map((v) => (
          <StatusCount
            key={v.key}
            def={v}
            filter={filter}
            on={onlyStatus === v.key}
            onClick={() =>
              onView({ ...view, onlyStatus: onlyStatus === v.key ? undefined : v.key })
            }
          />
        ))}
        <FilterToggle
          label="Include snoozed"
          on={showSnoozed}
          onChange={(on) => onView({ ...view, showSnoozed: on })}
        />
        {canWrite && onAddStatus !== undefined && vocabulary.length < 8 && (
          <AddStatus onAdd={onAddStatus} />
        )}
        <div className="grow" />
        <Menu label="Columns">
          {() =>
            MEMBER_COLUMNS.map((column) => (
              <MenuItem
                key={column.key}
                selected={columns.shown(column.key)}
                onClick={() => columns.toggle(column.key)}
              >
                {column.label}
              </MenuItem>
            ))
          }
        </Menu>
        <SearchInput
          label="Search in this segment"
          placeholder="Search this segment"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-[220px] shrink-0"
        />
      </div>

      <MemberTable
        members={members}
        columns={{ shown: (key) => key !== 'activity' && columns.shown(key) }}
        segmentIds={segmentIds}
        pending={query.isPending}
        error={query.error}
        caption={`The people in ${status.data?.name ?? 'this segment'}, with their status in it.`}
        selection={canWrite ? selection : undefined}
        extra={[
          {
            key: 'status',
            label: 'Status',
            // Reserve the pill's 140px plus the cell's right padding.
            width: 'w-[156px]',
            render: (m) => (
              <span className="inline-flex flex-col items-start gap-1">
                <StatusCell
                  member={m}
                  vocabulary={vocabulary}
                  onChange={(key) => setStatusFor(m, key)}
                />
                {m.snoozedUntil && (
                  <span className="text-fine text-muted">
                    Snoozed until {new Date(m.snoozedUntil).toLocaleDateString()}
                  </span>
                )}
              </span>
            ),
          },
          ...(columns.shown('activity')
            ? [
                {
                  key: 'activity',
                  label: 'Activity · 12 weeks',
                  width: 'w-[16%]',
                  render: (m: MemberRow) => (
                    <span className="flex items-center gap-3">
                      <Sparkline
                        values={m.activity12w ?? []}
                        label={`${counted(m.activityCount ?? 0, 'event')} over twelve weeks`}
                        quiet
                      />
                      <span className="ml-auto shrink-0 whitespace-nowrap text-row font-semibold text-ink tabular-nums">
                        {grouped(m.activityCount ?? 0)}
                      </span>
                    </span>
                  ),
                },
              ]
            : []),
        ]}
        empty={
          walking
            ? 'Finding who belongs in this segment…'
            : view.onlyTeam
              ? 'Nobody from your team is in this segment.'
              : withTeam
                ? 'Nobody is in this segment yet.'
                : 'Nobody from the community is in this segment.'
        }
      />

      {query.hasNextPage && (
        <div className="flex shrink-0 items-center gap-3 border-t border-rule px-6 py-3">
          <Control onClick={() => void query.fetchNextPage()} disabled={query.isFetching}>
            {query.isFetching ? 'Loading…' : 'Show more'}
          </Control>
          <span className="text-fine text-muted">
            {grouped(members.length)} of{' '}
            {pages[0] ? memberTotalLabel(pages[0], false) : grouped(members.length)} loaded
          </span>
        </div>
      )}

      <SelectionBar
        selection={selection}
        filter={filter}
        total={total}
        totalCapped={pages[0]?.totalCapped ?? false}
        segment={status.data === undefined ? undefined : { id, name: status.data.name }}
        extra={
          <>
            {selection.ids.size > 0 && selection.ids.size <= 500 && (
              <div className="flex items-center gap-2">
                <TextInput
                  type="datetime-local"
                  aria-label="Snooze until"
                  aria-invalid={!!snoozeUntil && !snoozeAt}
                  value={snoozeUntil}
                  onChange={(event) => setSnoozeUntil(event.target.value)}
                />
                {snoozeUntil && !snoozeAt && (
                  <ErrorLine as="span">Choose a valid local date and time.</ErrorLine>
                )}
                <Control
                  disabled={!snoozeAt || setStatus.isPending}
                  onClick={() => {
                    if (!snoozeAt) return;
                    change(
                      {
                        segmentId: id,
                        memberIds: [...selection.ids],
                        snooze_until: snoozeAt,
                      },
                      selection.clearIfUnchanged,
                      'error',
                    );
                  }}
                >
                  Snooze
                </Control>
                <Control
                  disabled={setStatus.isPending}
                  onClick={() =>
                    change(
                      { segmentId: id, memberIds: [...selection.ids], snooze_until: null },
                      selection.clearIfUnchanged,
                      'error',
                    )
                  }
                >
                  Clear snooze
                </Control>
              </div>
            )}
            {vocabulary.length > 0 && selection.ids.size <= 500 ? (
              <Menu label="Set status" align="left" placement="above">
                {(close) => (
                  <>
                    {vocabulary.map((v) => (
                      <MenuItem
                        key={v.key}
                        onClick={() => {
                          close();
                          change(
                            { segmentId: id, memberIds: [...selection.ids], status: v.key },
                            () => {
                              toast({
                                message: `Marked ${grouped(selection.ids.size)} “${v.label}”.`,
                              });
                              selection.clearIfUnchanged();
                            },
                          );
                        }}
                      >
                        {v.label}
                      </MenuItem>
                    ))}
                    <MenuItem
                      onClick={() => {
                        close();
                        change(
                          { segmentId: id, memberIds: [...selection.ids], status: null },
                          () => {
                            toast({ message: 'Status cleared.' });
                            selection.clearIfUnchanged();
                          },
                        );
                      }}
                    >
                      Clear status
                    </MenuItem>
                  </>
                )}
              </Menu>
            ) : undefined}
          </>
        }
      />
    </>
  );
}

/** One chip in the status row: a label and its count, accent when it is applied. */
function StatusFilter({
  label,
  count,
  on,
  onClick,
  testId,
}: {
  label: string;
  count: string | undefined;
  on: boolean;
  onClick: () => void;
  testId?: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      data-testid={testId}
      className={cx(
        'pressable inline-flex h-7 items-center gap-1.5 rounded-control px-2.5 text-base',
        on ? 'bg-accent-wash font-semibold text-accent-text' : 'text-ink hover:bg-wash',
      )}
    >
      {label}
      <span
        className={cx('font-mono text-fine font-normal', on ? 'text-accent-text' : 'text-muted')}
      >
        {count === undefined ? '…' : count}
      </span>
    </button>
  );
}

function StatusCount({
  def,
  filter,
  on,
  onClick,
}: {
  def: SegmentStatusDef;
  filter: MembersFilter;
  on: boolean;
  onClick: () => void;
}) {
  const count = useSegmentCount({ ...filter, segmentStatus: def.key });
  return <StatusFilter label={def.label} count={count.data} on={on} onClick={onClick} />;
}

/** "+ Status": a new entry in the segment's vocabulary, saved as it is added. */
function AddStatus({ onAdd }: { onAdd: (label: string) => Promise<void> }) {
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  return (
    <Menu
      name="Add a status"
      role="dialog"
      chevron={false}
      triggerClassName="pressable ml-1.5 inline-flex h-7 items-center text-base text-muted hover:text-ink"
      label="+ Status"
      align="left"
    >
      {(close) => {
        const add = () => {
          const label = draft.trim();
          if (label === '' || busy) return;
          setBusy(true);
          onAdd(label).then(
            () => {
              setBusy(false);
              setDraft('');
              close();
            },
            (e: unknown) => {
              setBusy(false);
              toast({ message: e instanceof Error ? e.message : String(e), tone: 'error' });
            },
          );
        };
        return (
          <div className="flex items-center gap-2 px-3 py-2">
            <TextInput
              aria-label="New status"
              disabled={busy}
              placeholder="e.g. Contacted"
              value={draft}
              maxLength={40}
              autoFocus
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (isEnter(e)) {
                  e.preventDefault();
                  add();
                }
              }}
              className="w-[160px]"
            />
            <Control onClick={add} disabled={draft.trim() === '' || busy}>
              Add
            </Control>
          </div>
        );
      }}
    </Menu>
  );
}

/**
 * A row's status: a coloured pill that opens the vocabulary, or a dashed
 * "Set status" when it has none. Without a vocabulary there is nothing to pick,
 * so there is nothing to press.
 */
function StatusCell({
  member,
  vocabulary,
  onChange,
}: {
  member: MemberRow;
  vocabulary: readonly SegmentStatusDef[];
  onChange: (key: string | null) => void;
}) {
  const canWrite = useCanWrite();
  const current = member.segmentStatus;
  const pill =
    current === undefined ? (
      <span className="inline-flex h-6 items-center rounded-pill border border-dashed border-faint px-2 text-badge text-muted">
        Set status
      </span>
    ) : (
      <StatusPill status={current} vocabulary={vocabulary} />
    );
  if (!canWrite || vocabulary.length === 0)
    return current === undefined ? <span className="text-fine text-faint">—</span> : pill;
  const name = member.name ?? member.handle ?? 'this person';
  return (
    <Menu
      name={`Status for ${name}`}
      rowsOnly
      label={pill}
      chevron={false}
      triggerClassName="pressable inline-flex rounded-pill"
      triggerTitle={member.segmentStatusSetByType === 'user' ? 'Held by a person' : undefined}
      align="left"
    >
      {(close) => (
        <>
          {vocabulary.map((v) => (
            <MenuItem
              key={v.key}
              selected={v.key === current}
              onClick={() => {
                close();
                if (v.key !== current) onChange(v.key);
              }}
            >
              {v.label}
            </MenuItem>
          ))}
          {current !== undefined && (
            <MenuItem
              onClick={() => {
                close();
                onChange(null);
              }}
            >
              Clear status
            </MenuItem>
          )}
        </>
      )}
    </Menu>
  );
}
