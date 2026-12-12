import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLookup, egressFetch } from '../src/index.js';

const dns = vi.hoisted(() => ({
  start: vi.fn(),
  a: vi.fn(),
  aaaa: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock('node:dns/promises', () => ({
  Resolver: class {
    constructor() {
      dns.start();
    }
    resolve4 = dns.a;
    resolve6 = dns.aaaa;
    cancel = dns.cancel;
  },
}));
afterEach(() => vi.resetAllMocks());

describe('caller cancellation of DNS', () => {
  it.each(['init', 'request'] as const)(
    'deny-mode fetch refuses an aborted %s signal without resolving',
    async (source) => {
      const reason = new Error('deadline');
      const signal = AbortSignal.abort(reason);
      const native = vi.fn<typeof fetch>();
      const request =
        source === 'request'
          ? new Request('https://metadata.example', { signal })
          : 'https://metadata.example';
      await expect(
        egressFetch('deny', native)(request, source === 'init' ? { signal } : undefined),
      ).rejects.toBe(reason);
      expect(dns.start).not.toHaveBeenCalled();
      expect(native).not.toHaveBeenCalled();
    },
  );

  it.each(['init', 'request'] as const)(
    'deny-mode fetch cancels DNS using the %s signal and preserves its reason',
    async (source) => {
      const controller = new AbortController();
      const reason = new Error('deadline');
      const rejects: Array<(error: Error) => void> = [];
      const pending = () => new Promise<string[]>((_resolve, reject) => rejects.push(reject));
      dns.a.mockImplementation(pending);
      let started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      dns.aaaa.mockImplementation(() => {
        started();
        return pending();
      });
      dns.cancel.mockImplementation(() => {
        for (const reject of rejects) reject(new Error('ECANCELLED'));
      });
      const native = vi.fn<typeof fetch>();
      const request =
        source === 'request'
          ? new Request('https://metadata.example', { signal: controller.signal })
          : 'https://metadata.example';
      const result = egressFetch('deny', native)(
        request,
        source === 'init' ? { signal: controller.signal } : undefined,
      );
      await ready;
      controller.abort(reason);
      await expect(result).rejects.toBe(reason);
      expect(dns.cancel).toHaveBeenCalledOnce();
      expect(native).not.toHaveBeenCalled();
    },
  );

  it('does no resolver work for an already aborted signal', async () => {
    const reason = new Error('deadline');
    await expect(createLookup()('metadata.example', AbortSignal.abort(reason))).rejects.toBe(
      reason,
    );
    expect(dns.start).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'cancels pending families and refuses partial answers (A answered: %s)',
    async (answered) => {
      const controller = new AbortController();
      const reason = new Error('deadline');
      const rejects: Array<(error: Error) => void> = [];
      const pending = () =>
        new Promise<string[]>((_resolve, reject) => {
          rejects.push(reject);
        });
      dns.a.mockImplementation(answered ? async () => ['93.184.215.14'] : pending);
      let started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      dns.aaaa.mockImplementation(() => {
        started();
        return pending();
      });
      dns.cancel.mockImplementation(() => {
        for (const reject of rejects) reject(new Error('ECANCELLED'));
      });
      const remove = vi.spyOn(controller.signal, 'removeEventListener');
      const result = createLookup()('metadata.example', controller.signal);
      await ready;
      controller.abort(reason);
      await expect(result).rejects.toBe(reason);
      expect(dns.cancel).toHaveBeenCalledOnce();
      expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    },
  );
});
