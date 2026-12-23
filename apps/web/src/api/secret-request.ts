import { useRef, useState } from 'react';
import { useScreenScope } from './screen-request.js';

/**
 * A request that sends or returns a secret: a token, a client secret, an
 * invitation link. React Query keeps every mutation's input and answer in a
 * cache the whole app can read, and clearing it afterwards is too late. This
 * looks like a mutation to the screen and keeps only whether it is running and
 * why it failed; the caller owns the answer.
 *
 * As with a mutation, the answer comes after `onSuccess` and `onSettled` end,
 * so a list they refresh already holds what was made. It goes only to the
 * screen and session that asked: the promise rejects once either is gone.
 */
export function useSecretRequest<T, R>(
  request: (input: T) => Promise<R>,
  after: { onSuccess?: () => Promise<unknown>; onSettled?: () => Promise<unknown> } = {},
) {
  const current = useScreenScope();
  const running = useRef<Promise<R> | null>(null);
  const [state, setState] = useState<{ isPending: boolean; error: Error | null }>({
    isPending: false,
    error: null,
  });
  async function send(input: T): Promise<R> {
    setState({ isPending: true, error: null });
    try {
      let answer: R;
      try {
        answer = await request(input);
        await after.onSuccess?.();
      } finally {
        await after.onSettled?.();
      }
      if (!current()) throw new Error('You left before this finished. Check whether it was saved.');
      setState({ isPending: false, error: null });
      return answer;
    } catch (failure) {
      setState({ isPending: false, error: failure as Error });
      throw failure;
    } finally {
      running.current = null;
    }
  }
  /** A second press before the button turns off joins the first request. */
  function mutateAsync(input: T): Promise<R> {
    running.current ??= send(input);
    return running.current;
  }
  return { ...state, mutateAsync };
}
