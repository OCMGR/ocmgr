import { createHash } from 'node:crypto';
import { ActivityContext, connectionIdNamespace, connectionInstance } from '@ocmgr/core';
import { schema, type TenantTx, unnestRows } from '@ocmgr/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import { erasedSourceIdentities, scopeConnectionIds } from './erasedGuard.js';

/** Same content scope as threads: Slack requires a known team, not just a kind. */
export function contentScopeKey(connection: {
  id: string;
  kind: string;
  config: Record<string, unknown>;
}): string {
  const namespace = connectionIdNamespace(connection);
  const instance = connectionInstance(connection);
  const team = connection.config.teamId;
  if (namespace === 'slack')
    return typeof team === 'string' && team.trim() !== '' ? `slack:${team.trim()}` : connection.id;
  return instance
    ? JSON.stringify([instance.selector, instance.values])
    : (namespace ?? connection.id);
}

export function contextHash(
  workspaceId: string,
  scope: string,
  kind: 'scope' | 'content' | 'identity',
  key: string,
): string {
  return createHash('sha256').update(`1:${workspaceId}:${scope}:${kind}:${key}`).digest('hex');
}

export async function contextScopes(tx: TenantTx): Promise<Map<string, string>> {
  const rows = await tx
    .select({
      id: schema.connections.id,
      kind: schema.connections.kind,
      config: schema.connections.config,
    })
    .from(schema.connections);
  return new Map(
    rows.map((row) => [row.id, contextHash(tx.workspaceId, '', 'scope', contentScopeKey(row))]),
  );
}

/** Only pass rows returned by the activity INSERT. Replays never repair old data. */
export async function recordActivityContexts(
  tx: TenantTx,
  connectionId: string,
  rows: { id: string; context: ActivityContext }[],
): Promise<void> {
  if (!rows.length) return;
  const scope = (await contextScopes(tx)).get(connectionId);
  if (!scope) throw new Error('Missing context connection');
  const contexts = rows.map((row) => ({ id: row.id, context: ActivityContext.parse(row.context) }));
  const hash = (kind: 'content' | 'identity', key: string) =>
    contextHash(tx.workspaceId, scope, kind, key);
  const targets = [
    ...new Set(
      contexts.flatMap((row) =>
        row.context.response?.targetContentKey
          ? [hash('content', row.context.response.targetContentKey)]
          : [],
      ),
    ),
  ];
  const erasedContent = new Set<string>();
  for (const slice of chunk(targets)) {
    const found = await tx
      .select({ contentHash: schema.activityContexts.contentHash })
      .from(schema.activityContexts)
      .where(
        and(
          eq(schema.activityContexts.scopeHash, scope),
          inArray(schema.activityContexts.contentHash, slice),
          sql`author_redacted_at is not null`,
        ),
      );
    for (const row of found) erasedContent.add(row.contentHash);
  }
  const targetIds = [
    ...new Set(
      contexts.flatMap((row) =>
        row.context.response?.targetIdentityExternalId
          ? [row.context.response.targetIdentityExternalId]
          : [],
      ),
    ),
  ];
  // Account erasure follows the account namespace, which can be wider than
  // content scope (notably an unpinned Slack API/export connection).
  const erasedIdentities = new Set(
    (await erasedSourceIdentities(tx, connectionId, targetIds)).keys(),
  );
  for (const slice of chunk(contexts)) {
    const values = slice.map(({ id, context }) => {
      const response = context.response;
      const content = response?.targetContentKey
        ? hash('content', response.targetContentKey)
        : null;
      const erased =
        (content !== null && erasedContent.has(content)) ||
        (response?.targetIdentityExternalId !== undefined &&
          erasedIdentities.has(response.targetIdentityExternalId));
      return {
        activityEventId: id,
        scopeHash: scope,
        contentHash: hash('content', context.contentKey),
        kind: response?.kind ?? null,
        targetContentHash: erased ? null : content,
        targetIdentityHash:
          !erased && response?.targetIdentityExternalId
            ? hash('identity', response.targetIdentityExternalId)
            : null,
        targetRedactedAt: erased ? new Date() : null,
      };
    });
    await tx.execute(sql`insert into activity_contexts
      (activity_event_id, scope_hash, content_hash, kind, target_content_hash,
        target_identity_hash, target_redacted_at)
      select activity_event_id, scope_hash, content_hash, kind, target_content_hash,
        target_identity_hash, target_redacted_at
      from ${unnestRows(values, [
        ['activity_event_id', 'uuid', (row) => row.activityEventId],
        ['scope_hash', 'text', (row) => row.scopeHash],
        ['content_hash', 'text', (row) => row.contentHash],
        ['kind', 'text', (row) => row.kind],
        ['target_content_hash', 'text', (row) => row.targetContentHash],
        ['target_identity_hash', 'text', (row) => row.targetIdentityHash],
        ['target_redacted_at', 'timestamptz', (row) => row.targetRedactedAt?.toISOString() ?? null],
      ])}`);
  }
}

/** Retain content tombstones while removing both incoming and authored targets. */
export async function eraseActivityContexts(
  tx: TenantTx,
  identityIds: string[],
  now: Date,
): Promise<void> {
  const scopes = await contextScopes(tx);
  const accountScopes = new Map<string, string[]>();
  for (const ids of chunk(identityIds)) {
    const identities = await tx
      .select({
        connectionId: schema.identities.connectionId,
        externalId: schema.identities.externalId,
      })
      .from(schema.identities)
      .where(inArray(schema.identities.id, ids));
    const rawTargets: { connectionId: string; externalId: string }[] = [];
    for (const identity of identities) {
      let connections = accountScopes.get(identity.connectionId);
      if (!connections) {
        connections = await scopeConnectionIds(tx, identity.connectionId);
        accountScopes.set(identity.connectionId, connections);
      }
      for (const connectionId of connections)
        rawTargets.push({ connectionId, externalId: identity.externalId });
    }
    const targets = rawTargets.flatMap((target) => {
      const scope = scopes.get(target.connectionId);
      return scope
        ? [{ scope, hash: contextHash(tx.workspaceId, scope, 'identity', target.externalId) }]
        : [];
    });
    await tx.execute(sql`update activity_events a set payload = a.payload - 'targetIdentityExternalId' - 'parentIdentityExternalId' - 'parentAuthorExternalId'
      where exists (select 1 from jsonb_to_recordset(${JSON.stringify(rawTargets)}::jsonb) t("connectionId" uuid, "externalId" text)
        where a.connection_id = t."connectionId" and t."externalId" in
          (a.payload->>'targetIdentityExternalId', a.payload->>'parentIdentityExternalId', a.payload->>'parentAuthorExternalId'))`);
    await tx.execute(sql`update activity_contexts c set target_content_hash = null, target_identity_hash = null,
      target_redacted_at = coalesce(c.target_redacted_at, ${now}::timestamptz)
      where c.kind is not null and c.target_redacted_at is null and (
        exists (select 1 from activity_contexts parent join activity_events a on a.id = parent.activity_event_id
          where a.identity_id = any(${sql.param(ids)}::uuid[]) and parent.scope_hash = c.scope_hash and parent.content_hash = c.target_content_hash)
        or exists (select 1 from jsonb_to_recordset(${JSON.stringify(targets)}::jsonb) target(scope text, hash text)
          where target.scope = c.scope_hash and target.hash = c.target_identity_hash)
      )`);
    await tx.execute(sql`update activity_contexts c set target_content_hash = null, target_identity_hash = null,
      author_redacted_at = coalesce(c.author_redacted_at, ${now}::timestamptz),
      target_redacted_at = case when c.kind is not null then coalesce(c.target_redacted_at, ${now}::timestamptz) else null end
      where c.author_redacted_at is null and exists (select 1 from activity_events a where a.id = c.activity_event_id and a.identity_id = any(${sql.param(ids)}::uuid[]))`);
  }
}
