import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { confirmAppInstallation } from '../src/index.js';

const request = {
  op: 'slack.connect',
  appId: 'A42',
  teamId: 'T42',
  token: 'xoxb-private',
} as const;

beforeEach(() => {
  vi.stubEnv('OCMGR_CELL_SLUG', 'one');
  vi.stubEnv('OCMGR_OAUTH_RELAY_URL', 'https://login.ocmgr.com');
  vi.stubEnv('OCMGR_POLAR_FORWARD_SECRET', 'a'.repeat(64));
});
afterEach(() => vi.unstubAllEnvs());

it.each([
  [200, 'ok'],
  [299, 'ok'],
  [302, 'failed'],
  [403, 'failed'],
  [409, 'claimed'],
  [502, 'failed'],
] as const)(
  'uses only status %i and releases the unread broker response',
  async (status, result) => {
    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    const broker = vi.fn<typeof fetch>(async () => new Response(body, { status }));
    expect(await confirmAppInstallation(request, broker)).toBe(result);
    expect(cancel).toHaveBeenCalledOnce();
    expect(broker).toHaveBeenCalledOnce();
    const [url, init] = broker.mock.calls[0] ?? [];
    expect(String(url)).toBe('https://login.ocmgr.com/internal/app-broker');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ cell: 'one', request });
  },
);

it('discards a timeout diagnostic containing the token', async () => {
  const broker = vi
    .fn<typeof fetch>()
    .mockRejectedValue(new DOMException(request.token, 'TimeoutError'));
  expect(await confirmAppInstallation(request, broker)).toBe('failed');
});
