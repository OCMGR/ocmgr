import { useMutation, useQuery } from '@tanstack/react-query';
import {
  api,
  type Destinations,
  type EventLog,
  type MemberSentToAgent,
  type OrganisationSentToAgent,
  unwrap,
} from '../client.js';

// ---------------------------------------------------------------------------
// Outbound events (ADR 0017)
// ---------------------------------------------------------------------------

/** The most recent events, so the screen can show that something is happening. */
export function useEvents(limit = 10, summary = false) {
  return useQuery<EventLog, Error>({
    queryKey: ['events', limit, summary],
    staleTime: 10_000,
    refetchInterval: summary ? 30_000 : false,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/events', {
          params: { query: { limit, ...(summary ? { summary: true } : {}) } },
        }),
      ),
  });
}

/**
 * The destinations, read from the delivery service.
 *
 * `retry: false` and a short cache: this leaves the instance, and a failure
 * here is a fact about the profile rather than a blip worth three attempts.
 * `configured: false` in the body is the normal answer on an install that does
 * not run it, and is not an error.
 */
export function useDestinations() {
  return useQuery<Destinations, Error>({
    queryKey: ['destinations'],
    staleTime: 15_000,
    retry: false,
    queryFn: async () => unwrap(await api.GET('/v1/destinations', {})),
  });
}

/**
 * Send one person to a Claude routine, on demand.
 *
 * Synchronous: the run has started (or been refused) by the time this returns,
 * with the session link when Claude gave one. Nothing in the graph changes, so
 * nothing is invalidated.
 */
export function useSendMemberToAgent() {
  return useMutation<
    MemberSentToAgent,
    Error,
    { memberId: string; destinationId: string; activityId?: string; note?: string }
  >({
    mutationFn: async ({ memberId, destinationId, activityId, note }) =>
      unwrap(
        await api.POST('/v1/members/{id}/send-agent', {
          params: { path: { id: memberId } },
          body: {
            destination_id: destinationId,
            ...(activityId === undefined ? {} : { activity_id: activityId }),
            ...(note === undefined || note.trim() === '' ? {} : { note: note.trim() }),
          },
        }),
      ),
  });
}

/**
 * Send one organisation to a Claude routine or to your own `organisation.sent`
 * subscription, on demand. As for a member, nothing is invalidated.
 */
export function useSendOrganisationToAgent() {
  return useMutation<
    OrganisationSentToAgent,
    Error,
    { organisation: string; destinationId: string; note?: string }
  >({
    mutationFn: async ({ organisation, destinationId, note }) =>
      unwrap(
        await api.POST('/v1/organisations/{id}/send-agent', {
          params: { path: { id: organisation } },
          body: {
            destination_id: destinationId,
            ...(note === undefined || note.trim() === '' ? {} : { note: note.trim() }),
          },
        }),
      ),
  });
}

/**
 * The agent subscriptions a subject can be sent to: the caller's own, to
 * `member.sent` (or `organisation.sent`), still live. Shares the Settings
 * list's cache key.
 */
export function useSendableSubscriptions(
  eventName: 'member.sent' | 'organisation.sent' = 'member.sent',
) {
  const query = useQuery({
    queryKey: ['event-subscriptions'],
    staleTime: 15_000,
    retry: false,
    queryFn: async () => unwrap(await api.GET('/v1/events/subscriptions', {})),
  });
  const now = Date.now();
  return {
    ...query,
    sendable: (query.data?.subscriptions ?? []).filter(
      (s) => s.mine && s.active && s.eventName === eventName && Date.parse(s.expiresAt) > now,
    ),
  };
}
