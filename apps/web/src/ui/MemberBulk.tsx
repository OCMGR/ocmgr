/**
 * Bulk selection on the member table, and the bar that acts on it (ADR 0036,
 * decision 5) — one component, used by Members, a segment's Members tab and an
 * organisation's People, exactly as the table itself is.
 *
 * What a selection is, and what it is not:
 *
 * - **Per page by default.** The header checkbox takes the rows on screen —
 *   the ones somebody can see and has read — and nothing else.
 * - **"Select all N" is the filter, walked by the server.** It pages through
 *   `/v1/members` with the same filters the table is showing, on the API's own
 *   cursor, and is refused above `SELECT_ALL_LIMIT` with the count before the
 *   first page is fetched. What comes back is ids; the table stays a page.
 * - **Every action is the tool that already exists**, called for the selection:
 *   `tag_members`, `add_to_segment`, `remove_from_segment` (on a segment's own
 *   tab only), and the export. Each writes one audit row per member, which is
 *   what a bulk action owes.
 *
 * Nothing here is destructive. Removing a tag drops an assignment; removing
 * somebody from a segment closes their explicit membership, and the history
 * says they were there.
 */
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useCanWrite } from '../api/permissions.js';
import {
  collectMemberIds,
  type MembersFilter,
  membersExportHref,
  SelectAllRefusedError,
  selectedExportHref,
  useBulkSegment,
  useBulkTag,
  useTagChoices,
} from '../api/queries.js';
import { useSegments } from '../api/segments.js';
import { Control, Menu, MenuItem } from './primitives.js';
import { grouped } from './Shell.js';
import { useToast } from './Toast.js';

/**
 * The most ids an explicit "Export selected" puts in its URL. A request line
 * past about 16 KB is refused by Node's own HTTP parser before it reaches the
 * app, and 300 ids is 11 KB. Past it, select all and export by the filter.
 */
export const EXPORT_SELECTED_LIMIT = 300;

export interface MemberSelection {
  ids: ReadonlySet<string>;
  /** True when the selection is "every member the filter selects", walked by the server. */
  all: boolean;
  /** Changes with every tick a person makes, and not when `forget` unticks somebody. */
  choice: object;
  toggle(id: string): void;
  /** Tick or untick every row on the page. */
  setPage(ids: readonly string[], on: boolean): void;
  /** Settle a partial result without changing a selection made after the request. */
  setPageIfUnchanged(ids: readonly string[], on: boolean): void;
  replace(ids: readonly string[], all: boolean): void;
  clear(): void;
  /** Complete an action only if the selection it captured is still current. */
  clearIfUnchanged(): void;
  /** Untick people the list no longer holds. Not a change of mind: an action under way still settles. */
  forget(ids: readonly string[]): void;
}

export function useMemberSelection(): MemberSelection {
  const [state, setState] = useState<{ ids: ReadonlySet<string>; all: boolean; choice: object }>(
    () => ({ ids: new Set(), all: false, choice: {} }),
  );
  return {
    ids: state.ids,
    all: state.all,
    choice: state.choice,
    forget: (gone) => {
      setState((current) => {
        if (current.all || !gone.some((id) => current.ids.has(id))) return current;
        const next = new Set(current.ids);
        for (const id of gone) next.delete(id);
        return { ...current, ids: next };
      });
    },
    toggle: (id) => {
      setState((current) => {
        const next = new Set(current.ids);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return { ids: next, all: false, choice: {} };
      });
    },
    setPage: (page, on) => {
      setState((current) => {
        const next = new Set(current.ids);
        for (const id of page) {
          if (on) next.add(id);
          else next.delete(id);
        }
        return { ids: next, all: false, choice: {} };
      });
    },
    setPageIfUnchanged: (page, on) => {
      setState((current) => {
        if (current.choice !== state.choice) return current;
        const next = new Set(current.ids);
        for (const id of page) {
          if (on) next.add(id);
          else next.delete(id);
        }
        return { ids: next, all: false, choice: {} };
      });
    },
    replace: (next, everything) => {
      setState({ ids: new Set(next), all: everything, choice: {} });
    },
    clear: () => {
      setState({ ids: new Set(), all: false, choice: {} });
    },
    clearIfUnchanged: () =>
      setState((current) =>
        current.choice === state.choice ? { ids: new Set(), all: false, choice: {} } : current,
      ),
  };
}

/**
 * Untick the rows a reload no longer returns, so that a bulk action never
 * reaches somebody the screen has stopped showing. `scope` names the question
 * the list answers: rows of another question are not rows that left this one.
 * `rows` is undefined while the list is loading.
 */
export function useForgetDeparted(
  selection: MemberSelection,
  scope: string,
  rows: readonly string[] | undefined,
) {
  const shown = useRef<{ scope: string; ids: readonly string[] }>({ scope, ids: [] });
  const { forget } = selection;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the ids are the trigger, not the array holding them.
  useEffect(() => {
    if (rows === undefined) return;
    const before = shown.current;
    shown.current = { scope, ids: rows };
    if (before.scope !== scope) return;
    const now = new Set(rows);
    const gone = before.ids.filter((id) => !now.has(id));
    if (gone.length > 0) forget(gone);
  }, [rows?.join(), scope]);
}

/**
 * The floating bar over a selection.
 *
 * `segment` is the segment whose Members tab this is: it is what "Remove from
 * segment" removes from, and it is absent everywhere else, where the action is
 * not offered at all. `extra` is a screen's own action beside the four — a
 * segment's status, which only its own tab can set.
 */
export function SelectionBar({
  selection,
  filter,
  total,
  totalCapped = false,
  segment,
  extra,
}: {
  selection: MemberSelection;
  filter: MembersFilter;
  total: number | undefined;
  totalCapped?: boolean;
  segment?: { id: string; name: string } | undefined;
  extra?: ReactNode;
}) {
  const canWrite = useCanWrite();
  const toast = useToast();
  const tagging = useBulkTag();
  const segmenting = useBulkSegment();
  const [dryRun, setDryRun] = useState(false);
  const [walking, setWalking] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const walkGeneration = useRef(0);
  const filterKey = JSON.stringify(filter);
  // A filter change or a manual selection supersedes an in-flight walk. Reset
  // its UI immediately; both its response and its failure now belong to an old
  // selection. Cleanup also fences responses after this bar unmounts.
  // biome-ignore lint/correctness/useExhaustiveDependencies: these changes invalidate the captured selection, even though cleanup only needs the generation.
  useLayoutEffect(() => {
    setWalking(false);
    setRefused(null);
    return () => {
      walkGeneration.current += 1;
    };
  }, [filterKey, selection.ids]);
  const count = selection.ids.size;
  if (count === 0 && refused === null) return null;
  const ids = [...selection.ids];
  const busy = tagging.isPending || segmenting.isPending || walking;

  const selectAll = async () => {
    if (total === undefined) return;
    setRefused(null);
    setWalking(true);
    const generation = ++walkGeneration.current;
    try {
      const members = await collectMemberIds(filter, total, totalCapped);
      if (generation === walkGeneration.current) selection.replace(members, true);
    } catch (error) {
      if (generation !== walkGeneration.current) return;
      if (error instanceof SelectAllRefusedError) setRefused(error.message);
      else toast({ message: error instanceof Error ? error.message : String(error) });
    } finally {
      if (generation === walkGeneration.current) setWalking(false);
    }
  };

  const done = (message: string) => {
    toast({ message });
    if (!dryRun) selection.clearIfUnchanged();
  };

  const exportHref = selection.all
    ? membersExportHref(filter)
    : count <= EXPORT_SELECTED_LIMIT
      ? selectedExportHref(ids)
      : undefined;

  return (
    <section
      aria-label="Bulk actions"
      data-bulk-bar=""
      className="surface-enter floating fixed inset-x-0 bottom-[76px] max-md:bottom-[calc(var(--mobile-bottom-bar-h,0px)+12px)] md:left-sidebar z-30 mx-auto flex w-fit max-w-[calc(100vw-3rem)] md:max-w-[calc(100vw-var(--spacing-sidebar)-3rem)] flex-wrap items-center gap-2 rounded-panel border border-rule bg-ground px-4 py-2.5"
    >
      {refused !== null && (
        <p role="alert" className="text-base text-ink" data-testid="select-all-refused">
          {refused}
        </p>
      )}
      {count > 0 && (
        <>
          <span className="text-base font-semibold text-ink" data-testid="selection-count">
            {grouped(count)} selected
          </span>
          {!selection.all && total !== undefined && total > count && (
            <Control variant="ghost" disabled={busy} onClick={() => void selectAll()}>
              {walking ? 'Selecting…' : `Select all ${grouped(total)}${totalCapped ? '+' : ''}`}
            </Control>
          )}
          <Control variant="ghost" disabled={busy} onClick={() => selection.clear()}>
            Clear
          </Control>
          <span className="h-5 w-px bg-rule" aria-hidden="true" />
          {canWrite && (
            <>
              <label className="flex items-center gap-2 text-base">
                <input
                  type="checkbox"
                  checked={dryRun}
                  disabled={busy}
                  onChange={(e) => setDryRun(e.target.checked)}
                />
                Preview changes
              </label>
              <TagMenu
                disabled={busy}
                people={selection.ids}
                choice={selection.choice}
                preview={dryRun}
                onPick={(tag, remove) =>
                  tagging.mutate(
                    { tag, memberIds: ids, remove, dryRun },
                    {
                      onSuccess: (r) =>
                        done(
                          dryRun
                            ? `Would change “${tag}” on ${grouped(r.changed)} of ${grouped(count)}. Nothing saved.`
                            : remove
                              ? `Took “${tag}” off ${grouped(r.changed)} of ${grouped(count)}.`
                              : `Tagged ${grouped(r.changed)} of ${grouped(count)} “${tag}”.`,
                        ),
                      onError: (e) => toast({ message: e.message }),
                    },
                  )
                }
              />
              <SegmentMenu
                disabled={busy}
                exclude={segment?.id}
                onPick={(target) =>
                  segmenting.mutate(
                    { segment: target.id, memberIds: ids, dryRun },
                    {
                      onSuccess: (r) =>
                        done(
                          dryRun
                            ? `Would add ${grouped(r.moved)} to “${target.name}”. Nothing saved.`
                            : `Added ${grouped(r.moved)} ${r.moved === 1 ? 'person' : 'people'} to “${target.name}”.`,
                        ),
                      onError: (e) => toast({ message: e.message }),
                    },
                  )
                }
              />
              {segment !== undefined && !dryRun && (
                <Control
                  disabled={busy}
                  onClick={() =>
                    segmenting.mutate(
                      { segment: segment.id, memberIds: ids, remove: true },
                      {
                        onSuccess: (r) => {
                          const messages = [
                            `Removed ${grouped(r.moved)} manual ${r.moved === 1 ? 'assignment' : 'assignments'} from “${segment.name}”.`,
                          ];
                          if (r.stillMatched)
                            messages.push(
                              `${grouped(r.stillMatched)} still ${r.stillMatched === 1 ? 'matches' : 'match'} its filter.`,
                            );
                          if (r.notMember)
                            messages.push(
                              `${grouped(r.notMember)} ${r.notMember === 1 ? 'was' : 'were'} already outside the segment.`,
                            );
                          done(messages.join(' '));
                        },
                        onError: (e) => toast({ message: e.message }),
                      },
                    )
                  }
                >
                  Remove from segment
                </Control>
              )}
              {!dryRun && extra}
            </>
          )}
          {!canWrite ? null : exportHref === undefined ? (
            <span
              className="text-fine text-muted"
              title={`Export takes ${EXPORT_SELECTED_LIMIT} ticked rows; select all to export by the filter.`}
            >
              Export: {EXPORT_SELECTED_LIMIT} at most
            </span>
          ) : (
            <a
              href={exportHref}
              className="pressable inline-flex items-center rounded-control border border-rule px-2.5 py-[7px] text-base text-ink hover:bg-wash"
            >
              Export selected
            </a>
          )}
        </>
      )}
      {count === 0 && refused !== null && (
        <Control variant="ghost" onClick={() => setRefused(null)}>
          Dismiss
        </Control>
      )}
    </section>
  );
}

/** A tag to put on the selection — one that exists, or a new name — or to take off. */
function TagMenu({
  disabled,
  people,
  choice,
  preview,
  onPick,
}: {
  disabled: boolean;
  people: ReadonlySet<string>;
  choice: object;
  preview: boolean;
  onPick: (tag: string, remove: boolean) => void;
}) {
  const { draft, setDraft, remove, setRemove, options, problem, submit } = useTagChoices(
    people,
    choice,
    preview,
  );
  if (disabled) return <Control disabled>Tag</Control>;
  return (
    <Menu label="Tag" align="left" placement="above">
      {(close) => (
        <>
          <label className="flex items-center gap-2 px-3 py-1.5 text-fine text-muted">
            <input type="checkbox" checked={remove} onChange={(e) => setRemove(e.target.checked)} />
            Take the tag off instead
          </label>
          {/*
           * The box stays when taking a tag off: the list below is the first
           * thirty tags, and a selection's tag past them could otherwise not be
           * removed in bulk at all.
           */}
          <form
            className="px-2 pb-1"
            onSubmit={(e) => {
              e.preventDefault();
              const form = e.currentTarget;
              void submit(form).then((tag) => {
                // Closed while the search was still answering: nothing was asked for.
                if (tag === undefined || !form.isConnected) return;
                onPick(tag, remove);
                setDraft('');
                close();
              });
            }}
          >
            <input
              // biome-ignore lint/a11y/noAutofocus: the menu was opened to name a tag
              autoFocus
              aria-label={remove ? 'Tag to take off' : 'New tag'}
              placeholder={remove ? 'Tag to take off, then Enter' : 'New tag, then Enter'}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              className="w-full rounded-control border border-input-rule bg-ground px-2 py-1 text-base text-ink outline-none focus:border-accent"
            />
          </form>
          {problem && (
            <p role="status" className="px-3 py-2 text-base text-muted">
              {problem}
            </p>
          )}
          {options.slice(0, 30).map((t) => (
            <MenuItem
              key={t.id}
              onClick={() => {
                onPick(t.name, remove);
                close();
              }}
            >
              {t.name}
            </MenuItem>
          ))}
        </>
      )}
    </Menu>
  );
}

/** A segment to add the selection to; not the one whose tab this is. */
function SegmentMenu({
  disabled,
  exclude,
  onPick,
}: {
  disabled: boolean;
  exclude: string | undefined;
  onPick: (segment: { id: string; name: string }) => void;
}) {
  const segments = useSegments();
  if (disabled) return <Control disabled>Add to segment</Control>;
  const options = (segments.data?.segments ?? []).filter((s) => s.id !== exclude);
  return (
    <Menu label="Add to segment" align="left" placement="above">
      {(close) => (
        <>
          {options.length === 0 && (
            <p className="px-3 py-1.5 text-base text-muted">No other segments yet.</p>
          )}
          {options.map((s) => (
            <MenuItem
              key={s.id}
              onClick={() => {
                onPick({ id: s.id, name: s.name });
                close();
              }}
            >
              {s.name}
            </MenuItem>
          ))}
        </>
      )}
    </Menu>
  );
}
