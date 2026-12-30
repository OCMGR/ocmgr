/**
 * Thread facts: what a source reports about a conversation as a whole — a
 * title, a link, whether an answer was chosen —
 * kept beside the insert-only activity rows rather than written into them.
 *
 * Tightknit titles and answers Slack-authored posts
 * that Slack itself never titles, and an activity row cannot be updated or
 * annotated by another reader (ADR 0040). A fact is upserted, so an edited
 * title or a chosen answer lands on the next read. Erasure nulls its title and
 * URL when the root author is erased, under the same guard that drops a
 * tombstoned account's activity, so a re-read of the feed cannot restore them.
 */
import { compareStrings, type ThreadFact, ThreadFact as ThreadFactSchema } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import { chunk } from './chunk.js';
import { subjectHolders } from './community-action-holders.js';
import {
  erasedGuard,
  erasedSourceIdentities,
  idScopeWhere,
  notErasedActivitySetSql,
} from './erasedGuard.js';
import { messageReceiptKey } from './message-receipt.js';
import { trimmedTextSql } from './trim-sql.js';

export interface ThreadFactsResult {
  /** Facts inserted or changed. */
  written: number;
  /** Facts dropped because their root author is erased. */
  erasedDropped: number;
}

/**
 * Upsert a page's facts in its transaction. A root author this connection
 * does not hold is recorded as unknown (`root_identity_id` null), never
 * created; one whose account or member is erased drops the fact entirely.
 */
export async function writeThreadFacts(
  tx: TenantTx,
  connectionId: string,
  raw: readonly ThreadFact[],
): Promise<ThreadFactsResult> {
  const result: ThreadFactsResult = { written: 0, erasedDropped: 0 };
  if (raw.length === 0) return result;
  // The last fact for a thread on a page wins, as a later read would.
  const facts = new Map<string, ThreadFact>();
  for (const fact of raw) facts.set(fact.threadRef, ThreadFactSchema.parse(fact));
  const roots = [
    ...new Set([...facts.values()].flatMap((f) => (f.rootExternalId ? [f.rootExternalId] : []))),
  ];
  const known = roots.length
    ? await tx
        .select({
          id: schema.identities.id,
          externalId: schema.identities.externalId,
          memberId: schema.identities.memberId,
        })
        .from(schema.identities)
        .where(
          and(
            eq(schema.identities.connectionId, connectionId),
            inArray(schema.identities.externalId, roots),
          ),
        )
    : [];
  const byExternal = new Map(known.map((k) => [k.externalId, k]));
  const erasedMembers = await erasedGuard(
    tx,
    known.map((k) => k.memberId),
    'drop',
  );
  const tombstoned = roots.length
    ? await erasedSourceIdentities(tx, connectionId, roots)
    : new Map<string, unknown>();
  const pending: (typeof schema.threadFacts.$inferInsert)[] = [];
  for (const fact of facts.values()) {
    const root = fact.rootExternalId ? byExternal.get(fact.rootExternalId) : undefined;
    if (
      fact.rootExternalId &&
      (tombstoned.has(fact.rootExternalId) || (root && erasedMembers.has(root.memberId)))
    ) {
      result.erasedDropped += 1;
      continue;
    }
    pending.push({
      connectionId,
      threadRef: fact.threadRef,
      title: fact.title,
      url: fact.url,
      answeredAt: fact.answeredAt ? new Date(fact.answeredAt) : null,
      answerCount: fact.answerCount,
      origin: fact.origin,
      postedAt: new Date(fact.postedAt),
      rootIdentityId: root?.id ?? null,
      // Kept even when the account is unknown here, so an erasure of the
      // account that arrives later can still find the fact.
      rootExternalId: fact.rootExternalId,
      source: fact.source,
    });
  }
  // Deduplicate before slicing: ON CONFLICT cannot affect one thread twice
  // in a statement. One bounded upsert per page slice keeps replays cheap too.
  const t = schema.threadFacts;
  pending.sort((a, b) => compareStrings(a.threadRef, b.threadRef));
  for (const slice of chunk(pending)) {
    const rows = await tx
      .insert(t)
      .values(slice)
      .onConflictDoUpdate({
        target: [t.workspaceId, t.connectionId, t.threadRef],
        set: {
          title: sql`excluded.title`,
          url: sql`excluded.url`,
          // The first time an answer was seen stays its time while it stays
          // answered; an answer taken back clears it.
          answeredAt: sql`case when excluded.answered_at is null then null
            else coalesce(${t.answeredAt}, excluded.answered_at) end`,
          answerCount: sql`excluded.answer_count`,
          origin: sql`excluded.origin`,
          postedAt: sql`excluded.posted_at`,
          rootIdentityId: sql`coalesce(excluded.root_identity_id, ${t.rootIdentityId})`,
          rootExternalId: sql`coalesce(excluded.root_external_id, ${t.rootExternalId})`,
          updatedAt: sql`clock_timestamp()`,
        },
        // An erased fact is final; an unchanged one is not rewritten.
        setWhere: sql`${t.redactedAt} is null and (
          ${t.title} is distinct from excluded.title
          or ${t.url} is distinct from excluded.url
          or (${t.answeredAt} is null) is distinct from (excluded.answered_at is null)
          or ${t.answerCount} is distinct from excluded.answer_count
          or ${t.origin} is distinct from excluded.origin
          or ${t.postedAt} is distinct from excluded.posted_at
          or (excluded.root_identity_id is not null and ${t.rootIdentityId} is distinct from excluded.root_identity_id)
          or (excluded.root_external_id is not null and ${t.rootExternalId} is distinct from excluded.root_external_id))`,
      })
      .returning({ id: t.id });
    result.written += rows.length;
    if (process.env.OCMGR_WORKFLOWS === 'off') continue;
    // Match only an already-confirmed Slack post in this connection. Replaying
    // an unchanged page can repair a race with the card's receipt.
    const refs = slice.flatMap((fact) => {
      if (fact.origin !== 'slack' || fact.source !== 'tightknit') return [];
      const match = /^slack:([A-Z0-9]+):(\d+\.\d+)$/.exec(fact.threadRef);
      return match?.[1] && match[2]
        ? [{ thread: fact.threadRef, receipt: messageReceiptKey(connectionId, match[1], match[2]) }]
        : [];
    });
    if (!refs.length) continue;
    const mirrored = (
      await tx.execute<{ action: string; receipt: string; stored: string | null }>(sql`
      select e.action_id as action,e.evidence_key as receipt,
        case when count(*)=1 then min(s.member_id::text) end as stored
      from jsonb_to_recordset(${JSON.stringify(refs)}::jsonb) as ref(thread text,receipt text)
      join thread_facts f on f.workspace_id=${tx.workspaceId}::uuid and f.connection_id=${connectionId}
        and f.thread_ref=ref.thread and f.redacted_at is null and f.source='tightknit' and f.origin='slack'
      join community_action_evidence e on e.workspace_id=f.workspace_id and e.source='slack_receipt' and e.evidence_key=ref.receipt
      join community_action_subjects s on s.action_id=e.action_id
      where not exists(select 1 from community_action_evidence m where m.workspace_id=e.workspace_id
        and m.action_id=e.action_id and m.source='tightknit_mirror' and m.evidence_key=e.evidence_key)
      group by e.action_id,e.evidence_key having count(s.member_id)>0`)
    ).rows;
    if (!mirrored.length) continue;
    // Keep one mirror per receipt, but never pick a person by UUID order.
    const holders = await subjectHolders(
      tx,
      mirrored.flatMap((r) => (r.stored ? [{ action: r.action, stored: r.stored }] : [])),
    );
    const mirrors = mirrored.map((r) => ({
      action: r.action,
      receipt: r.receipt,
      holder: r.stored ? (holders.get(`${r.action}:${r.stored}`) ?? null) : null,
    }));
    await tx.execute(sql`
      insert into community_action_evidence(action_id,principal,client_id,source,evidence_key,state,member_id)
      select m.action,'system','','tightknit_mirror',m.receipt,'succeeded',m.holder
      from jsonb_to_recordset(${JSON.stringify(mirrors)}::jsonb) as m(action uuid,receipt text,holder uuid)
      on conflict do nothing`);
  }
  return result;
}

// Discord's title lives on thread metadata. The starter message may sort
// first, even for identical timestamps. Only borrow from the same opening.
export function discordThreadTitleSql(connection: SQL, thread: SQL, asOf?: SQL) {
  return sql`case when ${thread} like 'discord:thread:%' then (
    select nullif(${trimmedTextSql(sql`meta.payload->>'title'`)}, '')
    from activity_events meta join identities owner_account on owner_account.id=meta.identity_id
    where meta.connection_id=${connection} and meta.thread_ref=${thread}
      and meta.type='thread_created' and owner_account.source_kind='discord'
      and meta.external_id='thread:' || substr(${thread},16)
      ${asOf ? sql`and meta.created_at <= ${asOf}::timestamptz` : sql``}
      and ${notErasedActivitySetSql(sql`owner_account.member_id`, sql`meta.identity_id`)}
    limit 1
  ) end`;
}

/** A thread fact is shared by the root and replies on the same connection. */
export function threadFactTitleSql(alias: string, _bounded = false): SQL {
  const a = sql.raw(alias);
  return sql`(select nullif(${trimmedTextSql(sql`tf.title`)}, '') from thread_facts tf
    where tf.workspace_id = ${a}.workspace_id and tf.connection_id = ${a}.connection_id
      and tf.thread_ref = ${a}.thread_ref and tf.redacted_at is null)`;
}

/** Own title, then the thread root's title, then its source-reported fact. */
export function titleWithFactSql(alias: string, bounded = false): SQL {
  const a = sql.raw(alias);
  return sql`coalesce(
    case when jsonb_typeof(${a}.payload->'title') = 'string' and ${trimmedTextSql(sql`${a}.payload->>'title'`)} <> ''
      then ${a}.payload->'title' end,
    (select case when jsonb_typeof(root.payload->'title') = 'string' and ${trimmedTextSql(sql`root.payload->>'title'`)} <> ''
        and ${notErasedActivitySetSql(sql`root_identity.member_id`, sql`root.identity_id`)} then root.payload->'title' end
      from activity_events root join identities root_identity on root_identity.workspace_id = root.workspace_id and root_identity.id = root.identity_id
      where ${a}.thread_ref is not null and root.workspace_id = ${a}.workspace_id
        and root.connection_id = ${a}.connection_id and root.thread_ref = ${a}.thread_ref
        and (${a}.thread_ref not like 'slack:%' or root.external_id = 'msg:' || substr(${a}.thread_ref, 7))
      order by root.occurred_at, root.id limit 1),
    to_jsonb(${discordThreadTitleSql(sql`${a}.connection_id`, sql`${a}.thread_ref`)}),
    to_jsonb(${threadFactTitleSql(alias, bounded)}))`;
}

/**
 * Erasure's half (ADR 0016): null the title and URL of every fact whose root
 * author is one of `identityIds`, in the redactor's transaction, beside the
 * activity payloads it nulls. Returns how many facts it erased.
 *
 * A fact read before its root author's account existed on its connection has
 * no `root_identity_id`, so it is also found by the root's
 * external id: any of these accounts whose id scope covers the fact's
 * connection (`idScopeWhere`, the tombstone's own scope) and whose external id
 * the fact names. Legacy facts without either id acquire the external id on
 * a later connector read.
 */
export async function redactThreadFacts(
  tx: TenantTx,
  identityIds: readonly string[],
  now: Date,
): Promise<number> {
  if (identityIds.length === 0) return 0;
  const t = schema.threadFacts;
  const rows = await tx
    .update(t)
    .set({ title: null, url: null, redactedAt: now })
    .where(and(inArray(t.rootIdentityId, [...identityIds]), isNull(t.redactedAt)))
    .returning({ id: t.id });
  let erased = rows.length;
  const accounts = await tx
    .select({ externalId: schema.identities.externalId })
    .from(schema.identities)
    .where(inArray(schema.identities.id, [...identityIds]));
  const externalIds = [...new Set(accounts.map((a) => a.externalId))];
  for (const ids of chunk(externalIds)) {
    const candidates = await tx
      .selectDistinct({ connectionId: t.connectionId })
      .from(t)
      .where(and(isNull(t.rootIdentityId), isNull(t.redactedAt), inArray(t.rootExternalId, ids)));
    for (const { connectionId } of candidates) {
      // Which of these accounts name the same account as a root on this
      // connection: the tombstone's scope, read from the fact's side.
      const named = await tx
        .select({ externalId: schema.identities.externalId })
        .from(schema.identities)
        .where(
          and(
            inArray(schema.identities.id, [...identityIds]),
            inArray(schema.identities.externalId, ids),
            await idScopeWhere(tx, connectionId),
          ),
        );
      if (named.length === 0) continue;
      const updated = await tx
        .update(t)
        .set({ title: null, url: null, redactedAt: now })
        .where(
          and(
            eq(t.connectionId, connectionId),
            isNull(t.rootIdentityId),
            isNull(t.redactedAt),
            inArray(
              t.rootExternalId,
              named.map((n) => n.externalId),
            ),
          ),
        )
        .returning({ id: t.id });
      erased += updated.length;
    }
  }
  return erased;
}
