/**
 * Review & merge: a two-pane screen with keyboard-driven, optimistic decisions.
 * The row leaves the queue on the keypress so a slow round trip does not invite
 * the same decision twice.
 *
 * A merge is a link, and `DELETE /v1/links/{id}` removes it, so its toast
 * offers Undo. "No" and "Skip" report what was recorded without an Undo button.
 */
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Workspace } from '../api/auth.js';
import { ApiError, type ReviewItem } from '../api/client.js';
import { useCanWrite } from '../api/permissions.js';
import {
  useDecidedToday,
  useReviewPreview,
  useUndoReviewMerge,
} from '../api/queries/review-screen.js';
import { type QueueFilter, queueItems, useDecide, useReviewQueue } from '../api/queries.js';
import { activeWorkspace, useSession } from '../api/session.js';
import { counted } from '../lib/counted.js';
import { docsUrl } from '../lib/docs.js';
import { matchesQuery } from '../lib/language.js';
import { isAuthError, Refused } from '../ui/Boundary.js';
import { Segmented } from '../ui/LogTable.js';
import { MergeWith } from '../ui/MergeWith.js';
import { Overlay as Sheet } from '../ui/Overlay.js';
import { Control } from '../ui/primitives.js';
import { PageHeader, usePhone } from '../ui/Shell.js';
import { useToast } from '../ui/Toast.js';
import { Tooltip } from '../ui/Tooltip.js';
import { BatchLane, useBatchMerges } from './BatchLane.js';
import { Breakdown } from './Breakdown.js';
import { Detail } from './Detail.js';
import { Help, ReasonPrompt } from './Dialogs.js';
import { readPendingReason, reviewDraftKey, writePendingReason } from './pending-reason.js';
import { isSettled, pairTitle, queueSummary } from './presentation.js';
import { QueueList } from './QueueList.js';

type Overlay = 'none' | 'breakdown' | 'reason' | 'help';

const DEFAULT_REASON = 'Reviewed side by side in the queue.';
/** What a batch records when nobody gave it a reason with R. */
export const BATCH_REASON = 'batch: high confidence lane';

/** The floor "Accept all ≥ N%" offers, and the one the header counts against. */
export const BULK_FLOOR = 0.95;

export function Review() {
  const session = useSession().data;
  const workspace = activeWorkspace(session);
  const draftKey = reviewDraftKey(session?.user?.id, workspace?.id);
  return <ReviewQueue key={draftKey} workspace={workspace} draftKey={draftKey} />;
}

function ReviewQueue({
  workspace,
  draftKey,
}: {
  workspace: Workspace | undefined;
  draftKey: string | undefined;
}) {
  const phone = usePhone();
  const [showPhoneBatch, setShowPhoneBatch] = useState(false);
  const search = useSearch({ from: '/review' });
  const navigate = useNavigate();
  const toast = useToast();

  const canWrite = useCanWrite();
  const admin = workspace?.role === 'owner';
  const filter = useMemo<QueueFilter>(
    () => ({
      status: search.status ?? 'open',
      ...(search.min === undefined ? {} : { minScore: search.min }),
      ...((search.status ?? 'open') === 'open' ? { maxScore: BULK_FLOOR } : {}),
    }),
    [search.status, search.min],
  );
  const laneFilter = useMemo<QueueFilter>(
    () => ({
      status: 'open',
      minScore: Math.max(BULK_FLOOR, search.min ?? 0),
      limit: 6,
      enabled: filter.status === 'open',
    }),
    [search.min, filter.status],
  );
  const queue = useReviewQueue(filter);
  const lane = useReviewQueue(laneFilter);
  const overview = useReviewQueue({
    status: filter.status,
    ...(search.min === undefined ? {} : { minScore: search.min }),
    limit: 1,
  });
  const decide = useDecide(filter);
  const decideLane = useDecide(laneFilter);
  const unmerge = useUndoReviewMerge();
  const today = useDecidedToday();
  const laneLoaded = useMemo(
    () =>
      filter.status === 'open'
        ? queueItems(lane.data?.pages).filter((item) => item.score >= BULK_FLOOR)
        : [],
    [filter.status, lane.data],
  );
  const judgementLoaded = useMemo(() => queueItems(queue.data?.pages), [queue.data]);
  const loaded = useMemo(
    () =>
      [...laneLoaded, ...judgementLoaded].filter(
        (item, index, all) => all.findIndex((row) => row.id === item.id) === index,
      ),
    [laneLoaded, judgementLoaded],
  );
  /*
   * Nothing is ticked until the reviewer chooses it: bulk merging must be
   * deliberate. "Select all" checks the whole lane, unloaded pages included;
   * explicit exceptions survive refetches either way.
   */
  const [selectionExceptions, setSelectionExceptions] = useState<Set<string>>(new Set());
  const [defaultChecked, setDefaultChecked] = useState(false);
  const isChecked = (id: string) => defaultChecked !== selectionExceptions.has(id);
  // Only a change made by the reviewer invalidates the collected selection.
  const [tickRevision, setTickRevision] = useState(0);
  const holdSelection = useCallback((ids: string[]) => {
    setDefaultChecked(false);
    setSelectionExceptions(new Set(ids));
  }, []);
  const merges = useBatchMerges();
  const batchBusy = merges.mergingCount > 0 || merges.undoing;
  const toggle = useCallback((id: string) => {
    setTickRevision((n) => n + 1);
    setSelectionExceptions((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // Pair links and keyboard navigation share the URL; a missing target is never decided.
  const [selectedId, setSelectedId] = useState<string | undefined>(search.item);
  useEffect(() => {
    if (search.item) setSelectedId(search.item);
  }, [search.item]);
  const [overlay, setOverlay] = useState<Overlay>('none');
  const [merging, setMerging] = useState(false);
  const [pendingReason, setPendingReasonState] = useState<string | undefined>(() =>
    readPendingReason(draftKey),
  );
  const setPendingReason = useCallback(
    (next: string | undefined) => {
      const value = next === undefined || next.trim() === '' ? undefined : next.trim();
      setPendingReasonState(value);
      writePendingReason(draftKey, value);
    },
    [draftKey],
  );
  const reason = pendingReason ?? DEFAULT_REASON;
  const [find, setFind] = useState('');
  const [preferredLane, setPhoneLane] = useState<'judgement' | 'certain'>('judgement');

  /*
   * The find box narrows `items` here so the visible rows and the pairs J/K/M
   * walk are the same array. Filtering only inside the list would let decision
   * keys act on unseen pairs.
   */
  const items = useMemo(() => loaded.filter((i) => matchesQuery(i, find)), [loaded, find]);

  /*
   * The asked-for item may be on a later page, or under a different status.
   * Keep paging while it is neither loaded nor exhausted, and say so if it is
   * not in this queue at all — quietly showing the top of the queue would let a
   * reviewer decide the wrong pair.
   */
  const wanted = search.item;
  const present = wanted !== undefined && loaded.some((i) => i.id === wanted);
  /*
   * Once the pair has been on screen the link is served. Deciding it removes it
   * from the queue; that must not trigger a search through later pages or a
   * missing-pair message.
   */
  const [reachedFor, setReachedFor] = useState<string | undefined>(undefined);
  useEffect(() => {
    // Leaving the link ends that visit. Back must check the pair again, even
    // if the reviewer already saw and decided it on the previous visit.
    if (present) setReachedFor(wanted);
    else if (wanted !== reachedFor) setReachedFor(undefined);
  }, [present, wanted, reachedFor]);
  const following = wanted !== undefined && reachedFor !== wanted;
  const seeking = following && !present;
  const missing = seeking && !queue.isPending && (filter.status !== 'open' || !lane.isPending);

  // The selection follows the queue rather than the other way round: when the
  // decided row disappears, the item that slid into its place is selected, so
  // holding M works. Falling back to the first item also covers the first load
  // and a filter change.
  const asked = items.find((item) => item.id === (following ? wanted : selectedId));
  // A pair link chooses its own lane. Desktop and historical queues use the full list.
  const phoneLane =
    phone && filter.status === 'open'
      ? asked
        ? asked.score >= BULK_FLOOR
          ? 'certain'
          : 'judgement'
        : preferredLane
      : undefined;
  const laneItems = useMemo(
    () =>
      phoneLane === undefined
        ? items
        : items.filter((item) => item.score >= BULK_FLOOR === (phoneLane === 'certain')),
    [items, phoneLane],
  );
  // Exhausting the queue does not make its first pair the one in the link.
  // Wait for the reviewer to choose a replacement before accepting decisions.
  const selected = seeking ? undefined : (asked ?? laneItems[0]);
  const needsLane = filter.status === 'open' && (phoneLane !== 'judgement' || seeking);
  const failed = queue.isError || (needsLane && lane.isError);
  const loading = queue.isPending || (needsLane && lane.isPending) || seeking;
  const missingTarget =
    missing && !queue.hasNextPage && (filter.status !== 'open' || !lane.hasNextPage) && !failed;
  const preview = useReviewPreview(selected, canWrite && !!selected && !isSettled(selected));
  const mergeRefused = preview.error instanceof ApiError && preview.error.code === 'CONFLICT';
  const visibleLane = laneLoaded.filter((item) => matchesQuery(item, find));
  const checked = new Set(visibleLane.filter((item) => isChecked(item.id)).map((item) => item.id));
  const select = useCallback(
    (id: string) => {
      setSelectedId(id);
      void navigate({ to: '/review', search: { ...search, item: id }, replace: true });
    },
    [navigate, search],
  );
  useEffect(() => {
    if (selected !== undefined && selected.id !== selectedId) setSelectedId(selected.id);
  }, [selected, selectedId]);
  useEffect(() => {
    // Do not page automatically after a failure: `hasNextPage` stays true with
    // nothing fetching, so another request would loop while the page keeps
    // failing. "Show more" is the retry.
    if (
      missing &&
      filter.status === 'open' &&
      lane.hasNextPage &&
      !lane.isFetchingNextPage &&
      !lane.isFetchNextPageError
    )
      void lane.fetchNextPage();
    if (missing && queue.hasNextPage && !queue.isFetchingNextPage && !queue.isFetchNextPageError)
      void queue.fetchNextPage();
  }, [missing, queue, lane, filter.status]);

  const move = useCallback(
    (delta: number) => {
      if (laneItems.length === 0) return;
      const at = laneItems.findIndex((i) => i.id === selectedId);
      const next = Math.min(laneItems.length - 1, Math.max(0, at < 0 ? 0 : at + delta));
      const item = laneItems[next];
      if (item !== undefined) select(item.id);
    },
    [laneItems, selectedId, select],
  );

  const submit = useCallback(
    (item: ReviewItem, decision: 'merge' | 'not_same' | 'skip') => {
      if (!canWrite || batchBusy || isSettled(item) || (decision === 'merge' && mergeRefused))
        return;
      // Choose the next item before the mutation empties this slot so selection
      // stays where the eye is. The optimistic removal would otherwise make the
      // fallback select the top of the queue before the response arrives.
      const at = laneItems.findIndex((i) => i.id === item.id);
      const after = laneItems[at + 1] ?? laneItems[at - 1];
      if (phoneLane) setPhoneLane(phoneLane);
      setSelectedId(after?.id);
      // The address follows too, or a reload asks for the pair just decided.
      if (search.item !== undefined) {
        const { item: _decided, ...rest } = search;
        void navigate({
          to: '/review',
          search: after === undefined ? rest : { ...rest, item: after.id },
          replace: true,
        });
      }
      /*
       * Per-call callbacks on `mutate` belong to the latest call only: each
       * call detaches the preceding observer. Holding M sends several decisions
       * before the first answers, so each decision needs its own promise to
       * preserve its toast, Undo and refusal.
       */
      const mutation = laneLoaded.some((row) => row.id === item.id) ? decideLane : decide;
      // The reason belongs to this decision; the next one starts with the
      // default, as the prompt's title promises ("the next decision").
      if (pendingReason !== undefined) setPendingReason(undefined);
      mutation.mutateAsync({ id: item.id, decision, reason }).then(
        (result) => {
          toast({ ...toastFor(item, decision, result.linkId, unmerge, toast), instant: true });
        },
        (err: unknown) => {
          toast({
            message:
              err instanceof ApiError && err.code === 'NOT_FOUND'
                ? 'Already decided — moving on'
                : err instanceof ApiError && err.code === 'FORBIDDEN'
                  ? 'Your role can read the queue but not decide it'
                  : err instanceof ApiError && err.code === 'CONFLICT'
                    ? 'Somebody already said these are not the same person'
                    : 'That decision did not go through.',
            detail:
              err instanceof ApiError
                ? [err.message, err.hint].filter(Boolean).join(' · ')
                : err instanceof Error
                  ? err.message
                  : String(err),
            tone: 'error',
            instant: true,
          });
        },
      );
    },
    [
      decide,
      decideLane,
      laneLoaded,
      laneItems,
      phoneLane,
      reason,
      pendingReason,
      setPendingReason,
      toast,
      unmerge,
      canWrite,
      batchBusy,
      mergeRefused,
      navigate,
      search,
    ],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        overlay !== 'none' ||
        batchBusy ||
        document.querySelector('[aria-label="Confirm batch merge"]')
      )
        return;
      /*
       * Any dialog, not just this screen's own.
       *
       * The frame owns ⌘K's palette, so `overlay` can say "none" while a modal
       * covers the queue. Check the document for every overlay so a decision
       * key cannot merge a pair behind one when focus leaves its input.
       */
      if (document.querySelector('[role="dialog"][aria-modal="true"]') !== null) return;
      const target = e.target as HTMLElement | null;
      // Never steal a key from something being typed into: the search field and
      // the reason box are both one keystroke away from this handler.
      // A ticked checkbox keeps focus but takes no typing, so J and K go on from it.
      if (
        target !== null &&
        (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) &&
        !(target instanceof HTMLInputElement && target.type === 'checkbox')
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const key = e.key.toLowerCase();
      const item = selected;
      switch (key) {
        case 'arrowdown':
        case 'j':
          e.preventDefault();
          move(1);
          return;
        case 'arrowup':
        case 'k':
          e.preventDefault();
          move(-1);
          return;
        case 'm':
          if (item !== undefined) submit(item, 'merge');
          return;
        case 'n':
          if (item !== undefined) submit(item, 'not_same');
          return;
        case 's':
          if (item !== undefined) submit(item, 'skip');
          return;
        case 'r':
          // The dialog's field takes focus at once and would receive this key.
          e.preventDefault();
          setOverlay('reason');
          return;
        case 'b':
          document.getElementById('review-merge-selected')?.focus();
          return;
        case 'x':
          if (item && visibleLane.some((row) => row.id === item.id)) toggle(item.id);
          return;
        case 'e':
          if (item !== undefined) setOverlay('breakdown');
          return;
        case '?':
          setOverlay('help');
          return;
        default:
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [move, overlay, selected, submit, batchBusy, visibleLane, toggle]);

  /*
   * A refused read is not an empty queue. Check errors before rendering
   * anything else, or a 401 would tell the reviewer nothing is waiting when
   * nothing has been read.
   */
  const denied = isAuthError(queue.error) || isAuthError(overview.error);

  const total = overview.data?.pages[0]?.total ?? 0;
  const laneTotal = filter.status === 'open' ? lane.data?.pages[0]?.total : 0;
  const oldest = overview.data?.pages[0]?.oldestOpenAt;

  const batchLane = (
    <BatchLane
      items={visibleLane}
      total={laneTotal}
      checked={checked}
      selectedCount={
        find || !defaultChecked
          ? checked.size
          : Math.max(
              0,
              (laneTotal ?? 0) -
                laneLoaded.filter((item) => selectionExceptions.has(item.id)).length,
            )
      }
      reviewScope={JSON.stringify([tickRevision, find, filter, pendingReason, canWrite])}
      holdSelection={holdSelection}
      prepare={async (stillMounted) => {
        if (!defaultChecked) return { items: visibleLane.filter((item) => checked.has(item.id)) };
        let pages = lane.data?.pages;
        const limit = laneTotal ?? 0;
        while (pages?.at(-1)?.nextCursor && queueItems(pages).length < limit) {
          const next = await lane.fetchNextPage();
          if (!stillMounted()) return { items: [] };
          if (next.isError) throw next.error;
          pages = next.data?.pages;
        }
        // Hold even the hidden ticks, but merge only the search results checked
        // when collection began. A pair can move between pages during a read.
        const pairs = new Map(queueItems(pages).map((item) => [item.id, item]));
        const prepared = [...pairs.values()].slice(0, limit).filter((item) => isChecked(item.id));
        return {
          items: find ? prepared.filter((item) => checked.has(item.id)) : prepared,
          allIds: prepared.map((item) => item.id),
        };
      }}
      toggle={toggle}
      toggleAll={() => {
        setTickRevision((n) => n + 1);
        const checking = checked.size !== visibleLane.length;
        if (find) {
          // Only the pairs on screen: a search must not tick the pairs it hides.
          const shown = new Set(visibleLane.map((item) => item.id));
          setSelectionExceptions((previous) => {
            const next = new Set([...previous].filter((id) => !shown.has(id)));
            if (checking !== defaultChecked) for (const id of shown) next.add(id);
            return next;
          });
          return;
        }
        setDefaultChecked(checking);
        setSelectionExceptions(new Set());
      }}
      selectedId={selected?.id}
      onSelect={select}
      loading={lane.isFetching}
      failed={lane.isError}
      retry={() => void lane.refetch()}
      hasMore={lane.hasNextPage}
      showMore={() => void lane.fetchNextPage()}
      remaining={Math.max(0, (laneTotal ?? 0) - laneLoaded.length)}
      canWrite={canWrite}
      admin={admin}
      merges={merges}
      reason={pendingReason ?? BATCH_REASON}
      customReason={pendingReason !== undefined}
      onReasonUsed={() => setPendingReason(undefined)}
      onMerged={(ids) => {
        setSelectionExceptions((previous) => {
          const next = new Set(previous);
          for (const id of ids) next.delete(id);
          return next;
        });
      }}
    />
  );
  if (denied) {
    return (
      <>
        <PageHeader title="Review &amp; merge" />
        <Refused error={queue.error ?? overview.error} />
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="Review &amp; merge"
        phoneParent={{ label: 'Members', to: '/members' }}
        phoneBarTitle="Review & merge"
        phoneActions={
          <span className="text-fine text-muted">
            {selected
              ? `${selected.rank.toLocaleString('en-GB')} of ${total.toLocaleString('en-GB')}`
              : counted(total, 'pair')}
          </span>
        }
        summary={
          overview.data && !overview.isError
            ? [
                queueSummary(filter.status, total),
                laneTotal ? `${laneTotal.toLocaleString('en-GB')} are 95% likely or more` : '',
                oldest && total > 0 && filter.status === 'open'
                  ? `oldest waiting ${counted(Math.max(0, Math.floor((Date.now() - Date.parse(oldest)) / 86400000)), 'day')}`
                  : '',
              ]
                .filter(Boolean)
                .join(' · ')
            : ''
        }
        actions={
          <>
            {/*
             * ADR 0036, decision 8: the pair the matcher never proposed. Both
             * members are picked through the member-only palette, and the
             * merge is the same pinned manual link the member page writes.
             */}
            <Tooltip
              content="Merge two people the matcher never proposed. Pinned, so only an admin can undo it."
              docsHref={docsUrl('members/review', 'merge-two-members-yourself')}
            >
              <Control disabled={!canWrite} onClick={() => setMerging(true)}>
                Merge two members…
              </Control>
            </Tooltip>
            <Control onClick={() => void navigate({ to: '/history' })}>History</Control>
          </>
        }
      />
      {phoneLane && (
        <div className="px-4 py-3 md:hidden">
          <Segmented
            label="Review confidence"
            className="w-full [&>button]:flex-1"
            value={phoneLane}
            options={[
              {
                value: 'judgement',
                label: `Needs judgment ${queue.data?.pages[0]?.total.toLocaleString('en-GB') ?? '–'}`,
              },
              {
                value: 'certain',
                label: `Near-certain ${laneTotal?.toLocaleString('en-GB') ?? '–'}`,
              },
            ]}
            onChange={(value) => {
              setPhoneLane(value);
              const next = value === 'certain' ? visibleLane[0] : judgementLoaded[0];
              if (next) select(next.id);
              else setSelectedId(undefined);
            }}
          />
        </div>
      )}
      <div className="flex min-h-0 grow flex-col md:flex-row">
        <div className="hidden md:contents">
          <QueueList
            items={judgementLoaded.filter((item) => matchesQuery(item, find))}
            laneItems={visibleLane}
            batchBusy={batchBusy}
            judgementTotal={queue.data?.pages[0]?.total}
            decidedToday={today.isError ? undefined : today.data?.total}
            onRetry={() => {
              void queue.refetch();
              if (lane.isError) void lane.refetch();
            }}
            lane={filter.status === 'open' && !phone ? batchLane : undefined}
            total={total}
            loaded={loaded.length}
            query={find}
            onQuery={setFind}
            selectedId={selected?.id}
            onSelect={select}
            filter={filter}
            onFilter={(next) =>
              void navigate({
                to: '/review',
                search: {
                  status: next.status,
                  ...(next.minScore === undefined ? {} : { min: next.minScore }),
                },
              })
            }
            onShowMore={() => void queue.fetchNextPage()}
            hasMore={queue.hasNextPage}
            loading={queue.isFetching}
            failed={queue.isError}
          />
        </div>
        {missingTarget ? (
          <div className="grow bg-wash px-6 py-3 text-base text-ink">
            <p>
              The item you followed is not in this queue — it has probably been decided already. Try{' '}
              <button
                type="button"
                className="text-accent-text hover:underline"
                onClick={() => void navigate({ to: '/review', search: { status: 'linked' } })}
              >
                the merged items
              </button>
              .
            </p>
            {laneItems[0] && (
              <Control className="mt-3" onClick={() => move(1)}>
                Open the first pair
              </Control>
            )}
          </div>
        ) : selected === undefined ? (
          <div className="flex grow flex-col gap-3">
            <Empty loading={loading && !failed} failed={failed} />
            {(queue.isError || lane.isError) && (
              <Control
                className="self-center md:hidden"
                onClick={() => {
                  void queue.refetch();
                  void lane.refetch();
                }}
              >
                Retry
              </Control>
            )}
          </div>
        ) : (
          <Detail
            key={selected.id}
            item={selected}
            preview={preview}
            canWrite={canWrite}
            mergeRefused={mergeRefused}
            onDecide={(decision) => submit(selected, decision)}
            onExplain={() => setOverlay('breakdown')}
            pendingReason={pendingReason}
            onChangeReason={() => setOverlay('reason')}
            onClearReason={() => setPendingReason(undefined)}
            busy={batchBusy || decide.isPending || decideLane.isPending}
          />
        )}
      </div>
      {(phoneLane === 'certain' ? lane.hasNextPage : queue.hasNextPage) && (
        <Control
          className="mx-4 my-3 md:hidden"
          disabled={queue.isFetching || lane.isFetching}
          onClick={() =>
            void (phoneLane === 'certain' ? lane.fetchNextPage() : queue.fetchNextPage())
          }
        >
          Show more pairs
        </Control>
      )}

      {phone &&
        filter.status === 'open' &&
        (!!laneTotal || merges.receipts.length > 0 || merges.refused.length > 0) && (
          <button
            type="button"
            className="mx-4 mb-4 flex items-center justify-between gap-3 rounded-sheet bg-panel p-3 text-left text-base md:hidden"
            onClick={() => setShowPhoneBatch(true)}
          >
            <span>
              {laneTotal ? counted(laneTotal, 'near-certain pair') : 'Batch results'}
              {!!laneTotal && (
                <span className="block text-fine text-muted">
                  Check them as a list and merge together
                </span>
              )}
            </span>
            <span aria-hidden="true" className="text-accent-text">
              ›
            </span>
          </button>
        )}
      {phone && showPhoneBatch && (
        <Sheet
          title="Near-certain pairs"
          onClose={() => {
            if (!batchBusy) setShowPhoneBatch(false);
          }}
        >
          {batchLane}
        </Sheet>
      )}
      {canWrite && merging && <MergeWith onClose={() => setMerging(false)} />}
      {overlay === 'breakdown' && selected !== undefined && (
        <Breakdown item={selected} onClose={() => setOverlay('none')} />
      )}
      {overlay === 'reason' && (
        <ReasonPrompt
          initial={pendingReason ?? ''}
          placeholder={DEFAULT_REASON}
          onClose={() => setOverlay('none')}
          onSave={setPendingReason}
        />
      )}
      {overlay === 'help' && <Help onClose={() => setOverlay('none')} />}
    </>
  );
}

function toastFor(
  item: ReviewItem,
  decision: 'merge' | 'not_same' | 'skip',
  linkId: string | undefined,
  unmerge: ReturnType<typeof useUndoReviewMerge>,
  toast: ReturnType<typeof useToast>,
) {
  const who = pairTitle(item);
  if (decision === 'merge') {
    return {
      message: `Merged ${item.a.name ?? item.b.name ?? 'member'}`,
      ...(linkId === undefined
        ? { detail: 'Undo it from the member page or from History.' }
        : {
            action: {
              label: 'Undo',
              run: async () => {
                /*
                 * The toast dismisses itself as soon as Undo is pressed. A
                 * rejected `DELETE` must say that the merge stands and where to
                 * remove it, or the reviewer would believe it was reversed.
                 */
                try {
                  await unmerge.mutateAsync({
                    linkId,
                    reason: 'undo from review',
                  });
                  toast({ message: 'Merge undone.', detail: `${who} are two people again.` });
                } catch (err) {
                  toast({
                    message: 'That undo did not go through — the merge still stands.',
                    detail: `${err instanceof Error ? err.message : String(err)} · remove it from the member page or from History.`,
                    tone: 'error',
                  });
                }
              },
            },
          }),
    };
  }
  if (decision === 'not_same') {
    return {
      message: 'Recorded as different people.',
    };
  }
  return {
    message: 'Skipped until its score climbs.',
  };
}

function Empty({ loading, failed }: { loading: boolean; failed: boolean }) {
  return (
    <div className="flex grow items-center justify-center px-8">
      <p className="max-w-[46ch] text-center text-nav text-muted">
        {loading
          ? 'Reading the queue…'
          : failed
            ? // A failed read is not an empty queue.
              'Could not read the queue. Try again.'
            : 'Nothing to review.'}
      </p>
    </div>
  );
}
