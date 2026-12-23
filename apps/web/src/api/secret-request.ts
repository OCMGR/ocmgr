import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { sessionGeneration } from './session-cache.js';

/**
 * A request that sends or returns a secret: a token, a client secret, an
 * invitation link. React Query keeps every mutation's input and answer in a
 * cache the whole app can read, and clearing it afterwards is too late. This
 * looks like a mutation to the screen and keeps only whether it is running and
 * why it failed; the caller owns the answer.
 */
export function useSecretRequest<T, R>(
  request: (input: T) => Promise<R>,
  after: { onSuccess?: () => Promise<unknown>; onSettled?: () => Promise<unknown> } = {},
) {
  const client = useQueryClient();
  const [state, setState] = useState<{ isPending: boolean; error: Error | null }>({
    isPending: false,
    error: null,
  });
  async function mutateAsync(input: T): Promise<R> {
    const generation = sessionGeneration(client);
    setState({ isPending: true, error: null });
    try {
      const answer = await request(input);
      if (generation !== sessionGeneration(client))
        throw new Error('You changed workspace before this finished. Try again.');
      await after.onSuccess?.();
      setState({ isPending: false, error: null });
      return answer;
    } catch (failure) {
      setState({ isPending: false, error: failure as Error });
      throw failure;
    } finally {
      void after.onSettled?.();
    }
  }
  return { ...state, mutateAsync };
}
