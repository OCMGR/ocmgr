import { membershipRecord, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { memberAliasIds } from './member-resolution.js';

/**
 * A stored member id that an old unmerge handed to somebody else, for the
 * subject rows recorded inside `[since, until)`. `holder` is the member that
 * now holds the account the id named then.
 */
export interface SwappedReference {
  member: string;
  since: string | null;
  until: string;
  holder: string;
}

type Merge = { kind: 'merge'; at: string; moved: string[] | null; linkId: string | null };
type Split = {
  kind: 'split';
  at: string;
  /** Null when the record cannot say which accounts stayed and which left. */
  kept: string[] | null;
  moves: { identity: string; to: string }[];
};
type Other = { kind: 'other'; at: string };
type Change = Merge | Split | Other;

/**
 * Before anchors were recorded, undoing a merge kept the survivor's id on the
 * side with more activity (`ClusterIndex.unlink`, and a cache rebuild's
 * claim), so the id could end up holding only the accounts it had absorbed.
 * A subject recorded against that id before the merge was about the person
 * whose accounts left with the new id, not about the one it holds now.
 *
 * Read from the immutable record only. For a subject recorded at T against X,
 * the first membership change of X after T must be one or more merges X
 * survived, each listing the accounts it `moved`, followed by a split of X
 * that records `kept` and `moves`. The accounts X held at T are those the
 * split saw minus those the merges brought in. When the split kept none of
 * them and sent all of them to one member, X was handed over; the subject
 * follows the account X held at T that the first merge's link names. A
 * legacy record (no `moved`, `kept` or `moves`), a cache rebuild or more than
 * one split at the instant leaves the window out: the record cannot say, and
 * the stored id keeps today's reading.
 *
 * Splits are rare and read whole, as `memberAliasIds` reads them. Merges are
 * read only when a stored id in `scope.members`, or one whose split sent an
 * account now on `scope.holder`, has a split that kept accounts; most pages
 * stop before that query.
 */
export async function swappedReferences(
  tx: TenantTx,
  scope: { members: readonly string[]; holder?: string },
): Promise<SwappedReference[]> {
  const rows = (
    await tx.execute<{ action: string; subjects: unknown; at: string }>(sql`
      select action, subjects,
        to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
      from audit_events
      where action in ('member.split', 'identity.split', 'cache.rebuilt')
      order by created_at, id`)
  ).rows;
  // Only a recorded split that kept accounts can have handed its id over, and
  // only the stored ids in scope, or one that sent an account to the holder.
  const named = new Set(scope.members.map((id) => id.toLowerCase()));
  const sent = new Map<string, Set<string>>();
  for (const row of rows) {
    const s = (row.subjects ?? {}) as { from?: unknown; kept?: unknown; moves?: unknown };
    if (row.action === 'cache.rebuilt' || typeof s.from !== 'string') continue;
    if (!Array.isArray(s.kept) || !s.kept.length || !Array.isArray(s.moves)) continue;
    const from = s.from.toLowerCase();
    const accounts = sent.get(from) ?? new Set<string>();
    for (const move of membershipRecord(row.action, row.subjects).moves)
      accounts.add(move.identity.toLowerCase());
    sent.set(from, accounts);
  }
  const sources = new Set([...sent.keys()].filter((id) => named.has(id)));
  const others = [...sent].filter(([id]) => !sources.has(id));
  if (scope.holder !== undefined && others.length) {
    const accounts = [...new Set(others.flatMap(([, ids]) => [...ids]))];
    const held = new Set(
      (
        await tx.execute<{ id: string }>(sql`
          select id from identities
          where member_id = ${scope.holder}::uuid and id = any(${sql.param(accounts)}::uuid[])`)
      ).rows.map((row) => row.id),
    );
    for (const [id, ids] of others) if ([...ids].some((a) => held.has(a))) sources.add(id);
  }
  if (!sources.size) return [];

  const changes = new Map<string, Change[]>();
  const add = (member: string, change: Change) => {
    const list = changes.get(member) ?? [];
    list.push(change);
    changes.set(member, list);
  };
  // Several split records share one instant when a split removes more than
  // one link; `identity.split` carries their net effect.
  const splits = new Map<string, Map<string, { action: string; subjects: unknown }[]>>();
  for (const row of rows) {
    const record = membershipRecord(row.action, row.subjects);
    if (row.action === 'cache.rebuilt') {
      // A rebuild may move accounts on or off any member it names.
      const touched = record.legacy
        ? sources
        : new Set(
            [...record.died, ...record.moves.flatMap((m) => [m.from, m.to])].map((id) =>
              id.toLowerCase(),
            ),
          );
      for (const member of touched)
        if (sources.has(member)) add(member, { kind: 'other', at: row.at });
      continue;
    }
    const from = (row.subjects as { from?: unknown } | null)?.from;
    if (typeof from !== 'string' || !sources.has(from.toLowerCase())) continue;
    const at = splits.get(from.toLowerCase()) ?? new Map();
    at.set(row.at, [...(at.get(row.at) ?? []), row]);
    splits.set(from.toLowerCase(), at);
  }
  for (const [member, instants] of splits)
    for (const [at, records] of instants) {
      const net = records.filter((r) => r.action === 'identity.split');
      const [record] = net.length ? net : records;
      const s = (record?.subjects ?? {}) as { kept?: unknown; moves?: unknown };
      const usable =
        record && (net.length === 1 || records.length === 1) && Array.isArray(s.kept)
          ? membershipRecord(record.action, record.subjects)
          : undefined;
      add(member, {
        kind: 'split',
        at,
        kept: usable && !usable.legacy ? usable.kept.map((k) => k.identity.toLowerCase()) : null,
        moves: (usable?.moves ?? []).map((m) => ({
          identity: m.identity.toLowerCase(),
          to: m.to.toLowerCase(),
        })),
      });
    }
  const merges = (
    await tx.execute<{ survivor: string; subjects: unknown; at: string }>(sql`
      select subjects->>'survivor' as survivor, subjects,
        to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
      from audit_events
      where action = 'member.merged'
        and lower(subjects->>'survivor') = any(${sql.param([...sources])}::text[])`)
  ).rows;
  for (const row of merges) {
    const s = row.subjects as { moved?: unknown; linkId?: unknown };
    add(row.survivor.toLowerCase(), {
      kind: 'merge',
      at: row.at,
      moved: Array.isArray(s.moved)
        ? s.moved.filter((id): id is string => typeof id === 'string').map((id) => id.toLowerCase())
        : null,
      linkId: typeof s.linkId === 'string' ? s.linkId : null,
    });
  }

  // Each candidate window, and the link naming the account X held at its start.
  const candidates: {
    member: string;
    since: string | null;
    until: string;
    linkId: string;
    moved: string[];
    held: string[];
  }[] = [];
  for (const [member, list] of changes) {
    // Fixed-width UTC microseconds sort as text.
    list.sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : order(x) - order(y)));
    list.forEach((change, index) => {
      if (change.kind !== 'merge' || change.moved === null || change.linkId === null) return;
      const brought = new Set<string>();
      let next = index;
      for (; next < list.length; next++) {
        const later = list[next] as Change;
        if (later.kind !== 'merge') break;
        if (later.moved === null) return;
        for (const id of later.moved) brought.add(id);
      }
      const split = list[next];
      if (split?.kind !== 'split' || split.kept === null) return;
      // Kept nothing the id held before this merge.
      if (!split.kept.every((id) => brought.has(id))) return;
      const left = split.moves.filter((m) => !brought.has(m.identity));
      const targets = new Set(left.map((m) => m.to));
      if (targets.size !== 1) return;
      const previous = list[index - 1];
      candidates.push({
        member,
        since: previous?.at ?? null,
        until: change.at,
        linkId: change.linkId,
        moved: change.moved,
        held: left.map((m) => m.identity),
      });
    });
  }
  if (!candidates.length) return [];
  const endpoints = (
    await tx.execute<{ id: string; a: string; b: string; a_member: string; b_member: string }>(sql`
      select l.id, l.a_identity_id as a, l.b_identity_id as b,
        ia.member_id as a_member, ib.member_id as b_member
      from links l
      join identities ia on ia.id = l.a_identity_id
      join identities ib on ib.id = l.b_identity_id
      where l.id = any(${sql.param(candidates.map((c) => c.linkId))}::uuid[])`)
  ).rows;
  const byLink = new Map(endpoints.map((row) => [row.id, row]));
  return candidates.flatMap((c) => {
    const link = byLink.get(c.linkId);
    if (!link) return [];
    // The endpoint the merge did not move was the survivor's own account.
    const own = [
      { id: link.a.toLowerCase(), member: link.a_member },
      { id: link.b.toLowerCase(), member: link.b_member },
    ].filter((end) => !c.moved.includes(end.id));
    const account = own.length === 1 ? own[0] : undefined;
    if (!account || !c.held.includes(account.id)) return [];
    return [{ member: c.member, since: c.since, until: c.until, holder: account.member }];
  });
}

/** Merges first at one instant: the window ends where the merge began. */
const order = (change: Change) => (change.kind === 'merge' ? 0 : 1);

/** The member a window gives the subject row, or null when none covers it. */
function swapHolder(swaps: readonly SwappedReference[], subject: SQL): SQL {
  return sql`(select w.holder
    from jsonb_to_recordset(${JSON.stringify(swaps)}::jsonb)
      as w(member uuid, since timestamptz, until timestamptz, holder uuid)
    where w.member = ${subject}.member_id and ${subject}.created_at < w.until
      and (w.since is null or ${subject}.created_at >= w.since) limit 1)`;
}

/**
 * Subject rows that belong to `member` today: stored under an id that
 * resolves to it (`memberAliasIds`), unless a window hands that row to
 * somebody else, plus rows a window hands to it. `subject` names the
 * `community_action_subjects` row in the caller's query.
 */
export async function subjectHeldBy(tx: TenantTx, member: string, subject: SQL): Promise<SQL> {
  const aliases = await memberAliasIds(tx, member);
  const swaps = await swappedReferences(tx, { members: aliases, holder: member });
  const relevant = swaps.filter((w) => w.holder === member || aliases.includes(w.member));
  if (!relevant.length) return sql`${subject}.member_id = any(${sql.param(aliases)}::uuid[])`;
  const stored = [...new Set([...aliases, ...relevant.map((w) => w.member)])];
  return sql`(${subject}.member_id = any(${sql.param(stored)}::uuid[]) and coalesce(
    ${swapHolder(relevant, subject)} = ${member}::uuid,
    ${subject}.member_id = any(${sql.param(aliases)}::uuid[])))`;
}

/** The holder each window gives these actions' subjects, keyed `action:stored`. */
export async function swappedSubjects(
  tx: TenantTx,
  actionIds: readonly string[],
  swaps: readonly SwappedReference[],
): Promise<Map<string, string>> {
  if (!actionIds.length || !swaps.length) return new Map();
  const subject = sql`community_action_subjects`;
  const rows = (
    await tx.execute<{ action_id: string; member_id: string; holder: string | null }>(sql`
      select action_id, member_id, ${swapHolder(swaps, subject)} as holder
      from community_action_subjects
      where action_id = any(${sql.param([...actionIds])}::uuid[])
        and member_id = any(${sql.param([...new Set(swaps.map((w) => w.member))])}::uuid[])`)
  ).rows;
  return new Map(
    rows.flatMap((r) => (r.holder ? [[`${r.action_id}:${r.member_id}`, r.holder] as const] : [])),
  );
}
