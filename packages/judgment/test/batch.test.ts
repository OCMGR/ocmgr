import { describe, expect, it, vi } from 'vitest';
import { askBatched, BREAKER_FAILURES, type JudgmentSubject } from '../src/batch.js';
import { pairQuestion } from '../src/pair.js';
import {
  JudgmentError,
  type JudgmentProvider,
  type JudgmentQuestion,
  type JudgmentState,
  MAX_STATE_CHARS,
} from '../src/types.js';

function subjects(n: number, bio = 'x'): JudgmentSubject[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `p${i}`,
    subject: { a: { source: 'slack', bio }, b: { source: 'github' }, breakdown: [] },
    question: pairQuestion(`p${i}`),
  }));
}

function recorder(
  behaviour: (call: number) => 'ok' | JudgmentError,
): JudgmentProvider & { calls: { state: JudgmentState; ids: string[] }[] } {
  const calls: { state: JudgmentState; ids: string[] }[] = [];
  return {
    id: 'fake',
    model: 'test',
    calls,
    async ask(state: JudgmentState, questions: readonly JudgmentQuestion[]) {
      calls.push({ state, ids: questions.map((q) => q.id) });
      const outcome = behaviour(calls.length);
      if (outcome !== 'ok') throw outcome;
      return {
        model: 'test-1',
        answers: Object.fromEntries(
          questions.map((q) => [
            q.id,
            { type: 'noul' as const, probability: 0.8, confidence: null },
          ]),
        ),
      };
    },
    async verify() {
      return true;
    },
  };
}

describe('batching', () => {
  it('splits at fifteen subjects per call', async () => {
    const provider = recorder(() => 'ok');
    const result = await askBatched(provider, subjects(32));
    expect(provider.calls.map((c) => c.ids.length)).toEqual([15, 15, 2]);
    expect(result.calls).toBe(3);
    expect(result.answers.size).toBe(32);
    expect(result.model).toBe('test-1');
    expect(result.unasked).toBe(0);
  });

  it('shares one state and names each candidate by the question id', async () => {
    const provider = recorder(() => 'ok');
    await askBatched(provider, subjects(2));
    const state = provider.calls[0]?.state as { candidates: { id: string }[] };
    expect(state.candidates.map((c) => c.id)).toEqual(['p0', 'p1']);
    expect(provider.calls[0]?.ids).toEqual(['p0', 'p1']);
  });

  it('splits at the character budget before it splits at fifteen', async () => {
    const provider = recorder(() => 'ok');
    // Four subjects of ~2 kB each against a 5 kB budget: two, then two.
    await askBatched(provider, subjects(4, 'y'.repeat(2000)), { maxStateChars: 5000 });
    expect(provider.calls.map((c) => c.ids.length)).toEqual([2, 2]);
  });

  it('skips a subject that cannot fit alone rather than trimming it', async () => {
    const provider = recorder(() => 'ok');
    const items = [
      ...subjects(1),
      ...subjects(1).map((s) => ({
        ...s,
        id: 'p9',
        question: pairQuestion('p9'),
        subject: { bio: 'z'.repeat(9000) },
      })),
    ];
    const result = await askBatched(provider, items, { maxStateChars: 5000 });
    expect(result.unasked).toBe(1);
    expect(result.answers.has('p0')).toBe(true);
    expect(result.answers.has('p9')).toBe(false);
    expect(result.asked).toBe(1);
    expect(result.unanswered.get('p9')).toBe('state_too_large');
  });

  /**
   * To show whether real states reach the limit, a run reports how many
   * subjects exceed it, by how much, and how many calls the budget splits.
   */
  it('counts a state over the limit, by how much, and the calls the budget split', async () => {
    const provider = recorder(() => 'ok');
    const big = {
      ...subjects(1)[0],
      id: 'p9',
      question: pairQuestion('p9'),
      subject: { bio: 'z'.repeat(9000) },
    } as JudgmentSubject;
    const result = await askBatched(provider, [...subjects(4, 'y'.repeat(2000)), big], {
      maxStateChars: 5000,
    });
    const alone = JSON.stringify({ candidates: [{ id: 'p9', bio: 'z'.repeat(9000) }] }).length;
    expect(result.truncation).toEqual({
      limit: 5000,
      states: 5,
      overLimit: 1,
      rate: 1 / 5,
      overByMax: alone - 5000,
      overByTotal: alone - 5000,
      largest: alone,
      splitCalls: 1,
    });
    expect(result.unasked).toBe(1);
    // Nothing near the default limit: measured, nothing cut.
    const plain = await askBatched(
      recorder(() => 'ok'),
      subjects(3),
    );
    expect(plain.truncation).toMatchObject({
      limit: MAX_STATE_CHARS,
      states: 3,
      overLimit: 0,
      rate: 0,
      overByMax: 0,
      splitCalls: 0,
    });
  });

  it('sends a state exactly at the limit and counts one a character over', async () => {
    const [one] = subjects(1, 'w'.repeat(3000));
    if (!one) throw new Error('no subject');
    const size = JSON.stringify({ candidates: [{ id: one.id, ...one.subject }] }).length;
    const at = recorder(() => 'ok');
    const sent = await askBatched(at, [one], { maxStateChars: size });
    expect(at.calls).toHaveLength(1);
    expect(sent.unasked).toBe(0);
    expect(sent.truncation).toMatchObject({
      limit: size,
      states: 1,
      overLimit: 0,
      rate: 0,
      overByMax: 0,
      largest: size,
    });
    const over = recorder(() => 'ok');
    const cut = await askBatched(over, [one], { maxStateChars: size - 1 });
    expect(over.calls).toHaveLength(0);
    expect(cut.unasked).toBe(1);
    expect(cut.truncation).toMatchObject({
      limit: size - 1,
      states: 1,
      overLimit: 1,
      rate: 1,
      overByMax: 1,
      overByTotal: 1,
      largest: size,
    });
  });

  /**
   * A call the provider never answered, or answered 5xx, gives
   * its reserved unit back once; one it answered keeps it; and the breaker
   * counts the failure either way.
   */
  it('refunds a reserved call the provider never answered, once, and still counts it', async () => {
    const outcomes = [
      new JudgmentError('network', undefined, undefined, true),
      new JudgmentError('http', 503, undefined, true),
      new JudgmentError('http', 400),
      'ok' as const,
    ];
    const provider = recorder((n) => outcomes[n - 1] ?? 'ok');
    let reserved = 0;
    let refunded = 0;
    const result = await askBatched(provider, subjects(60), {
      reserve: async () => {
        reserved += 1;
        return true;
      },
      refund: async () => {
        refunded += 1;
      },
    });
    // Three consecutive failures, refunded or not, open the breaker.
    expect(reserved).toBe(3);
    expect(refunded).toBe(2);
    expect(result.refunded).toBe(2);
    expect(result.failures).toBe(3);
    expect(result.breakerOpen).toBe(true);
  });

  it('refunds nothing it did not reserve, and a failed refund leaves the run running', async () => {
    const provider = recorder(() => new JudgmentError('network', undefined, undefined, true));
    const refund = vi.fn(async () => {});
    // No `reserve`: nothing was spent, so nothing is given back.
    const free = await askBatched(provider, subjects(15), { refund });
    expect(refund).not.toHaveBeenCalled();
    expect(free.refunded).toBe(0);
    const broken = await askBatched(
      recorder(() => new JudgmentError('network', undefined, undefined, true)),
      subjects(45),
      {
        reserve: async () => true,
        refund: async () => {
          throw new Error('database gone');
        },
      },
    );
    expect(broken.refunded).toBe(0);
    expect(broken.failures).toBe(3);
    expect(broken.breakerOpen).toBe(true);
  });

  it('opens the breaker after three consecutive failures and leaves the rest unjudged', async () => {
    const broken = new JudgmentError('network');
    const provider = recorder(() => broken);
    let told: JudgmentError | null = null;
    const result = await askBatched(provider, subjects(150), {
      onBreak: (e) => {
        told = e;
      },
    });
    expect(provider.calls).toHaveLength(BREAKER_FAILURES);
    expect(result.breakerOpen).toBe(true);
    expect(result.failures).toBe(3);
    expect(result.answers.size).toBe(0);
    expect(result.unasked).toBe(150);
    expect(result.asked).toBe(45);
    expect(result.unanswered.get('p44')).toBe('provider_failed');
    expect(result.unanswered.get('p45')).toBe('breaker_open');
    expect(told).toBe(broken);
  });

  it('counts failures but keeps going while they are not consecutive', async () => {
    const provider = recorder((call) => (call % 2 === 1 ? new JudgmentError('network') : 'ok'));
    const result = await askBatched(provider, subjects(60));
    expect(result.breakerOpen).toBe(false);
    expect(result.failures).toBe(2);
    expect(result.answers.size).toBe(30);
    expect(result.unasked).toBe(30);
  });

  it('stops at the run’s call budget', async () => {
    const provider = recorder(() => 'ok');
    const result = await askBatched(provider, subjects(45), { maxCalls: 2 });
    expect(provider.calls).toHaveLength(2);
    expect(result.answers.size).toBe(30);
    expect(result.unasked).toBe(15);
    expect(result.asked).toBe(30);
    expect(result.unanswered.get('p30')).toBe('call_limit');
  });

  it('reserves once per call, not once per subject, and stops when refused', async () => {
    const provider = recorder(() => 'ok');
    let reserved = 0;
    const result = await askBatched(provider, subjects(45), {
      reserve: async () => {
        reserved += 1;
        return reserved <= 2;
      },
    });
    expect(reserved).toBe(3);
    expect(result.asked).toBe(30);
    expect(result.unanswered.get('p30')).toBe('budget_unavailable');
    expect(provider.calls).toHaveLength(2);
    expect(result.answers.size).toBe(30);
    expect(result.unasked).toBe(15);
  });

  it('keeps the answers it paid for when a later reservation fails to run', async () => {
    const provider = recorder(() => 'ok');
    let reserved = 0;
    const result = await askBatched(provider, subjects(45), {
      reserve: async () => {
        reserved += 1;
        if (reserved === 2) throw new Error('db blip');
        return true;
      },
    });
    expect(provider.calls).toHaveLength(1);
    expect(result.calls).toBe(1);
    expect(result.answers.size).toBe(15);
    expect(result.unasked).toBe(30);
  });

  it('still throws a reservation failure before anything was bought', async () => {
    const provider = recorder(() => 'ok');
    await expect(
      askBatched(provider, subjects(5), {
        reserve: async () => {
          throw new Error('db down');
        },
      }),
    ).rejects.toThrow('db down');
    expect(provider.calls).toHaveLength(0);
  });

  /**
   * `result.model` is the last call's version, and an alias can
   * move between two calls of one run. Each answer keeps the version that gave
   * it, so the first call's answers are not stored under the second's.
   */
  it('keeps the version that answered each subject, call by call', async () => {
    const versions = ['jev-1.13.0', 'jev-1.14.0'];
    let call = 0;
    const provider: JudgmentProvider = {
      id: 'fake',
      model: 'jev-latest',
      async ask(_state: JudgmentState, questions: readonly JudgmentQuestion[]) {
        const model = versions[call] ?? 'jev-1.14.0';
        call += 1;
        return {
          model,
          answers: Object.fromEntries(
            questions.map((q) => [
              q.id,
              { type: 'noul' as const, probability: 0.8, confidence: null },
            ]),
          ),
        };
      },
      async verify() {
        return true;
      },
    };
    const result = await askBatched(provider, subjects(20));
    expect(result.model).toBe('jev-1.14.0');
    expect(result.models.size).toBe(20);
    expect(result.models.get('p0')).toBe('jev-1.13.0');
    expect(result.models.get('p14')).toBe('jev-1.13.0');
    expect(result.models.get('p15')).toBe('jev-1.14.0');
    expect(result.models.get('p19')).toBe('jev-1.14.0');
  });
});
