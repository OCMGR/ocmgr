import { membershipRecord, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { erasedGuard } from './erasedGuard.js';
import { memberAliasIds, resolveMemberIds } from './member-resolution.js';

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

type Merge = {
  kind: 'merge';
  at: string;
  moved: string[] | null;
  endpoints: { id: string; member: string }[];
};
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
 * follows the accounts named by the first merge's links if they agree on
 * one holder. A legacy record, a cache rebuild or an ambiguous split leaves
 * the stored id with today's reading.
 */
export async function swappedReferences(
  tx: TenantTx,
  scope: { members: readonly string[]; holder?: string } | 'subjects',
): Promise<SwappedReference[]> {
  // Only a split that kept accounts can have handed its id over. For a
  // member filter we also need ids that sent an account to today's holder.
  // Guard the array functions themselves since SQL can reorder predicates.
  const holder = scope === 'subjects' ? undefined : scope.holder;
  const sent =
    holder === undefined
      ? sql.empty()
      : sql`or exists (
    select 1 from jsonb_array_elements(case when jsonb_typeof(subjects->'moves') = 'array'
      then subjects->'moves' end) move
    cross join lateral jsonb_array_elements_text(case when jsonb_typeof(move->'identities') = 'array'
      then move->'identities' end) account(id)
    join identities i on i.member_id = ${holder}::uuid
      and i.id = case when pg_input_is_valid(account.id, 'uuid') then account.id::uuid end
  )`;
  const from = sql`case when pg_input_is_valid(subjects->>'from', 'uuid')
    then (subjects->>'from')::uuid end`;
  const named =
    scope === 'subjects'
      ? sql`${from} in (select s.member_id from community_action_subjects s)`
      : sql`(lower(subjects->>'from') = any(${sql.param(scope.members.map((id) => id.toLowerCase()))}::text[]) ${sent})`;
  const found = await tx.execute<{ source: string }>(sql`
    select distinct lower(subjects->>'from') as source from audit_events
    where action in ('member.split','identity.split')
      and pg_input_is_valid(subjects->>'from', 'uuid')
      and case when jsonb_typeof(subjects->'kept') = 'array'
        then jsonb_array_length(subjects->'kept') > 0 else false end
      and jsonb_typeof(subjects->'moves') = 'array'
      and ${named}`);
  const sources = new Set(found.rows.map((row) => row.source));
  if (!sources.size) return [];

  const rows = (
    await tx.execute<{ action: string; subjects: unknown; at: string }>(sql`
      select action, subjects,
        to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
      from audit_events
      where action = 'cache.rebuilt' or (action in ('member.split', 'identity.split')
        and lower(subjects->>'from') = any(${sql.param([...sources])}::text[]))
      order by created_at, id`)
  ).rows;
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
    if (row.action === 'cache.rebuilt') {
      const record = membershipRecord(row.action, row.subjects);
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
    const records = at.get(row.at) ?? [];
    records.push(row);
    at.set(row.at, records);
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
  const merges = await tx.execute<{
    survivor: string;
    moved: unknown;
    at: string;
    a: string | null;
    b: string | null;
    a_member: string | null;
    b_member: string | null;
  }>(sql`
    select lower(e.subjects->>'survivor') as survivor, e.subjects->'moved' as moved,
      to_char(e.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at,
      ia.id as a, ib.id as b, ia.member_id as a_member, ib.member_id as b_member
    from audit_events e
    left join links l on l.id = case when pg_input_is_valid(e.subjects->>'linkId', 'uuid')
      then (e.subjects->>'linkId')::uuid end
    left join identities ia on ia.id = l.a_identity_id
    left join identities ib on ib.id = l.b_identity_id
    where e.action = 'member.merged'
      and lower(e.subjects->>'survivor') = any(${sql.param([...sources])}::text[])
    order by e.created_at, e.id`);
  for (const row of merges.rows) {
    // One matcher pass can join several accounts at the same instant. A
    // later link in the pass can name an account another link just brought in.
    let group = changes.get(row.survivor)?.at(-1);
    if (group?.kind !== 'merge' || group.at !== row.at) {
      group = { kind: 'merge', at: row.at, moved: [], endpoints: [] };
      add(row.survivor, group);
    }
    if (!Array.isArray(row.moved)) group.moved = null;
    else
      for (const id of row.moved) if (typeof id === 'string') group.moved?.push(id.toLowerCase());
    if (row.a && row.a_member) group.endpoints.push({ id: row.a, member: row.a_member });
    if (row.b && row.b_member) group.endpoints.push({ id: row.b, member: row.b_member });
  }

  const swaps: SwappedReference[] = [];
  for (const [member, list] of changes) {
    // Fixed-width UTC microseconds sort as text.
    list.sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : order(x) - order(y)));
    let remaining: ReturnType<typeof splitAccounts> | undefined;
    for (let i = list.length - 1; i >= 0; i--) {
      const change = list[i] as Change;
      if (change.kind !== 'merge' || change.moved === null) {
        remaining = change.kind === 'split' && change.kept ? splitAccounts(change) : undefined;
        continue;
      }
      if (!remaining) continue;
      // Walking backwards removes each merge's accounts once. A handover
      // left none of the original accounts behind and sent them all together.
      for (const id of change.moved) remaining.remove(id);
      if (remaining.kept.size || remaining.targets.size !== 1) continue;
      const holders = new Set<string>();
      for (const end of change.endpoints) if (remaining.held.has(end.id)) holders.add(end.member);
      const [holder] = holders;
      if (holder && holders.size === 1)
        swaps.push({ member, since: list[i - 1]?.at ?? null, until: change.at, holder });
    }
  }
  return swaps;
}

// Count the accounts per destination so each earlier merge can be checked
// without scanning the split again.
function splitAccounts(split: Split) {
  const kept = new Set(split.kept);
  const held = new Map(split.moves.map((m) => [m.identity, m.to]));
  const targets = new Map<string, number>();
  for (const to of held.values()) targets.set(to, (targets.get(to) ?? 0) + 1);
  return {
    kept,
    held,
    targets,
    remove(id: string) {
      kept.delete(id);
      const to = held.get(id);
      if (to === undefined) return;
      held.delete(id);
      const count = targets.get(to) ?? 0;
      if (count === 1) targets.delete(to);
      else targets.set(to, count - 1);
    },
  };
}

/** Merges first at one instant: the window ends where the merge began. */
const order = (change: Change) => (change.kind === 'merge' ? 0 : 1);

/**
 * The member a window gives the subject row, or null when none covers it.
 * Keyed by member, so a row reads its own windows and not every split's.
 */
function swapHolder(swaps: readonly SwappedReference[], subject: SQL): SQL {
  const windows: Record<string, Omit<SwappedReference, 'member'>[]> = {};
  for (const { member, ...window } of swaps) {
    windows[member] ??= [];
    windows[member].push(window);
  }
  return sql`(select w.holder
    from jsonb_to_recordset(${JSON.stringify(windows)}::jsonb -> ${subject}.member_id::text)
      as w(since timestamptz, until timestamptz, holder uuid)
    where ${subject}.created_at < w.until
      and (w.since is null or ${subject}.created_at >= w.since) limit 1)`;
}

/**
 * Subject rows that belong to `member` today: stored under an id that
 * resolves to it (`memberAliasIds`), unless a window hands that row to
 * somebody else, plus rows a window hands to it. `subject` names the
 * `community_action_subjects` row in the caller's query.
 */
export async function subjectHeldBy(tx: TenantTx, member: string, subject: SQL) {
  const aliases = await memberAliasIds(tx, member);
  const swaps = await swappedReferences(tx, { members: aliases, holder: member });
  // The page can only contain aliases or ids from these same windows.
  // Keep all windows for those ids so display can use the same history.
  const alias = sql`${subject}.member_id = any(${sql.param(aliases)}::uuid[])`;
  if (!swaps.length) return { where: alias, swaps };
  const stored = [...new Set([...aliases, ...swaps.map((w) => w.member)])];
  const where = sql`(${subject}.member_id = any(${sql.param(stored)}::uuid[]) and coalesce(
    ${swapHolder(swaps, subject)} = ${member}::uuid, ${alias}))`;
  return { where, swaps };
}

/**
 * The member each subject row is about today, as SQL, for filters on that
 * member: the same reading `currentHolders` gives a page for display. `scope`
 * selects the rows of `community_actions` and `community_action_subjects` the
 * caller will read, so only retired ids among those are followed.
 */
export async function subjectHolderSql(tx: TenantTx, scope: SQL | undefined) {
  const subject = sql`community_action_subjects`;
  const retired = await tx.execute<{ id: string }>(sql`
    select distinct ${subject}.member_id as id from community_actions
      join ${subject} on ${subject}.action_id = community_actions.id
      join members on members.id = ${subject}.member_id and members.status <> 'active'
    where ${scope ?? sql`true`}`);
  const swaps = await swappedReferences(tx, 'subjects');
  const ids = retired.rows.map((row) => row.id);
  const holders = ids.length ? await resolveMemberIds(tx, ids, 'omit') : new Map<string, string>();
  const reads: SQL[] = [];
  if (swaps.length) reads.push(swapHolder(swaps, subject));
  // An object, not rows: a key lookup per subject stays cheap however many
  // members have merged.
  if (holders.size)
    reads.push(
      sql`(${JSON.stringify(Object.fromEntries(holders))}::jsonb ->> ${subject}.member_id::text)::uuid`,
    );
  reads.push(sql`${subject}.member_id`);
  return sql<string | null>`coalesce(${sql.join(reads, sql`, `)})`;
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

/**
 * The member evidence written now about each subject row is about, keyed
 * `action:stored`: the id the row was recorded against, handed over if an old
 * unmerge moved it (`swappedSubjects`), then followed through merges. The
 * evidence row stores it and its signal names it (migration 0383). Ids that
 * resolve to nobody, and erased members, are left out, so the row stores
 * null and nothing names them.
 */
export async function subjectHolders(
  tx: TenantTx,
  rows: readonly { action: string; stored: string }[],
): Promise<Map<string, string>> {
  if (!rows.length) return new Map();
  const key = (r: { action: string; stored: string }) =>
    `${r.action.toLowerCase()}:${r.stored.toLowerCase()}`;
  const swaps = await swappedReferences(tx, {
    members: [...new Set(rows.map((r) => r.stored.toLowerCase()))],
  });
  const swapped = await swappedSubjects(
    tx,
    rows.map((r) => r.action),
    swaps,
  );
  const recorded = rows.map((r) => swapped.get(key(r)) ?? r.stored.toLowerCase());
  const holders = await resolveMemberIds(tx, recorded, 'omit');
  const erased = await erasedGuard(tx, holders.values(), 'drop');
  return new Map(
    rows.flatMap((r, i) => {
      const holder = holders.get(recorded[i] as string);
      return holder && !erased.has(holder) ? [[`${r.action}:${r.stored}`, holder] as const] : [];
    }),
  );
}
