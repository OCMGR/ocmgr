/**
 * The `jev` adapter: TypeSafe's System One model over its HTTP API.
 *
 * Request  — `POST https://api.typesafe.ai/v1/systemone`, `Authorization:
 * Bearer <key>`, body `{state, model, questions}` where `questions` is a map of
 * ids we choose to typed question objects.
 * Response — `{model, answers: {<id>: Answer}, usage: {input_tokens,
 * output_tokens}}`. A Noul answer is `{type: 'noul', noul: <p>}` and carries
 * **no** confidence; Choice and Score answers carry `probabilities` and a
 * `confidence` derived from them.
 *
 * Both shapes are pinned in `test/recorded-response.test.ts` against the
 * examples in <https://docs.typesafe.ai/api.md>, so a parser written against a
 * remembered API rather than the documented one fails here rather than in a
 * customer's match run.
 */
import { z } from 'zod';
import { requestJsonWithRetries } from './transport.js';
import {
  type JudgmentAnswer,
  JudgmentError,
  type JudgmentOptions,
  type JudgmentProvider,
  type JudgmentQuestion,
  type JudgmentReply,
  type JudgmentState,
  MAX_QUESTIONS_PER_CALL,
  MAX_STATE_CHARS,
} from './types.js';

export const JEV_ORIGIN = 'https://api.typesafe.ai';
export const JEV_PATH = '/v1/systemone';
/** An alias, which moves. The response reports the version that answered. */
export const JEV_DEFAULT_MODEL = 'jev-latest';

/**
 * Is this model name an alias rather than a version?
 *
 * The vendor's aliases are `-latest` names, and a request naming one is
 * answered by whatever version the alias points at that day — which the reply
 * reports and the request cannot know. A versioned id (`jev-1.13.0`) is
 * answered by itself.
 */
export function isModelAlias(model: string): boolean {
  return model.endsWith('-latest');
}

const probability = z.number().min(0).max(1);

const NoulAnswer = z.object({ type: z.literal('noul'), noul: probability });
const ChoiceAnswer = z.object({
  type: z.literal('choice'),
  choice: z.string(),
  probabilities: z.record(z.string(), z.number()),
  confidence: probability,
});
const ScoreAnswer = z.object({
  type: z.literal('score'),
  score: z.number(),
  legend: z.record(z.string(), z.string()),
  probabilities: z.record(z.string(), z.number()),
  confidence: probability,
});

const SystemOneResponse = z.object({
  model: z.string().min(1),
  answers: z.record(
    z.string(),
    z.discriminatedUnion('type', [NoulAnswer, ChoiceAnswer, ScoreAnswer]),
  ),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }).optional(),
});

/**
 * The modal level of a Score, and its mass.
 *
 * The modal level, not the `score` field, which is the probability-weighted
 * mean and lands between levels: a distribution split between "certainly not"
 * and "certainly yes" averages to "maybe", which is a level neither half of the
 * model believes. Ties go to the lowest level, so the answer is deterministic.
 */
export function modalLevel(probabilities: Record<string, number>): { level: number; mass: number } {
  let level = 0;
  let mass = -1;
  for (const key of Object.keys(probabilities).sort((a, b) => Number(a) - Number(b))) {
    const p = probabilities[key] ?? 0;
    if (p > mass) {
      mass = p;
      level = Number(key);
    }
  }
  return { level, mass: Math.max(0, Math.min(1, mass)) };
}

/** The wire shape of one question: our `id` is the map key, not a field. */
function wireQuestion(question: JudgmentQuestion): Record<string, unknown> {
  const base = { type: question.type, instructions: question.instructions };
  if (question.type === 'noul')
    return question.criteria === undefined ? base : { ...base, criteria: question.criteria };
  return { ...base, criteria: question.criteria };
}

export function parseReply(body: unknown, asked: readonly JudgmentQuestion[]): JudgmentReply {
  const parsed = SystemOneResponse.safeParse(body);
  if (!parsed.success) throw new JudgmentError('invalid_response');
  const wanted = new Map(asked.map((q) => [q.id, q.type]));
  const answers: Record<string, JudgmentAnswer> = {};
  for (const [id, answer] of Object.entries(parsed.data.answers)) {
    // An answer to a question we did not ask, or of the wrong primitive, is
    // dropped rather than coerced: a Score read as a Noul is a number that
    // means something else.
    if (wanted.get(id) !== answer.type) continue;
    if (answer.type === 'noul') {
      answers[id] = { type: 'noul', probability: answer.noul, confidence: null };
    } else if (answer.type === 'choice') {
      answers[id] = {
        type: 'choice',
        choice: answer.choice,
        probability: Math.max(0, Math.min(1, answer.probabilities[answer.choice] ?? 0)),
        probabilities: answer.probabilities,
        confidence: answer.confidence,
      };
    } else {
      const modal = modalLevel(answer.probabilities);
      answers[id] = {
        type: 'score',
        score: answer.score,
        level: modal.level,
        probability: modal.mass,
        probabilities: answer.probabilities,
        legend: answer.legend,
        confidence: answer.confidence,
      };
    }
  }
  return {
    model: parsed.data.model,
    answers,
    ...(parsed.data.usage === undefined
      ? {}
      : {
          usage: {
            inputTokens: parsed.data.usage.input_tokens,
            outputTokens: parsed.data.usage.output_tokens,
          },
        }),
  };
}

/** The origin is pinned; only the key, the model and the fetch seam vary. */
export function createJev(apiKey: string, options: JudgmentOptions = {}): JudgmentProvider {
  const model = options.model ?? JEV_DEFAULT_MODEL;
  return {
    id: 'jev',
    model,
    async ask(
      state: JudgmentState,
      questions: readonly JudgmentQuestion[],
    ): Promise<JudgmentReply> {
      if (questions.length === 0) return { model, answers: {} };
      // Refused before sending: refundable, because nothing was asked.
      if (questions.length > MAX_QUESTIONS_PER_CALL)
        throw new JudgmentError('too_large', undefined, undefined, true);
      const map: Record<string, unknown> = {};
      for (const question of questions) map[question.id] = wireQuestion(question);
      const body = { state, model, questions: map };
      if (JSON.stringify(state).length > MAX_STATE_CHARS)
        throw new JudgmentError('too_large', undefined, undefined, true);
      return parseReply(
        await requestJsonWithRetries('POST', JEV_ORIGIN, JEV_PATH, apiKey, body, options),
        questions,
      );
    },
    async verify(): Promise<boolean> {
      /*
       * `GET /v1/models` rather than a trivial evaluation: verification proves
       * the key is accepted, and it should not send anybody's data anywhere or
       * spend a call to do it.
       */
      const body = await requestJsonWithRetries(
        'GET',
        JEV_ORIGIN,
        '/v1/models',
        apiKey,
        undefined,
        options,
      );
      return body !== null && typeof body === 'object';
    },
  };
}
