import type { Actor } from '@ocmgr/core';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function iso(v: Date | string | null): string {
  return v instanceof Date ? v.toISOString() : new Date(v as string).toISOString();
}

export function actorColumns(actor: Actor | undefined) {
  const a: Actor = actor ?? { type: 'user' };
  return { createdByType: a.type, createdById: a.id ?? null };
}
