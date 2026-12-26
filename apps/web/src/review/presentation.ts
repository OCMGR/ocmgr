import type { ReviewCard, ReviewItem } from '../api/client.js';
import type { QueueFilter } from '../api/queries.js';
import { accountSource, cardIdentifier } from '../lib/language.js';

/** An email-shaped account id is useful in detail, never in the queue or a toast. */
export function pairTitle(item: ReviewItem): string {
  const safe = (card: ReviewCard, candidates: (string | undefined)[]) =>
    candidates.find((value) => value && !value.includes('@')) ?? `${accountSource(card)} account`;
  return `${safe(item.a, [item.a.name, item.a.handle])} ↔ ${safe(item.b, [cardIdentifier(item.b), item.b.name])}`;
}

/**
 * A decision on file that still stands. A merge split since then leaves its item
 * `accepted`, and the engine takes a fresh decision on that pair, so whether the
 * two accounts share a member now decides it rather than the status alone.
 */
export function isSettled(item: ReviewItem): boolean {
  const together = item.a.memberId === item.b.memberId;
  if (item.status === 'accepted' || item.status === 'linked') return together;
  return item.status === 'rejected' && !together;
}

type QueueStatus = QueueFilter['status'];

/*
 * How a count reads for each list. Only the open queue is waiting for anybody:
 * the decided lists are a record, so "12 pairs waiting" there would send a
 * reviewer looking for work that is already done.
 */
const COUNTED: Record<QueueStatus, string> = {
  open: 'waiting',
  skipped: 'skipped',
  accepted: 'decided the same person',
  rejected: 'decided not the same',
  linked: 'merged outside review',
  stale: 'no longer likely',
};

const EMPTY: Record<QueueStatus, string> = {
  open: 'Nothing waiting.',
  skipped: 'Nothing skipped.',
  accepted: 'No pairs decided the same person.',
  rejected: 'No pairs decided not the same.',
  linked: 'No pairs merged outside review.',
  stale: 'No pairs have become unlikely.',
};

/** "12 pairs decided not the same": a count of one list, in that list's words. */
export function pairCount(status: QueueStatus, total: number): string {
  return `${total.toLocaleString('en-GB')} pair${total === 1 ? '' : 's'} ${COUNTED[status]}`;
}

/** The page summary's count, or what an empty list says. */
export function queueSummary(status: QueueStatus, total: number): string {
  return total === 0 ? EMPTY[status] : pairCount(status, total);
}
