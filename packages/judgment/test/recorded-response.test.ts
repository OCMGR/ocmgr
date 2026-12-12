/**
 * The parser against the vendor's own examples.
 *
 * Every object below is copied from <https://docs.typesafe.ai/api.md> (the
 * "Example response" blocks of the Noul, Choice and Score answer sections) and
 * from <https://docs.typesafe.ai/primitives/noul.md>. They are here rather than
 * paraphrased because the one thing this adapter cannot get wrong is the shape
 * it reads: a Noul answer is `{type, noul}` and carries **no** confidence, and
 * a Score's `score` is a weighted mean that can land between levels — which is
 * exactly why `modalLevel` exists.
 */
import { describe, expect, it } from 'vitest';
import { modalLevel, parseReply } from '../src/jev.js';
import type { JudgmentQuestion } from '../src/types.js';

const RECORDED_NOUL = {
  model: 'jev-latest',
  answers: { is_urgent: { type: 'noul', noul: 0.92 } },
  usage: { input_tokens: 312, output_tokens: 48 },
};

const RECORDED_CHOICE = {
  model: 'jev-latest',
  answers: {
    department: {
      type: 'choice',
      choice: 'technical',
      probabilities: { billing: 0.08, technical: 0.85, sales: 0.07 },
      confidence: 0.82,
    },
  },
  usage: { input_tokens: 312, output_tokens: 48 },
};

const RECORDED_SCORE = {
  model: 'jev-latest',
  answers: {
    frustration: {
      type: 'score',
      score: 1.6,
      legend: { '0': 'Calm', '1': 'Frustrated', '2': 'Very angry' },
      probabilities: { '0': 0.05, '1': 0.3, '2': 0.65 },
      confidence: 0.78,
    },
  },
  usage: { input_tokens: 312, output_tokens: 48 },
};

const RECORDED_TWO_NOULS = {
  model: 'jev-latest',
  answers: {
    is_human_escalation: { type: 'noul', noul: 0.99 },
    is_repeat_contact: { type: 'noul', noul: 0.93 },
  },
  usage: { input_tokens: 360, output_tokens: 39 },
};

const noul = (id: string): JudgmentQuestion => ({ id, type: 'noul', instructions: 'Recorded.' });

describe('the recorded TypeSafe responses', () => {
  it('reads a Noul as a probability with no confidence', () => {
    const reply = parseReply(RECORDED_NOUL, [noul('is_urgent')]);
    expect(reply.model).toBe('jev-latest');
    expect(reply.answers.is_urgent).toEqual({ type: 'noul', probability: 0.92, confidence: null });
    expect(reply.usage).toEqual({ inputTokens: 312, outputTokens: 48 });
  });

  it('reads every Noul in a batched call', () => {
    const reply = parseReply(RECORDED_TWO_NOULS, [
      noul('is_human_escalation'),
      noul('is_repeat_contact'),
    ]);
    expect(Object.keys(reply.answers).sort()).toEqual(['is_human_escalation', 'is_repeat_contact']);
    expect(reply.answers.is_repeat_contact?.probability).toBe(0.93);
  });

  it('reads a Choice as its chosen option and that option’s probability', () => {
    const reply = parseReply(RECORDED_CHOICE, [
      {
        id: 'department',
        type: 'choice',
        instructions: 'Which team?',
        criteria: { billing: 'Billing team', technical: 'Technical team', sales: 'Sales team' },
      },
    ]);
    const answer = reply.answers.department;
    expect(answer?.type).toBe('choice');
    expect(answer?.probability).toBe(0.85);
    expect(answer?.confidence).toBe(0.82);
  });

  it('reads a Score’s modal level rather than its mean', () => {
    const reply = parseReply(RECORDED_SCORE, [
      {
        id: 'frustration',
        type: 'score',
        instructions: 'How frustrated?',
        criteria: ['Calm', 'Frustrated', 'Very angry'],
      },
    ]);
    const answer = reply.answers.frustration;
    expect(answer?.type === 'score' && answer.score).toBe(1.6);
    // The mean is 1.6 — between levels, and a level nobody voted for. The mode
    // is 2 with 0.65 of the mass, which is the answer the model actually gives.
    expect(answer?.type === 'score' && answer.level).toBe(2);
    expect(answer?.probability).toBe(0.65);
  });

  it('breaks a tie towards the lower level, so the answer is deterministic', () => {
    expect(modalLevel({ '0': 0.4, '1': 0.4, '2': 0.2 })).toEqual({ level: 0, mass: 0.4 });
  });

  it('drops an answer to a question of another primitive', () => {
    // A Score read as a Noul would be a number that means something else.
    expect(parseReply(RECORDED_SCORE, [noul('frustration')]).answers.frustration).toBeUndefined();
  });

  it('refuses a body that is not the documented shape', () => {
    expect(() => parseReply({ answers: { a: { type: 'noul' } } }, [noul('a')])).toThrow(
      'invalid response',
    );
  });
});
