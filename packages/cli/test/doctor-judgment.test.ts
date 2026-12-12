import { describe, expect, it, vi } from 'vitest';
import { judgmentCheck } from '../src/doctor/checks.js';
import { checkEnv } from '../src/doctor/env.js';

describe('judgment doctor check', () => {
  it('skips without a key and makes no request', async () => {
    const fetcher = vi.fn();
    expect(await judgmentCheck({}, fetcher)).toMatchObject({
      status: 'skipped',
      detail: 'judgment off: no TYPESAFE_API_KEY',
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('lists models without community data and reports cap zero', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ models: [] }));
    const result = await judgmentCheck(
      { TYPESAFE_API_KEY: 'stub-key', OCMGR_JUDGMENT_CAP_CALLS: '0' },
      fetcher,
    );
    expect(result).toMatchObject({ status: 'ok', detail: expect.stringContaining('cap 0') });
    expect(String(fetcher.mock.calls[0]?.[0])).toContain('/v1/models');
    expect(fetcher.mock.calls[0]?.[1]?.body).toBeUndefined();
  });
  it('fails on a refused key without echoing response or credential', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('stub-key', { status: 401 }));
    const result = await judgmentCheck({ TYPESAFE_API_KEY: 'stub-key' }, fetcher);
    expect(result.status).toBe('failed');
    expect(JSON.stringify(result)).not.toContain('stub-key');
  });
  it('validates model and cap without treating either as a secret', () => {
    expect(
      checkEnv({
        DATABASE_URL: 'postgres://u:p@localhost/db',
        TYPESAFE_JUDGMENT_MODEL: 'invalid model',
        OCMGR_JUDGMENT_CAP_CALLS: '-1',
      }).issues.map((i) => i.key),
    ).toEqual(['TYPESAFE_JUDGMENT_MODEL', 'OCMGR_JUDGMENT_CAP_CALLS']);
  });
});
