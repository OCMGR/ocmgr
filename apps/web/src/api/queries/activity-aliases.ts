import type { QueryClient } from '@tanstack/react-query';
import { sessionGeneration } from '../session-cache.js';

const aliases = new WeakMap<QueryClient, { generation: number; parents: Map<string, string> }>();

function parentsFor(client: QueryClient): Map<string, string> {
  const generation = sessionGeneration(client);
  let entry = aliases.get(client);
  if (entry?.generation !== generation) {
    entry = { generation, parents: new Map() };
    aliases.set(client, entry);
  }
  return entry.parents;
}

/** Successful merges form equivalence groups even when their responses arrive out of order. */
export function canonicalActivityMember(client: QueryClient, memberId: string): string {
  const parents = parentsFor(client);
  const path: string[] = [];
  let root = memberId;
  while (parents.has(root)) {
    path.push(root);
    root = parents.get(root) as string;
  }
  for (const id of path) parents.set(id, root);
  return root;
}

export function recordActivityMerge(
  client: QueryClient,
  memberIds: readonly string[],
  survivor: string,
): void {
  const parents = parentsFor(client);
  const target = canonicalActivityMember(client, survivor);
  for (const id of memberIds) {
    const root = canonicalActivityMember(client, id);
    if (root !== target) parents.set(root, target);
  }
}

/** Splits and other full activity refreshes invalidate the remembered merge groups too. */
export function clearActivityAliases(client: QueryClient): void {
  aliases.delete(client);
}
