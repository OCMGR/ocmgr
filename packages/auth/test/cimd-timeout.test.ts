import dns from 'node:dns/promises';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type AuthHarness, authHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('CIMD DNS deadline', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  it('settles unauthenticated metadata discovery when its deadline aborts DNS', async () => {
    const originalLookup = dns.lookup;
    const originalResolver = dns.Resolver;
    const request = vi.spyOn(https, 'request').mockImplementation(() => {
      throw new Error('Unexpected HTTPS request');
    });
    const originalTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    let reached!: () => void;
    const lookupReached = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let release!: (error: Error) => void;
    dns.lookup = vi.fn(async () => {
      reached();
      return new Promise((_resolve, reject) => {
        release = reject;
      });
    }) as unknown as typeof dns.lookup;
    const rejects: Array<(error: Error) => void> = [];
    let cancelled = 0;
    dns.Resolver = class {
      resolve4() {
        return this.wait();
      }
      resolve6() {
        reached();
        return this.wait();
      }
      wait() {
        return new Promise<string[]>((_resolve, reject) => {
          rejects.push(reject);
        });
      }
      cancel() {
        cancelled++;
        for (const reject of rejects)
          reject(Object.assign(new Error('cancelled'), { code: 'ECANCELLED' }));
      }
    } as unknown as typeof dns.Resolver;
    syncBuiltinESMExports();
    const deadlines = new Map<ReturnType<typeof setTimeout>, () => void>();
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      callback: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const handle = originalTimeout(() => callback(...args), ms);
      if (ms === 5000) deadlines.set(handle, callback);
      return handle;
    }) as typeof setTimeout);
    const clearTimer = vi.spyOn(globalThis, 'clearTimeout').mockImplementation((handle) => {
      deadlines.delete(handle as ReturnType<typeof setTimeout>);
      originalClearTimeout(handle);
    });
    const params = new URLSearchParams({
      client_id: 'https://cimd-deadline.example/metadata.json',
      response_type: 'code',
      redirect_uri: 'http://127.0.0.1:8765/callback',
      scope: 'read',
      code_challenge_method: 'S256',
      code_challenge: 'a'.repeat(43),
    });
    let settled = false;
    const pending = h.call(`/auth/oauth2/authorize?${params}`).finally(() => {
      settled = true;
    });
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        lookupReached,
        pending.then(() => {
          throw new Error('request did not reach DNS');
        }),
        new Promise((_, reject) => {
          watchdog = originalTimeout(() => reject(new Error('DNS probe stalled')), 2000);
        }),
      ]);
      // Pool acquisition also uses five-second timers, but has cleared them
      // before reaching DNS. Only an active deadline can abort this lookup.
      const deadline = deadlines.values().next().value;
      expect(deadline).toBeTypeOf('function');
      // Deterministically fire the real plugin deadline callback, without
      // waiting or issuing any external DNS/HTTPS traffic.
      deadline?.();
      await setImmediate();
      await setImmediate();
      expect(settled).toBe(true);
      expect((await pending).status).toBe(400);
      expect(cancelled).toBe(1);
      expect(request).not.toHaveBeenCalled();
    } finally {
      clearTimeout(watchdog);
      release?.(new Error('controlled resolver released'));
      for (const reject of rejects) reject(new Error('controlled resolver released'));
      try {
        await pending;
      } finally {
        dns.lookup = originalLookup;
        dns.Resolver = originalResolver;
        request.mockRestore();
        syncBuiltinESMExports();
        timer.mockRestore();
        clearTimer.mockRestore();
      }
    }
  });
});
