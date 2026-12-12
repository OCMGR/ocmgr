import { afterEach, expect, it, vi } from 'vitest';
import {
  assertPublicDestination,
  configureEgress,
  egressFetch,
  isPublicIp,
  policyFetch,
} from '../src/index.js';

afterEach(() => configureEgress('allow'));

it('overrides SDK redirect defaults and explicit follow requests on credential-bearing calls under allow', async () => {
  const native = vi.fn<typeof fetch>().mockResolvedValue(new Response());
  const request = egressFetch('allow', native, { redirect: 'error' });
  await request('https://service.example');
  await request(new Request('https://service.example', { redirect: 'follow' }), {
    redirect: 'follow',
  });
  for (const [, init] of native.mock.calls) expect(init?.redirect).toBe('error');
});

it('reads the runtime policy after a connector has captured its default transport', async () => {
  const transport = policyFetch;
  configureEgress('deny');
  await expect(transport('http://127.0.0.1/private')).rejects.toThrow('denied');
  await expect(transport('http://169.254.169.254/latest/meta-data/')).rejects.toThrow('denied');
});

it('never fetches a private address under deny', async () => {
  const native = vi.fn();
  await expect(egressFetch('deny', native)('http://127.0.0.1')).rejects.toThrow('denied');
  expect(native).not.toHaveBeenCalled();
});
it('rejects mixed DNS answers', async () => {
  await expect(
    assertPublicDestination('https://example.com', 'deny', async () => ['1.1.1.1', '10.0.0.1']),
  ).rejects.toThrow('denied');
});
it('pins a public destination and disables redirects', async () => {
  const native = vi.fn<typeof fetch>(async () => new Response('ok'));
  await egressFetch('deny', native)('https://1.1.1.1');
  expect(native.mock.calls[0]?.[1]).toMatchObject({
    redirect: 'error',
    dispatcher: expect.anything(),
  });
});

it('classifies the remaining reserved IPv6 ranges as private and leaves public ones public', () => {
  for (const address of [
    '::ffff:0:7f00:1', // SIIT-translated 127.0.0.1
    '::ffff:0:808:808', // SIIT-translated, whatever it embeds
    '[::ffff:0:a00:1]',
    '2001:2::1',
    '2001:2:0:ffff::1',
    '2001:10::1',
    '2001:1f:ffff::1',
    '2001:20::1',
    '2001:2f:ffff::1',
    '3fff::1',
    '3fff:fff:ffff::1',
    '5f00::1',
    '5f00:ffff::1',
  ]) {
    expect(isPublicIp(address), address).toBe(false);
  }
  for (const address of [
    '8.8.8.8',
    '::ffff:8.8.8.8',
    '::ffff:808:808',
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
    '2001:30::1',
    '3fff:1000::1',
    '5f01::1',
  ]) {
    expect(isPublicIp(address), address).toBe(true);
  }
});
