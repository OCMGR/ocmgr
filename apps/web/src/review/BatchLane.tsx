import { Link } from '@tanstack/react-router';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReviewItem } from '../api/client.js';
import {
  type BatchDecision,
  useDecideBatch,
  useUndoReviewBatch,
} from '../api/queries/review-screen.js';
import { counted } from '../lib/counted.js';
import { docsUrl } from '../lib/docs.js';
import { useReviewThenConfirm } from '../lib/use-review-then-confirm.js';
import { Control } from '../ui/primitives.js';
import { useToast } from '../ui/Toast.js';
import { Tooltip } from '../ui/Tooltip.js';
import { pairTitle } from './presentation.js';
import { QueueRow, QueueSkeleton, ROW_HEIGHT } from './QueueList.js';

/**
 * Each merge updates the person, their company, labels, segments and events, so
 * a few hundred in one request can outlast a proxy's wait for an answer. The
 * page would then say nothing was merged when it was.
 */
const MERGES_PER_REQUEST = 100;

export interface BatchLaneProps {
  items: ReviewItem[];
  total: number | undefined;
  checked: Set<string>;
  selectedCount: number;
  reviewScope: string;
  prepare: (stillMounted: () => boolean) => Promise<{ items: ReviewItem[]; allIds?: string[] }>;
  holdSelection: (ids: string[]) => void;
  toggle: (id: string) => void;
  toggleAll: () => void;
  selectedId: string | undefined;
  onSelect: (id: string) => void;
  loading: boolean;
  failed: boolean;
  retry: () => void;
  hasMore: boolean;
  showMore: () => void;
  remaining: number;
  canWrite: boolean;
  admin: boolean;
  mergingCount: number;
  onMerging: (count: number) => void;
  /** Recorded on every link in the batch: the reviewer's R reason, or the lane's default. */
  reason: string;
  /** True when `reason` is one the reviewer wrote, so the confirm step shows it. */
  customReason: boolean;
  /** The batch carried the reviewer's reason; the next decision starts from the default. */
  onReasonUsed: () => void;
  /** One request was answered: the pairs it sent, without the ones it refused. */
  onMerged: (ids: string[]) => void;
}
export function BatchLane(props: BatchLaneProps) {
  const { items, checked } = props;
  const checkbox = useRef<HTMLInputElement>(null);
  const { mergingCount } = props;
  const busy = mergingCount > 0;
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const [receipts, setReceipts] = useState<BatchDecision[]>([]);
  const [showRefused, setShowRefused] = useState(false);
  const [undoLabels, setUndoLabels] = useState<Map<string, string>>(new Map());
  const batch = useDecideBatch();
  const undo = useUndoReviewBatch();
  const toast = useToast();
  const selected = items.filter((item) => checked.has(item.id));
  useEffect(() => {
    if (checkbox.current)
      checkbox.current.indeterminate = selected.length > 0 && selected.length < items.length;
  }, [selected.length, items.length]);
  const undoGroups = async (ids: readonly string[]) => {
    let removed = 0;
    let skipped = 0;
    try {
      // The newest first: an earlier merge can be one a later merge builds on.
      for (const id of [...ids].reverse()) {
        const result = await undo.mutateAsync(id);
        removed += result.removed;
        skipped += result.skipped.length;
        const label = result.unchanged
          ? 'No changes'
          : result.skipped.length
            ? 'Partly undone'
            : 'Undone';
        setUndoLabels((current) => new Map(current).set(id, label));
      }
      toast({
        message: !removed
          ? 'No merges were undone.'
          : skipped
            ? `Undid ${counted(removed, 'merge')}. Skipped ${skipped}.`
            : 'Batch merge undone.',
      });
    } catch (error) {
      toast({
        message: removed
          ? `Undid ${counted(removed, 'merge')}. The rest still stand.`
          : 'That undo did not go through — the merges still stand.',
        detail: error instanceof Error ? error.message : String(error),
        tone: 'error',
      });
    }
  };
  const merge = async (
    { reason, customReason }: { reason: string; customReason: boolean },
    { items: selected }: { items: readonly ReviewItem[] },
  ) => {
    if (!alive.current) return;
    props.onMerging(selected.length);
    const results: BatchDecision[] = [];
    try {
      if (customReason && selected.length) props.onReasonUsed();
      for (let offset = 0; offset < selected.length; offset += MERGES_PER_REQUEST) {
        if (!alive.current) return;
        const items = selected.slice(offset, offset + MERGES_PER_REQUEST);
        const result = await batch.mutateAsync({ items, reason });
        // Resizing can replace the lane while its parent still owns the selection.
        const refusedIds = new Set(result.refused.map((row) => row.id));
        props.onMerged(items.map((item) => item.id).filter((id) => !refusedIds.has(id)));
        if (!alive.current) return;
        results.push(result);
        setReceipts([...results]);
      }
      const count = results.reduce((sum, result) => sum + result.decided.length, 0);
      const refused = results.reduce((sum, result) => sum + result.refused.length, 0);
      const groups = results.flatMap((result) => result.groupId ?? []);
      toast({
        message: `Merged ${counted(count, 'pair')}${refused ? ` · ${refused} could not be merged` : ''}`,
        ...(groups.length && props.admin
          ? { action: { label: 'Undo', run: () => undoGroups(groups) } }
          : refused
            ? { action: { label: 'Show', run: () => setShowRefused(true) } }
            : {}),
      });
    } catch {
      if (!alive.current) return;
      toast({
        message: results.length
          ? 'The next batch could not be merged. Earlier batches are listed below.'
          : 'Nothing was merged. Try again.',
        tone: 'error',
      });
    } finally {
      props.onMerging(0);
    }
  };
  const { review, reviewed, confirm, pending, reset } = useReviewThenConfirm(
    props.reviewScope,
    async () => {
      const { items, allIds } = await props.prepare(() => alive.current);
      return { items: Object.freeze(structuredClone(items)), allIds };
    },
    merge,
  );
  const { holdSelection } = props;
  const allIds = reviewed?.answer.allIds;
  useLayoutEffect(() => {
    if (allIds) holdSelection(allIds);
  }, [allIds, holdSelection]);
  const question = !busy && reviewed?.answer.items.length ? reviewed : undefined;
  if (props.loading && props.total === undefined) return <QueueSkeleton />;
  if (props.failed)
    return (
      <div className="px-4 py-3 text-base text-ink" role="alert">
        Could not load the high-confidence pairs.{' '}
        <button type="button" onClick={props.retry} className="text-accent-text">
          Retry
        </button>
      </div>
    );
  const refused = receipts.flatMap((receipt) => receipt.refused);
  return (
    <>
      {((props.total ?? 0) > 0 || question) && (
        <>
          <div className="flex flex-col gap-2.5 border-b border-rule px-4 pt-3.5 pb-3">
            <div className="flex items-center gap-2.5">
              <input
                ref={checkbox}
                type="checkbox"
                aria-label="Select all high-confidence pairs"
                className="size-4 accent-accent"
                checked={items.length > 0 && selected.length === items.length}
                onChange={props.toggleAll}
                disabled={busy}
              />
              <Tooltip
                content="Pairs the matcher scores 95% or higher. Check them as a list, then merge them together."
                docsHref={docsUrl('members/review', 'accept-everything-above-a-score')}
              >
                <span className="text-base font-semibold text-ink">
                  High confidence ≥ 95%{' '}
                  <span className="text-fine font-normal text-muted">· {props.total}</span>
                </span>
              </Tooltip>
            </div>
            {question ? (
              <fieldset
                className="flex flex-wrap items-center gap-2 text-base text-ink"
                aria-label="Confirm batch merge"
              >
                Merge {counted(question.answer.items.length, 'pair')}?
                {question.request.customReason && (
                  <span className="basis-full text-fine text-muted">
                    Reason: “{question.request.reason}”
                  </span>
                )}
                <Control onClick={reset}>Cancel</Control>
                <Control disabled={pending} onClick={() => void confirm()}>
                  Merge {question.answer.items.length}
                </Control>
              </fieldset>
            ) : (
              <Tooltip
                content={
                  props.canWrite
                    ? 'Merges every checked pair as one action you can undo. Uncheck any pair to leave it in the queue.'
                    : 'Your role can read the queue but not decide it.'
                }
                docsHref={docsUrl('members/review', 'accept-everything-above-a-score')}
                disabledReason={!props.canWrite}
              >
                <Control
                  id="review-merge-selected"
                  className="self-start border-ink font-semibold"
                  disabled={busy || pending || props.selectedCount === 0 || !props.canWrite}
                  onClick={() =>
                    void review({ reason: props.reason, customReason: props.customReason })
                  }
                >
                  {busy
                    ? `Merging ${mergingCount}…`
                    : pending
                      ? 'Collecting…'
                      : `Merge selected (${props.selectedCount})`}
                </Control>
              </Tooltip>
            )}
          </div>
          <div className={busy ? 'opacity-55' : ''}>
            {items.map((item) => (
              <div key={item.id} className="relative flex" style={{ height: ROW_HEIGHT }}>
                <input
                  type="checkbox"
                  className="absolute left-4 top-1/2 z-10 size-4 -translate-y-1/2 accent-accent"
                  aria-label={`Select ${pairTitle(item)}`}
                  checked={checked.has(item.id)}
                  disabled={busy}
                  onChange={() => props.toggle(item.id)}
                />
                <div className="w-full [&_a]:pl-10">
                  <QueueRow
                    item={item}
                    selected={item.id === props.selectedId}
                    onSelect={() => props.onSelect(item.id)}
                  />
                </div>
              </div>
            ))}
          </div>
          {props.hasMore && (
            <button
              type="button"
              className="w-full border-b border-rule py-2.5 pl-10 text-left text-fine text-accent-text"
              disabled={props.loading || busy}
              onClick={props.showMore}
            >
              {props.loading ? 'Loading…' : `Show the other ${props.remaining}`}
            </button>
          )}
        </>
      )}
      {receipts.length > 0 && (
        <section
          className="flex flex-col gap-2 border-b border-rule px-4 py-3 text-fine text-ink"
          aria-label="Batch results"
        >
          {receipts.map((receipt, index) => (
            <div key={receipt.groupId ?? index} className="flex flex-wrap items-center gap-2">
              <span>Merged {counted(receipt.decided.length, 'pair')}</span>
              {!props.admin &&
                [
                  ...new Set(
                    receipt.decided.flatMap((decision) =>
                      decision.memberId ? [decision.memberId] : [],
                    ),
                  ),
                ].map((id, memberIndex, members) => (
                  <Tooltip
                    key={id}
                    content="Each merge can be split from the member's page."
                    docsHref={docsUrl('members/review', 'make-a-decision')}
                  >
                    <Link to="/members/$id" params={{ id }} className="text-accent-text">
                      View member{members.length > 1 ? ` ${memberIndex + 1}` : ''}
                    </Link>
                  </Tooltip>
                ))}
              {receipt.groupId && props.admin && (
                <button
                  type="button"
                  className="text-accent-text"
                  disabled={undo.isPending || undoLabels.has(receipt.groupId)}
                  onClick={() => void undoGroups([receipt.groupId as string])}
                >
                  {undoLabels.get(receipt.groupId) ?? `Undo batch ${index + 1}`}
                </button>
              )}
            </div>
          ))}
          {refused.length > 0 && (
            <>
              <button
                type="button"
                className="self-start text-accent-text"
                onClick={() => setShowRefused((value) => !value)}
              >
                {showRefused ? 'Hide' : 'Show'} {counted(refused.length, 'refused pair')}
              </button>
              {showRefused && (
                <ul>
                  {refused.map((item) => (
                    <li key={item.id}>
                      {items.find((row) => row.id === item.id)
                        ? pairTitle(items.find((row) => row.id === item.id) as ReviewItem)
                        : item.id}
                      : {item.message}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </section>
      )}
    </>
  );
}
