/** Workspace statistics and the member export, for `ocmgr stats` and `ocmgr export`. */
import { schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { z } from 'zod';
import {
  accountLinkSql,
  carrierConnectionSql,
  carrierIdentitySql,
  isCarrierConnection,
  provenanceConnectionSql,
} from './carriers.js';
import { chunk } from './chunk.js';
import { notErasedIdentitySql, notErasureTombstoneSql } from './erasedGuard.js';
import { needsBoundedMemberLookup } from './member-plan-estimate.js';
import { organisationReadySql } from './organisation-erasure.js';
import { excludedOrganisationSql } from './organisation-exclusion-state.js';
import { communityPulse, type Pulse, StatsOptions } from './pulse.js';
import { getWorkspaceSettings, isOutsideCommunitySetSql } from './team-state.js';

const {
  activityEvents,
  auditEvents,
  connections,
  identities,
  links,
  memberProfiles,
  members,
  observations,
  organisations,
  reviewItems,
} = schema;

export interface Stats {
  pulse?: Pulse;
  connections: number;
  /**
   * Rows in the organisations aggregate: non-enrichment corporate email domains and GitHub
   * orgs, freemail excluded. The same number the Organisations screen totals,
   * because a sidebar that disagrees with the screen it links to is worse than
   * no sidebar count at all.
   */
  organisations: number;
  identities: {
    total: number;
    /** Accounts on configured sources, by source kind; provenance rows are not a source. */
    bySource: Record<string, number>;
    /**
     * All carrier rows, including manual activity actors. Together with the
     * accounts under `bySource` these add up to `total`.
     */
    provenance: number;
    /**
     * Linked accounts people hold: `total` without the carrier rows that only
     * hold added facts — provenance rows and manual-activity actors
     * (`carriers.ts`). The Members header counts this.
     */
    accounts: number;
  };
  observations: number;
  activityEvents: number;
  members: {
    active: number;
    tombstone: number;
    multiIdentity: number;
    /** Active members who are not team: what every screen means by "people". */
    community: number;
    /**
     * Community members (active, not team) holding at least one identity of
     * each visible source kind. Kinds held only by carriers are omitted. For
     * visible kinds, counts match the member search `source` filter, including
     * provenance rows.
     */
    bySource: Record<string, number>;
  };
  links: { open: number; byMethod: Record<string, number> };
  review: { open: number; byStatus: Record<string, number> };
}

/**
 * Every activity the feed can list: what an erased member did stays stored, and
 * is not counted. One statement, so an erasure or an import that commits
 * meanwhile is in both numbers or in neither. The erased accounts come first and
 * each looks up its own activity: usually there are few, and often none.
 */
async function countActivity(tx: TenantTx): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(sql`
    with erased as (
      select i.id from ${identities} i where not ${notErasureTombstoneSql(sql`i.member_id`)}
      union
      select t.id::uuid from ${auditEvents} e cross join lateral jsonb_array_elements_text(
        case when jsonb_typeof(e.subjects->'twinIdentityIds') = 'array'
          then e.subjects->'twinIdentityIds' else '[]'::jsonb end) t(id)
      where e.action = 'member.redacted' and t.id is not null
    )
    select ((select count(*) from ${activityEvents}) - coalesce(sum(hidden.n), 0))::int as n
    from erased cross join lateral (
      select count(*) as n from ${activityEvents} a
      where a.workspace_id = ${tx.workspaceId} and a.identity_id = erased.id
    ) hidden`);
  return rows[0]?.n ?? 0;
}

/** The single row of a `count(*)` query, or 0. */
async function count(query: Promise<{ n: number }[]>): Promise<number> {
  const [row] = await query;
  return row?.n ?? 0;
}

export async function stats(
  tx: TenantTx,
  input: z.infer<typeof StatsOptions> = {},
): Promise<Stats> {
  const options = StatsOptions.parse(input);
  const n = sql<number>`count(*)::int`;
  /*
   * Grouped by connection as well as kind, so the provenance rows can be told
   * apart with the same classifier Sources and setup status use: a `generic`
   * source somebody configured and an `api:<client>` provenance row share a
   * source kind and must not share a line. An erased member keeps its accounts
   * (the redactor cannot move them), and nobody holds those.
   */
  const byConnection = await tx
    .select({
      source: identities.sourceKind,
      name: connections.name,
      connector: sql<string | null>`${connections.config}->>'connector'`,
      manual: sql<boolean>`coalesce(${connections.config}->>'manual' = 'true', false)`,
      n,
    })
    .from(identities)
    .innerJoin(connections, eq(connections.id, identities.connectionId))
    .where(notErasureTombstoneSql(sql`${identities.memberId}`))
    .groupBy(
      identities.sourceKind,
      connections.name,
      sql`${connections.config}->>'connector'`,
      sql`coalesce(${connections.config}->>'manual' = 'true', false)`,
    );
  const bySource = new Map<string, number>();
  let provenance = 0;
  for (const row of byConnection) {
    const config = { connector: row.connector, manual: row.manual };
    if (isCarrierConnection({ name: row.name, config })) provenance += row.n;
    else bySource.set(row.source, (bySource.get(row.source) ?? 0) + row.n);
  }
  const byMethod = await tx
    .select({ method: links.method, n })
    .from(links)
    .where(and(isNull(links.removedAt), accountLinkSql(sql`${links}`)))
    .groupBy(links.method);
  // One set of carrier connection IDs for the workspace, read once per
  // statement whatever the number of identities it is compared with.
  const carriers = sql`all(array(select c.id from ${connections} c where ${carrierConnectionSql(sql`c`)}))`;
  const byStatus = await tx
    .select({ status: reviewItems.status, n })
    .from(reviewItems)
    .groupBy(reviewItems.status);
  /*
   * Erased members and holders tombstoned by erasure keep their `active`
   * status: an erasure changes no member row, and the redactor cannot move
   * their accounts. They must still be excluded from both the `active` and
   * `community` counts.
   */
  const memberStatus = await tx
    .select({
      status: members.status,
      n: sql<number>`(count(*) filter (where ${members.status} <> 'active'
        or ${notErasureTombstoneSql(sql`${members.id}`)}))::int`,
    })
    .from(members)
    .groupBy(members.status);
  /*
   * People holding more than one account: the same people `active` counts.
   * An erased member keeps its accounts (the redactor cannot move them), so a
   * count over identities alone would include somebody erased.
   */
  // A tenant estimated near-empty can make the join below scan all members
  // once per identity. Its non-null tenant-local member FK lets us exclude
  // inactive parents as one set instead. Use that shape only
  // after disproving the member estimate: the healthy hash join is cheaper,
  // and the disproved small estimate also keeps the exclusion subplan hashed.
  const [multi] = (await needsBoundedMemberLookup(tx))
    ? (
        await tx.execute<{ n: number }>(sql`
          select count(*)::int as n from (
            select i.member_id from ${identities} i
            where i.member_id not in (select m.id from ${members} m where m.status <> 'active')
              and i.connection_id <> ${carriers}
              and ${notErasureTombstoneSql(sql`i.member_id`)}
            group by i.member_id having count(*) > 1
          ) multi
        `)
      ).rows
    : await tx.select({ n: sql<number>`count(*)::int` }).from(
        tx
          .select({ memberId: identities.memberId })
          .from(identities)
          .innerJoin(members, eq(members.id, identities.memberId))
          .where(
            and(
              eq(members.status, 'active'),
              notErasureTombstoneSql(sql`${members.id}`),
              sql`${identities.connectionId} <> ${carriers}`,
            ),
          )
          .groupBy(identities.memberId)
          .having(sql`count(*) > 1`)
          .as('multi'),
      );

  const sum = (rows: { n: number }[]) => rows.reduce((acc, r) => acc + r.n, 0);

  /*
   * Count organisations as the Organisations screen lists them for the
   * community (ADR 0036), keyed on non-enrichment corporate email domains or GitHub orgs:
   * distinct `company` strings could count two spellings of one employer twice.
   * An active alias is not a company of its own, and a staff-only company is
   * not listed. One that never had members is kept, as the list keeps it.
   * Memberships use the same set predicate as the community count below, so
   * tag and verified-address sets are read once per statement, not membership.
   */
  const settings = await getWorkspaceSettings(tx);
  const [orgs] = (
    await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from ${organisations} o
      where ${organisationReadySql(sql`o.id`)} and not ${excludedOrganisationSql(sql`o.key`)} and not exists (
        select 1 from organisation_aliases a where a.alias_key = o.key and a.removed_at is null
      ) and (o.member_count = 0 or exists (
        select 1 from organisation_members om
        where om.organisation_id = o.id
          and not ${isOutsideCommunitySetSql(settings, sql`om.member_id`)}
      ))
    `)
  ).rows;

  /*
   * "People" means the community without the workspace's own staff. The
   * sidebar and header must count the same population.
   */
  /*
   * People by source, counted the way the member `source` filter selects them
   * (`memberSourceSql`: a linked account of that kind, never a carrier row),
   * over the default Members population. `identities.bySource` counts the
   * accounts instead; the two answer different questions and a picker needs
   * this one.
   *
   * Both numbers come from one statement. The team predicate reads the tag
   * and verified-address sets once, then tests each member against them.
   *
   * Read each member's source kinds with one lookup on its accounts, then
   * count the community and members per kind with one ungrouped aggregate.
   * Materialising community ids and sorting distinct members per source would
   * need memory that grows with the tenant; this uses no sort, hash or
   * tuplestore, keeping aggregate memory constant.
   *
   * Only kinds held by real accounts get a line (`bySource` above): adding a
   * correction or manual activity must not introduce a source, or add anybody
   * to one. Carrier rows remain in the totals. A kind no community member
   * holds is left out.
   *
   * Two constraints prevent quadratic work when tenant statistics are absent:
   * - the account lookup names the composite `(workspace_id, member_id)` key,
   *   so `identities_member_idx` can answer it (ADR 0039). With only `member_id`,
   *   Postgres could choose another workspace-leading index and scan every
   *   account per member;
   * - `isOutsideCommunitySetSql` uses `ANY(array(…))` sets evaluated once,
   *   avoiding an account/observation nested loop over the tenant per account.
   * Neither needs a planner setting or a proof first. Disabling nested loops
   * would not remove the lateral lookup's loop and could make the address
   * check use a spilling hash join.
   */
  const kinds = [...bySource.keys()].sort();
  const [communityRow] = (
    await tx.execute<Record<string, number>>(sql`
      select count(*)::int as community${sql.join(
        kinds.map(
          (kind, index) =>
            sql`, count(*) filter (where ${kind}::source_kind = any(k.kinds))::int as ${sql.raw(`kind_${index}`)}`,
        ),
        sql``,
      )}
      from ${members} m
      cross join lateral (
        select array_agg(i.source_kind) as kinds from ${identities} i
        where i.workspace_id = m.workspace_id and i.member_id = m.id
          and i.connection_id <> ${carriers}
      ) k
      where m.status = 'active' and ${notErasureTombstoneSql(sql`m.id`)} and not ${isOutsideCommunitySetSql(settings)}
    `)
  ).rows;
  const membersBySource = kinds
    .map((source, index) => ({ source, n: communityRow?.[`kind_${index}`] ?? 0 }))
    .filter((row) => row.n > 0);

  return {
    ...(options.pulse === true ? { pulse: await communityPulse(tx, options.source) } : {}),
    connections: await count(
      tx
        .select({ n })
        .from(connections)
        .where(sql`not ${provenanceConnectionSql(sql`${connections}`)}`),
    ),
    organisations: orgs?.n ?? 0,
    identities: {
      total: sum(byConnection),
      bySource: Object.fromEntries(bySource),
      provenance,
      accounts: sum(byConnection) - provenance,
    },
    observations: await count(tx.select({ n }).from(observations)),
    activityEvents: await countActivity(tx),
    members: {
      active: memberStatus.find((r) => r.status === 'active')?.n ?? 0,
      tombstone: memberStatus.find((r) => r.status === 'tombstone')?.n ?? 0,
      multiIdentity: multi?.n ?? 0,
      community: communityRow?.community ?? 0,
      bySource: Object.fromEntries(membersBySource.map((r) => [r.source, r.n])),
    },
    links: {
      open: sum(byMethod),
      byMethod: Object.fromEntries(byMethod.map((r) => [r.method, r.n])),
    },
    review: {
      open: byStatus.find((r) => r.status === 'open')?.n ?? 0,
      byStatus: Object.fromEntries(byStatus.map((r) => [r.status, r.n])),
    },
  };
}

export interface ExportedIdentity {
  id: string;
  source: string;
  connectionId: string;
  externalId: string;
}

export interface ExportedMember {
  memberId: string;
  attrs: Record<string, string | string[]>;
  identities: ExportedIdentity[];
}

export interface ExportMembersOptions {
  /** Only these members (in the same order the export would otherwise use). */
  memberIds?: readonly string[];
}

/** Every active member (or the named ones) with its golden record and linked accounts. */
export async function exportMembers(
  tx: TenantTx,
  options: ExportMembersOptions = {},
): Promise<ExportedMember[]> {
  const wanted = options.memberIds === undefined ? undefined : new Set(options.memberIds);
  if (wanted !== undefined && wanted.size === 0) return [];
  // The `memberIds` filter belongs in the WHERE, not in a `.filter()` after
  // it: asking for three members should not read every member in the
  // workspace first. Chunked because the id list is caller-supplied and the
  // parameter list is not unbounded.
  const memberRows: { id: string }[] = [];
  if (wanted === undefined) {
    memberRows.push(
      ...(await tx
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.status, 'active'), notErasureTombstoneSql(sql`${members.id}`)))
        .orderBy(members.createdAt, members.id)),
    );
  } else {
    // Chunks cannot be ordered against each other by the database, so
    // `created_at` comes back with the row and the merge happens here — the
    // export's order is part of its contract.
    const picked: { id: string; createdAt: Date }[] = [];
    for (const slice of chunk([...wanted])) {
      picked.push(
        ...(await tx
          .select({ id: members.id, createdAt: members.createdAt })
          .from(members)
          .where(
            and(
              eq(members.status, 'active'),
              inArray(members.id, slice),
              notErasureTombstoneSql(sql`${members.id}`),
            ),
          )),
      );
    }
    picked.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1));
    memberRows.push(...picked.map((m) => ({ id: m.id })));
  }
  const out = new Map<string, ExportedMember>();
  for (const m of memberRows) out.set(m.id, { memberId: m.id, attrs: {}, identities: [] });
  for (const slice of chunk(memberRows.map((m) => m.id))) {
    const profiles = await tx
      .select({ memberId: memberProfiles.memberId, attrs: memberProfiles.attrs })
      .from(memberProfiles)
      .where(inArray(memberProfiles.memberId, slice));
    for (const p of profiles) {
      const m = out.get(p.memberId);
      if (m !== undefined) m.attrs = p.attrs;
    }
    const ids = await tx
      .select({
        id: identities.id,
        memberId: identities.memberId,
        source: identities.sourceKind,
        connectionId: identities.connectionId,
        externalId: identities.externalId,
      })
      .from(identities)
      .where(
        and(
          inArray(identities.memberId, slice),
          notErasedIdentitySql(sql`${identities.id}`),
          sql`not ${carrierIdentitySql(sql`${identities}`)}`,
        ),
      )
      .orderBy(identities.sourceKind, identities.externalId);
    for (const i of ids) {
      out.get(i.memberId)?.identities.push({
        id: i.id,
        source: i.source,
        connectionId: i.connectionId,
        externalId: i.externalId,
      });
    }
  }
  return [...out.values()];
}
export { CSV_COLUMNS, csvCell, membersToCsv } from './csv.js';
