import { AsyncLocalStorage } from 'node:async_hooks';
import type { Actor } from '@ocmgr/core';
import { z } from 'zod';

export const EventActor = z.object({
  type: z.enum(['user', 'api', 'system', 'source', 'operator']),
  id: z.string().nullable(),
  clientId: z.string().nullable().default(null),
});
const currentActor = new AsyncLocalStorage<Actor>();
/** Bind the authenticated caller across all transactions in one tool invocation. */
export function withEventActor<T>(actor: Actor, fn: () => T): T {
  return currentActor.run(actor, fn);
}
export function recordingActor(topic: string) {
  const actor = currentActor.getStore();
  if (actor)
    return {
      type: actor.type === 'import' ? ('source' as const) : actor.type,
      id: actor.id ?? null,
      clientId: actor.clientId ?? (actor.type === 'api' && actor.id ? `api:${actor.id}` : null),
    };
  return {
    type: ['activity.created', 'identity.created', 'import.completed'].includes(topic)
      ? ('source' as const)
      : ('system' as const),
    id: null,
    clientId: null,
  };
}
