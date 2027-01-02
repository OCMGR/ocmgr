/**
 * Many subjects, few calls, and a run that finishes whatever the provider does.
 *
 * Three rules keep calls bounded and failures contained:
 *
 * 1. **Fifteen subjects per call.** Candidates share one state to reduce call
 *    cost and latency, with one question each naming its candidate by id.
 * 2. **A character budget, checked before sending.** A batch whose serialised
 *    state would exceed `MAX_STATE_CHARS` is split rather than truncated; a
 *    single subject that cannot fit alone is skipped, because a trimmed state
 *    is a different question.
 * 3. **A circuit breaker after three consecutive failures.** The run logs once
 *    and stops asking. Every remaining subject is simply unjudged — absent,
 *    not wrong — which is what "a provider outage never fails a match" means in
 *    code.
 */
import {
  type JudgmentAnswer,
  JudgmentError,
  type JudgmentProvider,
  type JudgmentQuestion,
  MAX_QUESTIONS_PER_CALL,
  MAX_STATE_CHARS,
} from './types.js';

export const BREAKER_FAILURES = 3;

export interface JudgmentSubject {
  /** The question id and the candidate id in the state: one key, both places. */
  id: string;
  /** Whatever the caller assembled about this subject. Never personal data. */
  subject: Record<string, unknown>;
  question: JudgmentQuestion;
}

export interface AskBatchedOptions {
  /** Key the candidates are listed under in the state. */
  stateKey?: string;
  /** Anything else the state should carry, once, for every candidate. */
  preamble?: Record<string, unknown>;
  /** Calls this run may make. The monthly cap is enforced by `reserve`. */
  maxCalls?: number;
  subjectsPerCall?: number;
  maxStateChars?: number;
  /**
   * Called once per **call**, not per subject, before it is sent. `false` stops
   * the run: the workspace is over its cap, and a judgment it cannot pay for is
   * one it does not get.
   */
  reserve?(): Promise<boolean>;
  /**
   * Called at most once per call `reserve` paid for, when the provider never
   * answered it or answered with a 5xx (`JudgmentError.refundable`): the unit
   * goes back. A call the provider answered — any 2xx or 4xx, or a body that
   * would not parse — keeps its charge. A refund that fails leaves the unit
   * spent.
   */
  refund?(): Promise<void>;
  /** Told once, when the breaker opens. */
  onBreak?(error: JudgmentError): void;
}

export type UnansweredReason =
  | 'state_too_large'
  | 'call_limit'
  | 'budget_unavailable'
  | 'missing_answer'
  | 'provider_failed'
  | 'breaker_open';

export interface AskBatchedResult {
  answers: Map<string, JudgmentAnswer>;
  /** Calls actually sent, successful or not. */
  calls: number;
  /** Calls whose unit of the cap was handed back through `refund`. */
  refunded: number;
  failures: number;
  /** True when three consecutive failures stopped the run early. */
  breakerOpen: boolean;
  /** Questions submitted, including failed calls and partial replies. */
  asked: number;
  /** Each subject without an answer, keyed by question ID. */
  unanswered: Map<string, UnansweredReason>;
  /** Legacy count of subjects without answers, including failed calls. */
  unasked: number;
  /**
   * The versioned model that answered, as the last successful call reported.
   * A label for the run; an answer's own version is in `models`.
   */
  model: string | null;
  /**
   * The version that gave each answer, keyed like `answers`.
   * Under an alias the version can change between two calls of one run, and an
   * answer stored under the run's last version would be another model's number
   * with this one's name on it.
   */
  models: Map<string, string>;
  /** What the character budget did to this run's states. */
  truncation: StateTruncation;
}

/**
 * How often `MAX_STATE_CHARS` cut into a run, so an owner can see whether real
 * subjects reach it.
 *
 * A state is never trimmed — a trimmed state is a different question — so a
 * subject is "cut" when its own state, alone in a call, is over the limit: it
 * is not sent and stays unjudged. `splitCalls` counts the calls the budget sent
 * short of `MAX_QUESTIONS_PER_CALL` because the next subject would have crossed
 * it, which costs calls rather than answers.
 */
export interface StateTruncation {
  /** The character budget in force. */
  limit: number;
  /** Subjects measured: each one's own serialised state. */
  states: number;
  /** Subjects whose state alone was over the limit: never sent, unjudged. */
  overLimit: number;
  /** `overLimit / states`, or null when nothing was measured. */
  rate: number | null;
  /** The most characters one state was over the limit by; 0 when none was. */
  overByMax: number;
  /** Characters over the limit, summed across the states that were. */
  overByTotal: number;
  /** The largest single state, in characters. */
  largest: number;
  /** Calls sent short of the per-call maximum because the budget split the batch. */
  splitCalls: number;
}

function stateSize(
  items: readonly JudgmentSubject[],
  preamble: Record<string, unknown>,
  stateKey: string,
): number {
  return JSON.stringify({ ...preamble, [stateKey]: items.map((i) => ({ id: i.id, ...i.subject })) })
    .length;
}

/**
 * Each subject's own state against the budget, whether or not the run reaches
 * it: the measurement is about the data, not about the cap or the breaker.
 */
export function measureStates(
  subjects: readonly JudgmentSubject[],
  options: Pick<AskBatchedOptions, 'stateKey' | 'preamble' | 'maxStateChars'> = {},
  splitCalls = 0,
): StateTruncation {
  const limit = options.maxStateChars ?? MAX_STATE_CHARS;
  const preamble = options.preamble ?? {};
  const stateKey = options.stateKey ?? 'candidates';
  const report: StateTruncation = {
    limit,
    states: subjects.length,
    overLimit: 0,
    rate: null,
    overByMax: 0,
    overByTotal: 0,
    largest: 0,
    splitCalls,
  };
  for (const subject of subjects) {
    const size = stateSize([subject], preamble, stateKey);
    report.largest = Math.max(report.largest, size);
    if (size <= limit) continue;
    report.overLimit += 1;
    report.overByMax = Math.max(report.overByMax, size - limit);
    report.overByTotal += size - limit;
  }
  report.rate = subjects.length === 0 ? null : report.overLimit / subjects.length;
  return report;
}

/** Subjects that fit one call, given the per-call and character budgets. */
function batches(
  subjects: readonly JudgmentSubject[],
  perCall: number,
  maxChars: number,
  preamble: Record<string, unknown>,
  stateKey: string,
): { batch: JudgmentSubject[]; oversized: JudgmentSubject[]; split: boolean } {
  const oversized: JudgmentSubject[] = [];
  const batch: JudgmentSubject[] = [];
  const size = (items: readonly JudgmentSubject[]): number => stateSize(items, preamble, stateKey);
  let split = false;
  for (const subject of subjects) {
    if (batch.length >= perCall) break;
    if (size([subject]) > maxChars) {
      oversized.push(subject);
      continue;
    }
    if (size([...batch, subject]) > maxChars) {
      split = true;
      break;
    }
    batch.push(subject);
  }
  return { batch, oversized, split };
}

export async function askBatched(
  provider: JudgmentProvider,
  subjects: readonly JudgmentSubject[],
  options: AskBatchedOptions = {},
): Promise<AskBatchedResult> {
  const stateKey = options.stateKey ?? 'candidates';
  const preamble = options.preamble ?? {};
  const perCall = Math.max(
    1,
    Math.min(MAX_QUESTIONS_PER_CALL, options.subjectsPerCall ?? MAX_QUESTIONS_PER_CALL),
  );
  const maxChars = options.maxStateChars ?? MAX_STATE_CHARS;
  const result: AskBatchedResult = {
    answers: new Map(),
    calls: 0,
    refunded: 0,
    failures: 0,
    breakerOpen: false,
    asked: 0,
    unanswered: new Map(),
    unasked: 0,
    model: null,
    models: new Map(),
    truncation: measureStates(subjects, { stateKey, preamble, maxStateChars: maxChars }),
  };
  const skip = (items: readonly JudgmentSubject[], reason: UnansweredReason) => {
    result.unasked += items.length;
    for (const item of items) result.unanswered.set(item.id, reason);
  };
  let consecutive = 0;
  let remaining = [...subjects];
  while (remaining.length > 0) {
    const { batch, oversized, split } = batches(remaining, perCall, maxChars, preamble, stateKey);
    skip(oversized, 'state_too_large');
    const taken = new Set([...batch, ...oversized].map((s) => s.id));
    remaining = remaining.filter((s) => !taken.has(s.id));
    if (batch.length === 0) continue;
    if (options.maxCalls !== undefined && result.calls >= options.maxCalls) {
      skip([...batch, ...remaining], 'call_limit');
      break;
    }
    if (options.reserve !== undefined) {
      // A reservation that fails to run (its own short transaction, so a
      // database blip) after earlier calls were paid for ends the run like a
      // refusal: throwing would discard answers whose units are already spent,
      // and a caller that retries would ask — and pay — for them again. On the
      // first call nothing has been bought yet, so the failure is the caller's.
      let reserved: boolean;
      try {
        reserved = await options.reserve();
      } catch (error) {
        if (result.calls === 0) throw error;
        reserved = false;
      }
      if (!reserved) {
        skip([...batch, ...remaining], 'budget_unavailable');
        break;
      }
    }
    result.calls += 1;
    result.asked += batch.length;
    if (split) result.truncation.splitCalls += 1;
    const state = {
      ...preamble,
      [stateKey]: batch.map((s) => ({ id: s.id, ...s.subject })),
    };
    try {
      const reply = await provider.ask(
        state,
        batch.map((s) => s.question),
      );
      result.model = reply.model;
      consecutive = 0;
      for (const s of batch) {
        const answer = reply.answers[s.id];
        if (answer === undefined) {
          skip([s], 'missing_answer');
        } else {
          result.answers.set(s.id, answer);
          result.models.set(s.id, reply.model);
        }
      }
    } catch (error) {
      if (!(error instanceof JudgmentError)) throw error;
      if (error.refundable && options.reserve !== undefined && options.refund !== undefined) {
        try {
          await options.refund();
          result.refunded += 1;
        } catch {
          // A failed refund leaves the unit spent.
        }
      }
      // The breaker counts failures, refunded or not: an outage is an outage.
      result.failures += 1;
      consecutive += 1;
      skip(batch, 'provider_failed');
      if (consecutive >= BREAKER_FAILURES) {
        result.breakerOpen = true;
        skip(remaining, 'breaker_open');
        options.onBreak?.(error);
        break;
      }
    }
  }
  return result;
}
