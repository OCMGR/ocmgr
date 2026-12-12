import { expect, it, vi } from 'vitest';
import { claimChunkReload, importRouteChunk, isChunkImportError } from '../src/lib/chunk-reload.js';

it('shares one reload budget across chunks and document boots, expiring after 60 seconds', () => {
  const entries = new Map<string, string>();
  const store = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => {
      entries.set(key, value);
    },
  };
  let now = 0;
  const claim = () =>
    claimChunkReload(
      () => store,
      () => now,
    );
  expect(claim()).toBe(true);
  expect(claim()).toBe(false);
  now = 59_999;
  expect(claim()).toBe(false);
  now = 60_000;
  expect(claim()).toBe(true);
  now = 0; // Clock moving backwards must not open a reload loop.
  expect(claim()).toBe(false);
});

it('surfaces the error when storage access, reading or writing is blocked', () => {
  const blocked = () => {
    throw new Error('storage blocked');
  };
  for (const storage of [
    blocked,
    () => ({ getItem: blocked, setItem: vi.fn() }),
    () => ({ getItem: () => null, setItem: blocked }),
  ]) {
    expect(claimChunkReload(storage, () => 1_000)).toBe(false);
  }
});

it.each([
  'Failed to fetch dynamically imported module: /assets/Import-ab123.js',
  'error loading dynamically imported module',
  'Importing a module script failed.',
  'Loading chunk 123 failed.',
])('recognises browser chunk errors: %s', (message) => {
  expect(isChunkImportError(new TypeError(message))).toBe(true);
});

it('preserves ordinary route errors and successful imports', async () => {
  const error = new Error('rendering failed');
  expect(isChunkImportError(error)).toBe(false);
  await expect(importRouteChunk(() => Promise.reject(error))).rejects.toBe(error);
  await expect(importRouteChunk(() => Promise.resolve({ component: 'ok' }))).resolves.toEqual({
    component: 'ok',
  });
});
