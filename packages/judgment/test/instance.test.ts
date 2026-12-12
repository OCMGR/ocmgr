import { describe, expect, it } from 'vitest';
import { instanceJudgment } from '../src/instance.js';

describe('instance judgment configuration', () => {
  it('defaults to off, jev-latest and 20000 calls per purpose', () => {
    expect(instanceJudgment({})).toEqual({
      apiKey: undefined,
      model: 'jev-latest',
      capCalls: 20000,
    });
  });
  it('accepts zero and a pinned model', () => {
    expect(
      instanceJudgment({ OCMGR_JUDGMENT_CAP_CALLS: '0', TYPESAFE_JUDGMENT_MODEL: 'jev-1.13.0' }),
    ).toMatchObject({ capCalls: 0, model: 'jev-1.13.0' });
  });
  it('reads a blank cap as unset, not as zero', () => {
    // `z.coerce.number(' ')` is 0: without trimming, a trailing space in a .env
    // line would switch judgment off with no configuration error.
    for (const value of [' ', '\t', '  ']) {
      expect(instanceJudgment({ OCMGR_JUDGMENT_CAP_CALLS: value }).capCalls).toBe(20000);
    }
    expect(instanceJudgment({ OCMGR_JUDGMENT_CAP_CALLS: ' 50 ' }).capCalls).toBe(50);
  });
  it('refuses malformed configuration without echoing values', () => {
    for (const value of ['-1', '1.5', 'invalid', '2147483648']) {
      expect(() => instanceJudgment({ OCMGR_JUDGMENT_CAP_CALLS: value })).toThrow(
        'Invalid OCMGR_JUDGMENT_CAP_CALLS.',
      );
    }
    expect(() => instanceJudgment({ TYPESAFE_JUDGMENT_MODEL: 'invalid model' })).toThrow(
      'Invalid TYPESAFE_JUDGMENT_MODEL.',
    );
  });
  it('cannot combine fake answers and a real billing key', () => {
    expect(() =>
      instanceJudgment({ TYPESAFE_API_KEY: 'stub-key', OCMGR_JUDGMENT_FAKE: '1' }),
    ).toThrow('cannot be combined');
  });
});
