import { useLayoutEffect, useRef, useState } from 'react';
import { isConflict } from '../api/edit.js';

// Only freeze our copy of the JSON request, never the caller's form state.
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * Scope identifies the selected items and destination by value. Only a preview
 * can go stale. Once sent, a confirmation always gets its receipt.
 */
export function useReviewThenConfirm<Request, Answer, Result>(
  scope: string,
  preview: (request: Request) => Promise<Answer>,
  send: (request: Request, answer: Answer) => Promise<Result>,
  onFailure: 'review' | 'retry' = 'review',
) {
  const [reviewed, setReviewed] = useState<{ request: Request; answer: Answer; ticket: number }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Error>();
  const generation = useRef(0);
  const confirming = useRef(false);

  function reset() {
    generation.current++;
    setReviewed(undefined);
    setError(undefined);
    if (!confirming.current) setPending(false);
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new scope invalidates the preview.
  useLayoutEffect(() => {
    reset();
    return () => {
      generation.current++;
    };
  }, [scope]);

  async function review(input: Request) {
    if (confirming.current) return;
    reset();
    const ticket = generation.current;
    const request = freeze(structuredClone(input));
    setPending(true);
    try {
      const answer = await preview(request);
      if (ticket === generation.current) setReviewed({ request, answer, ticket });
    } catch (err) {
      if (ticket === generation.current)
        setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      if (ticket === generation.current) setPending(false);
    }
  }

  async function confirm() {
    if (!reviewed || reviewed.ticket !== generation.current || confirming.current) return;
    confirming.current = true;
    setPending(true);
    setError(undefined);
    try {
      const receipt = await send(reviewed.request, reviewed.answer);
      reset();
      return receipt;
    } catch (err) {
      if (onFailure === 'review' || isConflict(err) || reviewed.ticket !== generation.current)
        reset();
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      confirming.current = false;
      setPending(false);
    }
  }

  return { review, reviewed, confirm, pending, error, reset };
}
