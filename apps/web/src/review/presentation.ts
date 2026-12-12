import type { ReviewCard, ReviewItem } from '../api/client.js';
import { accountSource, cardIdentifier } from '../lib/language.js';

/** An email-shaped account id is useful in detail, never in the queue or a toast. */
export function pairTitle(item: ReviewItem): string {
  const safe = (card: ReviewCard, candidates: (string | undefined)[]) =>
    candidates.find((value) => value && !value.includes('@')) ?? `${accountSource(card)} account`;
  return `${safe(item.a, [item.a.name, item.a.handle])} ↔ ${safe(item.b, [cardIdentifier(item.b), item.b.name])}`;
}
