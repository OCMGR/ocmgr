/**
 * Which rows keyed on a member id hold an erased person's data (ADR 0016).
 *
 * Member ids are not people. A merge makes one id hold two people's accounts
 * and tombstones the other; a split — an undone merge — hands accounts to a
 * fresh id, and hands the *surviving* id to whichever side has more activity,
 * which can be the side that lost the merge. So "the rows on the erased
 * member's id, and on the ids merged into it" is the wrong set in both
 * directions after a merge is undone: it takes the other person's history on
 * the id the erased person now holds, and misses the erased person's history
 * on the id the other person kept.
 *
 * **The rule.** A row keyed on member id X and written against X at time w is
 * a copy of the erased person when X held at least one of that person's
 * accounts at w. A record that held two people's accounts at once is a copy
 * of both, and goes when either is erased. Rows written against X while it
 * held none of the person's accounts are somebody else's and stay.
 *
 * Four conventions make the rule exact at its edges:
 *
 * - **The instant of a membership change belongs to both sides.** A row
 *   written in the same transaction as a merge or a split is attributed to
 *   the members on either side of it. Rows the move's own transaction writes
 *   carry the move's instant, or name the member on the other side too.
 *   Every bound is widened by `SKEW_MS` (100 ms). Merges, splits and the rows
 *   they are compared with are dated by the database's clock (`clockNow`), but
 *   an older release dated some of them by the application's, and the two can
 *   be different machines: even NTP-synchronised hosts or a Docker VM and its
 *   host can disagree by several milliseconds.
 *   Within that margin a row another transaction writes near a merge or a
 *   split counts for both sides — the error an erasure can afford — rather
 *   than for whichever side the skew happened to put it on.
 * - **A row's stamp is when it was written, not when its transaction began.**
 *   A merge stamps its window with the clock once it
 *   holds the graph lock; a label, note or value write takes the same
 *   lock after its transaction starts, and can queue behind that merge — or
 *   behind a merge queued ahead of it behind an ingest page. Dated by `now()`
 *   (the start) such a write would land before the survivor's window opens,
 *   by as long as it waits, which no margin covers. So every column this
 *   rule dates a row by defaults to `clock_timestamp()` (`writeStamp`), the
 *   code that sets one explicitly sets `clock_timestamp()` or a clock read
 *   under the lock, and a caller's earlier clock (a push's request time) is
 *   kept for `observed_at` and `occurred_at` only. The margin still means
 *   only what it says above: two clocks, not a queue.
 * - **An account created with its member has always belonged to it.** Ingest
 *   creates each account on a member made in the same statement batch, so
 *   that first holder's window is open at the start, and a note or an import
 *   dated before the account's ingestion is still the person's. An account
 *   that first appears on a member older than itself — a manual activity
 *   actor, made on an existing member and linked to its oldest account, or
 *   the far side of a cache repair whose wrong write nobody recorded — was
 *   not on that member before it existed: its window there opens at the
 *   account's creation, which the manual activity path stamps when it writes
 *   the account, after the lock, rather than at the start of a
 *   transaction that waited for it. Opening it at the start would make the
 *   member's whole earlier history, which may be somebody else's, a copy of
 *   this person.
 *   When a cache repair is what moved it off that older member, the member
 *   it was created on held it until the unrecorded write; its
 *   `identity.created` event names that member, which is given a window
 *   from the account's creation to the repair, or, with no
 *   event, the account is listed as `creation-member-unknown`.
 * - **A row a merge carries onto the survivor is written against the survivor
 *   at the merge** (labels and notes: `erasure-labels.ts`).
 *
 * **Where the windows come from.** Only the erased person's accounts matter:
 * X held one of them at w exactly when one of them was on X at w. Each
 * account's history is read backwards from where it is now through the audit
 * rows that move accounts (`MEMBERSHIP_ACTIONS`): `member.merged` names the
 * accounts the loser held (`moved`); `member.split`, `identity.split` and
 * `cache.rebuilt` name which accounts went where (`moves`) and which stayed
 * (`kept`).
 *
 * **Rows written before the moves were recorded.** A `member.split` row
 * without `moves` still answers the question asked here, because a split only
 * ever moves accounts off `from` onto the fresh members it names in `to`: an
 * account on `from` or on one of `to` just after the split was on `from` just
 * before it. An `identity.split` without `moves` answers it the same way for
 * the members it names, and for a member created at the split's instant,
 * which only that split can have made. Those are derived, and listed in
 * `legacy.derived`. What cannot be answered is where an account was before a
 * `cache.rebuilt` without `moves` repointed it, or before a `member.merged`
 * row written without `moved` joined its member to another: there the record
 * runs out, the account is listed in `legacy.unattributable`, and the erased
 * member is attributed in full — every row on it is the person's.
 * The loser of such a merge is a tombstone that may have held the account
 * until that merge, and once the account has been split off the survivor
 * nothing else reaches it; it is a copy in its entirety. The survivor's
 * window still opens at the merge.
 *
 * **Tombstones.** A tombstone whose death record (`member.merged.moved`, or a
 * `cache.rebuilt` move off a member it tombstoned) holds one of the person's
 * accounts is a copy of them in its entirety, whatever its rows' dates: it
 * held their accounts when it was frozen. A tombstone with no death record
 * at all is attributed through `merged_into` from the erased members and
 * the whole tombstones. A tombstone that held the person's accounts only for
 * a while, earlier in its life, is windowed like any active id.
 *
 * **Derived rows need no window.** `member_profiles` of an active member is
 * rebuilt from the accounts it holds now, none of which is the erased
 * person's (they are all on the erased member) except a twin whose values the
 * erasure nulls where it sits, so the erasure rebuilds each windowed active
 * member's golden record rather than dating it — see `redactMember`.
 *
 * **Twins.** The person's accounts can include one on another live member: the
 * same external id under the same id scope, read by a second connection and
 * never joined to the erased member. `redactMember` passes it
 * in `accounts`, so the member holding it is windowed from when it came to
 * hold it, and while it still holds it the window is open.
 */
import { type SQL, sql } from 'drizzle-orm';
import { auditEvents, identities, members } from './schema/index.js';
import type { TenantTx } from './tenant.js';

/** A span during which a member id held one of the erased person's accounts. */
export interface ErasureWindow {
  memberId: string;
  /** Inclusive; `null` is "from the beginning". */
  from: Date | null;
  /** Inclusive; `null` is "to this day". */
  to: Date | null;
}

/** Where an account's recorded history runs out. */
export interface UnattributableHistory {
  identityId: string;
  /** The audit row the history could not be read back through. */
  auditId: string;
  /** That row's time: the account's holder before it is not known. */
  at: string;
  reason:
    | 'cache-rebuild-without-moves'
    | 'merge-without-moved'
    | 'inconsistent'
    /** A cache repair's far side whose creation member no event records. */
    | 'creation-member-unknown';
}

export interface ErasureScope {
  /** The erased members themselves (active, already resolved through merges). */
  erased: string[];
  /** The erased person's accounts. */
  accounts: string[];
  /** Every span a member id held one of those accounts; `whole` ids have one open span. */
  windows: ErasureWindow[];
  /** Every member id with any window: what a caller narrows its read to first. */
  memberIds: string[];
  /** Member ids every row of which is a copy, whatever its date. */
  whole: string[];
  /**
   * For each `whole` tombstone with a recorded death: the spans it held one of
   * the accounts. A row that has left the tombstone is dated by these, because
   * the tombstone was frozen without it.
   */
  recorded?: ReadonlyMap<string, ErasureWindow[]>;
  legacy: {
    /** Split rows written before `moves` that this erasure read accounts back through. */
    derived: string[];
    /** Accounts whose history could not be read back; see the header. */
    unattributable: UnattributableHistory[];
    /**
     * The member each account reached back through a cache repair was created
     * on, as read from its `identity.created` event. Recorded on
     * the `member.redacted` audit row, because the erasure redacts that event
     * and a later reader — the sink sweep — must reach the same member.
     */
    creations: { identityId: string; memberId: string }[];
  };
}

/** One account leaving one member for another. */
export interface AccountMove {
  identity: string;
  from: string;
  to: string;
}

/**
 * What one membership audit row (core's `MEMBERSHIP_ACTIONS`) says, as the
 * erasure reads it.
 */
export interface MembershipRecord {
  moves: AccountMove[];
  /** Accounts a recorded split says stayed on the member it split. */
  kept: { identity: string; member: string }[];
  /** Members the row froze: a merge's loser, a rebuild's `tombstoned`. */
  died: string[];
  /** Set when the row predates the recorded moves; see the header. */
  legacy?:
    | { kind: 'split'; from: string; to: string[] }
    | { kind: 'identity-split'; from: string; to: string }
    | { kind: 'rebuild'; repointed: string[] }
    | { kind: 'merge'; survivor: string; loser: string };
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * The account moves one membership audit row records. Exported for the
 * membership-history test, which replays a workspace's rows through exactly
 * this reading and compares the result with `identities.member_id`.
 */
export function membershipRecord(action: string, subjects: unknown): MembershipRecord {
  const s = (subjects ?? {}) as Record<string, unknown>;
  const out: MembershipRecord = { moves: [], kept: [], died: [] };
  if (action === 'member.merged') {
    const loser = str(s.loser);
    const survivor = str(s.survivor);
    if (loser === undefined || survivor === undefined) return out;
    out.died.push(loser);
    if (!Array.isArray(s.moved)) {
      out.legacy = { kind: 'merge', survivor, loser };
      return out;
    }
    for (const identity of strings(s.moved))
      out.moves.push({ identity, from: loser, to: survivor });
    return out;
  }
  if (action === 'member.split' || action === 'identity.split') {
    const from = str(s.from);
    if (from === undefined) return out;
    if (!Array.isArray(s.moves)) {
      if (action === 'member.split') out.legacy = { kind: 'split', from, to: strings(s.to) };
      else {
        const to = str(s.to);
        if (to !== undefined) out.legacy = { kind: 'identity-split', from, to };
      }
      return out;
    }
    for (const move of s.moves as unknown[]) {
      const m = (move ?? {}) as Record<string, unknown>;
      const to = str(m.to);
      if (to === undefined) continue;
      for (const identity of strings(m.identities)) out.moves.push({ identity, from, to });
    }
    for (const identity of strings(s.kept)) out.kept.push({ identity, member: from });
    return out;
  }
  if (action === 'cache.rebuilt') {
    out.died = strings(s.tombstoned);
    if (!Array.isArray(s.moves)) {
      out.legacy = { kind: 'rebuild', repointed: strings(s.repointed) };
      return out;
    }
    for (const move of s.moves as unknown[]) {
      const m = (move ?? {}) as Record<string, unknown>;
      const from = str(m.from);
      const to = str(m.to);
      if (from === undefined || to === undefined) continue;
      for (const identity of strings(m.identities)) out.moves.push({ identity, from, to });
    }
  }
  return out;
}

/**
 * The member an account's `identity.created` event says it was created on,
 * while the event still names it (an erasure redacts it). Bounded by the
 * account's own creation and the repair. The trigger-maintained
 * creation_identity_id key makes both a hit and a historical account with no
 * event an indexed lookup; it is cleared with the payload and
 * does not infer a creation member when no event exists.
 *
 * The event is written in the transaction that inserted the account, so it is
 * never earlier than the account's `created_at`. How much later is that
 * transaction's length, which nothing bounds: ingest stamps its accounts with
 * `now()`, the start of a transaction that may then queue for the graph lock
 * behind a `match --all` or a rebuild, and writes its events at the end. So
 * the far bound is `until`, a moment the caller knows came after that
 * transaction committed: the repair that moved the account, which took the
 * same lock and could only see the account once it was committed. An event
 * outside the two is not found, and the caller says the creation member is
 * unknown.
 */
export async function creationEventMember(
  tx: TenantTx,
  identityId: string,
  createdAt: Date,
  until: Date,
): Promise<string | undefined> {
  const [row] = (
    await tx.execute<{ member_id: string | null }>(sql`
      select e.payload ->> 'member_id' as member_id from outbound_events e
      where e.topic = 'identity.created'
        and e.created_at >= ${createdAt.toISOString()}::timestamptz
        and e.created_at <= ${until.toISOString()}::timestamptz
        and e.creation_identity_id = ${identityId}
      order by e.created_at, e.id limit 1
    `)
  ).rows;
  return row?.member_id || undefined;
}

interface Step extends MembershipRecord {
  auditId: string;
  action: string;
  at: number;
}

/**
 * Tolerance for the application's and the database's clocks disagreeing; see
 * the header. Wide enough for NTP-synchronised hosts and a laptop's Docker VM,
 * narrow enough that nothing a person does on the other side of a merge or a
 * split lands inside it.
 */
export const SKEW_MS = 100;

/** Where accounts have been, as `accountHistories` reads them back. */
interface AccountHistories {
  /** Every span each account was on a member, tagged with the account. */
  windows: (ErasureWindow & { identityId: string })[];
  steps: Step[];
  derived: Set<string>;
  unattributable: UnattributableHistory[];
  /** Losers of the legacy merges an account's history stopped at; see the header. */
  legacyLosers: Set<string>;
  /** Creation members read for accounts reached back through a cache repair. */
  creations: { identityId: string; memberId: string }[];
}

const idList = (ids: readonly string[]) =>
  sql`array(select jsonb_array_elements_text(${JSON.stringify([...ids])}::jsonb))`;

/**
 * Where each of these accounts has been: the walk `erasureSubjects` reads an
 * erased person's accounts by, for any accounts.
 */
async function accountHistories(
  tx: TenantTx,
  accountRows: readonly { id: string; member_id: string; created_at: Date }[],
): Promise<AccountHistories> {
  const accounts = accountRows.map((r) => r.id).sort();
  // The rows that move accounts. Merges are narrowed to the ones naming these
  // accounts (plus the few written before `moved`); divisions are rare, and
  // the legacy ones must be read whole because they name members, not
  // accounts. Both reads are bounded by partial indexes (migrations 0134, 0135).
  const merged = (
    await tx.execute<{ id: string; subjects: unknown; created_at: Date }>(sql`
      select a.id, a.subjects, a.created_at from ${auditEvents} a
      where a.action = 'member.merged'
        and (jsonb_typeof(a.subjects -> 'moved') is distinct from 'array'
             or a.subjects -> 'moved' ?| ${idList(accounts)})
    `)
  ).rows.map((r) => ({ ...r, action: 'member.merged' }));
  const divided = (
    await tx.execute<{ id: string; action: string; subjects: unknown; created_at: Date }>(sql`
      select a.id, a.action, a.subjects, a.created_at from ${auditEvents} a
      where a.action in ('member.split', 'identity.split', 'cache.rebuilt')
    `)
  ).rows;
  const steps: Step[] = [...merged, ...divided].map((r) => ({
    auditId: r.id,
    action: r.action,
    at: new Date(r.created_at).getTime(),
    ...membershipRecord(r.action, r.subjects),
  }));
  // Newest first; one group per instant, because a transaction can move an
  // account more than once at the same clock reading (a bulk undo does).
  steps.sort((x, y) => y.at - x.at);
  const groups: Step[][] = [];
  for (const step of steps) {
    const last = groups.at(-1);
    if (last !== undefined && last[0]?.at === step.at) last.push(step);
    else groups.push([step]);
  }

  const createdAt = new Map<string, number>();
  const memberCreatedAt = async (id: string): Promise<number | undefined> => {
    if (!createdAt.has(id)) {
      const [row] = (
        await tx.execute<{ created_at: Date }>(
          sql`select created_at from ${members} where id = ${id}::uuid`,
        )
      ).rows;
      if (row !== undefined) createdAt.set(id, new Date(row.created_at).getTime());
    }
    return createdAt.get(id);
  };

  /**
   * The member an account was created on, from its `identity.created` event
   * (ingest and manual activity record one in the inserting transaction; an
   * erased payload keeps `member_id`). Read only for an account reached back
   * through a cache repair at `repairedAt`, which bounds the read
   * (`creationEventMember`).
   *
   * An erasure redacts the event, `identity_id` with it (ADR 0017), so a
   * reader after the erasure — the sink sweep, a second erasure — reads the
   * answer the erasure recorded on its own audit row instead. That is asked
   * first: through the partial index on `member.redacted` it is a handful of
   * rows, and when it answers, the event it was read from no longer names the
   * account and the walk would find nothing.
   */
  const creationMember = async (
    identity: string,
    createdAt: Date,
    repairedAt: Date,
  ): Promise<string | undefined> => {
    const [recorded] = (
      await tx.execute<{ member_id: string | null }>(sql`
        select c ->> 'memberId' as member_id
        from ${auditEvents} a,
          jsonb_array_elements(case when jsonb_typeof(a.after -> 'attribution' -> 'creationMembers') = 'array'
            then a.after -> 'attribution' -> 'creationMembers' else '[]'::jsonb end) c
        where a.action = 'member.redacted' and c ->> 'identityId' = ${identity}
        order by a.created_at limit 1
      `)
    ).rows;
    if (recorded?.member_id) return recorded.member_id;
    return creationEventMember(tx, identity, createdAt, repairedAt);
  };

  const windows: AccountHistories['windows'] = [];
  const derived = new Set<string>();
  const unattributable: UnattributableHistory[] = [];
  const legacyLosers = new Set<string>();
  const creations: AccountHistories['creations'] = [];
  const at = (ms: number | null, slack: number) =>
    ms === null ? null : new Date(ms + slack * SKEW_MS);

  /**
   * Which member the account was on just before `T`, given `holder` just after
   * it, using one of `group`'s rows — in order of how directly the row says
   * so: a recorded move names the account; a legacy split names the member it
   * arrived on; a legacy `identity.split` made every member created at its
   * instant, whether it named it or not.
   */
  const arrival = async (
    identity: string,
    holder: string,
    group: readonly Step[],
    used: ReadonlySet<Step>,
    T: number,
  ): Promise<{ step: Step; from: string; derived: boolean } | undefined> => {
    for (const step of group) {
      if (used.has(step)) continue;
      const move = step.moves.find((m) => m.identity === identity && m.to === holder);
      if (move !== undefined && move.from !== holder)
        return { step, from: move.from, derived: false };
    }
    for (const step of group) {
      const legacy = step.legacy;
      if (used.has(step) || legacy === undefined || holder === (legacy as { from?: string }).from)
        continue;
      if (legacy.kind === 'split' && legacy.to.includes(holder))
        return { step, from: legacy.from, derived: true };
      if (legacy.kind === 'identity-split' && legacy.to === holder)
        return { step, from: legacy.from, derived: true };
    }
    for (const step of group) {
      const legacy = step.legacy;
      if (used.has(step) || legacy?.kind !== 'identity-split' || holder === legacy.from) continue;
      if ((await memberCreatedAt(holder)) === T) return { step, from: legacy.from, derived: true };
    }
    return undefined;
  };

  for (const { id: identity, member_id: current, created_at: accountCreated } of accountRows) {
    let holder = current;
    let until: number | null = null;
    let stoppedAt: number | undefined;
    /** The oldest recorded move: the one that took the account off its first holder. */
    let first: { step: Step; at: number } | undefined;
    walk: for (const group of groups) {
      const T = group[0]?.at as number;
      const used = new Set<Step>();
      for (;;) {
        const found = await arrival(identity, holder, group, used, T);
        if (found === undefined) break;
        used.add(found.step);
        if (found.derived) derived.add(found.step.auditId);
        windows.push({ identityId: identity, memberId: holder, from: at(T, -1), to: at(until, 1) });
        until = T;
        holder = found.from;
        first = { step: found.step, at: T };
      }
      // Anything left at this instant that could have moved the account is a
      // record that has run out, or one that disagrees with the walk so far.
      for (const step of group) {
        if (used.has(step)) continue;
        const legacy = step.legacy;
        const reason: UnattributableHistory['reason'] | undefined = step.moves.some(
          (m) => m.identity === identity && m.from !== m.to,
        )
          ? 'inconsistent'
          : legacy?.kind === 'rebuild' && legacy.repointed.includes(identity)
            ? 'cache-rebuild-without-moves'
            : legacy?.kind === 'merge' && legacy.survivor === holder
              ? 'merge-without-moved'
              : undefined;
        if (reason === undefined) continue;
        if (reason === 'merge-without-moved' && legacy?.kind === 'merge')
          legacyLosers.add(legacy.loser);
        unattributable.push({
          identityId: identity,
          auditId: step.auditId,
          at: new Date(T).toISOString(),
          reason,
        });
        stoppedAt = T;
        break walk;
      }
    }
    // The first holder: open at the start when the account was created with
    // it, and from the account's creation when the member is older (see the
    // header). Ingest stamps an account and its member in one transaction, so
    // "created with it" is the two times being equal.
    let from: Date | null = stoppedAt === undefined ? null : at(stoppedAt, -1);
    if (stoppedAt === undefined) {
      const created = new Date(accountCreated).getTime();
      const holderCreated = await memberCreatedAt(holder);
      if (holderCreated !== undefined && created > holderCreated) {
        from = at(created, -1);
        /*
         * An account first seen on a member older than itself, reached back
         * through a cache repair: the repair moved it off a member an
         * unrecorded write had put it on, and the member it was created on
         * held it until that write. Which member that was is
         * written in the account's `identity.created` event, in the
         * transaction that inserted it; when it differs, that member held the
         * account from its creation until — at the latest — the repair. With
         * no such event (a historical import records none) the record has run
         * out, and the erasure says so.
         */
        if (first !== undefined && first.step.action === 'cache.rebuilt') {
          // An older release stamped the repair by the application's clock, and
          // the event is the database's: widened by the margin every bound here is.
          const origin = await creationMember(
            identity,
            new Date(accountCreated),
            at(first.at, 1) as Date,
          );
          if (origin === undefined)
            unattributable.push({
              identityId: identity,
              auditId: first.step.auditId,
              at: new Date(first.at).toISOString(),
              reason: 'creation-member-unknown',
            });
          else if (origin !== holder) {
            creations.push({ identityId: identity, memberId: origin });
            const originCreated = await memberCreatedAt(origin);
            windows.push({
              identityId: identity,
              memberId: origin,
              from: originCreated !== undefined && created > originCreated ? at(created, -1) : null,
              to: at(first.at, 1),
            });
          }
        }
      }
    }
    windows.push({ identityId: identity, memberId: holder, from, to: at(until, 1) });
  }
  return { windows, steps, derived, unattributable, legacyLosers, creations };
}

/**
 * The erased members' scope: every member id with a row that can be a copy of
 * the erased person, and when. `memberIds` are active members (already
 * resolved through merges).
 *
 * `accounts` is the erased person's accounts when the caller knows them
 * better than the graph does now: the sink sweep reads a `member.redacted`
 * event some time after the erasure, and by then a later merge may have put
 * somebody else's accounts on the erased id. The event's `identity_ids` are
 * the accounts the erasure was about; without them, the accounts the members
 * hold now are used, which is exact at the moment of erasure.
 */
export async function erasureSubjects(
  tx: TenantTx,
  memberIds: readonly string[],
  options: { accounts?: readonly string[] } = {},
): Promise<ErasureScope> {
  const erased = [...new Set(memberIds)];
  const empty: ErasureScope = {
    erased,
    accounts: [],
    windows: [],
    memberIds: [],
    whole: [],
    legacy: { derived: [], unattributable: [], creations: [] },
  };
  if (erased.length === 0) return empty;

  const accountRows = (
    await tx.execute<{ id: string; member_id: string; created_at: Date }>(
      options.accounts === undefined
        ? sql`select i.id, i.member_id, i.created_at from ${identities} i
            where i.member_id = any(${idList(erased)}::uuid[])`
        : sql`select i.id, i.member_id, i.created_at from ${identities} i
            where i.id = any(${idList(options.accounts)}::uuid[])`,
    )
  ).rows;
  const accounts = accountRows.map((r) => r.id).sort();

  const { windows, steps, derived, unattributable, legacyLosers, creations } =
    await accountHistories(tx, accountRows);

  /*
   * Whole members. A tombstone that died holding one of the accounts; the
   * loser of a legacy merge an account's history stopped at, which may have
   * held it all its life; the erased members themselves when an
   * account's history ran out (or they hold no account to read one from);
   * and, through `merged_into`, every tombstone reached from those that has no
   * death record at all, because its accounts went to the member it points at
   * at a moment nobody wrote down. The walk passes through unrecorded
   * tombstones only: a recorded one has already said whose it is.
   */
  const mine = new Set(accounts);
  const dying = new Set<string>();
  for (const step of steps)
    for (const m of step.moves)
      if (mine.has(m.identity) && step.died.includes(m.from)) dying.add(m.from);
  const fallback = unattributable.length > 0 || accounts.length === 0;
  const seeds = [...dying, ...legacyLosers, ...erased];
  const reached = (
    await tx.execute<{ id: string }>(sql`
      with recursive deaths as materialized (
        select a.subjects ->> 'loser' as loser from ${auditEvents} a
        where a.action = 'member.merged' and jsonb_typeof(a.subjects -> 'moved') = 'array'
        union all
        select m ->> 'from' from ${auditEvents} a, jsonb_array_elements(a.subjects -> 'moves') m
        where a.action = 'cache.rebuilt' and jsonb_typeof(a.subjects -> 'moves') = 'array'
          and a.subjects -> 'tombstoned' ? (m ->> 'from')
      ),
      walk(id) as (
        select id from ${members}
        where id = any(${idList(seeds)}::uuid[])
          and (status = 'tombstone' or id = any(${idList(erased)}::uuid[]))
        union
        select m.id from ${members} m join walk w on m.merged_into = w.id
        where not exists (select 1 from deaths d where d.loser = m.id::text)
      )
      select id from walk
    `)
  ).rows.map((r) => r.id);
  const whole = new Set(reached.filter((id) => fallback || !erased.includes(id)));

  const kept: ErasureWindow[] = windows
    .filter((w) => !whole.has(w.memberId))
    .map(({ memberId, from, to }) => ({ memberId, from, to }));
  for (const id of whole) kept.push({ memberId: id, from: null, to: null });
  const recorded = new Map<string, ErasureWindow[]>();
  if (!fallback)
    for (const id of dying)
      if (whole.has(id) && !legacyLosers.has(id))
        recorded.set(
          id,
          windows
            .filter((w) => w.memberId === id)
            .map(({ memberId, from, to }) => ({ memberId, from, to })),
        );
  const ids = [...new Set(kept.map((w) => w.memberId))].sort();
  return {
    erased,
    accounts,
    windows: kept,
    memberIds: ids,
    whole: [...whole].sort(),
    recorded,
    legacy: { derived: [...derived].sort(), unattributable, creations },
  };
}

/**
 * Which accounts `memberId` held at `at`, as far as the membership log can
 * say: the accounts on it now, and every account a recorded
 * move or split names it beside, each read back through the same walk an
 * erasure reads the person's by. `undefined` when the log cannot say — a
 * row written before moves were recorded names the member after `at`, or
 * one of those accounts' history runs out after it — so a caller acting on
 * the answer acts only on one it can stand behind.
 */
export async function accountsHeldAt(
  tx: TenantTx,
  memberId: string,
  at: Date,
): Promise<string[] | undefined> {
  return (await accountsHeldAtMany(tx, [{ memberId, at }]))[0];
}

/** One question for `accountsHeldAtMany`. */
export interface HeldAtQuery {
  memberId: string;
  at: Date;
}

/**
 * `accountsHeldAt` for many (member, moment) pairs at once, in the same
 * order. An erasure asks it about every write of every row it
 * may give back — each creation, carry, edit and status — under the
 * workspace and graph locks. Asking one pair at a time would re-read the
 * membership rows and re-walk the accounts for each. Here the membership
 * rows are read once, the accounts walked once, and each pair
 * answered from memory: a fixed number of statements however many moments
 * are asked about. Each answer is exactly the one-pair answer: its candidate
 * accounts and the records that can make it unknown are its own.
 */
export async function accountsHeldAtMany(
  tx: TenantTx,
  queries: readonly HeldAtQuery[],
): Promise<(string[] | undefined)[]> {
  if (queries.length === 0) return [];
  const members = [...new Set(queries.map((q) => q.memberId))].sort();
  const steps = (
    await tx.execute<{ action: string; subjects: unknown; created_at: Date }>(sql`
      select a.action, a.subjects, a.created_at from ${auditEvents} a
      where (a.action = 'member.merged'
             and (a.subjects ->> 'loser' = any(${idList(members)})
                  or a.subjects ->> 'survivor' = any(${idList(members)})))
        or a.action in ('member.split', 'identity.split', 'cache.rebuilt')
    `)
  ).rows.map((r) => ({
    at: new Date(r.created_at).getTime(),
    record: membershipRecord(r.action, r.subjects),
  }));
  const onNow = new Map<string, string[]>();
  for (const r of (
    await tx.execute<{ id: string; member_id: string }>(
      sql`select i.id, i.member_id from ${identities} i
        where i.member_id = any(${idList(members)}::uuid[])`,
    )
  ).rows)
    onNow.set(r.member_id, [...(onNow.get(r.member_id) ?? []), r.id]);

  /** The accounts a pair may name, or `undefined` when a legacy row hides them. */
  const asked = queries.map(({ memberId, at }) => {
    const since = at.getTime() - SKEW_MS;
    const candidates = new Set(onNow.get(memberId) ?? []);
    for (const { at: written, record } of steps) {
      for (const m of record.moves)
        if (m.from === memberId || m.to === memberId) candidates.add(m.identity);
      for (const k of record.kept) if (k.member === memberId) candidates.add(k.identity);
      const legacy = record.legacy;
      if (legacy === undefined || written < since) continue;
      if (legacy.kind === 'rebuild') for (const id of legacy.repointed) candidates.add(id);
      else if (
        (legacy.kind === 'merge' && (legacy.survivor === memberId || legacy.loser === memberId)) ||
        (legacy.kind === 'split' && (legacy.from === memberId || legacy.to.includes(memberId))) ||
        (legacy.kind === 'identity-split' && (legacy.from === memberId || legacy.to === memberId))
      )
        return undefined;
    }
    return { memberId, since, moment: at.getTime(), candidates };
  });
  const all = new Set<string>();
  for (const a of asked) if (a !== undefined) for (const id of a.candidates) all.add(id);
  // Each account's walk is its own, whatever else is walked beside it.
  const history =
    all.size === 0
      ? undefined
      : await accountHistories(
          tx,
          (
            await tx.execute<{ id: string; member_id: string; created_at: Date }>(
              sql`select i.id, i.member_id, i.created_at from ${identities} i
                where i.id = any(${idList([...all])}::uuid[])`,
            )
          ).rows,
        );
  return asked.map((a) => {
    if (a === undefined) return undefined;
    if (a.candidates.size === 0 || history === undefined) return [];
    if (
      history.unattributable.some(
        (u) => a.candidates.has(u.identityId) && new Date(u.at).getTime() >= a.since,
      )
    )
      return undefined;
    return [
      ...new Set(
        history.windows
          .filter(
            (w) =>
              a.candidates.has(w.identityId) &&
              w.memberId === a.memberId &&
              (w.from === null || a.moment >= w.from.getTime()) &&
              (w.to === null || a.moment <= w.to.getTime()),
          )
          .map((w) => w.identityId),
      ),
    ].sort();
  });
}

/**
 * Where each of these identities has been, read back through the membership
 * log by the walk an erasure reads the person's accounts by: every span it was
 * on a member, tagged with the identity. Spans before a record that ran out
 * are not listed, so a caller deciding from them leaves those rows alone.
 * For an erasure deciding which facts a *provenance* identity (a manual
 * fragment, an `api:` push, an enrichment answer) received while it sat on a
 * member that held the person's accounts.
 */
export async function identityWindows(
  tx: TenantTx,
  identityIds: readonly string[],
): Promise<(ErasureWindow & { identityId: string })[]> {
  if (identityIds.length === 0) return [];
  const rows = (
    await tx.execute<{ id: string; member_id: string; created_at: Date }>(
      sql`select i.id, i.member_id, i.created_at from ${identities} i
        where i.id = any(${idList(identityIds)}::uuid[])`,
    )
  ).rows;
  return (await accountHistories(tx, rows)).windows;
}

/**
 * The spans a member's golden record may have been built from a provenance fact
 * this erasure emptied (`eraseWindowedProvenance`): from the earliest such fact
 * on each identity (`since`), wherever the identity went after. A fact that
 * left the members of the scope with a split is still the erased person's, and
 * so is every copy of the record built from it: a stored profile, an event
 * carrying one, a CRM or warehouse row. What was written about that member for
 * any other reason is its own, so these spans are for copies of the record only
 * and never join the scope's. The first fact *this* erasure emptied, not the
 * first emptied one: an earlier erasure's says nothing about this person.
 */
export async function emptiedFactWindows(
  tx: TenantTx,
  since: ReadonlyMap<string, Date>,
): Promise<ErasureWindow[]> {
  return (await identityWindows(tx, [...since.keys()])).flatMap((w) => {
    const first = since.get(w.identityId);
    if (first === undefined) return [];
    const from = first.getTime() - SKEW_MS;
    if (w.to !== null && w.to.getTime() < from) return [];
    return [
      { memberId: w.memberId, from: new Date(Math.max(from, w.from?.getTime() ?? from)), to: w.to },
    ];
  });
}

/** `after.factWindows` on an erasure's audit row: ids and times, never a value. */
export interface StoredFactWindow {
  memberId: string;
  from: string | null;
  to: string | null;
}

export function storedFactWindows(windows: readonly ErasureWindow[]): StoredFactWindow[] {
  return windows.map((w) => ({
    memberId: w.memberId,
    from: w.from?.toISOString() ?? null,
    to: w.to?.toISOString() ?? null,
  }));
}

export function readFactWindows(stored: readonly StoredFactWindow[]): ErasureWindow[] {
  return stored.map((w) => ({
    memberId: w.memberId,
    from: w.from === null ? null : new Date(w.from),
    to: w.to === null ? null : new Date(w.to),
  }));
}

/** `scope` with more spans: what a caller reads copies of a golden record by. */
export function widenScope(scope: ErasureScope, windows: readonly ErasureWindow[]): ErasureScope {
  if (windows.length === 0) return scope;
  return {
    ...scope,
    windows: [...scope.windows, ...windows],
    memberIds: [...new Set([...scope.memberIds, ...windows.map((w) => w.memberId)])].sort(),
  };
}

/**
 * The scope with every window still open closed at `at`, when an erasure that
 * was left half done decided. A window open "to this day" is one whose member
 * still holds the person's accounts (a twin's holder): it closes at the
 * erasure, and a row written after that is about the live member. The same
 * slack as every other bound.
 */
export function closeScopeAt(scope: ErasureScope, at: Date): ErasureScope {
  return { ...scope, windows: closeWindowsAt(scope.windows, at) };
}

/** `windows` with every one still open closed at `at`, with the slack of every other bound. */
export function closeWindowsAt(windows: readonly ErasureWindow[], at: Date): ErasureWindow[] {
  const until = new Date(at.getTime() + SKEW_MS);
  return windows.map((w) => (w.to === null ? { ...w, to: until } : w));
}

/** A scope in which every row on these member ids is a copy, whatever its date. */
export function wholeScope(memberIds: readonly string[]): ErasureScope {
  const ids = [...new Set(memberIds)].sort();
  return {
    erased: ids,
    accounts: [],
    windows: ids.map((memberId) => ({ memberId, from: null, to: null })),
    memberIds: ids,
    whole: ids,
    legacy: { derived: [], unattributable: [], creations: [] },
  };
}

/** True when a row written against `memberId` at `at` is a copy of the erased person. */
export function scopeCovers(scope: ErasureScope, memberId: string, at: Date | null): boolean {
  return scopeOverlaps(scope, memberId, at, at);
}

/**
 * `scopeCovers` for a row that was written on `memberId` and is on another
 * member now: a tombstone's own spans count, not the whole of its life.
 */
export function scopeCoversMoved(scope: ErasureScope, memberId: string, at: Date): boolean {
  const windows = scope.recorded?.get(memberId);
  return windows === undefined
    ? scopeCovers(scope, memberId, at)
    : scopeOverlaps({ windows }, memberId, at, at);
}

/** True when a row alive against `memberId` from `start` to `end` may be a copy. */
export function scopeOverlaps(
  scope: Pick<ErasureScope, 'windows'>,
  memberId: string,
  start: Date | null,
  end: Date | null,
): boolean {
  return scope.windows.some(
    (w) =>
      w.memberId === memberId &&
      (w.to === null || start === null || start.getTime() <= w.to.getTime()) &&
      (w.from === null || end === null || end.getTime() >= w.from.getTime()),
  );
}

function windowValues(scope: Pick<ErasureScope, 'windows'>): SQL {
  // A long registration history can carry one window per identity. Three
  // scalar parameters per window (and repeated predicates in one statement)
  // overflow the protocol limit before erasure can begin.
  const windows = scope.windows.map((w) => ({
    member_id: w.memberId,
    since: w.from?.toISOString() ?? null,
    until: w.to?.toISOString() ?? null,
  }));
  return sql`jsonb_to_recordset(${JSON.stringify(windows)}::jsonb)
    as w(member_id uuid, since timestamptz, until timestamptz)`;
}

/**
 * The rule as a predicate: `member` held the person's accounts at `at`.
 * `member` may be uuid or text; `at` a timestamp expression.
 */
export function scopeWhere(scope: ErasureScope, member: SQL, at: SQL): SQL {
  return scopeOverlapsWhere(scope, member, at, at);
}

/** The same, for a row that was alive against `member` from `start` to `end`. */
export function scopeOverlapsWhere(
  scope: Pick<ErasureScope, 'windows'>,
  member: SQL,
  start: SQL,
  end: SQL,
): SQL {
  if (scope.windows.length === 0) return sql`false`;
  return sql`exists (select 1 from ${windowValues(scope)}
    where w.member_id::text = (${member})::text
      and (w.until is null or (${start}) <= w.until)
      and (w.since is null or (${end}) >= w.since))`;
}
