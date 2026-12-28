import { type Actor, RequestRefusedError } from '@ocmgr/core';
import { sql } from 'drizzle-orm';
import { z } from 'zod';

export type OperationsAccess = {
  principal: string;
  client: string;
  owner: boolean;
  human: boolean;
  operator: boolean;
  /** Signed in to the live demo's workspace: reads the runs set up with an API key. */
  demo?: boolean;
  /** Restricts outreach history even when a visitor uses an agent. */
  demoVisitor?: boolean;
};
export function operationsAccess(
  actor: Actor,
  admin: boolean,
  web: boolean,
  demo = false,
  demoVisitor = false,
): OperationsAccess {
  if (!actor.id) return forbidden('This action needs an identified reporter or teammate.');
  const principal = `${actor.type}:${actor.id}`;
  const human = web && actor.type === 'user';
  const operator = actor.type === 'operator' && admin;
  return {
    principal,
    client: actor.clientId ?? (actor.type === 'api' ? principal : ''),
    owner: admin && human,
    human,
    operator,
    ...(demoVisitor && !admin ? { demoVisitor } : {}),
    ...(demo && human && !admin ? { demo } : {}),
  };
}
export const operationKey = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
export const pageInput = {
  cursor: z.uuid().optional(),
  limit: z.int().min(1).max(100).default(40),
};
export const idInput = z.strictObject({ id: z.uuid() });
export function unavailable(): never {
  throw new RequestRefusedError('NOT_FOUND', 'Item unavailable.');
}
export function conflict(message: string): never {
  throw new RequestRefusedError('CONFLICT', message);
}
export function forbidden(message = 'This action requires an authorised teammate.'): never {
  throw new RequestRefusedError('FORBIDDEN', message);
}
export function checkOperations() {
  if (process.env.OCMGR_WORKFLOWS === 'off')
    throw new RequestRefusedError('CONFIG', 'Enable OCMGR_WORKFLOWS=on to use workflow reporting.');
}
export function visibility(a: OperationsAccess) {
  return a.owner || a.operator
    ? sql`true`
    : sql`(principal=${a.principal} and (${a.human} or client_id=${a.client}) or principal='workspace')`;
}
