import type { QueryClient } from '@tanstack/react-query';

import { clearReviewDrafts } from '../review/pending-reason.js';

export const SESSION_KEY = ['auth', 'context'] as const;
export const isSessionKey = (key: readonly unknown[]) =>
  key.length === SESSION_KEY.length && key.every((part, i) => part === SESSION_KEY[i]);

const generations = new WeakMap<QueryClient, number>();

/** An optimistic callback may outlive the session whose data it captured. */
export const sessionGeneration = (client: QueryClient): number => generations.get(client) ?? 0;

export function clearSessionData(client: QueryClient) {
  clearReviewDrafts();
  generations.set(client, sessionGeneration(client) + 1);
  // Completed and pending mutations can hold private results, form inputs and
  // pre-mutation review pages. Their callbacks still check the generation.
  client.getMutationCache().clear();
  // Auth routes also return workspace/person data: connector grants, members,
  // and invitations. Only the session context survives to be refetched.
  client.removeQueries({
    predicate: ({ queryKey }) => !isSessionKey(queryKey),
  });
}
