import { useQueryClient } from '@tanstack/react-query';
import { useLayoutEffect, useRef, useState } from 'react';
import { sessionGeneration } from './session-cache.js';

/** An explicit download may finish after navigation, while its requesting session is current. */
export function useSessionScope() {
  const client = useQueryClient();
  const generation = sessionGeneration(client);
  return () => generation === sessionGeneration(client);
}

/** A response may update or navigate only the screen and session that requested it. */
export function useScreenScope() {
  const currentSession = useSessionScope();
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return () => mounted.current && currentSession();
}

type Result<T> =
  | { status: 'idle' | 'pending'; data?: undefined; error?: undefined }
  | { status: 'success'; data: T; error?: undefined }
  | { status: 'error'; data?: undefined; error: Error };

/** Holds a credential-bearing result only in the screen that requested it. */
export function useScreenRequest<Input = void, Output = void>(
  request: (input: Input) => Promise<Output>,
  onSuccess?: (data: Output) => void,
) {
  const current = useScreenScope();
  const sequence = useRef(0);
  const [state, setState] = useState<Result<Output>>({ status: 'idle' });
  function reset() {
    sequence.current++;
    setState({ status: 'idle' });
  }
  async function run(input: Input) {
    const id = ++sequence.current;
    setState({ status: 'pending' });
    try {
      const data = await request(input);
      if (current() && sequence.current === id) {
        onSuccess?.(data);
        setState({ status: 'success', data });
      }
    } catch (err) {
      if (current() && sequence.current === id)
        setState({
          status: 'error',
          error: err instanceof Error ? err : new Error('Request failed.'),
        });
    }
  }
  return {
    ...state,
    isPending: state.status === 'pending',
    revision: sequence.current,
    run,
    reset,
  };
}
