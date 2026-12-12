import { describe, expect, it } from 'vitest';
import { ChoiceQuestion, JudgmentQuestion } from '../src/types.js';

const question = (criteria: Record<string, unknown>) => ({
  id: 'choice',
  type: 'choice',
  instructions: 'Which option best fits?',
  criteria,
});

describe('Choice criteria', () => {
  it.each([null, ''])('rejects a missing description (%j)', (description) => {
    expect(ChoiceQuestion.safeParse(question({ a: 'Option A', b: description })).success).toBe(
      false,
    );
  });

  it('accepts non-empty descriptions and rejects descriptions over the text budget', () => {
    expect(ChoiceQuestion.safeParse(question({ a: 'A', b: 'B'.repeat(2000) })).success).toBe(true);
    expect(ChoiceQuestion.safeParse(question({ a: 'A'.repeat(2001) })).success).toBe(false);
  });

  it('accepts 255 options and rejects 256 through the question union', () => {
    const options = Object.fromEntries(
      Array.from({ length: 255 }, (_, i) => [`option${i}`, `Description ${i}`]),
    );
    expect(JudgmentQuestion.safeParse(question(options)).success).toBe(true);
    expect(
      JudgmentQuestion.safeParse(question({ ...options, extra: 'One option too many' })).success,
    ).toBe(false);
  });
});
