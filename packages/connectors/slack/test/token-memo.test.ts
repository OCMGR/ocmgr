import { describe, expect, it } from 'vitest';
import { TokenMemo } from '../src/token-memo.js';

describe('TokenMemo', () => {
  it('shares one answer per token and key until it expires', async () => {
    let now = 0;
    const memo = new TokenMemo<string>(1000, 10, () => now);
    let loads = 0;
    const load = async () => `answer ${++loads}`;
    const [a, b] = await Promise.all([
      memo.get('connection-a', 't1', 'k', load),
      memo.get('connection-a', 't1', 'k', load),
    ]);
    expect([a, b, loads]).toEqual(['answer 1', 'answer 1', 1]);
    expect(await memo.get('connection-a', 't2', 'k', load)).toBe('answer 2');
    expect(await memo.get('connection-a', 't1', 'other', load)).toBe('answer 3');
    expect(await memo.get('connection-b', 't1', 'k', load)).toBe('answer 4');
    now = 999;
    expect(await memo.get('connection-a', 't1', 'k', load)).toBe('answer 1');
    now = 1000;
    expect(await memo.get('connection-a', 't1', 'k', load)).toBe('answer 5');
  });

  it('keeps a slow fill shared and starts its TTL only on success', async () => {
    let now = 0;
    const memo = new TokenMemo<string>(1000, 10, () => now);
    let finish!: (value: string) => void;
    const pending = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const first = memo.get('c', 't', 'k', () => pending);
    now = 2000;
    expect(memo.get('c', 't', 'k', async () => 'duplicate')).toBe(first);
    finish('answer');
    expect(await first).toBe('answer');
    now = 2999;
    expect(await memo.get('c', 't', 'k', async () => 'duplicate')).toBe('answer');
    now = 3000;
    expect(await memo.get('c', 't', 'k', async () => 'fresh')).toBe('fresh');
  });

  it('shares only pending requests with a zero TTL', async () => {
    const memo = new TokenMemo<number>(0);
    let loads = 0;
    const load = async () => ++loads;
    expect(
      await Promise.all([memo.get('c', 't', 'k', load), memo.get('c', 't', 'k', load)]),
    ).toEqual([1, 1]);
    expect(await memo.get('c', 't', 'k', load)).toBe(2);
  });

  it('does not let an evicted fill failure delete its replacement', async () => {
    const memo = new TokenMemo<number>(1000, 1);
    let fail!: (error: Error) => void;
    const pending = new Promise<number>((_, reject) => {
      fail = reject;
    });
    const first = memo.get('c', 't', 'k', () => pending);
    const rejection = expect(first).rejects.toThrow('old failure');
    await memo.get('c', 't', 'other', async () => 1);
    await memo.get('c', 't', 'k', async () => 2);
    fail(new Error('old failure'));
    await rejection;
    expect(await memo.get('c', 't', 'k', async () => 3)).toBe(2);
  });

  it('does not keep a failure, and stays within its limit', async () => {
    const memo = new TokenMemo<number>(60_000, 2, () => 0);
    await expect(
      memo.get('connection-a', 't', 'k', async () => {
        throw new Error('slack said no');
      }),
    ).rejects.toThrow('slack said no');
    expect(await memo.get('connection-a', 't', 'k', async () => 1)).toBe(1);
    await memo.get('connection-a', 't', 'a', async () => 2);
    await memo.get('connection-a', 't', 'b', async () => 3);
    // 'k' was the oldest of three entries in a memo that keeps two.
    expect(await memo.get('connection-a', 't', 'k', async () => 4)).toBe(4);
  });
});
