import { describe, expect, it } from 'vitest';
import { createJev, isModelAlias, JEV_DEFAULT_MODEL, JEV_PATH } from '../src/jev.js';
import { JudgmentError, type JudgmentQuestion } from '../src/types.js';
import { fakeJudgmentServer } from './server.js';

const noul = (id: string): JudgmentQuestion => ({
  id,
  type: 'noul',
  instructions: 'Are they the same person?',
  criteria: { true: 'One person.', false: 'Two people, or cannot tell.' },
});

const answered = (ids: readonly string[]) => ({
  model: 'jev-1.13.0',
  answers: Object.fromEntries(ids.map((id, i) => [id, { type: 'noul', noul: 0.5 + i / 100 }])),
  usage: { input_tokens: 10, output_tokens: 1 },
});

describe('the jev adapter', () => {
  it('tells an alias, which moves, from a version, which does not', () => {
    expect(isModelAlias(JEV_DEFAULT_MODEL)).toBe(true);
    expect(isModelAlias('jev-1.13.0')).toBe(false);
    expect(isModelAlias('fake-0')).toBe(false);
  });

  it('sends {state, model, questions} as a bearer-authenticated POST', async () => {
    const server = await fakeJudgmentServer(() => ({ body: answered(['p0', 'p1']) }));
    try {
      const reply = await createJev('test-key', { fetch: server.fetch }).ask(
        { candidates: [{ id: 'p0' }, { id: 'p1' }] },
        [noul('p0'), noul('p1')],
      );
      expect(reply.model).toBe('jev-1.13.0');
      expect(reply.answers.p0?.probability).toBe(0.5);
      const request = server.requests[0];
      expect(request?.method).toBe('POST');
      expect(request?.path).toBe(JEV_PATH);
      expect(request?.authorization).toBe('Bearer test-key');
      expect(request?.body).toEqual({
        state: { candidates: [{ id: 'p0' }, { id: 'p1' }] },
        model: 'jev-latest',
        questions: {
          p0: {
            type: 'noul',
            instructions: 'Are they the same person?',
            criteria: { true: 'One person.', false: 'Two people, or cannot tell.' },
          },
          p1: {
            type: 'noul',
            instructions: 'Are they the same person?',
            criteria: { true: 'One person.', false: 'Two people, or cannot tell.' },
          },
        },
      });
    } finally {
      await server.close();
    }
  });

  it('sends a Choice and a Score in their documented shapes', async () => {
    const server = await fakeJudgmentServer(() => ({
      body: {
        model: 'jev-1.13.0',
        answers: {
          team: {
            type: 'choice',
            choice: 'a',
            probabilities: { a: 0.7, b: 0.3 },
            confidence: 0.6,
          },
          level: {
            type: 'score',
            score: 0.9,
            legend: { '0': 'low', '1': 'high' },
            probabilities: { '0': 0.1, '1': 0.9 },
            confidence: 0.8,
          },
        },
      },
    }));
    try {
      await createJev('k', { fetch: server.fetch }).ask('a state', [
        { id: 'team', type: 'choice', instructions: 'Which?', criteria: { a: 'A', b: 'B' } },
        { id: 'level', type: 'score', instructions: 'How high?', criteria: ['low', 'high'] },
      ]);
      expect(server.requests[0]?.body).toMatchObject({
        state: 'a state',
        questions: {
          team: { type: 'choice', criteria: { a: 'A', b: 'B' } },
          level: { type: 'score', criteria: ['low', 'high'] },
        },
      });
    } finally {
      await server.close();
    }
  });

  it('verifies without evaluating anything', async () => {
    const server = await fakeJudgmentServer(() => ({ body: { models: [{ name: 'jev-latest' }] } }));
    try {
      expect(await createJev('test-key', { fetch: server.fetch }).verify()).toBe(true);
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]?.method).toBe('GET');
      expect(server.requests[0]?.path).toBe('/v1/models');
    } finally {
      await server.close();
    }
  });

  it('retries once and no more, and honours Retry-After up to the cap', async () => {
    const slept: number[] = [];
    const server = await fakeJudgmentServer((_req, _body, call) =>
      call === 1
        ? { status: 429, headers: { 'retry-after': '600' }, body: { error: 'slow down' } }
        : { body: answered(['p0']) },
    );
    try {
      const reply = await createJev('k', {
        fetch: server.fetch,
        sleep: async (ms) => {
          slept.push(ms);
        },
      }).ask({ candidates: [] }, [noul('p0')]);
      expect(reply.answers.p0?.probability).toBe(0.5);
      // 600 s is what the server asked for; 30 s is the longest a match will wait.
      expect(slept).toEqual([30_000]);
      expect(server.requests).toHaveLength(2);
    } finally {
      await server.close();
    }
  });

  it('gives up after two attempts', async () => {
    const server = await fakeJudgmentServer(() => ({ status: 529, body: { error: 'overloaded' } }));
    try {
      const error = await createJev('k', { fetch: server.fetch, sleep: async () => {} })
        .ask({ candidates: [] }, [noul('p0')])
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(JudgmentError);
      expect((error as JudgmentError).kind).toBe('http');
      expect((error as JudgmentError).status).toBe(529);
      expect(server.requests).toHaveLength(2);
    } finally {
      await server.close();
    }
  });

  it('does not retry a refusal retrying cannot fix', async () => {
    const server = await fakeJudgmentServer(() => ({ status: 422, body: { detail: 'bad field' } }));
    try {
      await expect(
        createJev('k', { fetch: server.fetch }).ask({ candidates: [] }, [noul('p0')]),
      ).rejects.toThrow('refused the request');
      expect(server.requests).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it('never puts the key, the URL or the provider’s words in an error', async () => {
    const server = await fakeJudgmentServer(() => ({
      status: 401,
      body: { error: 'key sk_live_supersecret is invalid' },
    }));
    try {
      const error = (await createJev('sk_live_supersecret', { fetch: server.fetch })
        .ask({ candidates: [] }, [noul('p0')])
        .catch((e: unknown) => e)) as JudgmentError;
      const rendered = `${error.message} ${error.stack ?? ''} ${JSON.stringify(error)}`;
      expect(rendered).not.toContain('supersecret');
      expect(rendered).not.toContain('typesafe.ai');
      expect(error.status).toBe(401);
    } finally {
      await server.close();
    }
  });

  it('refuses an empty key before any request is made', async () => {
    const server = await fakeJudgmentServer(() => ({ body: answered(['p0']) }));
    try {
      await expect(
        createJev('', { fetch: server.fetch }).ask({ candidates: [] }, [noul('p0')]),
      ).rejects.toThrow('refused the request');
      expect(server.requests).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('refuses more than fifteen questions in one call', async () => {
    const server = await fakeJudgmentServer(() => ({ body: answered([]) }));
    try {
      await expect(
        createJev('k', { fetch: server.fetch }).ask(
          { candidates: [] },
          Array.from({ length: 16 }, (_, i) => noul(`p${i}`)),
        ),
      ).rejects.toThrow('state budget');
      expect(server.requests).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('refuses a state over the character budget rather than trimming it', async () => {
    const server = await fakeJudgmentServer(() => ({ body: answered(['p0']) }));
    try {
      await expect(
        createJev('k', { fetch: server.fetch }).ask({ bio: 'x'.repeat(150_001) }, [noul('p0')]),
      ).rejects.toThrow('state budget');
      expect(server.requests).toHaveLength(0);
    } finally {
      await server.close();
    }
  });
});
