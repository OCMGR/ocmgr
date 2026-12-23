import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import { useSecretRequest } from '../src/api/secret-request.js';
import { clearSessionData } from '../src/api/session-cache.js';

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function setup(after?: Parameters<typeof useSecretRequest>[1]) {
  const client = new QueryClient();
  const answer = deferred<string>();
  const request = vi.fn((_input: string) => answer.promise);
  const hook = renderHook(() => useSecretRequest(request, after), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  return { ...hook, client, answer, request };
}

it('gives the answer after the lists it changed are read again', async () => {
  const refreshed = deferred<void>();
  const { result, answer } = setup({ onSettled: () => refreshed.promise });
  const got = vi.fn();
  act(() => void result.current.mutateAsync('body').then(got));
  await act(async () => answer.resolve('secret'));
  expect(got).not.toHaveBeenCalled();
  expect(result.current.isPending).toBe(true);
  await act(async () => refreshed.resolve());
  expect(got).toHaveBeenCalledWith('secret');
  expect(result.current.isPending).toBe(false);
});

it('sends once when pressed twice before the button turns off', async () => {
  const { result, answer, request } = setup();
  let both: Promise<string[]> | undefined;
  act(() => {
    both = Promise.all([result.current.mutateAsync('body'), result.current.mutateAsync('body')]);
  });
  await act(async () => answer.resolve('secret'));
  await expect(both).resolves.toEqual(['secret', 'secret']);
  expect(request).toHaveBeenCalledOnce();
});

it('keeps a late answer from a screen that closed or a session that changed', async () => {
  const closed = setup();
  let late: Promise<unknown> | undefined;
  act(() => {
    late = closed.result.current.mutateAsync('body').catch((error: Error) => error.message);
  });
  closed.unmount();
  closed.answer.resolve('secret');
  await expect(late).resolves.toMatch(/^You left before this finished/);

  // The session can change while the lists are still being read.
  const refreshed = deferred<void>();
  const switched = setup({ onSuccess: () => refreshed.promise });
  act(() => {
    late = switched.result.current.mutateAsync('body').catch((error: Error) => error.message);
  });
  await act(async () => switched.answer.resolve('secret'));
  clearSessionData(switched.client);
  await act(async () => refreshed.resolve());
  await expect(late).resolves.toMatch(/^You left before this finished/);
  expect(switched.result.current.isPending).toBe(false);
});
