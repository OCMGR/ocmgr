/**
 * How sure a tone label has to be before anything reads it as that label.
 *
 * Below `TONE_CONFIDENT` a label is **unclear**: the Activity chip says so,
 * busy threads report `unclear` as a thread's tone, a tone summary counts it
 * under no label, the activity `tone` filter selects it only as `unclear`, and
 * no routing rule fires on it. A coin-flip label read as certain is how a calm
 * conversation ends up on a "needs attention" list, or posts a card in a
 * channel. The raw label is returned with its confidence on the event itself.
 *
 * One threshold, one predicate: the engine's SQL twin (`toneSureSql`) and the
 * web chip both read this file, so the places that decide "unclear" cannot
 * disagree about where it starts. No zod here, so the web bundle can import it.
 */
export const TONE_CONFIDENT = 0.5;

/** What a tone reads as once confidence is taken into account. */
export type ShownTone = 'positive' | 'neutral' | 'negative' | 'mixed' | 'unclear';

/** Whether a label with this confidence may be read as its label. */
export function toneIsSure(confidence: number): boolean {
  return confidence >= TONE_CONFIDENT;
}

/** The label, or `unclear` when it is not sure enough to be read as one. */
export function shownTone<L extends Exclude<ShownTone, 'unclear'>>(tone: {
  label: L;
  confidence: number;
}): L | 'unclear' {
  return toneIsSure(tone.confidence) ? tone.label : 'unclear';
}
