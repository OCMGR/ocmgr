/**
 * The identity-matching pair question (ADR 0035, decision 4).
 *
 * One Noul, closed, with the criteria in the question and the evidence in the
 * state. The state carries what a reviewer sees on the card and nothing else:
 * source, handle, display name, bio, title, company, location, non-self URLs,
 * the **domain** of an address rather than the address, first and last seen, an
 * activity summary by kind (counts, never text — ADR 0007), and the matcher's
 * own breakdown as signal → outcome → variant.
 *
 * What it deliberately does not carry: an email address, a phone number,
 * message text, an avatar, or the matcher's `p`. The first four are the
 * privacy boundary. The fifth is method: a model told what the matcher
 * already thinks cannot be measured *against* the matcher, which is the whole
 * point of calibration.
 *
 * `PairAccount` is a shape rather than a mapper because this package must not
 * depend on `@ocmgr/core`: the mapping from an identity to one of these lives
 * in `packages/engine/src/judgment-state.ts`, where the redaction rule can be
 * tested against a real identity.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { JudgmentQuestion } from './types.js';

/** The stored `question` id: what was asked, not which batch key asked it. */
export const PAIR_QUESTION = 'same_person';

const text = z.string().min(1).max(500);

export const PairAccount = z.strictObject({
  source: z.string().min(1).max(64),
  handle: text.optional(),
  display_name: text.optional(),
  bio: z.string().min(1).max(2000).optional(),
  title: text.optional(),
  company: text.optional(),
  location: text.optional(),
  /** Non-self profile links only; a self link is the account we are looking at. */
  urls: z.array(text).max(10).optional(),
  /** The domain of an address, never the address. */
  email_domain: text.optional(),
  first_seen: text.optional(),
  last_seen: text.optional(),
  /** `{ "slack.message": 42 }` — counts per activity kind, no text, no titles. */
  activity_summary: z.record(z.string().max(64), z.number().int().nonnegative()).optional(),
});
export type PairAccount = z.infer<typeof PairAccount>;

export const PairSignal = z.strictObject({
  signal: z.string().min(1).max(64),
  outcome: z.enum(['agree', 'disagree', 'missing']),
  variant: z.string().min(1).max(64).optional(),
});
export type PairSignal = z.infer<typeof PairSignal>;

export const PairSubject = z.strictObject({
  a: PairAccount,
  b: PairAccount,
  /** What the matcher found, without what it concluded. */
  breakdown: z.array(PairSignal).max(40),
});
export type PairSubject = z.infer<typeof PairSubject>;

export const PAIR_INSTRUCTIONS =
  'Two accounts on two sources, with the evidence a matcher found. Are they the same person? ' +
  'Answer yes only if the evidence would satisfy a careful community manager; a shared common ' +
  'name alone is not enough; answer no if the evidence says two different people; when the ' +
  'evidence cannot decide, the probability should be near 0.5.';

export const PAIR_CRITERIA = {
  true: 'The two accounts belong to one person.',
  false: 'The two accounts belong to two different people, or the evidence cannot tell.',
} as const;

/** The question for one candidate in a batch; `id` names it in the state. */
export function pairQuestion(id: string): JudgmentQuestion {
  return {
    id,
    type: 'noul',
    instructions: `Candidate "${id}" in the state. ${PAIR_INSTRUCTIONS}`,
    criteria: { ...PAIR_CRITERIA },
  };
}

/** Stable key ordering, so the same evidence hashes the same on every run. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonical((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/**
 * The evidence this judgment was made on, as a hash.
 *
 * It is what lets a later run tell "we have already asked about this pair, and
 * nothing it was asked about has changed" from "the evidence moved, so the
 * stored answer is about something else" — which is how `evaluate_judgment`
 * reuses shadow rows instead of paying for them twice.
 */
export function pairStateHash(subject: PairSubject, question = PAIR_INSTRUCTIONS): string {
  return createHash('sha256')
    .update(JSON.stringify({ question, subject: canonical(subject) }))
    .digest('hex');
}
