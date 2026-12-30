import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useReviewThenConfirm } from '../src/lib/use-review-then-confirm.js';
import { deferredResponse } from './render.js';

const request = () => ({ ids: ['a', 'b'], sink: 'one' });

function setup() {
  const preview = vi.fn(async (input: ReturnType<typeof request>) => input.ids.length);
  const send = vi.fn(async (_input: ReturnType<typeof request>, _count: number) => 'sent');
  const view = renderHook((scope: string) => useReviewThenConfirm(scope, preview, send), {
    initialProps: 'one',
  });
  return { ...view, preview, send };
}

it('pairs a snapshot with its answer and consumes it once', async () => {
  const { result, rerender, preview, send } = setup();
  const input = request();
  await act(() => result.current.review(input));
  input.ids.pop();
  input.sink = 'two';
  rerender('one');
  expect(result.current.reviewed).toMatchObject({ request: request(), answer: 2 });
  expect(Object.isFrozen(result.current.reviewed?.request.ids)).toBe(true);
  const confirm = result.current.confirm;
  await act(confirm);
  await act(confirm);
  expect(send).toHaveBeenCalledExactlyOnceWith(preview.mock.calls[0]?.[0], 2);
  expect(send.mock.calls[0]?.[0]).toEqual(request());
});

it('invalidates a completed review even if the selection comes back', async () => {
  const { result, rerender, send } = setup();
  await act(() => result.current.review(request()));
  const stale = result.current.confirm;
  rerender('two');
  rerender('one');
  expect(result.current.reviewed).toBeUndefined();
  await act(stale);
  expect(send).not.toHaveBeenCalled();
});

it.each(['answer', 'error'])('ignores a late preview %s after a scope change', async (kind) => {
  const { result, rerender, preview } = setup();
  const held = deferredResponse();
  preview.mockImplementationOnce(async () => {
    await held.promise;
    if (kind === 'error') throw new Error('late');
    return 42;
  });
  let old!: Promise<void>;
  act(() => {
    old = result.current.review(request());
  });
  rerender('two');
  expect(result.current.pending).toBe(false);
  await act(() => result.current.review({ ...request(), sink: 'two' }));
  held.resolve();
  await act(() => old);
  expect(result.current.reviewed?.answer).toBe(2);
  expect(result.current.error).toBeUndefined();
});

it('delivers an in-flight confirmation across a scope change', async () => {
  const { result, rerender, send } = setup();
  const held = deferredResponse();
  send.mockImplementationOnce(async () => {
    await held.promise;
    return 'receipt';
  });
  await act(() => result.current.review(request()));
  let receipt!: Promise<string | undefined>;
  act(() => {
    receipt = result.current.confirm();
  });
  rerender('two');
  expect(result.current.pending).toBe(true);
  held.resolve();
  await act(async () => {
    expect(await receipt).toBe('receipt');
  });
  expect(result.current.reviewed).toBeUndefined();
});

it('requires another review after a failed send', async () => {
  const { result, send } = setup();
  send.mockRejectedValueOnce(new Error('lost'));
  await act(() => result.current.review(request()));
  await act(result.current.confirm);
  expect(result.current.error?.message).toBe('lost');
  await act(result.current.confirm);
  expect(send).toHaveBeenCalledTimes(1);
});

it('can retry the same count after a refused undo', async () => {
  const send = vi.fn().mockRejectedValueOnce(new Error('refused')).mockResolvedValueOnce('done');
  const { result } = renderHook(() =>
    useReviewThenConfirm('system', async (filter: string) => filter, send, 'retry'),
  );
  await act(() => result.current.review('last week'));
  await act(result.current.confirm);
  expect(result.current.reviewed?.request).toBe('last week');
  await act(result.current.confirm);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect(result.current.reviewed).toBeUndefined();
});

it('drops a conflicted retry and keeps the refusal visible', async () => {
  const { ApiError } = await import('../src/api/client.js');
  const error = new ApiError(409, 'CONFLICT', 'Count again.');
  const send = vi.fn().mockRejectedValueOnce(error);
  const { result } = renderHook(() => useReviewThenConfirm('system', async () => 3, send, 'retry'));
  await act(() => result.current.review(request()));
  const confirm = result.current.confirm;
  await act(confirm);
  expect(result.current.error).toBe(error);
  expect(result.current.reviewed).toBeUndefined();
  await act(confirm);
  expect(send).toHaveBeenCalledTimes(1);
});
