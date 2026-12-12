/**
 * A deterministic stand-in provider, for tests and for the fixture calibration.
 *
 * It exists because the report shape, the batching, the breaker and the
 * calibration arithmetic all have to be provable without a key and without a
 * network, and because `ocmgr judgment eval --fixture` has to produce a
 * *shaped* report on a machine that has never had a TypeSafe account. It is not
 * a model and its numbers are not evidence about Jev: they are a weak,
 * repeatable function of the same breakdown the state carries, with a
 * hash-derived wobble so the calibration table has something to bucket.
 *
 * **The real numbers in `https://ocmgr.com/docs/members/matching-rules` come from running the same command
 * with a real key.** The fake's do not go in a report anybody acts on, which is
 * why it refuses to exist unless `OCMGR_JUDGMENT_FAKE=1` is set: an operator
 * cannot select it from a workspace setting, a connection or a flag alone.
 */
import { createHash } from 'node:crypto';
import type { JudgmentProvider, JudgmentQuestion, JudgmentReply, JudgmentState } from './types.js';

export const FAKE_ENV = 'OCMGR_JUDGMENT_FAKE';
export const FAKE_MODEL = 'fake-0';

/** Signals a person carries with them; the ones the matcher calls anchors. */
const STRONG = new Set(['email', 'xref', 'handle', 'avatar', 'shared_url']);

const unit = (value: string): number => {
  const digest = createHash('sha256').update(value).digest();
  return ((digest[0] ?? 0) * 256 + (digest[1] ?? 0)) / 65_536;
};

interface Candidate {
  id?: unknown;
  breakdown?: unknown;
  body?: unknown;
}

function probabilityFor(candidate: Candidate, salt: string): number {
  let score = 0;
  const rows = Array.isArray(candidate.breakdown) ? candidate.breakdown : [];
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue;
    const { signal, outcome } = row as { signal?: unknown; outcome?: unknown };
    if (typeof signal !== 'string') continue;
    if (outcome === 'agree') score += STRONG.has(signal) ? 1.1 : 0.45;
    else if (outcome === 'disagree') score -= signal === 'name' ? 1.6 : 0.6;
  }
  const wobble = (unit(`${salt}:${JSON.stringify(candidate.id ?? '')}`) - 0.5) * 1.4;
  const p = 1 / (1 + Math.exp(-(score + wobble - 0.9)));
  return Math.round(Math.max(0.01, Math.min(0.99, p)) * 1000) / 1000;
}

export class FakeProviderNotPermittedError extends Error {
  constructor() {
    super(`The fake judgment provider needs ${FAKE_ENV}=1; it is a test double, not a provider.`);
    this.name = 'FakeProviderNotPermittedError';
  }
}

export function createFakeJudgment(
  options: { env?: NodeJS.ProcessEnv; salt?: string } = {},
): JudgmentProvider {
  const env = options.env ?? process.env;
  if (env[FAKE_ENV] !== '1') throw new FakeProviderNotPermittedError();
  const salt = options.salt ?? 'ocmgr';
  return {
    id: 'fake',
    model: FAKE_MODEL,
    async ask(
      state: JudgmentState,
      questions: readonly JudgmentQuestion[],
    ): Promise<JudgmentReply> {
      const candidates = new Map<string, Candidate>();
      if (state !== null && typeof state === 'object' && !Array.isArray(state)) {
        for (const value of Object.values(state as Record<string, unknown>)) {
          if (!Array.isArray(value)) continue;
          for (const entry of value) {
            if (
              entry !== null &&
              typeof entry === 'object' &&
              typeof (entry as Candidate).id === 'string'
            ) {
              candidates.set((entry as { id: string }).id, entry as Candidate);
            }
          }
        }
      }
      const answers: JudgmentReply['answers'] = {};
      for (const question of questions) {
        if (question.type === 'choice') {
          const candidate = candidates.get(question.id);
          const choices = Object.keys(question.criteria);
          const pick = Math.floor(unit(String(candidate?.body ?? '')) * choices.length);
          const choice = choices[pick];
          if (choice !== undefined)
            answers[question.id] = {
              type: 'choice',
              choice,
              probability: 0.7,
              confidence: 0.7,
              probabilities: Object.fromEntries(
                choices.map((label) => [
                  label,
                  label === choice ? 0.7 : 0.3 / Math.max(1, choices.length - 1),
                ]),
              ),
            };
          continue;
        }
        if (question.type !== 'noul') continue;
        answers[question.id] = {
          type: 'noul',
          probability: probabilityFor(candidates.get(question.id) ?? { id: question.id }, salt),
          confidence: null,
        };
      }
      return { model: FAKE_MODEL, answers, usage: { inputTokens: 0, outputTokens: 0 } };
    },
    async verify(): Promise<boolean> {
      return true;
    },
  };
}
