/**
 * What a judgment provider is, and what one may be asked (ADR 0035).
 *
 * A judgment provider answers *closed* questions about a state we assemble, and
 * returns calibrated probabilities rather than text. The three question types
 * are TypeSafe's three primitives — Noul (yes/no), Choice (one of a set) and
 * Score (ordered levels, at most ten) — because that is the vocabulary the one
 * adapter this package ships speaks, and a second provider that cannot answer
 * one of them declines it rather than inventing a shape.
 *
 * Nothing here knows about the database, an identity or a member: the engine
 * builds the state, this package sends it. That split is what keeps the
 * "never send an address" rule checkable in one place (`packages/engine`'s
 * `judgment-state.ts`) rather than in every adapter.
 */
import { z } from 'zod';

export const JudgmentProviderId = z.enum(['jev', 'fake']);
export type JudgmentProviderId = z.infer<typeof JudgmentProviderId>;

/** A key we choose; the answer comes back under it. Never sent to the model. */
export const QuestionId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9_]*$/);

/** Instructions and criteria may carry JSON structure; they never carry state. */
const Instructions = z.union([z.string().min(1).max(8000), z.record(z.string(), z.unknown())]);

export const NoulQuestion = z.strictObject({
  id: QuestionId,
  type: z.literal('noul'),
  instructions: Instructions,
  criteria: z
    .strictObject({ true: z.string().min(1).max(2000), false: z.string().min(1).max(2000) })
    .optional(),
});

export const ChoiceQuestion = z.strictObject({
  id: QuestionId,
  type: z.literal('choice'),
  instructions: Instructions,
  /*
   * Every option needs a non-empty description. That is deliberately stricter
   * than the vendor's docs, which allow a null one: an option the model is
   * told nothing about is a label it has to guess the meaning of, and a guess
   * is not a calibrated probability. The count is capped at the vendor's own
   * limit of 255.
   */
  criteria: z
    .record(z.string().min(1), z.string().min(1).max(2000))
    .refine((options) => Object.keys(options).length <= 255, {
      message: 'Choice questions may have at most 255 options',
    }),
});

/**
 * At most ten levels, following the model's advice: a longer rubric risks
 * mixing two axes into one score.
 */
export const ScoreQuestion = z.strictObject({
  id: QuestionId,
  type: z.literal('score'),
  instructions: Instructions,
  criteria: z.array(z.string().min(1).max(2000)).min(2).max(10),
});

export const JudgmentQuestion = z.discriminatedUnion('type', [
  NoulQuestion,
  ChoiceQuestion,
  ScoreQuestion,
]);
export type JudgmentQuestion = z.infer<typeof JudgmentQuestion>;

/**
 * An answer, one per question, typed by the primitive that asked it.
 *
 * `probability` is the one field every answer has, because it is the one thing
 * the caller can threshold: for a Noul it is the yes probability, for a Choice
 * the chosen option's, for a Score the modal level's. `confidence` is `null`
 * on a Noul — the API does not return one for that primitive, and inventing one
 * out of `|2p − 1|` would be a number nobody measured.
 */
export const JudgmentAnswer = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('noul'),
    probability: z.number().min(0).max(1),
    confidence: z.null(),
  }),
  z.strictObject({
    type: z.literal('choice'),
    choice: z.string(),
    probability: z.number().min(0).max(1),
    probabilities: z.record(z.string(), z.number()),
    confidence: z.number().min(0).max(1),
  }),
  z.strictObject({
    type: z.literal('score'),
    /** The probability-weighted value the provider returned. */
    score: z.number(),
    /** The **modal** level — the one with the most probability mass, not the mean. */
    level: z.number().int().min(0),
    probability: z.number().min(0).max(1),
    probabilities: z.record(z.string(), z.number()),
    legend: z.record(z.string(), z.string()),
    confidence: z.number().min(0).max(1),
  }),
]);
export type JudgmentAnswer = z.infer<typeof JudgmentAnswer>;

/** Whatever the caller assembled: a string, or (normally) a named object. */
export type JudgmentState = string | Record<string, unknown> | readonly unknown[];

export interface JudgmentReply {
  /** The versioned model that actually answered, as the provider reported it. */
  model: string;
  answers: Record<string, JudgmentAnswer>;
  usage?: { inputTokens: number; outputTokens: number } | undefined;
}

export interface JudgmentProvider {
  id: JudgmentProviderId;
  /** The model name sent with every request (an alias is allowed). */
  model: string;
  /** One call: one state, up to `maxQuestions` questions about it. */
  ask(state: JudgmentState, questions: readonly JudgmentQuestion[]): Promise<JudgmentReply>;
  /** Does the key work? Never spends a judgment on real data. */
  verify(): Promise<boolean>;
}

/**
 * Every failure a provider can have, classified by what the caller should do.
 *
 * The message is one of five fixed sentences. No URL, no response body and
 * above all no key reaches it: an error that quoted the request would put the
 * bearer token into whatever logged it.
 *
 * `refundable` says whether the call's unit of the monthly cap goes back:
 * true when the provider never answered — the request never left, the
 * connection failed, or it timed out
 * before a response arrived — or answered with a 5xx. Anything else the
 * provider answered keeps its charge: a 2xx, a 4xx (429 included), a body that
 * would not parse, and a timeout after the response had started. It defaults
 * to false, so a failure nobody classified is charged.
 */
export class JudgmentError extends Error {
  constructor(
    readonly kind: 'network' | 'http' | 'rate_limit' | 'invalid_response' | 'too_large',
    readonly status?: number,
    readonly retryAfterSeconds?: number,
    readonly refundable: boolean = false,
  ) {
    super(
      kind === 'network'
        ? 'Judgment provider could not be reached'
        : kind === 'rate_limit'
          ? 'Judgment provider rate limit'
          : kind === 'invalid_response'
            ? 'Judgment provider returned an invalid response'
            : kind === 'too_large'
              ? 'Judgment request exceeds the state budget'
              : 'Judgment provider refused the request',
    );
    this.name = 'JudgmentError';
  }
}

export interface JudgmentOptions {
  /** Injection seam for fake servers; the adapter pins its own origin. */
  fetch?: typeof fetch;
  /** Per attempt. Two attempts of six seconds is the shipped shape. */
  timeoutMs?: number;
  /** Attempts per call, including the first. */
  attempts?: number;
  /** A `Retry-After` longer than this is not waited out. */
  maxRetryAfterMs?: number;
  /** Test seam; production sleeps. */
  sleep?(ms: number): Promise<void>;
  model?: string;
}

/**
 * Questions per call. Fifteen shares call cost across subjects while bounding
 * each batch. This is our policy, not a documented API limit.
 */
export const MAX_QUESTIONS_PER_CALL = 15;

/**
 * Characters of serialised state per call.
 *
 * The model's own budget is **64k tokens for the state plus all the questions,
 * and 32k for the state plus the single longest question**
 * (<https://docs.typesafe.ai/models.md>). The number here is the state alone,
 * so it has to leave room for the questions beside it — and it is measured in
 * characters because a bound this side can check without a tokeniser is worth
 * more than a precise one it cannot.
 *
 * Dense JSON runs at roughly 3.3 characters per token rather than the 4 that
 * English prose does, so 100,000 characters is about 30k tokens: inside the
 * 32k state budget with the pair question's fixed paragraph beside it, and
 * well inside 64k with fifteen copies of it. A request over the budget is a
 * 422 the transport does not retry: the batch would simply be lost.
 */
export const MAX_STATE_CHARS = 100_000;
