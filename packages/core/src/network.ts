import { z } from 'zod';
import { ReplyKind } from './activity-context.js';

export const NetworkQuery = z.strictObject({
  since: z.iso.datetime().optional(),
  until: z.iso.datetime().optional(),
  connectionIds: z.array(z.uuid()).max(50).optional(),
  kinds: z.array(ReplyKind).min(1).max(3).optional(),
  includeTeam: z.boolean().default(false),
  rankBy: z.enum(['connections', 'bridges']).default('connections'),
  limit: z.number().int().min(1).max(200).default(100),
});
export type NetworkQuery = z.input<typeof NetworkQuery>;
export const NetworkEvidenceQuery = NetworkQuery.extend({
  memberId: z.uuid(),
  peerId: z.uuid().optional(),
  cursor: z.uuid().optional(),
});
export type NetworkEvidenceQuery = z.input<typeof NetworkEvidenceQuery>;

export const NetworkNode = z.object({
  memberId: z.uuid(),
  name: z.string().nullable(),
  connections: z.number().int(),
  incoming: z.number().int(),
  outgoing: z.number().int(),
  reciprocal: z.number().int(),
  betweenness: z.number().nullable(),
});
export const CommunityNetwork = z.object({
  since: z.iso.datetime(),
  until: z.iso.datetime(),
  nodes: z.array(NetworkNode),
  edges: z.array(z.object({ source: z.uuid(), target: z.uuid(), interactions: z.number().int() })),
  sources: z.array(
    z.object({
      connectionId: z.uuid(),
      source: z.string(),
      kinds: z.array(ReplyKind),
      activities: z.number().int(),
      withContext: z.number().int(),
      responses: z.number().int(),
      unresolved: z.number().int(),
      limitation: z.string().nullable(),
      collection: z.object({
        state: z.enum(['not_started', 'in_progress', 'idle', 'failed', 'disabled']),
        lastSuccessAt: z.iso.datetime().nullable(),
        lastRunStatus: z.string().nullable(),
      }),
    }),
  ),
  totalNodes: z.number().int(),
  totalEdges: z.number().int(),
  bridges: z.object({ status: z.enum(['exact', 'unavailable']), reason: z.string().nullable() }),
  coverage: z.object({
    activities: z.number().int(),
    withContext: z.number().int(),
    responses: z.number().int(),
    resolved: z.number().int(),
    unresolved: z.number().int(),
  }),
});
export type CommunityNetwork = z.infer<typeof CommunityNetwork>;
export const NetworkEvidence = z.object({
  events: z.array(
    z.object({
      activityId: z.uuid(),
      source: z.string(),
      authorMemberId: z.uuid(),
      targetMemberId: z.uuid(),
      kind: ReplyKind,
      occurredAt: z.iso.datetime(),
      ref: z
        .url()
        .nullable()
        .describe(
          'Validated provider permalink only; untrusted references are omitted. Activity UUID and source identify every evidence row.',
        ),
    }),
  ),
  nextCursor: z.uuid().optional(),
});
export type NetworkEvidence = z.infer<typeof NetworkEvidence>;

/** Exact normalized undirected Brandes centrality on the full admitted graph. */
export function networkBetweenness(
  edges: readonly { source: string; target: string }[],
): Map<string, number> {
  const adjacency = new Map<string, Set<string>>();
  for (const { source, target } of edges) {
    if (source === target) continue;
    if (!adjacency.has(source)) adjacency.set(source, new Set());
    if (!adjacency.has(target)) adjacency.set(target, new Set());
    adjacency.get(source)?.add(target);
    adjacency.get(target)?.add(source);
  }
  const ids = [...adjacency.keys()];
  const indices = new Map(ids.map((id, index) => [id, index]));
  const neighbours = ids.map((id) =>
    [...(adjacency.get(id) ?? [])].map((next) => indices.get(next) as number),
  );
  const n = ids.length;
  const scores = new Float64Array(n);
  const distance = new Int32Array(n),
    queue = new Int32Array(n);
  const paths = new Float64Array(n),
    dependency = new Float64Array(n);
  // Integer adjacency and reusable arrays avoid allocating maps for every
  // shortest-path walk. The reverse BFS visits every predecessor before its
  // dependency is consumed; no per-source predecessor lists are needed.
  for (let source = 0; source < n; source++) {
    distance.fill(-1);
    paths.fill(0);
    dependency.fill(0);
    distance[source] = 0;
    paths[source] = 1;
    queue[0] = source;
    let tail = 1;
    for (let head = 0; head < tail; head++) {
      const vertex = queue[head] as number;
      const nextDistance = (distance[vertex] as number) + 1;
      for (const next of neighbours[vertex] ?? []) {
        if (distance[next] === -1) {
          distance[next] = nextDistance;
          queue[tail++] = next;
        }
        if (distance[next] === nextDistance)
          paths[next] = (paths[next] as number) + (paths[vertex] as number);
      }
    }
    for (let index = tail - 1; index >= 0; index--) {
      const vertex = queue[index] as number;
      const factor = (1 + (dependency[vertex] as number)) / (paths[vertex] as number);
      for (const parent of neighbours[vertex] ?? [])
        if (distance[parent] === (distance[vertex] as number) - 1)
          dependency[parent] = (dependency[parent] as number) + (paths[parent] as number) * factor;
      if (vertex !== source)
        scores[vertex] = (scores[vertex] as number) + (dependency[vertex] as number);
    }
  }
  return new Map(
    ids.map((id, index) => [id, n > 2 ? (scores[index] as number) / ((n - 1) * (n - 2)) : 0]),
  );
}
